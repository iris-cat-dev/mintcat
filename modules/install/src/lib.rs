mod coordinator;
mod deployment;
mod file_events;
mod model;
mod profile;
mod service;
mod store;
mod validation;
mod worker_adapter;

use std::{collections::BTreeMap, path::Path, sync::{Arc, RwLock}};

use mintcat_game_api::{LegacyInstallReport, ValidatedGameInstallation};
use mintcat_runtime_kernel::KernelDatabaseError;
use thiserror::Error;

pub use model::*;
pub use coordinator::{install_app_error, GameCatalog, InstallCoordinator};
pub use service::InstallService;
pub use worker_adapter::WorkerGameAdapter;

pub trait GameInstallAdapter: Send + Sync {
    fn game_id(&self) -> &str;

    fn validate_installation(
        &self,
        root: &Path,
        variant_id: &str,
    ) -> Result<ValidatedGameInstallation, InstallError>;

    fn ensure_stopped(&self, root: &Path) -> Result<(), String>;

    fn detect_legacy_install(
        &self,
        root: &Path,
        variant_id: &str,
    ) -> Result<LegacyInstallReport, String>;

    fn build(&self, request: AdapterBuildRequest<'_>) -> Result<AdapterBuildProduct, AdapterBuildError>;
}

#[derive(Debug, Error)]
pub enum AdapterBuildError {
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Artifact(#[from] mintcat_runtime_artifacts::ArtifactError),
    #[error("reading deployment target {path}: {source}")]
    Target { path: std::path::PathBuf, source: std::io::Error },
    #[error("worker build failed: {0}")]
    Worker(serde_json::Value),
    #[error("worker {module_id} method {method} needs a {actual_bytes}-byte frame; maximum is {limit_bytes} bytes")]
    WorkerFrameTooLarge {
        module_id: String,
        method: String,
        actual_bytes: u64,
        limit_bytes: u64,
    },
}

impl From<String> for AdapterBuildError {
    fn from(message: String) -> Self { Self::Message(message) }
}

impl From<mintcat_runtime_supervisor::SupervisorError> for AdapterBuildError {
    fn from(error: mintcat_runtime_supervisor::SupervisorError) -> Self {
        use mintcat_runtime_supervisor::SupervisorError;
        match error {
            SupervisorError::WorkerFrameTooLarge { module_id, method, actual_bytes, limit_bytes } =>
                Self::WorkerFrameTooLarge { module_id, method, actual_bytes, limit_bytes },
            SupervisorError::CacheDirectoryChanged => Self::Worker(
                serde_json::json!({"stage":"pack","reason":"cache_directory_changed"})
            ),
            SupervisorError::Artifact(error) => Self::Artifact(error),
            SupervisorError::Io(source) => Self::Worker(
                mintcat_runtime_kernel::filesystem_details("pack", None, &source)
            ),
            SupervisorError::WorkerApplication { code, details, .. }
                if matches!(code.as_str(), "INSUFFICIENT_SPACE" | "PERMISSION_DENIED" | "IO_ERROR") => {
                // A plugin may attach local paths or credentials. Only persist the
                // bounded storage fields in the host's job snapshot.
                let reason = match (code.as_str(), details["reason"].as_str()) {
                    ("INSUFFICIENT_SPACE", Some("quota_exceeded")) => "quota_exceeded",
                    ("INSUFFICIENT_SPACE", _) => "insufficient_space",
                    ("PERMISSION_DENIED", _) => "permission_denied",
                    (_, Some(reason @ ("file_busy" | "path_not_found" | "read_only"))) => reason,
                    _ => "io_error",
                };
                let mut safe = serde_json::json!({"stage":"pack", "reason":reason});
                for key in ["requiredBytes", "availableBytes", "osError"] {
                    if let Some(count) = details[key].as_u64() { safe[key] = count.into(); }
                }
                if let Some(volume) = details["volume"].as_str() {
                    let drive = matches!(volume.as_bytes(), [b'A'..=b'Z', b':']);
                    let device = volume.strip_prefix("dev:").is_some_and(|id| id.parse::<u64>().is_ok());
                    if drive || device || volume == "/" { safe["volume"] = volume.into(); }
                }
                Self::Worker(safe)
            }
            other => Self::Message(other.to_string()),
        }
    }
}

type AdapterBindings = BTreeMap<String, BTreeMap<String, Arc<dyn GameInstallAdapter>>>;

#[derive(Clone, Default)]
pub struct GameAdapterRegistry {
    adapters: Arc<RwLock<AdapterBindings>>,
}

impl GameAdapterRegistry {
    pub fn new(
        adapters: impl IntoIterator<Item = (ModuleClosure, Arc<dyn GameInstallAdapter>)>,
    ) -> Result<Self, InstallError> {
        let registry = Self::default();
        for (closure, adapter) in adapters {
            registry.register(&closure, adapter)?;
        }
        Ok(registry)
    }

    pub fn register(
        &self,
        closure: &ModuleClosure,
        adapter: Arc<dyn GameInstallAdapter>,
    ) -> Result<(), InstallError> {
        closure.verify()?;
        let game_id = adapter.game_id().trim();
        if game_id.is_empty() {
            return Err(InstallError::InvalidRequest("game id is required".to_owned()));
        }
        let mut adapters = self.adapters.write().map_err(|_| {
            InstallError::InvalidRequest("game adapter registry is poisoned".to_owned())
        })?;
        let versions = adapters.entry(game_id.to_owned()).or_default();
        if versions.contains_key(&closure.digest) {
            return Err(InstallError::InvalidRequest(
                "game adapter closure is already registered".to_owned(),
            ));
        }
        versions.insert(closure.digest.clone(), adapter);
        Ok(())
    }

    pub fn get(
        &self,
        game_id: &str,
        closure_digest: &str,
    ) -> Result<Arc<dyn GameInstallAdapter>, InstallError> {
        self.adapters.read().map_err(|_| {
            InstallError::InvalidRequest("game adapter registry is poisoned".to_owned())
        })?
            .get(game_id).and_then(|versions| versions.get(closure_digest))
            .cloned()
            .ok_or_else(|| InstallError::AdapterUnavailable(
                format!("{game_id} in closure {closure_digest}"),
            ))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedModContext {
    pub profile_mod_id: String,
    pub mod_id: String,
    pub display_name: String,
}

fn format_adapter_error(
    game_id: &str,
    failed_mod: Option<&FailedModContext>,
    message: &str,
) -> String {
    match failed_mod {
        Some(failed) => format!(
            "mod \"{}\" ({}) failed in game adapter {game_id}: {message}",
            failed.display_name, failed.profile_mod_id
        ),
        None => format!("game adapter {game_id} failed: {message}"),
    }
}

#[derive(Debug, Error)]
pub enum InstallError {
    #[error(transparent)]
    Library(#[from] mintcat_library_service::LibraryError),
    #[error(transparent)]
    Kernel(#[from] KernelDatabaseError),
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    #[error(transparent)]
    Artifact(#[from] mintcat_runtime_artifacts::ArtifactError),
    #[error(transparent)]
    FileTransaction(#[from] mintcat_runtime_file_transactions::FileTransactionError),
    #[error(transparent)]
    Build(#[from] AdapterBuildError),
    #[error(transparent)]
    GameContract(#[from] mintcat_game_api::GameContractError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Job(#[from] mintcat_runtime_jobs::JobError),
    #[error("invalid install request: {0}")]
    InvalidRequest(String),
    #[error("invalid game installation directory: {reason}")]
    InvalidGameDirectory { game_id: String, reason: String },
    #[error("mod \"{}\" ({}) is invalid: {reason}", failed_mod.display_name, failed_mod.profile_mod_id)]
    ModInput {
        failed_mod: FailedModContext,
        reason: String,
    },
    #[error("game adapter is unavailable for {0}")]
    AdapterUnavailable(String),
    #[error("{}", format_adapter_error(game_id, failed_mod.as_ref(), message))]
    Adapter {
        game_id: String,
        message: String,
        failed_mod: Option<FailedModContext>,
    },
    #[error(
        "Profile changed: expected revisions {expected_revision}/{expected_content_revision}, actual {actual_revision}/{actual_content_revision}"
    )]
    ProfileChanged {
        expected_revision: u64,
        actual_revision: u64,
        expected_content_revision: u64,
        actual_content_revision: u64,
    },
    #[error("immutable install plan was not found: {0}")]
    PlanNotFound(String),
    #[error("immutable install plan {plan_id} is in state {state}")]
    PlanState { plan_id: String, state: String },
    #[error("immutable install plan expired: {0}")]
    PlanExpired(String),
    #[error("approval does not authorize this immutable install plan: {0}")]
    Approval(String),
}

impl InstallError {
    pub fn failed_mod(&self) -> Option<&FailedModContext> {
        match self {
            Self::ModInput { failed_mod, .. } => Some(failed_mod),
            Self::Adapter { failed_mod, .. } => failed_mod.as_ref(),
            _ => None,
        }
    }
}
#[cfg(test)]
mod tests;
