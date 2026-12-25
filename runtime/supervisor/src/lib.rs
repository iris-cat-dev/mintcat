use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{BufReader, Read},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU8, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use mintcat_runtime_artifacts::{ArtifactError, ArtifactGrant, ArtifactStore, ModuleLease};
use mintcat_sdk::{
    read_worker_message, write_worker_message, AppError, ScopedProviderBinding, WorkerHello,
    ArtifactRef, WorkerHostHello, WorkerProtocolError, WorkerRequest, WorkerRequestKind, WorkerResponse,
    WorkerOutbound, WorkerBrokerRequest, ArtifactGrantDescriptor,
    MAX_WORKER_FRAME_BYTES, WORKER_FRAME_TOO_LARGE_CODE,
    WORKER_INSTANCE_ID_ENV, WORKER_MODULE_DIGEST_ENV, WORKER_MODULE_ID_ENV,
    WORKER_MODULE_VERSION_ENV, WORKER_PROTOCOL_VERSION, WORKER_PROVIDES_ENV, WORKER_WORKSPACE_ENV,
};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use thiserror::Error;
use tokio::{
    process::{ChildStdin, ChildStdout, Command},
    sync::{Mutex as AsyncMutex, Notify},
    time,
};
use uuid::Uuid;

mod child;
mod workspace;

use child::WorkerProcess;
use workspace::WorkerWorkspace;

pub const WORKER_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
pub const WORKER_HEALTH_TIMEOUT: Duration = Duration::from_secs(5);
pub const WORKER_DRAIN_TIMEOUT: Duration = Duration::from_secs(10);

const STATE_ACTIVE: u8 = 0;
const STATE_DRAINING: u8 = 1;
const STATE_STOPPED: u8 = 2;
const STATE_CRASHED: u8 = 3;

#[derive(Debug, Error)]
pub enum SupervisorError {
    #[error(transparent)]
    Artifact(#[from] ArtifactError),
    #[error("module supervisor I/O failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("worker protocol failed: {0}")]
    Protocol(#[from] WorkerProtocolError),
    #[error("worker {module_id} method {method} needs a {actual_bytes}-byte frame; maximum is {limit_bytes} bytes")]
    WorkerFrameTooLarge {
        module_id: String,
        method: String,
        actual_bytes: u64,
        limit_bytes: u64,
    },
    #[error("worker handshake exceeded its deadline")]
    HandshakeTimeout,
    #[error("worker request exceeded its deadline")]
    RequestTimeout,
    #[error("worker build was cancelled")]
    BuildCancelled,
    #[error("cache directory changed; restart MintCat before building")]
    CacheDirectoryChanged,
    #[error("worker drain exceeded its deadline")]
    DrainTimeout,
    #[error("provider binding is invalid: {0}")]
    InvalidBinding(String),
    #[error("worker output is invalid: {0}")]
    InvalidOutput(String),
    #[error("required contract {contract_id}@{version_range} has no binding in scope {scope_id}")]
    UnsatisfiedRequirement {
        scope_id: String,
        contract_id: String,
        version_range: String,
    },
    #[error("stateful module {0} already has an active version")]
    StatefulVersionConflict(String),
    #[error("provider {contract_id}@{contract_version} is not bound in scope {scope_id}")]
    ProviderUnavailable {
        scope_id: String,
        contract_id: String,
        contract_version: u64,
    },
    #[error("worker instance {0} is draining or stopped")]
    InstanceUnavailable(String),
    #[error("worker {instance_id} handshake does not match its verified manifest: {message}")]
    HandshakeMismatch {
        instance_id: String,
        message: String,
    },
    #[error("worker response id {actual} does not match request id {expected}")]
    ResponseMismatch { expected: String, actual: String },
    #[error("{}", format_worker_application_error(.code, .message_key, .details))]
    WorkerApplication { code: String, message_key: String, details: Value },
    #[error("worker instance {instance_id} exited unexpectedly{status}")]
    WorkerExited { instance_id: String, status: String },
}

fn format_worker_application_error(code: &str, message_key: &str, details: &Value) -> String {
    let detail = ["message", "reason", "detail"]
        .into_iter()
        .find_map(|key| details.get(key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match detail {
        Some(detail) => format!("worker returned {code}: {message_key} ({detail})"),
        None => format!("worker returned {code}: {message_key}"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstanceLifecycle {
    Active,
    Draining,
    Stopped,
    Crashed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstanceSnapshot {
    pub instance_id: String,
    pub module_id: String,
    pub module_version: String,
    pub module_digest: String,
    pub lifecycle: InstanceLifecycle,
    pub active_requests: usize,
    pub log_path: PathBuf,
}

#[derive(Debug)]
pub struct Invocation<'a> {
    pub scope_id: &'a str,
    pub contract_id: &'a str,
    pub contract_version: u64,
    pub method: &'a str,
    pub params: Value,
    pub grants: &'a [ArtifactGrant],
    pub deadline: Duration,
}

#[derive(Debug, Clone)]
pub struct HostServiceCaller {
    pub module_id: String,
    pub module_digest: String,
}

#[async_trait::async_trait]
pub trait HostService: Send + Sync {
    async fn execute(
        &self,
        caller: HostServiceCaller,
        method: &str,
        params: Value,
    ) -> Result<Value, SupervisorError>;
}

type HostServices = HashMap<(String, u64), Arc<dyn HostService>>;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ProviderKey {
    scope_id: String,
    contract_id: String,
    contract_version: u64,
}

impl From<&ScopedProviderBinding> for ProviderKey {
    fn from(binding: &ScopedProviderBinding) -> Self {
        Self {
            scope_id: binding.scope_id.clone(),
            contract_id: binding.contract_id.clone(),
            contract_version: binding.contract_version,
        }
    }
}

#[derive(Default)]
struct RegistryState {
    bindings: HashMap<ProviderKey, String>,
    instances: HashMap<String, Arc<WorkerInstance>>,
}

struct SupervisorInner {
    artifacts: ArtifactStore,
    generation_id: String,
    runtime_dir: PathBuf,
    #[cfg(windows)]
    worker_job: child::WorkerJob,
    logs_dir: PathBuf,
    registry: Mutex<RegistryState>,
    mutations: AsyncMutex<()>,
    host_services: Mutex<HostServices>,
}

#[derive(Clone)]
pub struct ModuleSupervisor {
    inner: Arc<SupervisorInner>,
}

struct WorkerInstance {
    instance_id: String,
    module_id: String,
    module_version: String,
    module_digest: String,
    log_path: PathBuf,
    workspace: PathBuf,
    lifecycle: Arc<AtomicU8>,
    active_requests: AtomicUsize,
    stop: Arc<Notify>,
    connection: AsyncMutex<WorkerConnection>,
    _module_lease: ModuleLease,
}

struct WorkerConnection {
    process: WorkerProcess,
    input: ChildStdin,
    output: ChildStdout,
}

// A cancelled exchange may have consumed only part of a frame. Kill the worker
// rather than letting another call read that exchange's reply or reuse its scratch.
struct WorkerExchange<'a> {
    connection: &'a mut WorkerConnection,
    lifecycle: &'a AtomicU8,
    complete: bool,
}

impl Drop for WorkerExchange<'_> {
    fn drop(&mut self) {
        if !self.complete {
            self.lifecycle.store(STATE_CRASHED, Ordering::Release);
            self.connection.process.request_stop();
        }
    }
}

/// Authenticates output while the producing workspace is still leased. Durable
/// references must be adopted; transient JSON is consumed without publication.
pub struct WorkerOutputs<'a> {
    artifacts: &'a ArtifactStore,
    workspace: &'a Path,
}

impl WorkerOutputs<'_> {
    pub fn adopt(&self, descriptor: &ArtifactGrantDescriptor) -> Result<ArtifactRef, SupervisorError> {
        let grant = self.artifacts.grant_produced(self.workspace, descriptor)?;
        Ok(self.artifacts.adopt_verified_grant(&grant)?)
    }

    pub fn read_json<T: DeserializeOwned>(
        &self,
        descriptor: &ArtifactGrantDescriptor,
        max_bytes: u64,
    ) -> Result<T, SupervisorError> {
        if descriptor.size > max_bytes {
            return Err(SupervisorError::InvalidOutput(format!(
                "worker JSON output is {} bytes; maximum is {max_bytes} bytes",
                descriptor.size,
            )));
        }
        let grant = self.artifacts.grant_produced(self.workspace, descriptor)?;
        let file = grant.open_read()?;
        if file.metadata()?.len() != descriptor.size {
            return Err(SupervisorError::InvalidOutput("worker JSON output size changed".into()));
        }
        let mut reader = BufReader::new(file.take(descriptor.size));
        let value = serde_json::from_reader(&mut reader).map_err(|error| {
            SupervisorError::InvalidOutput(format!(
                "worker JSON output is invalid at line {}, column {}", error.line(), error.column(),
            ))
        })?;
        if reader.get_ref().limit() != 0 {
            return Err(SupervisorError::InvalidOutput("worker JSON output was truncated".into()));
        }
        Ok(value)
    }
}

struct BrokerContext<'a> {
    artifacts: &'a ArtifactStore,
    producer_workspace: &'a Path,
    engine: Option<Arc<WorkerInstance>>,
    original: &'a [ArtifactGrant],
    caller: &'a WorkerInstance,
    host_services: &'a Mutex<HostServices>,
    progress: Option<&'a ProgressObserver<'a>>,
}

type ProgressObserver<'a> = dyn Fn(Value) + Sync + 'a;

struct ActiveRequest<'a> {
    count: &'a AtomicUsize,
}

impl Drop for ActiveRequest<'_> {
    fn drop(&mut self) {
        self.count.fetch_sub(1, Ordering::AcqRel);
    }
}

impl ModuleSupervisor {
    pub fn new(
        artifacts: ArtifactStore,
        generation_id: impl Into<String>,
        runtime_dir: &Path,
    ) -> Result<Self, SupervisorError> {
        let logs_dir = runtime_dir.join("module-logs");
        fs::create_dir_all(&logs_dir)?;
        Ok(Self {
            inner: Arc::new(SupervisorInner {
                artifacts,
                generation_id: generation_id.into(),
                runtime_dir: runtime_dir.to_owned(),
                #[cfg(windows)]
                worker_job: child::WorkerJob::new()?,
                logs_dir,
                registry: Mutex::new(RegistryState::default()),
                mutations: AsyncMutex::new(()),
                host_services: Mutex::new(HashMap::new()),
            }),
        })
    }

    pub fn artifacts(&self) -> &ArtifactStore {
        &self.inner.artifacts
    }

    /// Reclaims abandoned per-instance workspaces, including those left by previous versions.
    pub fn sweep_worker_workspaces(runtime_dir: &Path) -> Result<bool, SupervisorError> {
        Ok(workspace::sweep_abandoned(runtime_dir)?)
    }

    pub fn register_host_service(
        &self,
        contract_id: &str,
        contract_version: u64,
        service: Arc<dyn HostService>,
    ) -> Result<(), SupervisorError> {
        if contract_id != "source.network" || contract_version != 1 {
            return Err(SupervisorError::InvalidBinding("unapproved host service contract".into()));
        }
        let mut services = self.inner.host_services.lock().expect("host services poisoned");
        let key = (contract_id.to_owned(), contract_version);
        if services.contains_key(&key) {
            return Err(SupervisorError::InvalidBinding("host service already registered".into()));
        }
        services.insert(key, service);
        Ok(())
    }

    pub async fn activate(
        &self,
        binding: ScopedProviderBinding,
    ) -> Result<String, SupervisorError> {
        let _mutation = self.inner.mutations.lock().await;
        let key = ProviderKey::from(&binding);
        let existing = self.inner.registry.lock().expect("module registry poisoned")
            .bindings.get(&key).cloned();
        if let Some(existing) = existing {
            let registry = self.inner.registry.lock().expect("module registry poisoned");
            let instance = registry.instances.get(&existing).expect("binding instance exists");
            if instance.module_digest != binding.provider_digest {
                return Err(SupervisorError::InvalidBinding("immutable scope binding cannot change provider digest".into()));
            }
            return Ok(existing);
        }

        let lease = self
            .inner
            .artifacts
            .acquire_module(&binding.provider_digest)?;
        let module = lease.module();
        if module.manifest.id != binding.provider_module_id {
            return Err(SupervisorError::InvalidBinding(format!(
                "binding names module {}, artifact contains {}",
                binding.provider_module_id, module.manifest.id
            )));
        }
        let provides_contract = module.manifest.provides.iter().any(|provided| {
            provided.contract_id == binding.contract_id
                && provided.version == binding.contract_version
        });
        if !provides_contract {
            return Err(SupervisorError::InvalidBinding(format!(
                "module {} does not provide {}@{}",
                module.manifest.id, binding.contract_id, binding.contract_version
            )));
        }
        let worker_components: Vec<_> = module
            .manifest
            .components
            .iter()
            .filter(|component| component.kind == "service" && component.runtime == "worker")
            .collect();
        if worker_components.len() != 1 {
            return Err(SupervisorError::InvalidBinding(format!(
                "module {} must contain exactly one service worker component",
                module.manifest.id
            )));
        }
        let component = worker_components[0];
        let component_entry = component.entry.clone();
        let component_is_stateless = component.state_model == "stateless";
        self.validate_requirements(&binding.scope_id, &module.manifest.requires)?;

        {
            let mut registry = self
                .inner
                .registry
                .lock()
                .expect("module registry poisoned");
            if let Some(existing) = registry
                .instances
                .values()
                .find(|instance| {
                    instance.module_digest == module.digest
                        && instance.lifecycle() == InstanceLifecycle::Active
                })
                .cloned()
            {
                registry.bindings.insert(key, existing.instance_id.clone());
                return Ok(existing.instance_id.clone());
            }
            if !component_is_stateless
                && registry.instances.values().any(|instance| {
                    instance.module_id == module.manifest.id
                        && matches!(
                            instance.lifecycle(),
                            InstanceLifecycle::Active | InstanceLifecycle::Draining
                        )
                })
            {
                return Err(SupervisorError::StatefulVersionConflict(
                    module.manifest.id.clone(),
                ));
            }
        }

        let instance = Arc::new(self.spawn_worker(lease, &component_entry).await?);
        let instance_id = instance.instance_id.clone();
        let mut registry = self
            .inner
            .registry
            .lock()
            .expect("module registry poisoned");
        registry.bindings.insert(key, instance_id.clone());
        registry.instances.insert(instance_id.clone(), instance);
        Ok(instance_id)
    }

    pub async fn invoke(&self, invocation: Invocation<'_>) -> Result<Value, SupervisorError> {
        self.invoke_response(invocation, None, false, |value, _| Ok(value)).await
    }

    /// Consumes a game build response before releasing the connection or deleting its scratch.
    /// Application failures also discard scratch; a lost exchange reaps the entire worker.
    pub async fn invoke_game_build<T>(
        &self,
        invocation: Invocation<'_>,
        progress: Option<&ProgressObserver<'_>>,
        consume: impl FnOnce(Value, &WorkerOutputs<'_>) -> Result<T, SupervisorError> + Send,
    ) -> Result<T, SupervisorError> {
        if !matches!(invocation.method, "build.prepare" | "build.execute") {
            return Err(SupervisorError::InvalidBinding("expected a game build invocation".into()));
        }
        self.invoke_response(invocation, progress, true, consume).await
    }

    async fn invoke_response<T>(
        &self,
        invocation: Invocation<'_>,
        progress: Option<&ProgressObserver<'_>>,
        clean_build: bool,
        consume: impl FnOnce(Value, &WorkerOutputs<'_>) -> Result<T, SupervisorError> + Send,
    ) -> Result<T, SupervisorError> {
        let Invocation {
            scope_id,
            contract_id,
            contract_version,
            method,
            params,
            grants,
            deadline,
        } = invocation;
        if !clean_build && matches!(method, "build.prepare" | "build.execute") {
            return Err(SupervisorError::InvalidBinding("game build output must be consumed before cleanup".into()));
        }
        let key = ProviderKey {
            scope_id: scope_id.to_owned(),
            contract_id: contract_id.to_owned(),
            contract_version,
        };
        let (instance, engine) = {
            let registry = self
                .inner
                .registry
                .lock()
                .expect("module registry poisoned");
            let instance_id = registry.bindings.get(&key).ok_or_else(|| {
                SupervisorError::ProviderUnavailable {
                    scope_id: scope_id.to_owned(),
                    contract_id: contract_id.to_owned(),
                    contract_version,
                }
            })?;
            let instance = registry.instances.get(instance_id)
                .expect("binding references a registered instance").clone();
            let requires_engine = instance._module_lease.module().manifest.requires.iter().any(|required| {
                required.contract_id == "engine.unreal-pak" && version_matches(&required.version_range, 1)
            });
            let engine = if requires_engine {
                let engine_key = ProviderKey { scope_id: scope_id.to_owned(), contract_id: "engine.unreal-pak".into(), contract_version: 1 };
                let engine_id = registry.bindings.get(&engine_key).ok_or_else(|| SupervisorError::ProviderUnavailable {
                    scope_id: scope_id.to_owned(), contract_id: "engine.unreal-pak".into(), contract_version: 1,
                })?;
                let engine = registry.instances.get(engine_id).expect("binding references a registered instance").clone();
                if engine.instance_id == instance.instance_id || !engine._module_lease.module().manifest.requires.is_empty() {
                    return Err(SupervisorError::InvalidBinding("engine callbacks require a distinct leaf provider".into()));
                }
                Some(engine)
            } else { None };
            (instance, engine)
        };
        if clean_build {
            let root = std::fs::canonicalize(self.inner.artifacts.worker_root(&self.inner.runtime_dir)?)?;
            for worker in std::iter::once(&instance).chain(engine.iter()) {
                if worker.workspace.parent().and_then(Path::parent) != Some(root.as_path()) {
                    return Err(SupervisorError::CacheDirectoryChanged);
                }
            }
        }
        instance
            .invoke(
                WorkerRequest {
                    id: Uuid::new_v4().to_string(),
                    kind: WorkerRequestKind::Invoke,
                    contract_id: Some(contract_id.to_owned()),
                    contract_version: Some(contract_version),
                    method: Some(method.to_owned()),
                    params,
                    grants: grants.iter().map(|grant| grant.descriptor.clone()).collect(),
                },
                deadline,
                Some(&BrokerContext {
                    artifacts: &self.inner.artifacts,
                    producer_workspace: &instance.workspace,
                    engine,
                    original: grants,
                    caller: &instance,
                    host_services: &self.inner.host_services,
                    progress,
                }),
                &self.inner.artifacts,
                clean_build,
                consume,
            )
            .await
    }

    pub async fn drain_binding(
        &self,
        scope_id: &str,
        contract_id: &str,
        contract_version: u64,
    ) -> Result<(), SupervisorError> {
        let _mutation = self.inner.mutations.lock().await;
        let key = ProviderKey {
            scope_id: scope_id.to_owned(),
            contract_id: contract_id.to_owned(),
            contract_version,
        };
        let instance = {
            let mut registry = self
                .inner
                .registry
                .lock()
                .expect("module registry poisoned");
            let instance_id = registry.bindings.remove(&key).ok_or_else(|| {
                SupervisorError::ProviderUnavailable {
                    scope_id: scope_id.to_owned(),
                    contract_id: contract_id.to_owned(),
                    contract_version,
                }
            })?;
            if registry
                .bindings
                .values()
                .any(|candidate| candidate == &instance_id)
            {
                return Ok(());
            }
            registry
                .instances
                .remove(&instance_id)
                .expect("binding references a registered instance")
        };
        instance.drain().await
    }

    pub async fn shutdown_all(&self) -> Result<(), SupervisorError> {
        let _mutation = self.inner.mutations.lock().await;
        let instances = {
            let mut registry = self
                .inner
                .registry
                .lock()
                .expect("module registry poisoned");
            registry.bindings.clear();
            registry
                .instances
                .drain()
                .map(|(_, instance)| instance)
                .collect::<Vec<_>>()
        };
        let mut first_error = None;
        for instance in instances {
            if let Err(error) = instance.drain().await {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    pub fn snapshots(&self) -> Vec<InstanceSnapshot> {
        let registry = self
            .inner
            .registry
            .lock()
            .expect("module registry poisoned");
        let mut snapshots = registry
            .instances
            .values()
            .map(|instance| instance.snapshot())
            .collect::<Vec<_>>();
        snapshots.sort_by(|left, right| left.instance_id.cmp(&right.instance_id));
        snapshots
    }

    /// Runs the real worker read-only health exchange; cached lifecycle is not readiness.
    pub async fn health_check(&self) -> Result<(), SupervisorError> {
        let instances = self.inner.registry.lock().expect("module registry poisoned")
            .instances.values().cloned().collect::<Vec<_>>();
        for instance in instances {
            if instance.lifecycle() != InstanceLifecycle::Active {
                return Err(SupervisorError::InstanceUnavailable(instance.instance_id.clone()));
            }
            let request = WorkerRequest {
                id: Uuid::new_v4().to_string(), kind: WorkerRequestKind::Health,
                contract_id: None, contract_version: None, method: None,
                params: json!({}), grants: Vec::new(),
            };
            let mut connection = instance.connection.lock().await;
            let mut exchange = WorkerExchange {
                connection: &mut connection, lifecycle: &instance.lifecycle, complete: false,
            };
            let result = call_worker(&instance.instance_id, &instance.module_id, exchange.connection, &request, WORKER_HEALTH_TIMEOUT).await
                .and_then(|value| require_healthy(&instance.instance_id, value));
            exchange.complete = result.is_ok();
            drop(exchange);
            if result.is_ok() {
                continue;
            }
            let _ = connection.process.wait().await;
            result?;
        }
        Ok(())
    }

    fn validate_requirements(
        &self,
        scope_id: &str,
        requirements: &[mintcat_sdk::RequiredContract],
    ) -> Result<(), SupervisorError> {
        let registry = self
            .inner
            .registry
            .lock()
            .expect("module registry poisoned");
        let host_services = self.inner.host_services.lock().expect("host services poisoned");
        for requirement in requirements
            .iter()
            .filter(|requirement| !requirement.optional)
        {
            let satisfied = if requirement.binding_scope.as_deref() == Some("host") {
                host_services.keys().any(|(contract, version)| {
                    contract == &requirement.contract_id
                        && version_matches(&requirement.version_range, *version)
                })
            } else {
                registry.bindings.keys().any(|key| {
                    key.scope_id == scope_id
                        && key.contract_id == requirement.contract_id
                        && version_matches(&requirement.version_range, key.contract_version)
                })
            };
            if !satisfied {
                return Err(SupervisorError::UnsatisfiedRequirement {
                    scope_id: scope_id.to_owned(),
                    contract_id: requirement.contract_id.clone(),
                    version_range: requirement.version_range.clone(),
                });
            }
        }
        Ok(())
    }

    async fn spawn_worker(
        &self,
        lease: ModuleLease,
        entry: &str,
    ) -> Result<WorkerInstance, SupervisorError> {
        let module = lease.module();
        let uuid = Uuid::new_v4();
        let instance_id = uuid.to_string();
        let executable = module.entry_path(entry)?;
        let log_path = self
            .inner
            .logs_dir
            .join(format!("{instance_id}.stderr.log"));
        // Settings and game discovery must remain available without a cache.
        // In that case only metadata is allowed: invoke_response gates all builds.
        let root = self.inner.artifacts.worker_root(&self.inner.runtime_dir)
            .unwrap_or_else(|_| self.inner.runtime_dir.clone());
        let workspace = WorkerWorkspace::create(&root, uuid)?;
        let workspace_path = workspace.path().to_owned();
        let stderr = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&log_path)?;
        let provides_json = serde_json::to_string(&module.manifest.provides)
            .expect("verified module contracts serialize");
        let mut command = Command::new(executable);
        command
            .current_dir(&module.root)
            .env(WORKER_INSTANCE_ID_ENV, &instance_id)
            .env(WORKER_MODULE_ID_ENV, &module.manifest.id)
            .env(WORKER_MODULE_VERSION_ENV, &module.manifest.version)
            .env(WORKER_MODULE_DIGEST_ENV, &module.digest)
            .env(WORKER_PROVIDES_ENV, provides_json)
            .env(WORKER_WORKSPACE_ENV, &workspace_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(stderr))
            .kill_on_drop(true);
        // The detached Windows daemon has no console; do not allocate one for a worker.
        #[cfg(windows)]
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        #[cfg(unix)]
        workspace.configure_child(&mut command)?;
        let mut child = command.spawn()?;
        #[cfg(windows)]
        if let Err(error) = self.inner.worker_job.attach(&child) {
            let _ = child.start_kill();
            if child.wait().await.is_err() {
                workspace.leave_for_sweep();
            }
            return Err(error.into());
        }
        let input = child.stdin.take().expect("piped worker stdin is available");
        let output = child
            .stdout
            .take()
            .expect("piped worker stdout is available");
        let lifecycle = Arc::new(AtomicU8::new(STATE_ACTIVE));
        let mut connection = WorkerConnection {
            process: WorkerProcess::new(child, workspace, lifecycle.clone()),
            input,
            output,
        };

        let ready = async {
            let hello = time::timeout(
                WORKER_HANDSHAKE_TIMEOUT,
                read_worker_message::<_, WorkerHello>(&mut connection.output),
            )
            .await
            .map_err(|_| SupervisorError::HandshakeTimeout)?
            .map_err(|error| invocation_frame_error(error, &module.manifest.id, "handshake"))?;
            let mismatch = handshake_mismatch(
                &hello, &instance_id, &module.manifest.id, &module.manifest.version,
                &module.digest, &module.manifest.provides,
            );
            write_worker_message(
                &mut connection.input,
                &WorkerHostHello {
                    protocol_version: WORKER_PROTOCOL_VERSION,
                    generation_id: self.inner.generation_id.clone(),
                    accepted: mismatch.is_none(),
                    error: mismatch.clone(),
                },
            )
            .await
            .map_err(|error| invocation_frame_error(error, &module.manifest.id, "handshake"))?;
            if let Some(message) = mismatch {
                return Err(SupervisorError::HandshakeMismatch { instance_id: instance_id.clone(), message });
            }
            let health = WorkerRequest {
                id: Uuid::new_v4().to_string(),
                kind: WorkerRequestKind::Health,
                contract_id: None,
                contract_version: None,
                method: None,
                params: json!({}),
                grants: Vec::new(),
            };
            let response = call_worker(&instance_id, &module.manifest.id, &mut connection, &health, WORKER_HEALTH_TIMEOUT).await?;
            require_healthy(&instance_id, response)
        }.await;
        if let Err(error) = ready {
            let _ = connection.process.stop().await;
            return Err(error);
        }

        Ok(WorkerInstance {
            instance_id,
            module_id: module.manifest.id.clone(),
            module_version: module.manifest.version.clone(),
            module_digest: module.digest.clone(),
            log_path,
            workspace: workspace_path,
            lifecycle,
            stop: connection.process.stop_signal(),
            active_requests: AtomicUsize::new(0),
            connection: AsyncMutex::new(connection),
            _module_lease: lease,
        })
    }
}

impl WorkerInstance {
    fn lifecycle(&self) -> InstanceLifecycle {
        match self.lifecycle.load(Ordering::Acquire) {
            STATE_ACTIVE => InstanceLifecycle::Active,
            STATE_DRAINING => InstanceLifecycle::Draining,
            STATE_STOPPED => InstanceLifecycle::Stopped,
            STATE_CRASHED => InstanceLifecycle::Crashed,
            _ => unreachable!("worker lifecycle value is internal"),
        }
    }

    fn snapshot(&self) -> InstanceSnapshot {
        InstanceSnapshot {
            instance_id: self.instance_id.clone(),
            module_id: self.module_id.clone(),
            module_version: self.module_version.clone(),
            module_digest: self.module_digest.clone(),
            lifecycle: self.lifecycle(),
            active_requests: self.active_requests.load(Ordering::Acquire),
            log_path: self.log_path.clone(),
        }
    }

    async fn invoke<T>(
        &self,
        request: WorkerRequest,
        deadline: Duration,
        broker: Option<&BrokerContext<'_>>,
        artifacts: &ArtifactStore,
        clean_build: bool,
        consume: impl FnOnce(Value, &WorkerOutputs<'_>) -> Result<T, SupervisorError> + Send,
    ) -> Result<T, SupervisorError> {
        if self.lifecycle() != InstanceLifecycle::Active {
            return Err(SupervisorError::InstanceUnavailable(
                self.instance_id.clone(),
            ));
        }
        self.active_requests.fetch_add(1, Ordering::AcqRel);
        let _active = ActiveRequest {
            count: &self.active_requests,
        };
        let mut connection = self.connection.lock().await;
        let workspace = connection.process.workspace.clone();
        let workspace_guard = workspace.lock().await;
        let workspace = workspace_guard.as_ref()
            .filter(|_| self.lifecycle() == InstanceLifecycle::Active)
            .ok_or_else(|| SupervisorError::InstanceUnavailable(self.instance_id.clone()))?;
        let mut exchange = WorkerExchange {
            connection: &mut connection, lifecycle: &self.lifecycle, complete: false,
        };
        let response = match call_worker_broker(
            &self.instance_id, &self.module_id, exchange.connection, &request, deadline, broker,
        ).await {
            Err(error) => {
                drop(exchange);
                drop(workspace_guard);
                let _ = connection.process.wait().await;
                return Err(error);
            }
            Ok(response) => response,
        };
        let result = response.and_then(|value| consume(value, &WorkerOutputs { artifacts, workspace: workspace.path() }));
        let cleanup = if clean_build { workspace.clean_game_build() } else { Ok(()) };
        exchange.complete = cleanup.is_ok();
        drop(exchange);
        drop(workspace_guard);
        if let Err(error) = cleanup {
            // Retire a worker if its scratch cannot be cleared in place.
            eprintln!("mintcat worker {} build cleanup: {error}", self.instance_id);
            if let Err(reap) = connection.process.wait().await {
                return result.and(Err(reap.into()));
            }
        }
        result
    }

    async fn drain(&self) -> Result<(), SupervisorError> {
        let previous = self.lifecycle.swap(STATE_DRAINING, Ordering::AcqRel);
        if previous == STATE_STOPPED {
            return Ok(());
        }
        if previous == STATE_CRASHED {
            let result = self.connection.lock().await.process.stop().await;
            self.lifecycle.store(STATE_STOPPED, Ordering::Release);
            return Ok(result?);
        }
        let deadline = time::Instant::now() + WORKER_DRAIN_TIMEOUT;
        while self.active_requests.load(Ordering::Acquire) != 0 {
            if time::Instant::now() >= deadline {
                self.stop.notify_one();
                let mut connection = self.connection.lock().await;
                let _ = connection.process.stop().await;
                self.lifecycle.store(STATE_STOPPED, Ordering::Release);
                return Err(SupervisorError::DrainTimeout);
            }
            time::sleep(Duration::from_millis(10)).await;
        }
        let request = WorkerRequest {
            id: Uuid::new_v4().to_string(),
            kind: WorkerRequestKind::Shutdown,
            contract_id: None,
            contract_version: None,
            method: None,
            params: json!({}),
            grants: Vec::new(),
        };
        let mut connection = self.connection.lock().await;
        let mut exchange = WorkerExchange {
            connection: &mut connection, lifecycle: &self.lifecycle, complete: false,
        };
        let result = call_worker(
            &self.instance_id, &self.module_id, exchange.connection, &request, WORKER_HEALTH_TIMEOUT,
        ).await;
        exchange.complete = result.is_ok();
        drop(exchange);
        let reaped = if result.is_ok() {
            match time::timeout(WORKER_HEALTH_TIMEOUT, connection.process.wait()).await {
                Ok(result) => result,
                Err(_) => connection.process.stop().await,
            }
        } else {
            connection.process.wait().await
        };
        self.lifecycle.store(STATE_STOPPED, Ordering::Release);
        result?;
        Ok(reaped?)
    }
}

async fn call_worker(
    instance_id: &str,
    module_id: &str,
    connection: &mut WorkerConnection,
    request: &WorkerRequest,
    deadline: Duration,
) -> Result<Value, SupervisorError> {
    call_worker_broker(instance_id, module_id, connection, request, deadline, None).await?
}

fn frame_too_large(module_id: &str, method: &str, actual_bytes: u64) -> SupervisorError {
    SupervisorError::WorkerFrameTooLarge {
        module_id: module_id.to_owned(),
        method: method.to_owned(),
        actual_bytes,
        limit_bytes: MAX_WORKER_FRAME_BYTES as u64,
    }
}

fn invocation_frame_error(error: WorkerProtocolError, module_id: &str, method: &str) -> SupervisorError {
    match error {
        WorkerProtocolError::FrameTooLarge { actual } => frame_too_large(module_id, method, actual as u64),
        error => error.into(),
    }
}

// The inner result is for a synchronized pipe (including application failures).
// An outer error may have interrupted a frame, so the caller retires the worker.
async fn call_worker_broker(
    instance_id: &str,
    module_id: &str,
    connection: &mut WorkerConnection,
    request: &WorkerRequest,
    deadline: Duration,
    broker: Option<&BrokerContext<'_>>,
) -> Result<Result<Value, SupervisorError>, SupervisorError> {
    if let Some(status) = connection.process.status() {
        return Err(SupervisorError::WorkerExited {
            instance_id: instance_id.to_owned(),
            status: format!(" with status {status}"),
        });
    }
    let method = request.method.as_deref().unwrap_or(match request.kind {
        WorkerRequestKind::Health => "health",
        WorkerRequestKind::Invoke => "invoke",
        WorkerRequestKind::Shutdown => "shutdown",
    });
    let protocol_error = |error| invocation_frame_error(error, module_id, method);
    let response = time::timeout(deadline, async {
        match write_worker_message(&mut connection.input, request).await {
            Ok(()) => {}
            // No part of the invocation was sent, so the next request is safe.
            Err(WorkerProtocolError::FrameTooLarge { actual }) =>
                return Ok(Err(frame_too_large(module_id, method, actual as u64))),
            Err(error) => return Err(protocol_error(error)),
        }
        let mut allowed: HashMap<String, ArtifactGrantDescriptor> = broker.map(|context| {
            context.original.iter().map(|grant| (grant.descriptor.grant_id.clone(), grant.descriptor.clone())).collect()
        }).unwrap_or_default();
        let mut produced_leases = Vec::new();
        loop {
            match read_worker_message::<_, WorkerOutbound>(&mut connection.output).await.map_err(&protocol_error)? {
                WorkerOutbound::Response(response) => break Ok(Ok(response)),
                WorkerOutbound::Broker { broker: callback } => {
                    let id = callback.id.clone();
                    let outcome = match broker {
                        Some(context) if callback.contract_id == mintcat_sdk::WORKER_PROGRESS_CONTRACT => {
                            if let Some(report) = context.progress.filter(|_| {
                                callback.provider_digest == "host:worker.progress"
                                    && callback.contract_version == 1 && callback.method == "report"
                                    && callback.grant_ids.is_empty() && callback.produced.is_empty()
                            }) {
                                report(callback.params);
                                Ok(Value::Null)
                            } else {
                                Err(SupervisorError::InvalidBinding("progress is not authorized for this invocation".into()))
                            }
                        }
                        Some(context) if callback.contract_id == "source.network" => {
                            dispatch_host_callback(context, callback).await
                        }
                        Some(context) => dispatch_engine_callback(context, callback, &mut allowed, &mut produced_leases, deadline).await,
                        None => Err(SupervisorError::InvalidBinding("callbacks are not authorized for this invocation".into())),
                    };
                    let response = match outcome {
                        Ok(result) => WorkerResponse { id, ok: true, result: Some(result), error: None },
                        Err(error) => WorkerResponse {
                            id: id.clone(), ok: false, result: None,
                            error: Some(*mintcat_sdk::worker_app_error(id, "BROKER_REJECTED", "worker.broker.rejected", json!({"message": error.to_string()}))),
                        },
                    };
                    write_worker_message(&mut connection.input, &response).await.map_err(&protocol_error)?;
                }
            }
        }
    }).await.map_err(|_| SupervisorError::RequestTimeout)??;
    let response = match response {
        Ok(response) => response,
        Err(error) => return Ok(Err(error)),
    };
    if response.id != request.id {
        return Err(SupervisorError::ResponseMismatch {
            expected: request.id.clone(),
            actual: response.id,
        });
    }
    if response.ok {
        return response
            .result
            .ok_or_else(|| SupervisorError::HandshakeMismatch {
                instance_id: instance_id.to_owned(),
                message: "successful response omitted result".to_owned(),
            })
            .map(Ok);
    }
    let AppError { code, message_key, details, .. } = response.error
        .ok_or_else(|| SupervisorError::HandshakeMismatch {
            instance_id: instance_id.to_owned(),
            message: "failed response omitted error".to_owned(),
        })?;
    if code == WORKER_FRAME_TOO_LARGE_CODE {
        // Only the byte count is accepted from the worker. Identity and the
        // method come from the invocation, and the limit must match the protocol.
        let limit = MAX_WORKER_FRAME_BYTES as u64;
        let actual = details["actualBytes"].as_u64().filter(|&actual| actual > limit);
        return match actual {
            Some(actual) if details["limitBytes"].as_u64() == Some(limit) =>
                Ok(Err(frame_too_large(module_id, method, actual))),
            _ => Err(SupervisorError::InvalidOutput("worker returned an invalid frame-size error".into())),
        };
    }
    Ok(Err(SupervisorError::WorkerApplication { code, message_key, details }))
}

async fn dispatch_host_callback(
    context: &BrokerContext<'_>,
    callback: WorkerBrokerRequest,
) -> Result<Value, SupervisorError> {
    let manifest = &context.caller._module_lease.module().manifest;
    let required = manifest.requires.iter().any(|requirement| {
        !requirement.optional && requirement.binding_scope.as_deref() == Some("host")
            && requirement.contract_id == callback.contract_id
            && version_matches(&requirement.version_range, callback.contract_version)
    });
    let permitted = manifest.permissions.iter().any(|permission| permission.capability == "network");
    if !required || !permitted || callback.provider_digest != "host:source.network"
        || callback.contract_id != "source.network" || callback.contract_version != 1
        || callback.method != "execute" || !callback.grant_ids.is_empty() || !callback.produced.is_empty()
    {
        return Err(SupervisorError::InvalidBinding("unapproved source network callback".into()));
    }
    let service = context.host_services.lock().expect("host services poisoned")
        .get(&(callback.contract_id, callback.contract_version)).cloned()
        .ok_or_else(|| SupervisorError::InvalidBinding("host service unavailable".into()))?;
    service.execute(HostServiceCaller {
        module_id: context.caller.module_id.clone(),
        module_digest: context.caller.module_digest.clone(),
    }, &callback.method, callback.params).await
}

async fn dispatch_engine_callback(
    context: &BrokerContext<'_>,
    callback: WorkerBrokerRequest,
    allowed: &mut HashMap<String, ArtifactGrantDescriptor>,
    produced_leases: &mut Vec<ArtifactGrant>,
    deadline: Duration,
) -> Result<Value, SupervisorError> {
    let engine = context.engine.as_ref().ok_or_else(|| SupervisorError::InvalidBinding("worker has no approved engine requirement".into()))?;
    if callback.contract_id != "engine.unreal-pak" || callback.contract_version != 1
        || callback.provider_digest != engine.module_digest
        || !matches!(callback.method.as_str(), "inspect" | "conflicts" | "build" | "verify") {
        return Err(SupervisorError::InvalidBinding("callback does not name the immutable required engine contract/provider/method".into()));
    }
    for descriptor in callback.produced {
        if let Some(original) = allowed.get(&descriptor.grant_id) {
            if original != &descriptor {
                return Err(SupervisorError::InvalidBinding("callback altered an authenticated grant".into()));
            }
            continue;
        }
        let grant = context.artifacts.grant_produced(context.producer_workspace, &descriptor)?;
        // The ID is local to this invocation. Paths and bytes have been host
        // authenticated; preserve the reference used in engine method params.
        let mut authenticated = grant.descriptor.clone();
        authenticated.grant_id = descriptor.grant_id.clone();
        allowed.insert(authenticated.grant_id.clone(), authenticated);
        produced_leases.push(grant);
    }
    let descriptors = callback.grant_ids.iter().map(|id| {
        allowed.get(id).cloned().ok_or_else(|| SupervisorError::InvalidBinding("callback names an ungranted artifact".into()))
    }).collect::<Result<Vec<_>, _>>()?;
    let request = WorkerRequest {
        id: Uuid::new_v4().to_string(), kind: WorkerRequestKind::Invoke,
        contract_id: Some(callback.contract_id), contract_version: Some(callback.contract_version),
        method: Some(callback.method.clone()), params: callback.params, grants: descriptors,
    };
    for descriptor in &request.grants {
        ArtifactGrant::from_worker_request(&request, &descriptor.grant_id)?;
    }
    let mut result = Box::pin(engine.invoke(
        request, deadline, None, context.artifacts, false, |value, _| Ok(value),
    )).await?;
    if callback.method == "build" {
        let descriptor: ArtifactGrantDescriptor = serde_json::from_value(result.get("grant")
            .cloned().ok_or_else(|| SupervisorError::InvalidBinding("engine build omitted produced descriptor".into()))?)
            .map_err(WorkerProtocolError::from)?;
        let grant = context.artifacts.grant_produced(&engine.workspace, &descriptor)?;
        result["grant"] = serde_json::to_value(&grant.descriptor).map_err(WorkerProtocolError::from)?;
        allowed.insert(grant.descriptor.grant_id.clone(), grant.descriptor.clone());
        produced_leases.push(grant);
    }
    Ok(result)
}

fn handshake_mismatch(
    hello: &WorkerHello,
    instance_id: &str,
    module_id: &str,
    module_version: &str,
    module_digest: &str,
    provides: &[mintcat_sdk::ProvidedContract],
) -> Option<String> {
    if hello.protocol_version != WORKER_PROTOCOL_VERSION {
        Some(format!(
            "protocol {} is not {}",
            hello.protocol_version, WORKER_PROTOCOL_VERSION
        ))
    } else if hello.instance_id != instance_id {
        Some("instance id differs".to_owned())
    } else if hello.module_id != module_id {
        Some("module id differs".to_owned())
    } else if hello.module_version != module_version {
        Some("module version differs".to_owned())
    } else if hello.module_digest != module_digest {
        Some("module digest differs".to_owned())
    } else if hello.provides != provides {
        Some("provided contracts differ".to_owned())
    } else {
        None
    }
}

fn version_matches(version_range: &str, version: u64) -> bool {
    let value = version_range.trim();
    value == "*"
        || value
            .strip_prefix('=')
            .unwrap_or(value)
            .parse::<u64>()
            .is_ok_and(|required| required == version)
}

fn require_healthy(instance_id: &str, response: Value) -> Result<(), SupervisorError> {
    if response.get("status").and_then(Value::as_str) == Some("healthy") {
        Ok(())
    } else {
        Err(SupervisorError::HandshakeMismatch {
            instance_id: instance_id.to_owned(),
            message: "health response was not healthy".to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use mintcat_sdk::{ProvidedContract, WorkerHello, WORKER_PROTOCOL_VERSION};

    use super::{format_worker_application_error, handshake_mismatch, version_matches};

    #[test]
    fn transient_json_is_bounded_verified_and_not_published() {
        use mintcat_runtime_artifacts::TrustStore;
        use mintcat_runtime_kernel::{RuntimeEnvironment, RuntimePaths};
        use mintcat_sdk::ArtifactGrantAccess;
        use sha2::{Digest, Sha256};
        use super::{fs, ArtifactError, ArtifactGrantDescriptor, ArtifactRef, ArtifactStore, SupervisorError, WorkerOutputs};

        let sandbox = tempfile::tempdir().unwrap();
        let layout = RuntimePaths::new(sandbox.path().join("state"))
            .unwrap().initialize(RuntimeEnvironment::Test).unwrap();
        let artifacts = ArtifactStore::from_layout(&layout, RuntimeEnvironment::Test, "test", "1", TrustStore::default()).unwrap();
        artifacts.set_blob_directory(Some(sandbox.path())).unwrap();
        let workspace = sandbox.path().join("worker");
        fs::create_dir(&workspace).unwrap();
        let workspace = fs::canonicalize(workspace).unwrap();
        let outputs = WorkerOutputs { artifacts: &artifacts, workspace: &workspace };
        let bytes = b"[1, 2, 3]\n";
        let path = workspace.join("report.json");
        let descriptor = ArtifactGrantDescriptor {
            grant_id: "report".into(),
            path: path.to_string_lossy().into_owned(),
            size: bytes.len() as u64,
            digest: format!("sha256:{:x}", Sha256::digest(bytes)),
            access: ArtifactGrantAccess::Read,
        };
        // A missing file must yield the cap error, not a file access error.
        assert!(matches!(outputs.read_json::<Vec<u32>>(&descriptor, descriptor.size - 1),
            Err(SupervisorError::InvalidOutput(message)) if message.contains("maximum")));
        fs::write(&path, bytes).unwrap();
        let parsed: Vec<u32> = outputs.read_json(&descriptor, descriptor.size).unwrap();
        assert_eq!(parsed, [1, 2, 3]);
        assert!(matches!(artifacts.grant_blob(&ArtifactRef {
            digest: descriptor.digest.clone(), size: descriptor.size, verified: true, media_type: None,
        }), Err(ArtifactError::NotFound(_))));

        let outside = fs::canonicalize(sandbox.path()).unwrap().join("outside.json");
        fs::write(&outside, bytes).unwrap();
        let outside_descriptor = ArtifactGrantDescriptor {
            path: outside.to_string_lossy().into_owned(), ..descriptor.clone()
        };
        assert!(matches!(outputs.read_json::<Vec<u32>>(&outside_descriptor, descriptor.size),
            Err(SupervisorError::Artifact(ArtifactError::InvalidFile { .. }))));
        fs::write(&path, b"[4, 5, 6]\n").unwrap();
        assert!(matches!(outputs.read_json::<Vec<u32>>(&descriptor, descriptor.size),
            Err(SupervisorError::Artifact(ArtifactError::InvalidFile { .. }))));
    }

    #[test]
    fn contract_version_ranges_are_explicit() {
        assert!(version_matches("1", 1));
        assert!(version_matches("=2", 2));
        assert!(version_matches("*", 99));
        assert!(!version_matches("^1", 1));
        assert!(!version_matches("2", 1));
    }

    #[test]
    fn handshake_identity_is_bound_to_the_verified_manifest() {
        let provides = vec![ProvidedContract {
            contract_id: "fixture.compute".to_owned(),
            version: 1,
            cardinality: Some("single".to_owned()),
        }];
        let mut hello = WorkerHello {
            protocol_version: WORKER_PROTOCOL_VERSION,
            instance_id: "instance-1".to_owned(),
            module_id: "fixture.worker".to_owned(),
            module_version: "1.0.0".to_owned(),
            module_digest: format!("sha256:{}", "1".repeat(64)),
            provides: provides.clone(),
        };
        assert_eq!(
            handshake_mismatch(
                &hello,
                "instance-1",
                "fixture.worker",
                "1.0.0",
                &hello.module_digest,
                &provides,
            ),
            None
        );
        hello.module_digest = format!("sha256:{}", "2".repeat(64));
        assert_eq!(
            handshake_mismatch(
                &hello,
                "instance-1",
                "fixture.worker",
                "1.0.0",
                &format!("sha256:{}", "1".repeat(64)),
                &provides,
            )
            .as_deref(),
            Some("module digest differs")
        );
    }

    #[test]
    fn worker_application_error_preserves_detail_message() {
        assert_eq!(
            format_worker_application_error(
                "GAME_ADAPTER_FAILED",
                "game.drg.request_failed",
                &serde_json::json!({"message": "UE4SS data is absent"}),
            ),
            "worker returned GAME_ADAPTER_FAILED: game.drg.request_failed (UE4SS data is absent)"
        );
        assert_eq!(
            format_worker_application_error(
                "INVALID_ARGUMENT",
                "worker.failed",
                &serde_json::json!({"field": "values"}),
            ),
            "worker returned INVALID_ARGUMENT: worker.failed"
        );
    }
}
