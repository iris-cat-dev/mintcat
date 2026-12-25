mod agent_proxy;
mod authoring;
pub use authoring::run_worker as run_drg_worker;
mod artifacts_ops;
mod backup;
mod composition;
mod application;
mod sources;
mod storage;
mod supporter;
pub mod legacy_cache;

use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    future::Future,
    io::{self, Write},
    path::Path,
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};

use mintcat_library_service::{
    DownloadOperationState, LibraryAuthorization, LibraryError, LibraryStore,
    CONTENT_WRITE_PERMISSION, METADATA_WRITE_PERMISSION, PROFILE_WRITE_PERMISSION, READ_PERMISSION,
};
use mintcat_runtime_artifacts::{ArtifactError, ArtifactStore, TrustStore};
use mintcat_runtime_broker::{
    BrokerError, CredentialStore, CredentialVault, MemoryCredentialStore, NetworkBroker,
    OsCredentialStore,
};
use mintcat_runtime_downloads::{DownloadCatalog, DownloadCoordinator, DownloadCoordinatorError};
use mintcat_runtime_ipc::{InstanceLock, IpcError, IpcServer, ServerReady};
use mintcat_runtime_jobs::{
    request_hash, ConfirmationPolicy, JobError, JobStore, RegisterJob,
};
use mintcat_runtime_kernel::{
    KernelDatabase, KernelDatabaseError, RuntimeEnvironment, RuntimeLayout, RuntimePathError,
    RuntimePaths,
};
use mintcat_runtime_supervisor::{ModuleSupervisor, SupervisorError};
use mintcat_runtime_transfers::{
    TransferConfig, TransferError, TransferManager, TransferState as RuntimeTransferState,
};
use mintcat_feature_backup::{CloudBackupTransport, BackupCodec};
use mintcat_install::{GameAdapterRegistry, GameCatalog, InstallCoordinator, InstallService};
use mintcat_runtime_broker::{InteractionClient, InteractionHost};
use mintcat_runtime_file_transactions::FileTransactionManager;
use mintcat_runtime_updates::UpdatesCoordinator;
use mintcat_source_service::SourceApplication;
use mintcat_sdk::{
    ActionRequired, AppError, ApplicationCommand, DoctorCheck, DoctorCheckStatus, DownloadMode,
    DownloadOverlay, DownloadOverlayItem, JobSnapshot, JobState, JsonRpcId,
    ProfilesContentStateResult, RecoveryAction, SystemDoctorResult, SystemStatusResult,
    TransferState as ContractTransferState, ValidatedRequest,
};
use serde_json::{json, Value};
use thiserror::Error;
use uuid::Uuid;

const MINTCAT_API_ORIGIN: &str = "https://api.mintcat.work";

#[derive(Debug, Error)]
pub enum DaemonError {
    #[error(transparent)]
    RuntimePath(#[from] RuntimePathError),
    #[error(transparent)]
    Ipc(#[from] IpcError),
    #[error(transparent)]
    Artifact(#[from] ArtifactError),
    #[error(transparent)]
    Supervisor(#[from] SupervisorError),
    #[error(transparent)]
    KernelDatabase(#[from] KernelDatabaseError),
    #[error(transparent)]
    Job(#[from] JobError),
    #[error(transparent)]
    Library(#[from] LibraryError),
    #[error(transparent)]
    Broker(#[from] BrokerError),
    #[error(transparent)]
    Transfer(#[from] TransferError),
    #[error(transparent)]
    Download(#[from] DownloadCoordinatorError),
    #[error("runtime composition: {0}")]
    Composition(String),
}

pub struct BoundDaemon {
    server: IpcServer,
    state: Arc<DaemonState>,
    workspace_sweep_pending: bool,
}

struct DaemonState {
    layout: RuntimeLayout,
    generation_id: String,
    supervisor: ModuleSupervisor,
    jobs: JobStore,
    library: LibraryStore,
    library_authorization: LibraryAuthorization,
    downloads: DownloadCoordinator,
    transfers: TransferManager,
    artifacts: ArtifactStore,
    network_broker: NetworkBroker,
    credential_vault: CredentialVault,
    supporter_lock: tokio::sync::Mutex<()>,
    interactions: InteractionClient,
    interaction_host: InteractionHost,
    local_source: mintcat_source_local::LocalSource,
    composition_lock: tokio::sync::Mutex<()>,
    sources: RwLock<Option<SourceGeneration>>,
    source_generations: RwLock<BTreeMap<String, SourceGeneration>>,
    updates: Option<UpdatesCoordinator>,
    configuration: Option<composition::RuntimeConfiguration>,
    install: InstallCoordinator,
    transactions: FileTransactionManager,
    features: Arc<agent_proxy::FeatureRuntime>,
    backup_codec: Arc<BackupCodec>,
    backup_running: Mutex<std::collections::HashSet<String>>,
    backup_cloud: Option<Arc<CloudBackupTransport>>,
    backup_cloud_credential: Option<mintcat_runtime_broker::CredentialRef>,
    bootstrap_error: parking_lot::Mutex<Option<String>>,
    backup_startup_blocked: std::sync::atomic::AtomicBool,
    recovered: Vec<mintcat_runtime_jobs::RecoveryRecord>,
    // Drop last: shutdown drains workers and closes the Library after IPC has stopped.
    _instance_lock: InstanceLock,
}

#[derive(Clone)]
struct ConfiguredSourceSummary {
    source_id: String,
    credential_configured: bool,
}

#[derive(Clone)]
struct SourceGeneration {
    environment_generation: String,
    scope_confirmations: Arc<[bool]>,
    games: Arc<[mintcat_game_api::GameDescriptor]>,
    lock_digest: String,
    application: SourceApplication,
    downloads: DownloadCoordinator,
    remote_downloads_available: bool,
    configured_sources: Arc<[ConfiguredSourceSummary]>,
}


#[derive(Clone, Copy, PartialEq, Eq)]
enum Principal { Human, Agent }

fn unix_seconds() -> Result<u64, std::io::Error> {
    Ok(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(std::io::Error::other)?.as_secs())
}

fn now_ms() -> Result<i64, std::io::Error> {
    let elapsed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(std::io::Error::other)?;
    i64::try_from(elapsed.as_millis()).map_err(std::io::Error::other)
}

impl BoundDaemon {
    pub fn bind(
        paths: &RuntimePaths,
        environment: RuntimeEnvironment,
    ) -> Result<Self, DaemonError> {
        let layout = paths.initialize(environment)?;
        let server = IpcServer::bind(paths)?;
        let generation_id = server.ready().generation_id;
        let database = KernelDatabase::open(&layout)?;
        let jobs = JobStore::open(database.clone(), &generation_id, 256)?;
        let (configuration, mut configuration_error) = match composition::RuntimeConfiguration::load(&layout) {
            Ok(configuration) => (configuration, None),
            Err(error) => (None, Some(error)),
        };
        let trust = match configuration.as_ref().map(composition::RuntimeConfiguration::trust).transpose() {
            Ok(trust) => trust.unwrap_or_default(),
            Err(error) => {
                configuration_error = Some(error);
                TrustStore::default()
            }
        };
        let artifacts = ArtifactStore::from_layout(
            &layout, environment, target_lexicon::HOST.to_string(), "1", trust,
        )?;
        artifacts.configure_desktop_cache();
        let workspace_sweep_pending = worker_workspace_sweep_pending(&layout.runtime_dir, &artifacts);
        let library = if layout.state_dir.join("mintcat.feature-backup/maintenance.json").try_exists().map_err(LibraryError::Io)? {
            LibraryStore::open_for_recovery(&layout)?
        } else { LibraryStore::open(&layout)? };
        let library_authorization = LibraryAuthorization::new(
            LOCAL_OWNER_SCOPE,
            [READ_PERMISSION, PROFILE_WRITE_PERMISSION, CONTENT_WRITE_PERMISSION, METADATA_WRITE_PERMISSION],
        );
        let recovered = jobs.recover_incomplete()?;
        let credential_store: Arc<dyn CredentialStore> = if environment == RuntimeEnvironment::Test {
            Arc::new(MemoryCredentialStore::default())
        } else {
            Arc::new(OsCredentialStore::new("mintcat-vnext")?)
        };
        let credential_vault = CredentialVault::new(credential_store);
        let network_broker = NetworkBroker::new(&credential_vault, None)?;
        if let Ok(saved_network) = library.get_settings(
            &library_authorization,
            &mintcat_sdk::SettingsGetParams {
                scope: mintcat_sdk::SettingsScope::Value(json!({"kind": "global"})),
                section: "network".to_owned(),
            },
        ) {
            if let Ok(proxy_url) = parse_network_proxy_setting(&saved_network.values) {
                let _ = network_broker.set_http_proxy(proxy_url.as_ref());
            }
        }
        let transfers = TransferManager::open(
            database.clone(), artifacts.clone(), network_broker.clone(),
            layout.runtime_dir.join("transfers"), TransferConfig::default(),
        )?;
        let downloads = DownloadCoordinator::new(
            library.clone(), library_authorization.clone(), jobs.clone(), transfers.clone(),
            artifacts.clone(), DownloadCatalog::default(),
        );
        let supervisor = ModuleSupervisor::new(artifacts.clone(), &generation_id, &layout.runtime_dir)?;
        let (interactions, interaction_host) = mintcat_runtime_broker::open_interaction_broker(database.clone(), jobs.clone())?;
        let local_source = mintcat_source_local::LocalSource::new(
            artifacts.clone(), interactions.clone(),
            mintcat_source_local::LocalImportLimits::default(), database.clone(),
        ).map_err(|error| DaemonError::Composition(error.to_string()))?;
        let updates = match configuration.as_ref().filter(|configuration| configuration.has_game_runtime()).map(|configuration| configuration.updates(&layout, database.clone(), artifacts.clone())).transpose() {
            Ok(updates) => updates,
            Err(error) => {
                configuration_error = Some(error);
                None
            }
        };
        let adapters = GameAdapterRegistry::default();
        let catalog = GameCatalog::new(adapters.clone());
        let transactions = FileTransactionManager::open(database.clone(), layout.state_dir.join("file-transactions"))
            .map_err(|error| DaemonError::Composition(error.to_string()))?;
        let service = InstallService::open(
            database.clone(), library.clone(), LOCAL_OWNER_SCOPE, &generation_id,
            artifacts.clone(), transactions.clone(), adapters, local_source.clone(),
        ).map_err(|error| DaemonError::Composition(error.to_string()))?;
        let install = InstallCoordinator::new(service, jobs.clone(), catalog, layout.clone(), LOCAL_OWNER_SCOPE, updates.clone());
        let features = Arc::new(agent_proxy::FeatureRuntime::new(&layout, artifacts.clone(), jobs.clone(), network_broker.clone())
            .map_err(|error| DaemonError::Composition(format!("{}: {}", error.code, error.message_key)))?);
        let (backup_cloud, backup_cloud_credential) = match composition::RuntimeConfiguration::cloud(configuration.as_ref(), network_broker.clone()) {
            Ok((transport, credential)) => (Some(transport), credential),
            Err(error) => {
                configuration_error = Some(error);
                (None, None)
            }
        };
        let state = Arc::new(DaemonState {
            layout, generation_id, supervisor, jobs, library, library_authorization,
            downloads, transfers, artifacts, network_broker, credential_vault,
            supporter_lock: tokio::sync::Mutex::new(()),
            interactions, interaction_host, sources: RwLock::new(None),
            local_source,
            source_generations: RwLock::new(BTreeMap::new()),
            composition_lock: tokio::sync::Mutex::new(()),
            updates, configuration, install, transactions, features,
            backup_codec: Arc::new(BackupCodec),
            backup_running: Mutex::new(std::collections::HashSet::new()),
            backup_cloud, backup_cloud_credential, bootstrap_error: parking_lot::Mutex::new(configuration_error),
            backup_startup_blocked: std::sync::atomic::AtomicBool::new(false), recovered,
            _instance_lock: server.instance_lock(),
        });
        state.features.bind_state(&state).map_err(|error| DaemonError::Composition(format!("{}: {}", error.code, error.message_key)))?;
        Ok(Self { server, state, workspace_sweep_pending })
    }

    pub fn ready(&self) -> ServerReady {
        self.server.ready()
    }

    pub fn job_store(&self) -> &JobStore {
        &self.state.jobs
    }
    pub fn library_store(&self) -> &LibraryStore {
        &self.state.library
    }


    pub fn replay_library_outbox(&self) -> Result<usize, DaemonError> {
        replay_library_outbox(&self.state.library, &self.state.jobs)
    }

    pub async fn run<Shutdown>(self, shutdown: Shutdown) -> Result<(), DaemonError>
    where
        Shutdown: Future<Output = ()> + Send,
    {
        self.run_with_idle_grace(shutdown, None).await
    }

    /// Run a desktop-owned daemon, retiring it after clients and durable work go idle.
    pub async fn run_until_idle<Shutdown>(self, shutdown: Shutdown) -> Result<(), DaemonError>
    where
        Shutdown: Future<Output = ()> + Send,
    {
        self.run_with_idle_grace(shutdown, Some(Duration::from_secs(8))).await
    }

    async fn run_with_idle_grace<Shutdown>(
        self,
        shutdown: Shutdown,
        idle_grace: Option<Duration>,
    ) -> Result<(), DaemonError>
    where
        Shutdown: Future<Output = ()> + Send,
    {
        self.state.features.bind_executor().map_err(|error| DaemonError::Composition(format!("{}: {}", error.code, error.message_key)))?;
        // A child from a crashed daemon can still own a workspace lock. Revisit
        // old workspaces off the request path; the sweeper skips live workers.
        let workspace_sweep = self.workspace_sweep_pending.then(|| {
            let runtime_dir = self.state.layout.runtime_dir.clone();
            let artifacts = self.state.artifacts.clone();
            tokio::spawn(async move {
                for seconds in [1, 4, 15, 60, 300, 900, 900] {
                    tokio::time::sleep(Duration::from_secs(seconds)).await;
                    let dir = runtime_dir.clone();
                    let store = artifacts.clone();
                    if !tokio::task::spawn_blocking(move || worker_workspace_sweep_pending(&dir, &store)).await.unwrap_or(false) {
                        break;
                    }
                }
            })
        });
        let (ready, waiting) = tokio::sync::watch::channel(false);
        let startup_state = Arc::clone(&self.state);
        let initialize = tokio::spawn(async move {
            let state = startup_state;
            let result: Result<(), String> = async {
                if state.bootstrap_error.lock().is_some() { return Ok(()); }
                composition::bootstrap(&state).await?;
                state.features.resume_recovered().await.map_err(|error| format!("{}: {}", error.code, error.message_key))?;
                composition::resume_downloads(&state)?;
                Ok(())
            }.await;
            if let Err(error) = result {
                eprintln!("mintcatd readonly rescue: {error}");
                *state.bootstrap_error.lock() = Some(error);
            }
            ready.send_replace(true);
        });
        // Authenticate immediately; business requests wait for startup recovery or rescue.
        let state = Arc::clone(&self.state);
        let server = if let Some(grace) = idle_grace {
            let startup = waiting.clone();
            let database = self.state.jobs.database().clone();
            self.server.exit_when_idle(grace, move || {
                *startup.borrow() && durable_jobs_allow_idle_exit(&database).unwrap_or(false)
            })
        } else {
            self.server
        };
        let serve = server.run(
            Arc::new(move |request| {
                let state = Arc::clone(&state);
                let mut waiting = waiting.clone();
                async move {
                    let _ = waiting.wait_for(|ready| *ready).await;
                    application::handle_request(state, request, Principal::Human).await
                }
            }),
            shutdown,
        );
        let (startup_result, server_result) = tokio::join!(initialize, serve);
        if let Some(sweep) = workspace_sweep {
            sweep.abort();
        }
        let feature_result = self.state.features.shutdown().await
            .map_err(|error| DaemonError::Composition(format!("{}: {}", error.code, error.message_key)));
        let game_result = self.state.install.catalog().shutdown().await
            .map_err(|error| DaemonError::Composition(error.to_string()));
        let supervisor_result = self.state.supervisor.shutdown_all().await;
        let update_result = match &self.state.updates {
            Some(updates) => updates.shutdown().await.map_err(|error| DaemonError::Composition(error.to_string())),
            None => Ok(()),
        };
        worker_workspace_sweep_pending(&self.state.layout.runtime_dir, &self.state.artifacts);
        startup_result.map_err(|error| DaemonError::Composition(format!("startup task failed: {error}")))?;
        server_result?;
        feature_result?;
        game_result?;
        supervisor_result?;
        update_result?;
        Ok(())
    }
}

fn worker_workspace_sweep_pending(runtime_dir: &Path, artifacts: &ArtifactStore) -> bool {
    let mut pending = sweep_workspace_root(runtime_dir);
    for root in artifacts.blob_locations() {
        if root.is_dir() {
            pending |= sweep_workspace_root(&root);
        }
    }
    pending
}

fn sweep_workspace_root(runtime_dir: &Path) -> bool {
    match ModuleSupervisor::sweep_worker_workspaces(runtime_dir) {
        Ok(pending) => pending,
        Err(error) => {
            eprintln!("mintcatd worker workspace cleanup: {error}");
            true
        }
    }
}

fn durable_jobs_allow_idle_exit(database: &KernelDatabase) -> Result<bool, JobError> {
    // Approval can be committed before the owner task consumes it and transitions to
    // running. Check both in one snapshot; begin_commit also persists its state atomically.
    let connection = database.connection()?;
    Ok(connection.query_row(
        "SELECT NOT EXISTS (
            SELECT 1 FROM jobs
            WHERE state NOT IN ('awaiting-approval', 'recovery-required', 'succeeded', 'failed', 'cancelled')
               OR (state = 'awaiting-approval' AND EXISTS (
                   SELECT 1 FROM actions WHERE job_id = jobs.job_id AND state = 'approved'
               ))
        )",
        [],
        |row| row.get(0),
    )?)
}

fn spawn_download(
    downloads: DownloadCoordinator,
    job_id: String,
    operation_id: String,
    action: Option<ActionRequired>,
) {
    tokio::spawn(async move {
        if let Err(error) = downloads
            .execute(&job_id, &operation_id, action.as_ref())
            .await
        {
            eprintln!(
                "mintcatd download operation {operation_id} failed for job {job_id}: {}", error.code()
            );
        }
    });
}

const LOCAL_OWNER_SCOPE: &str = "local-user";

pub(crate) fn parse_network_proxy_setting(values: &Value) -> Result<Option<url::Url>, String> {
    let Some(object) = values.as_object() else {
        return Err("network settings must be an object".to_owned());
    };
    let mode = object
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("direct");
    match mode {
        "direct" => Ok(None),
        "steamcommunity302" => Ok(Some(
            url::Url::parse("http://127.0.0.1:80").expect("valid Steamcommunity 302 proxy URL"),
        )),
        "manual" => {
            let raw = object
                .get("proxyUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if raw.is_empty() || raw.len() > 2048 || raw.chars().any(char::is_control) {
                return Err("manual proxy mode requires a valid http:// or https:// proxyUrl".to_owned());
            }
            let parsed = url::Url::parse(raw)
                .map_err(|_| "proxyUrl must be a valid http:// or https:// URL".to_owned())?;
            if !matches!(parsed.scheme(), "http" | "https")
                || parsed.host_str().is_none_or(str::is_empty)
                || parsed.cannot_be_a_base()
            {
                return Err("proxyUrl must use http:// or https:// with a valid host".to_owned());
            }
            Ok(Some(parsed))
        }
        other => Err(format!("unsupported network proxy mode: {other}")),
    }
}

fn replay_library_outbox(library: &LibraryStore, jobs: &JobStore) -> Result<usize, DaemonError> {
    let mut delivered = 0usize;
    loop {
        let mut events = library.pending_outbox("kernel-job", 256)?;
        events.extend(library.pending_outbox("kernel-job-control", 256)?);
        if events.is_empty() {
            return Ok(delivered);
        }
        events.sort_by_key(|event| event.event_seq);
        for event in events {
            let operation_id = event
                .operation_id
                .as_deref()
                .or_else(|| event.payload.get("operationId").and_then(Value::as_str))
                .ok_or_else(|| {
                    LibraryError::InvalidRecord("outbox operation id is missing".to_owned())
                })?;
            let owner_scope = event
                .payload
                .get("ownerScope")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    LibraryError::InvalidRecord("outbox owner scope is missing".to_owned())
                })?;
            let delivery_ref = match event.event_type.as_str() {
                "download.requested" => {
                    let inputs_hash = event
                        .payload
                        .get("inputsHash")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            LibraryError::InvalidRecord(
                                "job outbox inputs hash is missing".to_owned(),
                            )
                        })?;
                    jobs.register_job(RegisterJob {
                        command: "library.download.apply".to_owned(),
                        owner_scope: owner_scope.to_owned(),
                        idempotency_key: operation_id.to_owned(),
                        request_hash: inputs_hash.to_owned(),
                        target: event.payload.clone(),
                        confirmation_policy: ConfirmationPolicy::Policy,
                    })?
                    .job
                    .job_id
                }
                "operation.cancelled" => {
                    if let Some(job) =
                        jobs.find_operation(owner_scope, "library.download.apply", operation_id)?
                    {
                        let snapshot = jobs.get_job(owner_scope, &job.job_id)?;
                        let cancel_key = format!("library-operation-cancel:{operation_id}");
                        let cancel_hash = request_hash(&json!({
                            "operationId": operation_id,
                            "jobId": job.job_id,
                        }))?;
                        jobs.request_cancel(
                            owner_scope,
                            &job.job_id,
                            snapshot.last_seq,
                            &cancel_key,
                            &cancel_hash,
                        )?;
                        job.job_id
                    } else {
                        format!("no-job:{operation_id}")
                    }
                }
                other => {
                    return Err(LibraryError::InvalidRecord(format!(
                        "unsupported outbox event {other}"
                    ))
                    .into());
                }
            };
            if library.mark_outbox_delivered(&event.event_id, &delivery_ref)? {
                delivered += 1;
            }
        }
    }
}

fn handle_core_request(state: &DaemonState, request: ValidatedRequest) -> Result<Value, Box<AppError>> {
    let ValidatedRequest {
        envelope,
        command,
        descriptor,
    } = request;
    let request_id = rpc_id_string(&envelope.id);
    let mutation_key = envelope.idempotency_key.as_deref();
    match command {
        ApplicationCommand::SystemStatus(_) => serde_json::to_value(SystemStatusResult {
            daemon_version: env!("CARGO_PKG_VERSION").to_owned(),
            host_api: "1".to_owned(),
            generation_id: state.generation_id.clone(),
            data_dir: state.layout.data_dir.to_string_lossy().into_owned(),
            ready: state.bootstrap_error.lock().is_none(),
        })
        .map_err(|error| Box::new(internal_error(&request_id, error.to_string()))),
        ApplicationCommand::SystemDoctor(_) => {
            let mut checks = doctor_checks(&state.layout);
            if let Some(error) = state.bootstrap_error.lock().as_ref() {
                checks.push(DoctorCheck {
                    name: "signed-baseline".to_owned(),
                    status: DoctorCheckStatus::Error,
                    message: error.clone(),
                });
            }
            let healthy = checks
                .iter()
                .all(|check| check.status != DoctorCheckStatus::Error);
            serde_json::to_value(SystemDoctorResult { healthy, checks })
                .map_err(|error| Box::new(internal_error(&request_id, error.to_string())))
        }
        ApplicationCommand::GamesList(params) => library_value(
            &request_id,
            state
                .library
                .list_games(&state.library_authorization, &params),
        ),
        ApplicationCommand::ProfilesList(params) => library_value(
            &request_id,
            state
                .library
                .list_profiles(&state.library_authorization, &params),
        ),
        ApplicationCommand::ProfilesContentState(params) => {
            profile_content_state_value(&request_id, state, &params.profile_id)
        }
        ApplicationCommand::ProfilesCreate(params) => library_value(
            &request_id,
            state.library.create_profile(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ProfilesUpdate(params) => library_value(
            &request_id,
            state.library.update_profile(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ProfilesActivate(params) => library_value(
            &request_id,
            state.library.activate_profile(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ProfilesDelete(params) => library_value(
            &request_id,
            state.library.delete_profile_command(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ProfilesClone(params) => library_value(
            &request_id,
            state.library.clone_profile(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::GroupsList(params) => library_value(
            &request_id,
            state
                .library
                .list_groups(&state.library_authorization, &params),
        ),
        ApplicationCommand::GroupsCreate(params) => library_value(
            &request_id,
            state.library.create_group(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::GroupsUpdate(params) => library_value(
            &request_id,
            state.library.update_group(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::GroupsMove(params) => library_value(
            &request_id,
            state.library.move_group(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::GroupsDelete(params) => library_value(
            &request_id,
            state.library.delete_group_command(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsList(params) => library_value(
            &request_id,
            state
                .library
                .list_mods(&state.library_authorization, &params),
        ),
        ApplicationCommand::ModsGet(params) => library_value(
            &request_id,
            state.library.get_mod(&state.library_authorization, &params),
        ),
        ApplicationCommand::ModsRename(params) => library_value(
            &request_id,
            state.library.rename_mod(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsSetEnabled(params) => library_value(
            &request_id,
            state.library.set_mod_enabled(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsSetRoomSync(params) => library_value(
            &request_id,
            state.library.set_mod_room_sync(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsSetEnabledBatch(params) => library_value(
            &request_id,
            state.library.set_mods_enabled_batch(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsMove(params) => library_value(
            &request_id,
            state.library.move_mod(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsMoveBatch(params) => library_value(
            &request_id,
            state.library.move_mods_batch(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsReorder(params) => library_value(
            &request_id,
            state.library.reorder_mods(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsRemove(params) => library_value(
            &request_id,
            state.library.remove_mod(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsCleanupMissing(params) => library_value(
            &request_id,
            state.library.cleanup_missing_mods(
                &state.library_authorization,
                mutation_key.expect("validated mutation has an idempotency key"),
                &params,
            ),
        ),
        ApplicationCommand::ModsSetVersion(params) => {
            let started = state
                .library
                .start_version_download(
                    &state.library_authorization,
                    mutation_key.expect("validated mutation has an idempotency key"),
                    &state.generation_id,
                    &sources::current_lock(state).map_err(|reason| Box::new(AppError {
                        code: "MODULE_UNAVAILABLE".into(), message_key: "source.unprovisioned".into(),
                        details: json!({"reason":reason}), request_id: request_id.clone(),
                        job_id: None, retryable: false, recovery_actions: vec![],
                    }))?,
                    &params,
                )
                .map_err(|error| Box::new(library_error(&request_id, error)))?;
            replay_library_outbox(&state.library, &state.jobs)
                .map_err(|error| Box::new(internal_error(&request_id, error.to_string())))?;
            let operation_id = started.operation.operation_id.clone();
            let job = state
                .jobs
                .find_operation(LOCAL_OWNER_SCOPE, "library.download.apply", &operation_id)
                .and_then(|job| job.ok_or_else(|| JobError::NotFound(operation_id.clone())))
                .map_err(|error| Box::new(job_error(&request_id, error)))?;
            if started.created {
                spawn_download(
                    sources::for_job(state, &job.job_id).map_err(|error| Box::new(internal_error(&request_id, error)))?.downloads,
                    job.job_id.clone(),
                    operation_id,
                    None,
                );
            }
            job_value(&request_id, Ok(job))
        }
        ApplicationCommand::ModsUpdateBatch(params) => {
            let started = state
                .library
                .start_batch_version_download(
                    &state.library_authorization,
                    mutation_key.expect("validated mutation has an idempotency key"),
                    &state.generation_id,
                    &sources::current_lock(state).map_err(|reason| Box::new(AppError {
                        code: "MODULE_UNAVAILABLE".into(), message_key: "source.unprovisioned".into(),
                        details: json!({"reason":reason}), request_id: request_id.clone(),
                        job_id: None, retryable: false, recovery_actions: vec![],
                    }))?,
                    &params,
                )
                .map_err(|error| Box::new(library_error(&request_id, error)))?;
            replay_library_outbox(&state.library, &state.jobs)
                .map_err(|error| Box::new(internal_error(&request_id, error.to_string())))?;
            let operation_id = started.operation.operation_id.clone();
            let job = state
                .jobs
                .find_operation(LOCAL_OWNER_SCOPE, "library.download.apply", &operation_id)
                .and_then(|job| job.ok_or_else(|| JobError::NotFound(operation_id.clone())))
                .map_err(|error| Box::new(job_error(&request_id, error)))?;
            if started.created {
                spawn_download(
                    sources::for_job(state, &job.job_id).map_err(|error| Box::new(internal_error(&request_id, error)))?.downloads,
                    job.job_id.clone(),
                    operation_id,
                    None,
                );
            }
            job_value(&request_id, Ok(job))
        }
        ApplicationCommand::JobsGet(params) => job_value(
            &request_id,
            state
                .jobs
                .get_job(LOCAL_OWNER_SCOPE, &params.job_id)
                .map(project_job_conflict_report),
        ),
        ApplicationCommand::JobsWatch(params) => job_value(
            &request_id,
            state
                .jobs
                .events_after(
                    LOCAL_OWNER_SCOPE,
                    &params.job_id,
                    params.after_seq,
                    params.limit.unwrap_or(256),
                )
                .map(|mut page| {
                    page.snapshot = project_job_conflict_report(page.snapshot);
                    page
                }),
        ),
        ApplicationCommand::JobsCancel(params) => {
            let idempotency_key = envelope
                .idempotency_key
                .as_deref()
                .expect("validated mutation has an idempotency key");
            let hash = request_hash(&envelope.params)
                .map_err(|error| Box::new(job_error(&request_id, error)))?;
            let mut snapshot = state
                .jobs
                .request_cancel(
                    LOCAL_OWNER_SCOPE,
                    &params.job_id,
                    params.expected_revision,
                    idempotency_key,
                    &hash,
                )
                .map_err(|error| Box::new(job_error(&request_id, error)))?;
            if snapshot.command == "library.download.apply" {
                let target = state
                    .jobs
                    .get_job_target(LOCAL_OWNER_SCOPE, &params.job_id)
                    .map_err(|error| Box::new(job_error(&request_id, error)))?;
                let operation_id = target
                    .get("operationId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        Box::new(internal_error(
                            &request_id,
                            "download job target has no operationId".to_owned(),
                        ))
                    })?;
                sources::for_job(state, &params.job_id).map_err(|error| Box::new(internal_error(&request_id, error)))?.downloads
                    .cancel(&params.job_id, operation_id)
                    .map_err(|error| Box::new(internal_error(&request_id, error.to_string())))?;
            } else if matches!(snapshot.command.as_str(), "mods.importLocal" | "mods.add")
                && snapshot.state == JobState::Cancelling
            {
                snapshot = state
                    .jobs
                    .cancel_at_safe_point(&params.job_id)
                    .map_err(|error| Box::new(job_error(&request_id, error)))?;
                if snapshot.state == JobState::Cancelled {
                    let _ = sources::collect_obsolete_sync(state);
                }
            }
            job_value(&request_id, Ok(snapshot))
        }
        ApplicationCommand::ActionsGet(params) => job_value(
            &request_id,
            state.jobs.get_action(LOCAL_OWNER_SCOPE, &params.action_id),
        ),
        ApplicationCommand::ActionsApprove(params) => {
            let idempotency_key = envelope
                .idempotency_key
                .as_deref()
                .expect("validated mutation has an idempotency key");
            let hash = request_hash(&envelope.params)
                .map_err(|error| Box::new(job_error(&request_id, error)))?;
            let (job, newly_approved) = state
                .jobs
                .approve_action_with_status(
                    LOCAL_OWNER_SCOPE,
                    &params.action_id,
                    params.expected_revision,
                    &params.response,
                    idempotency_key,
                    &hash,
                )
                .map_err(|error| Box::new(job_error(&request_id, error)))?;
            let snapshot = state
                .jobs
                .get_job(LOCAL_OWNER_SCOPE, &job.job_id)
                .map_err(|error| Box::new(job_error(&request_id, error)))?;
            if newly_approved && snapshot.command == "library.download.apply"
                && snapshot.state == mintcat_sdk::JobState::AwaitingApproval
            {
                let action = state
                    .jobs
                    .get_action(LOCAL_OWNER_SCOPE, &params.action_id)
                    .map_err(|error| Box::new(job_error(&request_id, error)))?;
                spawn_download(
                    sources::for_job(state, &job.job_id).map_err(|error| Box::new(internal_error(&request_id, error)))?.downloads,
                    job.job_id.clone(),
                    action.operation_id.clone(),
                    Some(action),
                );
            }
            job_value(&request_id, Ok(job))
        }
        ApplicationCommand::ActionsReject(params) => {
            let key = envelope.idempotency_key.as_deref().expect("validated mutation key");
            let hash = request_hash(&envelope.params).map_err(|error| Box::new(job_error(&request_id, error)))?;
            job_value(&request_id, state.jobs.reject_action(
                LOCAL_OWNER_SCOPE, &params.action_id, params.expected_revision, &params.reason, key, &hash,
            ))
        }
        _ => Err(Box::new(AppError {
            code: "MODULE_UNAVAILABLE".to_owned(),
            message_key: "command.module_unavailable".to_owned(),
            details: json!({"method": descriptor.method}),
            request_id,
            job_id: None,
            retryable: false,
            recovery_actions: Vec::<RecoveryAction>::new(),
        })),
    }
}

fn contract_transfer_state(state: RuntimeTransferState) -> ContractTransferState {
    match state {
        RuntimeTransferState::Queued => ContractTransferState::Queued,
        RuntimeTransferState::Downloading => ContractTransferState::Downloading,
        RuntimeTransferState::Verifying => ContractTransferState::Verifying,
        RuntimeTransferState::Publishing => ContractTransferState::Publishing,
        RuntimeTransferState::Succeeded => ContractTransferState::Succeeded,
        RuntimeTransferState::Failed => ContractTransferState::Failed,
        RuntimeTransferState::Cancelled => ContractTransferState::Cancelled,
    }
}

fn profile_content_state_value(
    request_id: &str,
    state: &DaemonState,
    profile_id: &str,
) -> Result<Value, Box<AppError>> {
    let profile_state = state
        .library
        .profile_download_state(&state.library_authorization, profile_id)
        .map_err(|error| Box::new(library_error(request_id, error)))?;
    let capability = profile_state.capability;
    let mut operations = Vec::with_capacity(profile_state.plans.len());
    for plan in profile_state.plans {
        let operation_id = plan.operation.operation_id.clone();
        let job = state
            .jobs
            .find_operation(LOCAL_OWNER_SCOPE, "library.download.apply", &operation_id)
            .map_err(|error| Box::new(job_error(request_id, error)))?;
        let verified_units = plan
            .items
            .iter()
            .filter(|item| item.artifact.is_some())
            .count() as u64;
        let total_units = plan.items.len() as u64;
        let (job_id, job_state, phase, completed_units, reported_total_units) = if let Some(job) =
            job
        {
            let snapshot = state
                .jobs
                .get_job(LOCAL_OWNER_SCOPE, &job.job_id)
                .map_err(|error| Box::new(job_error(request_id, error)))?;
            let latest = if snapshot.last_seq == 0 {
                None
            } else {
                state
                    .jobs
                    .events_after(
                        LOCAL_OWNER_SCOPE,
                        &job.job_id,
                        snapshot.last_seq.saturating_sub(1),
                        1,
                    )
                    .map_err(|error| Box::new(job_error(request_id, error)))?
                    .events
                    .into_iter()
                    .last()
            };
            (
                Some(job.job_id),
                snapshot.state,
                latest
                    .as_ref()
                    .map(|event| event.phase.clone())
                    .unwrap_or_else(|| "download-queued".to_owned()),
                latest
                    .as_ref()
                    .and_then(|event| event.completed_units)
                    .unwrap_or(verified_units),
                latest
                    .as_ref()
                    .and_then(|event| event.total_units)
                    .unwrap_or(total_units),
            )
        } else {
            let (job_state, phase) = match plan.operation.state {
                DownloadOperationState::Queued => (JobState::Queued, "download-queued"),
                DownloadOperationState::Running => (JobState::Running, "download-running"),
                DownloadOperationState::RecoveryRequired => {
                    (JobState::RecoveryRequired, "download-recovery-required")
                }
                DownloadOperationState::Succeeded => (JobState::Succeeded, "download-succeeded"),
                DownloadOperationState::Failed => (JobState::Failed, "download-failed"),
                DownloadOperationState::Cancelled => (JobState::Cancelled, "download-cancelled"),
            };
            (
                None,
                job_state,
                phase.to_owned(),
                verified_units,
                total_units,
            )
        };
        let pending_selection = plan.operation.mode == DownloadMode::PrepareAndApply;
        let mut items = Vec::with_capacity(plan.items.len());
        for item in plan.items {
            let progress = state.downloads
                .transfer_progress(&operation_id, &item.item_id)
                .map_err(|error| Box::new(internal_error(request_id, error.to_string())))?;
            let (
                transfer_id,
                attempt_id,
                transfer_seq,
                transfer_phase,
                transfer_state,
                downloaded_bytes,
                total_bytes,
            ) = match progress {
                Some(progress) => {
                    let transfer_state = Some(contract_transfer_state(progress.transfer.state));
                    match progress.event {
                        Some(event) => (
                            Some(progress.transfer.transfer_id),
                            event.attempt_id,
                            Some(event.seq),
                            Some(event.phase),
                            transfer_state,
                            Some(event.downloaded_bytes),
                            event.total_bytes,
                        ),
                        None => (
                            Some(progress.transfer.transfer_id),
                            progress.transfer.active_attempt_id,
                            Some(progress.transfer.last_seq),
                            None,
                            transfer_state,
                            None,
                            None,
                        ),
                    }
                }
                None => (None, None, None, None, None, None, None),
            };
            items.push(DownloadOverlayItem {
                profile_mod_id: item.profile_mod_id,
                incarnation_id: item.profile_mod_incarnation_id,
                resolved_version: item.resolved_version,
                pending_selection: pending_selection.then_some(item.selection).flatten(),
                verified: item.artifact.is_some(),
                transfer_id,
                attempt_id,
                transfer_seq,
                transfer_phase,
                transfer_state,
                downloaded_bytes,
                total_bytes,
            });
        }
        operations.push(DownloadOverlay {
            operation_id,
            created_at_ms: plan.operation.created_at_ms,
            job_id,
            mode: plan.operation.mode,
            state: job_state,
            phase,
            completed_units,
            total_units: reported_total_units,
            items,
        });
    }
    serde_json::to_value(ProfilesContentStateResult {
        profile_id: profile_id.to_owned(),
        content_revision: capability.content_revision,
        writable: capability.writable,
        busy_operation_id: capability.busy_operation_id,
        recovery_required: capability.recovery_required,
        operations,
    })
    .map_err(|error| Box::new(internal_error(request_id, error.to_string())))
}

fn project_job_conflict_report(mut snapshot: JobSnapshot) -> JobSnapshot {
    // Leave room for the rest of the result, the watch events and the RPC envelope.
    const MAX_INLINE_CONFLICT_BYTES: usize = mintcat_runtime_ipc::MAX_FRAME_BYTES / 2;

    if !matches!(snapshot.command.as_str(), "install.plan" | "mods.pack") {
        return snapshot;
    }
    let Some(summary) = snapshot
        .result
        .as_mut()
        .and_then(|result| result.get_mut("summary"))
        .and_then(Value::as_object_mut)
    else {
        return snapshot;
    };
    let Some(winners) = summary.get("winners").and_then(Value::as_array) else {
        return snapshot;
    };
    // Measure the actual JSON bytes (including escapes), stopping at the budget without copying
    // the list. Only this response snapshot is changed; the full result remains in the job store.
    if serde_json::to_writer(InlineConflictBudget(MAX_INLINE_CONFLICT_BYTES), winners).is_err() {
        let count = winners.len();
        summary.remove("winners");
        summary.insert("conflictCount".to_owned(), Value::from(count));
    }
    snapshot
}

struct InlineConflictBudget(usize);

impl Write for InlineConflictBudget {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.checked_sub(bytes.len()).ok_or(io::ErrorKind::WriteZero)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn job_value<T: serde::Serialize>(
    request_id: &str,
    result: Result<T, JobError>,
) -> Result<Value, Box<AppError>> {
    let value = result.map_err(|error| Box::new(job_error(request_id, error)))?;
    serde_json::to_value(value)
        .map_err(|error| Box::new(internal_error(request_id, error.to_string())))
}

fn library_value<T: serde::Serialize>(
    request_id: &str,
    result: Result<T, LibraryError>,
) -> Result<Value, Box<AppError>> {
    let value = result.map_err(|error| Box::new(library_error(request_id, error)))?;
    serde_json::to_value(value)
        .map_err(|error| Box::new(internal_error(request_id, error.to_string())))
}

fn library_error(request_id: &str, error: LibraryError) -> AppError {
    let (code, message_key, details, retryable) = match error {
        LibraryError::NotFound(resource) => (
            "NOT_FOUND",
            "library.not_found",
            json!({"resource": resource}),
            false,
        ),
        LibraryError::PermissionDenied(permission) => (
            "PERMISSION_DENIED",
            "library.permission_denied",
            json!({"permission": permission}),
            false,
        ),
        LibraryError::RevisionConflict { expected, actual } => (
            "REVISION_CONFLICT",
            "library.revision_conflict",
            json!({"expected": expected, "actual": actual}),
            true,
        ),
        LibraryError::ResourceBusy { owner_operation_id } => (
            "RESOURCE_BUSY",
            "library.resource_busy",
            json!({"operationId": owner_operation_id, "cancellable": true}),
            true,
        ),
        LibraryError::IdempotencyConflict => (
            "CONFLICT",
            "library.idempotency_conflict",
            json!({"reason": "idempotency-key-reused"}),
            false,
        ),
        LibraryError::StaleOperation => (
            "STALE_TARGET",
            "library.operation_stale",
            json!({"reason": "operation-stale"}),
            false,
        ),
        LibraryError::StaleFence { expected, actual } => (
            "STALE_FENCE",
            "library.fence_stale",
            json!({"expected": expected, "actual": actual}),
            false,
        ),
        LibraryError::StaleTarget(target) => (
            "STALE_TARGET",
            "library.target_stale",
            json!({"target": target}),
            false,
        ),
        LibraryError::OperationState(state) => (
            "CONFLICT",
            "library.operation_state",
            json!({"state": state}),
            false,
        ),
        LibraryError::ArtifactNotVerified(artifact) => (
            "ARTIFACT_NOT_VERIFIED",
            "library.artifact_not_verified",
            json!({"artifact": artifact}),
            false,
        ),
        LibraryError::LibraryNotEmpty => (
            "CONFLICT",
            "library.not_empty",
            json!({"reason": "library-not-empty"}),
            false,
        ),
        LibraryError::BackupExists(path) => (
            "CONFLICT",
            "library.backup_exists",
            json!({"path": path}),
            false,
        ),
        LibraryError::UnsupportedBackup(format) => (
            "INVALID_ARGUMENT",
            "library.backup_unsupported",
            json!({"format": format}),
            false,
        ),
        LibraryError::InvalidRecord(message)
        | LibraryError::LegacyIntegrity(message)
        | LibraryError::MissingLegacyTable(message) => (
            "INVALID_ARGUMENT",
            "library.invalid_argument",
            json!({"message": message}),
            false,
        ),
        LibraryError::MissingLegacyReference { entity, legacy_id } => (
            "INVALID_ARGUMENT",
            "library.invalid_legacy_reference",
            json!({"entity": entity, "legacyId": legacy_id}),
            false,
        ),
        LibraryError::CredentialVault { provider, message } => (
            "INTERNAL",
            "library.credential_store_failed",
            json!({"provider": provider, "message": message}),
            false,
        ),
        LibraryError::CredentialCleanup {
            credential_ref,
            message,
        } => (
            "INTERNAL",
            "library.credential_cleanup_failed",
            json!({"credentialRef": credential_ref, "message": message}),
            false,
        ),
        LibraryError::UninitializedLayout
        | LibraryError::Sqlite(_)
        | LibraryError::Poisoned
        | LibraryError::UnsupportedSchema(_)
        | LibraryError::Json(_)
        | LibraryError::Io(_) => (
            "INTERNAL",
            "library.storage_failed",
            json!({"category": "library-database"}),
            false,
        ),
    };
    AppError {
        code: code.to_owned(),
        message_key: message_key.to_owned(),
        details,
        request_id: request_id.to_owned(),
        job_id: None,
        retryable,
        recovery_actions: Vec::new(),
    }
}

fn job_error(request_id: &str, error: JobError) -> AppError {
    let (code, message_key, details) = match error {
        JobError::NotFound(resource) => (
            "NOT_FOUND",
            "jobs.not_found",
            json!({ "resource": resource }),
        ),
        JobError::IdempotencyConflict => (
            "CONFLICT",
            "jobs.idempotency_conflict",
            json!({ "reason": "idempotency-key-reused" }),
        ),
        JobError::RevisionConflict { expected, actual } => (
            "REVISION_CONFLICT",
            "jobs.revision_conflict",
            json!({ "expected": expected, "actual": actual }),
        ),
        JobError::InvalidTransition { from, to } => (
            "CONFLICT",
            "jobs.invalid_transition",
            json!({ "from": from, "to": to }),
        ),
        JobError::ActionState(state) => (
            "CONFLICT",
            "actions.invalid_state",
            json!({ "state": state }),
        ),
        JobError::ActionExpired => (
            "STALE_PLAN",
            "actions.expired",
            json!({ "reason": "expired" }),
        ),
        JobError::InvalidResponse(message) => (
            "INVALID_ARGUMENT",
            "actions.response_invalid",
            json!({ "message": message }),
        ),
        JobError::StalePlan => (
            "STALE_PLAN",
            "actions.binding_stale",
            json!({ "reason": "binding-mismatch" }),
        ),
        JobError::PermissionDenied => (
            "PERMISSION_DENIED",
            "jobs.permission_denied",
            json!({ "scope": LOCAL_OWNER_SCOPE }),
        ),
        JobError::InvalidRetention
        | JobError::Kernel(_)
        | JobError::Sqlite(_)
        | JobError::Json(_) => (
            "INTERNAL",
            "jobs.storage_failed",
            json!({ "category": "kernel-database" }),
        ),
    };
    AppError {
        code: code.to_owned(),
        message_key: message_key.to_owned(),
        details,
        request_id: request_id.to_owned(),
        job_id: None,
        retryable: false,
        recovery_actions: Vec::new(),
    }
}

fn doctor_checks(layout: &RuntimeLayout) -> Vec<DoctorCheck> {
    let mut checks = vec![DoctorCheck {
        name: "runtime-layout".to_owned(),
        status: DoctorCheckStatus::Ok,
        message: format!(
            "vNext layout {} is initialized at {}",
            layout.layout_version,
            layout.data_dir.display()
        ),
    }];

    match write_probe(&layout.runtime_dir) {
        Ok(()) => checks.push(DoctorCheck {
            name: "data-directory-write".to_owned(),
            status: DoctorCheckStatus::Ok,
            message: "runtime directory accepted an atomic write probe".to_owned(),
        }),
        Err(error) => checks.push(DoctorCheck {
            name: "data-directory-write".to_owned(),
            status: DoctorCheckStatus::Error,
            message: error,
        }),
    }

    checks.push(endpoint_permission_check(&layout.endpoint));
    checks.push(DoctorCheck {
        name: "peer-authentication".to_owned(),
        status: DoctorCheckStatus::Ok,
        message: "local transport authenticates the operating-system peer identity".to_owned(),
    });
    checks
}

fn write_probe(directory: &Path) -> Result<(), String> {
    let path = directory.join(format!(".doctor-{}", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| format!("could not create write probe: {error}"))?;
    file.write_all(b"mintcat-doctor")
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("could not persist write probe: {error}"))?;
    fs::remove_file(&path).map_err(|error| format!("could not remove write probe: {error}"))
}

#[cfg(unix)]
fn endpoint_permission_check(endpoint: &Path) -> DoctorCheck {
    use std::os::unix::fs::PermissionsExt;

    match fs::metadata(endpoint) {
        Ok(metadata) if metadata.permissions().mode() & 0o077 == 0 => DoctorCheck {
            name: "endpoint-permissions".to_owned(),
            status: DoctorCheckStatus::Ok,
            message: "local socket is restricted to the owning user".to_owned(),
        },
        Ok(metadata) => DoctorCheck {
            name: "endpoint-permissions".to_owned(),
            status: DoctorCheckStatus::Error,
            message: format!(
                "local socket permissions are {:o}, expected no group/other access",
                metadata.permissions().mode() & 0o777
            ),
        },
        Err(error) => DoctorCheck {
            name: "endpoint-permissions".to_owned(),
            status: DoctorCheckStatus::Error,
            message: format!("could not inspect local socket: {error}"),
        },
    }
}

#[cfg(not(unix))]
fn endpoint_permission_check(_endpoint: &Path) -> DoctorCheck {
    DoctorCheck {
        name: "endpoint-permissions".to_owned(),
        status: DoctorCheckStatus::Ok,
        message: "named pipe rejects remote clients and uses the owner security descriptor"
            .to_owned(),
    }
}

fn internal_error(request_id: &str, message: String) -> AppError {
    AppError {
        code: "INTERNAL".to_owned(),
        message_key: "system.internal".to_owned(),
        details: json!({"message": message}),
        request_id: request_id.to_owned(),
        job_id: None,
        retryable: false,
        recovery_actions: Vec::<RecoveryAction>::new(),
    }
}

fn rpc_id_string(id: &JsonRpcId) -> String {
    match id {
        JsonRpcId::String(value) => value.clone(),
        JsonRpcId::Integer(value) => value.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path};

    use mintcat_library_service::{
        CredentialVault, LegacyCredential, LibraryAuthorization, StartDownloadOperation,
        StartOperationItem, CONTENT_WRITE_PERMISSION,
    };
    use mintcat_sdk::{DownloadMode, JobState};
    use tempfile::tempdir;

    use super::*;

    #[tokio::test]
    async fn job_reads_bound_inline_conflict_reports_without_changing_stored_results() {
        use mintcat_runtime_ipc::MAX_FRAME_BYTES;
        use mintcat_runtime_jobs::EventUpdate;
        use mintcat_sdk::{validate_command_result, JsonRpcResponse};

        let sandbox = tempdir().unwrap();
        let paths = RuntimePaths::new(sandbox.path().join("data")).unwrap();
        let daemon = BoundDaemon::bind(&paths, RuntimeEnvironment::Test).unwrap();
        let jobs = daemon.job_store();
        for (command, final_state) in [
            ("install.plan", JobState::AwaitingApproval),
            ("mods.pack", JobState::Succeeded),
        ] {
            for (count, projected) in [(3, false), (10_000, true)] {
                let mut stored = json!({
                    "summary": {
                        "orderedInputIds": ["profile-mod:first", "profile-mod:second"],
                        "warnings": ["fixture order warning"]
                    }
                });
                if command == "install.plan" {
                    stored["planId"] = json!("plan:fixture");
                    stored["planHash"] = json!(format!("sha256:{}", "a".repeat(64)));
                    stored["actionId"] = json!("action:fixture");
                    stored["requiredApprovals"] = json!(["native-code-execution"]);
                    stored["preservedUe4ssModEntryPoints"] = json!(["Mods/Fixture/Scripts/main.lua"]);
                } else {
                    stored["outputs"] = json!([{ "targetRelativePath": "Content/Paks/Fixture.pak" }]);
                    stored["companionManifests"] = json!([]);
                }
                let mut expected = stored.clone();
                stored["summary"]["winners"] = Value::Array(
                    (0..count)
                        .map(|index| {
                            json!({
                                "relativePath": format!("FSD/Content/Environment/Meshes/Shared/SM_Fixture_{index:05}.uasset"),
                                "winnerInputId": "profile-mod:first",
                                "winnerDisplayName": "Environment Remaster",
                                "shadowedInputIds": ["profile-mod:second"],
                                "shadowedDisplayNames": ["High Resolution Assets"],
                                "rule": "first-input-wins"
                            })
                        })
                        .collect(),
                );
                if projected {
                    assert!(serde_json::to_vec(&stored).unwrap().len() > 2 * MAX_FRAME_BYTES);
                    expected["summary"]["conflictCount"] = json!(count);
                } else {
                    expected = stored.clone();
                }

                let job = jobs
                    .register_job(RegisterJob {
                        command: command.to_owned(),
                        owner_scope: LOCAL_OWNER_SCOPE.to_owned(),
                        idempotency_key: format!("conflict-fixture:{command}:{count}"),
                        request_hash: request_hash(&json!({})).unwrap(),
                        target: json!({}),
                        confirmation_policy: ConfirmationPolicy::Required,
                    })
                    .unwrap();
                let job_id = job.job.job_id;
                jobs.append_event(&job_id, EventUpdate::state("prepare", JobState::Preparing))
                    .unwrap();
                jobs.append_event(&job_id, EventUpdate::state("build", JobState::Running))
                    .unwrap();
                let mut event = EventUpdate::state("verified", final_state.clone());
                event.result = Some(stored.clone());
                jobs.append_event(&job_id, event).unwrap();

                for method in ["jobs.get", "jobs.watch"] {
                    let params = if method == "jobs.get" {
                        json!({"jobId": job_id})
                    } else {
                        json!({"jobId": job_id, "afterSeq": 0})
                    };
                    let request = mintcat_sdk::decode_request_value(json!({
                        "jsonrpc": "2.0", "id": method, "method": method, "contractVersion": 1,
                        "sessionGeneration": daemon.state.generation_id, "deadlineMs": 5_000,
                        "params": params
                    }))
                    .unwrap();
                    let wire = handle_core_request(&daemon.state, request).unwrap();
                    let snapshot = if method == "jobs.get" { &wire } else { &wire["snapshot"] };
                    assert_eq!(snapshot["result"], expected, "{method}: {command}");
                    assert_eq!(snapshot["state"], json!(final_state));
                    validate_command_result(method, 1, &wire).unwrap();
                    let response = JsonRpcResponse {
                        jsonrpc: "2.0".to_owned(),
                        id: JsonRpcId::String(method.to_owned()),
                        result: Some(wire),
                        error: None,
                    };
                    assert!(serde_json::to_vec(&response).unwrap().len() <= MAX_FRAME_BYTES);
                }
                let persisted = jobs.get_job(LOCAL_OWNER_SCOPE, &job_id).unwrap();
                assert_eq!(persisted.result, Some(stored));
            }
        }
    }

    #[tokio::test]
    async fn desktop_session_survives_idle_gaps_and_renews_after_daemon_handoff() {
        use mintcat_runtime_ipc::DesktopSession;
        use tokio::{sync::oneshot, time::timeout};

        let sandbox = tempdir().unwrap();
        let paths = RuntimePaths::new(sandbox.path().join("data")).unwrap();
        let environment = RuntimeEnvironment::Test;
        let session = DesktopSession::default();
        // Both generations run in-process. An unexpected launch must fail the test.
        let bin = sandbox.path().join("no-external-daemon");
        let first = BoundDaemon::bind(&paths, environment).unwrap();
        let retiring = Arc::clone(&first.state);
        let (stop, stopped) = oneshot::channel();
        let serving = tokio::spawn(first.run(async { let _ = stopped.await; }));
        let client = session.connect_or_start(&paths, &bin, environment).await.unwrap();
        assert_eq!(client.generation_id, retiring.generation_id);
        drop(client);
        stop.send(()).unwrap();
        serving.await.unwrap().unwrap();

        // IPC is gone, but teardown still owns the Library writer.
        let grace = Duration::from_millis(200);
        let (client, (generation, mut serving)) = tokio::join!(
            session.connect_or_start(&paths, &bin, environment),
            async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                drop(retiring);
                let next = BoundDaemon::bind(&paths, environment).unwrap();
                let generation = next.ready().generation_id;
                let serving = tokio::spawn(next.run_with_idle_grace(std::future::pending(), Some(grace)));
                (generation, serving)
            }
        );
        let client = client.unwrap();
        assert_eq!(client.generation_id, generation);
        drop(client);
        assert!(timeout(grace * 2, &mut serving).await.is_err());
        let client = session.connect_or_start(&paths, &bin, environment).await.unwrap();
        assert_eq!(client.generation_id, generation);
        drop(client);
        drop(session);
        timeout(Duration::from_secs(5), serving).await.unwrap().unwrap().unwrap();
    }

    #[test]
    fn idle_exit_waits_for_durable_work_and_approved_actions() {
        use mintcat_runtime_jobs::{ActionSpec, EventUpdate};

        let sandbox = tempdir().unwrap();
        let layout = RuntimePaths::new(sandbox.path().join("data"))
            .unwrap()
            .initialize(RuntimeEnvironment::Test)
            .unwrap();
        let database = KernelDatabase::open(&layout).unwrap();
        let jobs = JobStore::open(database.clone(), "idle-test", 32).unwrap();
        let can_exit = || durable_jobs_allow_idle_exit(&database).unwrap();
        assert!(can_exit());
        let response = json!({"approved": true});
        let hash = request_hash(&response).unwrap();
        let job_id = jobs.register_job(RegisterJob {
            command: "fixture.run".to_owned(),
            owner_scope: LOCAL_OWNER_SCOPE.to_owned(),
            idempotency_key: "operation".to_owned(),
            request_hash: hash.clone(),
            target: json!({}),
            confirmation_policy: ConfirmationPolicy::Required,
        }).unwrap().job.job_id;
        assert!(!can_exit()); // Queued
        jobs.append_event(&job_id, EventUpdate::state("prepare", JobState::Preparing)).unwrap();
        assert!(!can_exit());
        let action = jobs.create_action(&job_id, ActionSpec {
            kind: "confirm-plan".to_owned(),
            operation_id: "operation".to_owned(),
            target: json!({}),
            target_revision: 0,
            plan_hash: format!("sha256:{}", "1".repeat(64)),
            module_lock_digest: format!("sha256:{}", "2".repeat(64)),
            expires_at_ms: now_ms().unwrap() + 60_000,
            response_schema: json!({
                "type": "object",
                "required": ["approved"],
                "properties": {"approved": {"type": "boolean", "const": true}}
            }),
        }).unwrap();
        assert!(can_exit()); // Waiting for user input
        jobs.approve_action(LOCAL_OWNER_SCOPE, &action.action_id, action.revision, &response, "approve", &hash).unwrap();
        assert!(!can_exit()); // AwaitingApproval with work admitted
        jobs.append_event(&job_id, EventUpdate::state("run", JobState::Running)).unwrap();
        assert!(!can_exit());
        jobs.append_event(&job_id, EventUpdate::state("cancel", JobState::Cancelling)).unwrap();
        assert!(!can_exit());
        jobs.begin_commit(&job_id).unwrap();
        assert!(!can_exit());
        jobs.mark_commit_unknown(&job_id).unwrap();
        assert!(can_exit()); // Persisted recovery decision required
        jobs.finish_recovered_commit(&job_id, json!({})).unwrap();
        assert!(can_exit()); // Terminal
    }

    struct EmptyVault;

    impl CredentialVault for EmptyVault {
        fn store(&self, _credential: LegacyCredential<'_>) -> Result<String, String> {
            Err("fixture unexpectedly contained a credential".to_owned())
        }

        fn delete(&self, _credential_ref: &str) -> Result<(), String> {
            Ok(())
        }
    }

    fn legacy_fixture() -> &'static Path {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../fixtures/baseline/legacy/mintcat-v0.6.sqlite")
            .leak()
    }

    #[tokio::test]
    async fn readonly_rescue_is_not_reported_as_a_ready_healthy_baseline() {
        let sandbox = tempdir().unwrap();
        let paths = RuntimePaths::new(sandbox.path().join("data")).unwrap();
        let daemon = BoundDaemon::bind(&paths, RuntimeEnvironment::Test).unwrap();
        *daemon.state.bootstrap_error.lock() = Some("signed owner failed to start".into());
        composition::resume_after_backup_recovery(&daemon.state).await.unwrap();
        for (method, field) in [("system.status", "ready"), ("system.doctor", "healthy")] {
            let request = mintcat_sdk::decode_request_value(json!({
                "jsonrpc": "2.0", "id": method, "method": method, "contractVersion": 1,
                "sessionGeneration": daemon.state.generation_id, "deadlineMs": 5_000,
                "params": {}
            })).unwrap();
            let result = handle_core_request(&daemon.state, request).unwrap();
            assert_eq!(result[field], false);
            if method == "system.doctor" {
                assert!(result["checks"].as_array().unwrap().iter().any(|check|
                    check["name"] == "signed-baseline" && check["status"] == "error"));
            }
        }
    }

    #[tokio::test]
    async fn library_outbox_replay_registers_one_kernel_job_and_propagates_cancel() {
        let sandbox = tempdir().unwrap();
        let paths = RuntimePaths::new(sandbox.path().join("data")).unwrap();
        let daemon = BoundDaemon::bind(&paths, RuntimeEnvironment::Test).unwrap();
        let legacy = sandbox.path().join("legacy.sqlite");
        fs::copy(legacy_fixture(), &legacy).unwrap();
        daemon
            .library_store()
            .import_legacy(&legacy, &EmptyVault)
            .unwrap();
        let snapshot = daemon.library_store().snapshot().unwrap();
        let profile = snapshot
            .profiles
            .iter()
            .find(|record| record.profile_id == "profile:legacy:1")
            .unwrap();
        let profile_mod = snapshot
            .profile_mods
            .iter()
            .find(|record| record.profile_id == profile.profile_id && record.enabled)
            .unwrap();
        let library_mod = snapshot
            .mods
            .iter()
            .find(|record| record.mod_id == profile_mod.mod_id)
            .unwrap();
        let version = snapshot
            .versions
            .iter()
            .find(|record| {
                record.mod_id == library_mod.mod_id
                    && Some(record.version_id.as_str()) == profile_mod.used_version.as_deref()
            })
            .unwrap();
        let authorization = LibraryAuthorization::new(
            profile.owner_scope.clone(),
            [CONTENT_WRITE_PERMISSION.to_owned()],
        );
        let started = daemon
            .library_store()
            .start_download_operation(
                &authorization,
                &StartDownloadOperation {
                    idempotency_scope: "library.download".to_owned(),
                    idempotency_key: "daemon-outbox".to_owned(),
                    profile_id: profile.profile_id.clone(),
                    expected_content_revision: profile.content_revision,
                    target_incarnation_id: profile.incarnation_id.clone(),
                    owner_generation: daemon.ready().generation_id,
                    module_lock_digest: format!("sha256:{}", "a".repeat(64)),
                    mode: DownloadMode::PrepareAndApply,
                    items: vec![StartOperationItem {
                        item_id: "primary".to_owned(),
                        profile_mod_id: profile_mod.profile_mod_id.clone(),
                        profile_mod_incarnation_id: profile_mod.incarnation_id.clone(),
                        mod_id: library_mod.mod_id.clone(),
                        source_id: library_mod.source_id.clone(),
                        source_mod_id: library_mod.remote_mod_id.clone(),
                        remote_game_key: library_mod.remote_game_key.clone(),
                        source_file_id: version.remote_file_id.clone(),
                        resolved_version: version.version_id.clone(),
                        expected_digest: None,
                        validator: None,
                        selection: None,
                    }],
                },
            )
            .unwrap();

        assert_eq!(daemon.replay_library_outbox().unwrap(), 1);
        assert_eq!(daemon.replay_library_outbox().unwrap(), 0);
        let job = daemon
            .job_store()
            .find_operation(
                profile.owner_scope.as_str(),
                "library.download.apply",
                &started.operation.operation_id,
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            daemon
                .job_store()
                .get_job(&profile.owner_scope, &job.job_id)
                .unwrap()
                .state,
            JobState::Queued
        );

        daemon
            .library_store()
            .cancel_download_operation(&authorization, &started.operation.operation_id)
            .unwrap();
        assert_eq!(daemon.replay_library_outbox().unwrap(), 1);
        assert_eq!(daemon.replay_library_outbox().unwrap(), 0);
        assert_eq!(
            daemon
                .job_store()
                .get_job(&profile.owner_scope, &job.job_id)
                .unwrap()
                .state,
            JobState::Cancelling
        );
    }
    #[tokio::test]
    async fn portable_restore_rejects_forged_outbox_without_creating_live_kernel_jobs() {
        use mintcat_feature_backup::{BackupArchive, BackupRuntimeState, BackupService, ModuleVersion, PortableSnapshot};
        use mintcat_library_service::OutboxRecord;
        use sha2::{Digest, Sha256};
        let sandbox=tempdir().unwrap();
        let source_layout=RuntimePaths::new(sandbox.path().join("source")).unwrap().initialize(RuntimeEnvironment::Test).unwrap();
        let source=LibraryStore::open(&source_layout).unwrap();
        source.import_legacy(&legacy_fixture(),&EmptyVault).unwrap();
        let runtime=||Ok(BackupRuntimeState {
            blockers:Default::default(),
            modules:std::collections::BTreeMap::from([("mintcat.library".into(),ModuleVersion {version:"0.1.0".into(),schema_version:mintcat_feature_backup::LIBRARY_SCHEMA_VERSION})]),
        });
        let bytes=BackupService::new(source_layout,source).unwrap().export_bytes(runtime).unwrap();
        let mut archive:BackupArchive=serde_json::from_slice(&bytes).unwrap();
        let mut portable:PortableSnapshot=serde_json::from_str(&archive.content).unwrap();
        let operation_id="forged-portable-task";
        portable.library.outbox.push(OutboxRecord {
            event_seq:1,event_id:"forged-portable-event".into(),operation_id:None,
            event_type:"download.requested".into(),destination:"kernel-job".into(),
            payload_json:json!({"operationId":operation_id,"ownerScope":LOCAL_OWNER_SCOPE,"inputsHash":format!("sha256:{}","1".repeat(64))}).to_string(),
            delivery_state:"pending".into(),delivery_ref:None,created_at_ms:0,delivered_at_ms:None,
        });
        archive.content=serde_json::to_string(&portable).unwrap();
        archive.manifest.content_digest=format!("sha256:{:x}",Sha256::digest(archive.content.as_bytes()));
        archive.manifest.content_size=archive.content.len() as u64;
        let target_paths=RuntimePaths::new(sandbox.path().join("target")).unwrap();
        let daemon=BoundDaemon::bind(&target_paths,RuntimeEnvironment::Test).unwrap();
        let layout=target_paths.initialize(RuntimeEnvironment::Test).unwrap();
        let target=BackupService::new(layout,daemon.library_store().clone()).unwrap();
        assert!(target.restore_bytes(&serde_json::to_vec(&archive).unwrap(),runtime).is_err());
        assert_eq!(daemon.library_store().snapshot().unwrap(),mintcat_library_service::LibrarySnapshot::default());
        assert_eq!(daemon.replay_library_outbox().unwrap(),0);
        assert!(daemon.job_store().find_operation(LOCAL_OWNER_SCOPE,"library.download.apply",operation_id).unwrap().is_none());
        target.restore_bytes(&bytes,runtime).unwrap();
        assert_eq!(daemon.library_store().snapshot().unwrap().profiles,portable.library.profiles);
        assert_eq!(daemon.replay_library_outbox().unwrap(),0);
        assert!(daemon.job_store().find_operation(LOCAL_OWNER_SCOPE,"library.download.apply",operation_id).unwrap().is_none());
    }
}
