use std::{
    collections::HashMap,
    sync::{Arc, Mutex, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};

use mintcat_library_service::{
    AppliedArtifact, ApplyOperationResult, DownloadExecutionItem, DownloadOperationSnapshot,
    DownloadOperationState, FailedDownloadOperation, LibraryAuthorization, LibraryError, LibraryStore,
};
use mintcat_runtime_artifacts::{ArtifactError, ArtifactGrant, ArtifactStore};
use mintcat_runtime_broker::{BrokerError, CancellationToken, InteractionContext};
use mintcat_runtime_jobs::{ActionBinding, ActionSpec, EventUpdate, JobError, JobStore, ResumePolicy, WorkerCheckpoint};
use mintcat_runtime_kernel::{filesystem_details, volume_for_path, KernelDatabaseError};
use mintcat_runtime_transfers::{
    TransferError, TransferEvent, TransferFileKey, TransferManager, TransferRequest,
    TransferSharing, TransferSnapshot, TransferValidation,
};
use mintcat_sdk::{ActionRequired, AppError, JobState, ModRef};
use mintcat_source_api::{
    DownloadDescriptor, DownloadResolution, SourceError, SourceGameBinding, SourceProvider,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use tokio::sync::Mutex as AsyncMutex;

const DEFAULT_INTERACTION_TTL_MS: i64 = 15 * 60 * 1_000;
const DOWNLOAD_RISK_ACTION: &str = "download-risk-confirmation";

#[derive(Debug, Error)]
pub enum DownloadCoordinatorError {
    #[error(transparent)]
    Library(#[from] LibraryError),
    #[error(transparent)]
    Source(#[from] SourceError),
    #[error(transparent)]
    Transfer(#[from] TransferError),
    #[error(transparent)]
    Artifact(#[from] ArtifactError),
    #[error(transparent)]
    Job(#[from] JobError),
    #[error("download catalog lock is poisoned")]
    CatalogPoisoned,
    #[error("download source is not registered: {0}")]
    SourceNotRegistered(String),
    #[error("download game binding is not registered: {source_id}/{remote_game_key}")]
    GameBindingNotRegistered {
        source_id: String,
        remote_game_key: String,
    },
    #[error("download plan is invalid: {0}")]
    InvalidPlan(String),
    #[error("download operation previously failed: {0}")]
    OperationFailed(String),
    #[error("download failure could not be persisted: {0}")]
    FailurePersistence(String),
}

impl DownloadCoordinatorError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Library(LibraryError::StaleOperation | LibraryError::StaleTarget(_)) => "STALE_TARGET",
            Self::Library(LibraryError::StaleFence { .. }) => "STALE_FENCE",
            Self::Library(LibraryError::ArtifactNotVerified(_)) => "ARTIFACT_NOT_VERIFIED",
            Self::Library(_) => "LIBRARY_TRANSACTION_FAILED",
            Self::Source(SourceError::Unauthorized) => "SOURCE_UNAUTHORIZED",
            Self::Source(SourceError::RateLimited) => "SOURCE_RATE_LIMITED",
            Self::Source(SourceError::NotFound(_)) => "SOURCE_FILE_NOT_FOUND",
            Self::Transfer(TransferError::Cancelled | TransferError::Broker(BrokerError::Cancelled { .. }))
            | Self::Source(SourceError::Network(BrokerError::Cancelled { .. })) => "DOWNLOAD_CANCELLED",
            Self::Source(_) => "SOURCE_DOWNLOAD_FAILED",
            Self::Transfer(_) => "TRANSFER_FAILED",
            Self::Artifact(_) => "ARTIFACT_UNAVAILABLE",
            Self::Job(JobError::StalePlan | JobError::ActionExpired) => "STALE_PLAN",
            Self::Job(_) => "JOB_STATE_FAILED",
            Self::CatalogPoisoned => "DOWNLOAD_CATALOG_UNAVAILABLE",
            Self::SourceNotRegistered(_) => "SOURCE_NOT_REGISTERED",
            Self::GameBindingNotRegistered { .. } => "GAME_BINDING_NOT_REGISTERED",
            Self::InvalidPlan(_) => "INVALID_DOWNLOAD_PLAN",
            Self::OperationFailed(_) => "DOWNLOAD_OPERATION_FAILED",
            Self::FailurePersistence(_) => "DOWNLOAD_FAILURE_PERSISTENCE_FAILED",
        }
    }

    fn app_error(&self, operation_id: &str, job_id: &str) -> AppError {
        let mut details = match self {
            Self::Source(SourceError::Network(error)) | Self::Transfer(TransferError::Broker(error)) => {
                broker_details(error)
            }
            Self::Source(error) => json!({"reason": error.diagnostic_reason()}),
            Self::SourceNotRegistered(_) | Self::GameBindingNotRegistered { .. } => {
                json!({"reason": "source_configuration"})
            }
            Self::Transfer(TransferError::ChecksumMismatch { algorithm }) => {
                json!({"reason": "checksum_mismatch", "algorithm": algorithm})
            }
            Self::Transfer(TransferError::SizeMismatch { expected, actual }) => {
                json!({"reason": "size_mismatch", "expectedBytes": expected, "actualBytes": actual})
            }
            Self::Transfer(TransferError::HttpStatus(status)) => {
                json!({"reason": "http_status", "httpStatus": status})
            }
            Self::Transfer(TransferError::FormatMismatch) => json!({"reason": "format_mismatch"}),
            Self::Transfer(TransferError::InvalidResume) => json!({"reason": "invalid_resume"}),
            Self::Transfer(TransferError::AuthorizationExpired) => json!({"reason": "authorization_expired"}),
            Self::Transfer(TransferError::IdentityMismatch(_))
            | Self::Job(JobError::InvalidResponse(_)) => json!({"reason": "invalid_input"}),
            Self::Library(LibraryError::ResourceBusy { .. } | LibraryError::RevisionConflict { .. })
            | Self::Transfer(TransferError::AlreadyRunning) => json!({"reason": "resource_busy"}),
            Self::Transfer(TransferError::InsufficientSpace { path, required, available }) => {
                let mut details = json!({"stage": "download", "reason": "insufficient_space"});
                if let Some(volume) = volume_for_path(path) { details["volume"] = volume.into(); }
                if let Some(bytes) = required { details["requiredBytes"] = (*bytes).into(); }
                if let Some(bytes) = available { details["availableBytes"] = (*bytes).into(); }
                details
            }
            Self::Transfer(TransferError::Write { path, source })
            | Self::Transfer(TransferError::Artifact(ArtifactError::Write { path, source }))
            | Self::Artifact(ArtifactError::Write { path, source }) => {
                filesystem_details("download", Some(path), source)
            }
            Self::Transfer(TransferError::Io(source) | TransferError::Artifact(ArtifactError::Io(source)))
            | Self::Artifact(ArtifactError::Io(source)) => filesystem_details("download", None, source),
            Self::Transfer(TransferError::Artifact(
                ArtifactError::CacheLocationRequired | ArtifactError::InvalidCacheDirectory(_)
            ))
            | Self::Artifact(ArtifactError::CacheLocationRequired | ArtifactError::InvalidCacheDirectory(_)) => {
                json!({"stage": "download", "reason": "cache_location_required"})
            }
            Self::Library(LibraryError::Io(source)) => filesystem_details("database", None, source),
            Self::Library(LibraryError::Sqlite(error))
            | Self::Job(JobError::Sqlite(error) | JobError::Kernel(KernelDatabaseError::Sqlite(error)))
            | Self::Transfer(TransferError::Sqlite(error) | TransferError::Kernel(KernelDatabaseError::Sqlite(error))) => {
                database_details(error)
            }
            // Provider responses, URLs and filesystem paths are not safe to journal.
            _ => json!({}),
        };
        details["operation"] = "download".into();
        details["operationId"] = operation_id.into();
        let (code, message_key) = match details["reason"].as_str() {
            Some("cache_location_required") => ("CACHE_LOCATION_REQUIRED", "storage.cache_location_required"),
            Some("insufficient_space" | "quota_exceeded") => ("INSUFFICIENT_SPACE", "storage.insufficient_space"),
            Some("permission_denied") => ("PERMISSION_DENIED", "storage.permission_denied"),
            _ => (self.code(), "download.failed"),
        };
        AppError {
            code: code.to_owned(),
            message_key: message_key.to_owned(),
            details,
            request_id: operation_id.to_owned(),
            job_id: Some(job_id.to_owned()),
            retryable: self.retryable(),
            recovery_actions: Vec::new(),
        }
    }

    fn retryable(&self) -> bool {
        matches!(
            self,
            Self::Source(SourceError::RateLimited)
                | Self::Source(SourceError::Unavailable(_))
                | Self::Source(SourceError::Network(_))
                | Self::Transfer(TransferError::Broker(_))
        )
    }
}

fn database_details(error: &rusqlite::Error) -> Value {
    let reason = match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::DiskFull) => "insufficient_space",
        Some(rusqlite::ErrorCode::ReadOnly) => "read_only",
        Some(rusqlite::ErrorCode::PermissionDenied) => "permission_denied",
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => "file_busy",
        _ => "database_error",
    };
    json!({"stage": "database", "reason": reason})
}

fn broker_details(error: &BrokerError) -> Value {
    let reason = match error {
        BrokerError::Timeout { .. } => "network_timeout",
        BrokerError::Transport { .. } => "network",
        BrokerError::Http { status, .. } => return json!({"reason": "http_status", "httpStatus": status}),
        BrokerError::ResponseTooLarge { .. } | BrokerError::InputLimitExceeded(_) => "response_too_large",
        BrokerError::DisallowedOrigin(_) | BrokerError::InvalidRedirect(_) => "network_policy",
        BrokerError::InvalidRequest(_) | BrokerError::InputChanged => "invalid_input",
        BrokerError::CredentialUnavailable(_) => "credential_missing_or_invalid",
        BrokerError::CredentialStore => "credential_vault_unavailable",
        BrokerError::InteractionMismatch(_) | BrokerError::GrantUnavailable(_) => "source_interaction_required",
        BrokerError::Io(source) => return filesystem_details("download", None, source),
        BrokerError::Sqlite(error) | BrokerError::Kernel(KernelDatabaseError::Sqlite(error))
        | BrokerError::Jobs(JobError::Sqlite(error) | JobError::Kernel(KernelDatabaseError::Sqlite(error))) => {
            return database_details(error);
        }
        BrokerError::Cancelled { .. } => "cancelled",
        BrokerError::Jobs(_) | BrokerError::Kernel(_) | BrokerError::Json(_) => "source_unavailable",
    };
    json!({"reason": reason})
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum DownloadExecutionResult {
    Succeeded { result: ApplyOperationResult },
    AwaitingAction { action: ActionRequired },
    Cancelled { operation_id: String },
}

#[derive(Clone, Default)]
pub struct DownloadCatalog {
    inner: Arc<RwLock<CatalogState>>,
}

#[derive(Default)]
struct CatalogState {
    providers: HashMap<String, ProviderEntry>,
    games: HashMap<(String, String), SourceGameBinding>,
}

#[derive(Clone)]
struct ProviderEntry {
    provider: Arc<dyn SourceProvider>,
    module_lock_digest: String,
}

impl DownloadCatalog {
    pub fn provider_module_lock(&self, source_id: &str) -> Result<Option<String>, DownloadCoordinatorError> {
        let catalog = self.inner.read().map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?;
        Ok(catalog.providers.get(source_id).map(|provider| provider.module_lock_digest.clone()))
    }

    pub fn register_provider(
        &self,
        provider: Arc<dyn SourceProvider>,
        module_lock_digest: impl Into<String>,
    ) -> Result<(), DownloadCoordinatorError> {
        let source_id = provider.source_id();
        let module_lock_digest = module_lock_digest.into();
        if source_id.trim().is_empty() || !is_sha256(&module_lock_digest) {
            return Err(DownloadCoordinatorError::InvalidPlan(
                "provider identity or module lock digest is invalid".to_owned(),
            ));
        }
        let mut catalog = self
            .inner
            .write()
            .map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?;
        if catalog.providers.contains_key(source_id) {
            return Err(DownloadCoordinatorError::InvalidPlan(format!(
                "source provider {source_id} is already registered"
            )));
        }
        catalog.providers.insert(
            source_id.to_owned(),
            ProviderEntry {
                provider,
                module_lock_digest,
            },
        );
        Ok(())
    }

    pub fn register_game(
        &self,
        source_id: &str,
        binding: SourceGameBinding,
    ) -> Result<(), DownloadCoordinatorError> {
        if source_id.trim().is_empty()
            || binding.game_id.trim().is_empty()
            || binding.remote_game_key.trim().is_empty()
            || binding.provider_game_id.trim().is_empty()
        {
            return Err(DownloadCoordinatorError::InvalidPlan(
                "source game binding fields cannot be empty".to_owned(),
            ));
        }
        let mut catalog = self
            .inner
            .write()
            .map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?;
        if !catalog.providers.contains_key(source_id) {
            return Err(DownloadCoordinatorError::SourceNotRegistered(
                source_id.to_owned(),
            ));
        }
        let key = (source_id.to_owned(), binding.remote_game_key.clone());
        if catalog.games.contains_key(&key) {
            return Err(DownloadCoordinatorError::InvalidPlan(format!(
                "source game binding {source_id} is already registered"
            )));
        }
        catalog.games.insert(key, binding);
        Ok(())
    }

    /// Resolves only an exact registered signed game descriptor. An omitted
    /// remote key is accepted only when this source has one binding for the game.
    pub fn lookup(
        &self,
        source_id: &str,
        game_id: &str,
        remote_game_key: Option<&str>,
    ) -> Result<(Arc<dyn SourceProvider>, SourceGameBinding, String), DownloadCoordinatorError> {
        let catalog = self.inner.read().map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?;
        let provider = catalog.providers.get(source_id).ok_or_else(|| DownloadCoordinatorError::SourceNotRegistered(source_id.to_owned()))?;
        let mut matches = catalog.games.iter().filter(|((source, remote), binding)| {
            source == source_id && binding.game_id == game_id
                && remote_game_key.is_none_or(|key| key == remote)
        });
        let binding = matches.next().map(|(_, binding)| binding.clone()).ok_or_else(|| DownloadCoordinatorError::GameBindingNotRegistered {
            source_id: source_id.to_owned(), remote_game_key: remote_game_key.unwrap_or("").to_owned(),
        })?;
        if matches.next().is_some() {
            return Err(DownloadCoordinatorError::InvalidPlan("source game binding is ambiguous; remoteGameKey is required".into()));
        }
        Ok((provider.provider.clone(), binding, provider.module_lock_digest.clone()))
    }

    pub fn providers_for_game(
        &self,
        game_id: &str,
    ) -> Result<Vec<(Arc<dyn SourceProvider>, SourceGameBinding, String)>, DownloadCoordinatorError> {
        let catalog = self.inner.read().map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?;
        let mut results = Vec::new();
        for ((source_id, _remote), binding) in &catalog.games {
            if binding.game_id != game_id {
                continue;
            }
            if let Some(entry) = catalog.providers.get(source_id) {
                results.push((
                    entry.provider.clone(),
                    binding.clone(),
                    entry.module_lock_digest.clone(),
                ));
            }
        }
        results.sort_by(|left, right| {
            left.0
                .source_id()
                .cmp(right.0.source_id())
                .then_with(|| left.1.remote_game_key.cmp(&right.1.remote_game_key))
        });
        Ok(results)
    }

    fn resolve(
        &self,
        source_id: &str,
        remote_game_key: &str,
    ) -> Result<(ProviderEntry, SourceGameBinding), DownloadCoordinatorError> {
        let catalog = self
            .inner
            .read()
            .map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?;
        let provider =
            catalog.providers.get(source_id).cloned().ok_or_else(|| {
                DownloadCoordinatorError::SourceNotRegistered(source_id.to_owned())
            })?;
        let binding = catalog
            .games
            .get(&(source_id.to_owned(), remote_game_key.to_owned()))
            .cloned()
            .ok_or_else(|| DownloadCoordinatorError::GameBindingNotRegistered {
                source_id: source_id.to_owned(),
                remote_game_key: remote_game_key.to_owned(),
            })?;
        Ok((provider, binding))
    }
}

#[derive(Clone)]
pub struct DownloadCoordinator {
    library: LibraryStore,
    authorization: LibraryAuthorization,
    jobs: JobStore,
    transfers: TransferManager,
    artifacts: ArtifactStore,
    catalog: DownloadCatalog,
    interaction_ttl_ms: i64,
    active_consumers: Arc<Mutex<HashMap<String, Vec<ConsumerAttachment>>>>,
    transfer_runs: Arc<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
}

#[derive(Debug, Clone)]
struct ConsumerAttachment {
    transfer_id: String,
    consumer_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActiveTransferProgress {
    pub transfer: TransferSnapshot,
    pub event: Option<TransferEvent>,
}

enum DownloadProgress<'a> {
    Resolving(&'a DownloadExecutionItem, JobState),
    Transferring(&'a DownloadExecutionItem),
    Verified,
}

impl DownloadCoordinator {
    pub fn new(
        library: LibraryStore,
        authorization: LibraryAuthorization,
        jobs: JobStore,
        transfers: TransferManager,
        artifacts: ArtifactStore,
        catalog: DownloadCatalog,
    ) -> Self {
        Self {
            library,
            authorization,
            jobs,
            transfers,
            artifacts,
            catalog,
            interaction_ttl_ms: DEFAULT_INTERACTION_TTL_MS,
            active_consumers: Arc::new(Mutex::new(HashMap::new())),
            transfer_runs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn catalog(&self) -> &DownloadCatalog {
        &self.catalog
    }

    pub fn transfer_progress(
        &self,
        operation_id: &str,
        item_id: &str,
    ) -> Result<Option<ActiveTransferProgress>, DownloadCoordinatorError> {
        let consumer_id = format!("library-operation:{operation_id}:{item_id}");
        let attachment = self
            .active_consumers
            .lock()
            .map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?
            .get(operation_id)
            .and_then(|attachments| {
                attachments
                    .iter()
                    .find(|attachment| attachment.consumer_id == consumer_id)
                    .cloned()
            });
        let Some(attachment) = attachment else {
            return Ok(None);
        };
        Ok(Some(ActiveTransferProgress {
            transfer: self.transfers.get(&attachment.transfer_id)?,
            event: self.transfers.latest_event(&attachment.transfer_id)?,
        }))
    }

    /// Reconcile the crash window between committing a Library operation and
    /// detaching its transfer. Never discard another owner's or a resumable job's pin.
    pub fn release_finished_consumers(&self) -> Result<(), DownloadCoordinatorError> {
        for (transfer_id, consumer_id) in self.transfers.active_consumers()? {
            let Some((operation_id, _)) = consumer_id.strip_prefix("library-operation:")
                .and_then(|identity| identity.split_once(':')) else { continue };
            let operation = match self.library.download_operation(&self.authorization, operation_id) {
                Ok(operation) => operation,
                Err(LibraryError::NotFound(_) | LibraryError::PermissionDenied(_)) => continue,
                Err(error) => return Err(error.into()),
            };
            if operation.state.is_terminal_for_coordinator() {
                self.transfers.detach_consumer(&transfer_id, &consumer_id)?;
            }
        }
        Ok(())
    }

    pub async fn execute(
        &self,
        job_id: &str,
        operation_id: &str,
        continuation: Option<&ActionRequired>,
    ) -> Result<DownloadExecutionResult, DownloadCoordinatorError> {
        let mut active_item = None;
        let outcome = self.execute_inner(job_id, operation_id, continuation, &mut active_item).await;
        self.release_consumers(operation_id);
        match outcome {
            Ok(result) => Ok(result),
            Err(_) if self.is_cancelled(job_id, operation_id) => {
                self.finish_cancel(job_id, operation_id)?;
                Ok(DownloadExecutionResult::Cancelled {
                    operation_id: operation_id.to_owned(),
                })
            }
            Err(error) => {
                if let Err(persistence) = self.persist_failure(job_id, operation_id, &error, active_item.as_ref()) {
                    return Err(DownloadCoordinatorError::FailurePersistence(format!(
                        "{}; {}", error.code(), persistence.code()
                    )));
                }
                Err(error)
            }
        }
    }

    pub fn cancel(
        &self,
        job_id: &str,
        operation_id: &str,
    ) -> Result<DownloadExecutionResult, DownloadCoordinatorError> {
        self.library
            .cancel_download_operation(&self.authorization, operation_id)?;
        self.release_consumers(operation_id);
        self.jobs.cancel_at_safe_point(job_id)?;
        Ok(DownloadExecutionResult::Cancelled {
            operation_id: operation_id.to_owned(),
        })
    }

    async fn execute_inner(
        &self,
        job_id: &str,
        operation_id: &str,
        continuation: Option<&ActionRequired>,
        active_item: &mut Option<DownloadExecutionItem>,
    ) -> Result<DownloadExecutionResult, DownloadCoordinatorError> {
        let mut plan = self
            .library
            .download_execution_plan(&self.authorization, operation_id)?;
        match plan.operation.state {
            DownloadOperationState::Succeeded => {
                let result_value = plan.operation.result.ok_or_else(|| {
                    DownloadCoordinatorError::InvalidPlan(
                        "succeeded operation has no result".to_owned(),
                    )
                })?;
                let result = serde_json::from_value(result_value.clone())
                    .map_err(|error| DownloadCoordinatorError::InvalidPlan(error.to_string()))?;
                let job = self
                    .jobs
                    .get_job(self.authorization.owner_scope(), job_id)?;
                match job.state {
                    JobState::RecoveryRequired => {
                        self.jobs.finish_recovered_commit(job_id, result_value)?;
                    }
                    JobState::Committing => {
                        self.jobs.finish_commit(job_id, result_value)?;
                    }
                    JobState::Succeeded => {}
                    _ => {
                        return Err(DownloadCoordinatorError::InvalidPlan(format!(
                            "succeeded operation has job state {:?}",
                            job.state
                        )));
                    }
                }
                return Ok(DownloadExecutionResult::Succeeded { result });
            }
            DownloadOperationState::Cancelled => {
                self.jobs.cancel_at_safe_point(job_id)?;
                return Ok(DownloadExecutionResult::Cancelled {
                    operation_id: operation_id.to_owned(),
                });
            }
            DownloadOperationState::Failed => {
                return Err(DownloadCoordinatorError::OperationFailed(operation_id.to_owned()));
            }
            DownloadOperationState::RecoveryRequired => {
                self.library.resume_download_operation(
                    &self.authorization,
                    operation_id,
                    plan.operation.fence.expected_content_revision,
                    self.jobs.generation_id(),
                )?;
                plan = self
                    .library
                    .download_execution_plan(&self.authorization, operation_id)?;
                // A previous coordinator may have recorded a grant but crashed before
                // detaching it. These items now have Library pins and skip attach below.
                let prefix = format!("library-operation:{operation_id}:");
                for (transfer_id, consumer_id) in self.transfers.active_consumers()? {
                    let Some(item_id) = consumer_id.strip_prefix(&prefix) else { continue };
                    if plan.items.iter().any(|item| item.item_id == item_id && item.artifact.is_some()) {
                        self.transfers.detach_consumer(&transfer_id, &consumer_id)?;
                    }
                }
            }
            DownloadOperationState::Queued | DownloadOperationState::Running => {}
        }
        if continuation.is_some_and(|action| action.operation_id.as_str() != operation_id) {
            return Err(DownloadCoordinatorError::InvalidPlan(
                "interaction action belongs to another operation".to_owned(),
            ));
        }
        let mut resolving_state = if continuation.is_some() {
            // Keep an outstanding action in its current state until the provider consumes it.
            self.jobs
                .get_job(self.authorization.owner_scope(), job_id)?
                .state
        } else {
            let prepared = self.jobs.append_event(
                job_id,
                EventUpdate::state("download-preparing", JobState::Preparing),
            )?;
            // The operation ID is the checkpoint; verified items are journaled by the library.
            self.save_checkpoint(job_id, operation_id, prepared.last_seq)?;
            JobState::Preparing
        };
        self.library.mark_download_running(
            operation_id,
            plan.operation.fence.fence_epoch,
            &plan.operation.fence.owner_generation,
        )?;

        let mut continuation = continuation;
        let mut grants: Vec<(String, ArtifactGrant)> = Vec::with_capacity(plan.items.len());
        let total_units = plan.items.len() as u64;
        for next in plan.items {
            // Keep the exact item across every early return, including cache and source errors.
            let item = active_item.insert(next);
            if self.checkpoint_cancel(job_id, operation_id)? {
                return Ok(DownloadExecutionResult::Cancelled {
                    operation_id: operation_id.to_owned(),
                });
            }
            let cached_grant = match item.artifact.as_ref().map(|artifact| self.artifacts.grant_blob(artifact)) {
                Some(Ok(grant)) => Some(grant),
                Some(Err(ArtifactError::NotFound(_))) | None => None,
                Some(Err(error)) => return Err(error.into()),
            };
            if let Some(grant) = cached_grant {
                grants.push((std::mem::take(&mut item.item_id), grant));
                if continuation.is_none() {
                    self.append_progress(
                        job_id,
                        grants.len() as u64,
                        total_units,
                        DownloadProgress::Verified,
                    )?;
                    resolving_state = JobState::Running;
                }
                continue;
            }
            self.append_progress(
                job_id,
                grants.len() as u64,
                total_units,
                DownloadProgress::Resolving(item, resolving_state),
            )?;
            let (provider, game) = self
                .catalog
                .resolve(&item.source_id, &item.remote_game_key)?;
            let mod_ref = resolve_item_version(item, &provider, &game).await?;
            let action = continuation.take();
            let descriptor = if let Some(action) = action.filter(|action| action.kind != DOWNLOAD_RISK_ACTION) {
                match provider.provider.resume_download_action(action, &game, &mod_ref, &CancellationToken::default()).await {
                    Ok(descriptor) => Some(descriptor),
                    Err(SourceError::InteractionRequired { .. }) => None,
                    Err(error) => return Err(error.into()),
                }
            } else {
                None
            };
            let descriptor = match descriptor {
                Some(descriptor) => descriptor,
                None => {
                    let context = self.interaction_context(&plan.operation, &provider)?;
                    let resolution = provider.provider.begin_download(
                        job_id, &context, &game, &mod_ref, &CancellationToken::default(),
                    ).await?;
                    let approval = action.filter(|action| action.kind == DOWNLOAD_RISK_ACTION);
                    if let Some(approval) = approval {
                        self.consume_risk_approval(job_id, item, &context, approval)?;
                    }
                    match resolution {
                        DownloadResolution::Ready(descriptor) => descriptor,
                        DownloadResolution::InteractionRequired(action) => {
                            return Ok(DownloadExecutionResult::AwaitingAction { action });
                        }
                        DownloadResolution::RiskConfirmationRequired { descriptor, filename, display_version } => {
                            validate_descriptor(item, &mod_ref, &descriptor)?;
                            let target = risk_target(item, &descriptor, filename, display_version)?;
                            if approval.is_none_or(|approval| approval.target != target) {
                                let action = self.jobs.create_action(job_id, ActionSpec {
                                    kind: DOWNLOAD_RISK_ACTION.to_owned(),
                                    operation_id: context.operation_id,
                                    target,
                                    target_revision: context.target_revision,
                                    plan_hash: context.plan_hash,
                                    module_lock_digest: context.module_lock_digest,
                                    expires_at_ms: context.expires_at_ms,
                                    response_schema: json!({
                                        "type": "object",
                                        "required": ["acceptRisk"],
                                        "properties": {"acceptRisk": {"const": true}},
                                        "additionalProperties": false,
                                    }),
                                })?;
                                return Ok(DownloadExecutionResult::AwaitingAction { action });
                            }
                            descriptor
                        }
                    }
                }
            };
            let request = transfer_request(item, &mod_ref, descriptor)?;
            self.append_progress(
                job_id,
                grants.len() as u64,
                total_units,
                DownloadProgress::Transferring(item),
            )?;
            resolving_state = JobState::Running;
            let consumer_id = format!("library-operation:{operation_id}:{}", item.item_id);
            let transfer = self.transfers.attach(&consumer_id, &request)?;
            self.track_consumer(
                operation_id,
                ConsumerAttachment {
                    transfer_id: transfer.transfer_id.clone(),
                    consumer_id: consumer_id.clone(),
                },
            )?;
            self.run_transfer_shared(&transfer.transfer_id, &request)
                .await?;
            if self.checkpoint_cancel(job_id, operation_id)? {
                return Ok(DownloadExecutionResult::Cancelled {
                    operation_id: operation_id.to_owned(),
                });
            }
            let grant = self
                .transfers
                .artifact_for_consumer(&transfer.transfer_id, &consumer_id)?;
            self.library.record_download_artifact(
                &self.authorization,
                operation_id,
                plan.operation.fence.fence_epoch,
                &plan.operation.fence.owner_generation,
                &item.item_id,
                &grant,
            )?;
            grants.push((std::mem::take(&mut item.item_id), grant));
            self.append_progress(
                job_id,
                grants.len() as u64,
                total_units,
                DownloadProgress::Verified,
            )?;
            self.library.heartbeat_download_operation(
                operation_id,
                plan.operation.fence.fence_epoch,
                &plan.operation.fence.owner_generation,
            )?;
        }
        // A batch commit concerns the whole operation, not its last verified file.
        if total_units != 1 {
            *active_item = None;
        }
        if continuation.is_some() {
            return Err(DownloadCoordinatorError::InvalidPlan(
                "interaction action did not match an unresolved operation item".to_owned(),
            ));
        }
        if self.checkpoint_cancel(job_id, operation_id)? {
            return Ok(DownloadExecutionResult::Cancelled {
                operation_id: operation_id.to_owned(),
            });
        }
        self.jobs.begin_commit(job_id)?;
        let applied = grants
            .iter()
            .map(|(item_id, grant)| AppliedArtifact { item_id, grant })
            .collect::<Vec<_>>();
        let result = self.library.apply_download_operation(
            &self.authorization,
            operation_id,
            plan.operation.fence.fence_epoch,
            &plan.operation.fence.owner_generation,
            &applied,
        )?;
        self.jobs.finish_commit(
            job_id,
            serde_json::to_value(&result).map_err(LibraryError::from)?,
        )?;
        Ok(DownloadExecutionResult::Succeeded { result })
    }

    fn append_progress(
        &self,
        job_id: &str,
        completed_units: u64,
        total_units: u64,
        progress: DownloadProgress<'_>,
    ) -> Result<(), DownloadCoordinatorError> {
        let (phase, state, key, item) = match progress {
            DownloadProgress::Resolving(item, state) => {
                ("download-resolving", state, "download.resolving", Some(item))
            }
            DownloadProgress::Transferring(item) => (
                "download-transferring",
                JobState::Running,
                "download.transferring",
                Some(item),
            ),
            DownloadProgress::Verified => {
                ("download-running", JobState::Running, "download.progress", None)
            }
        };
        let mut update = EventUpdate::state(phase, state);
        update.completed_units = Some(completed_units);
        update.total_units = Some(total_units);
        update.message_key = Some(key.to_owned());
        update.details = item.map(|item| {
            json!({
                "profileModId": item.profile_mod_id,
                "displayName": item.display_name,
                "incarnationId": item.profile_mod_incarnation_id,
                "resolvedVersion": item.resolved_version,
            })
        });
        self.jobs.append_event(job_id, update)?;
        Ok(())
    }

    fn interaction_context(
        &self,
        operation: &DownloadOperationSnapshot,
        provider: &ProviderEntry,
    ) -> Result<InteractionContext, DownloadCoordinatorError> {
        Ok(InteractionContext {
            operation_id: operation.operation_id.clone(),
            target_revision: operation.fence.expected_content_revision,
            plan_hash: operation.inputs_hash.clone(),
            module_lock_digest: provider.module_lock_digest.clone(),
            expires_at_ms: now_ms()?
                .checked_add(self.interaction_ttl_ms)
                .ok_or_else(|| {
                    DownloadCoordinatorError::InvalidPlan("interaction expiry overflow".to_owned())
                })?,
        })
    }

    fn consume_risk_approval(
        &self,
        job_id: &str,
        item: &DownloadExecutionItem,
        context: &InteractionContext,
        action: &ActionRequired,
    ) -> Result<(), DownloadCoordinatorError> {
        let action_job = self.jobs.action_job(self.authorization.owner_scope(), &action.action_id)?;
        if action_job.job_id != job_id || action.target.get("itemId").and_then(Value::as_str) != Some(item.item_id.as_str()) {
            return Err(JobError::StalePlan.into());
        }
        self.jobs.consume_action(&action.action_id, &ActionBinding {
            target: action.target.clone(),
            target_revision: context.target_revision,
            plan_hash: context.plan_hash.clone(),
            module_lock_digest: context.module_lock_digest.clone(),
        })?;
        Ok(())
    }

    async fn run_transfer_shared(
        &self,
        transfer_id: &str,
        request: &TransferRequest,
    ) -> Result<(), DownloadCoordinatorError> {
        let run_lock = {
            let mut runs = self
                .transfer_runs
                .lock()
                .map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?;
            Arc::clone(
                runs.entry(transfer_id.to_owned())
                    .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
            )
        };
        let guard = run_lock.lock().await;
        if self.transfers.get(transfer_id)?.artifact.is_none() {
            self.transfers.run(transfer_id, request).await?;
        }
        drop(guard);
        if Arc::strong_count(&run_lock) == 2 {
            let mut runs = self
                .transfer_runs
                .lock()
                .map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?;
            if runs
                .get(transfer_id)
                .is_some_and(|stored| Arc::ptr_eq(stored, &run_lock))
            {
                runs.remove(transfer_id);
            }
        }
        Ok(())
    }

    fn save_checkpoint(
        &self,
        job_id: &str,
        operation_id: &str,
        expected_seq: u64,
    ) -> Result<(), DownloadCoordinatorError> {
        self.jobs.save_checkpoint(
            job_id,
            expected_seq,
            &WorkerCheckpoint {
                step: "download-operation".to_owned(),
                payload: json!({"operationId": operation_id}),
                resume_policy: ResumePolicy::ResumeFromCheckpoint,
            },
        )?;
        Ok(())
    }

    fn checkpoint_cancel(
        &self,
        job_id: &str,
        operation_id: &str,
    ) -> Result<bool, DownloadCoordinatorError> {
        if self.is_cancelled(job_id, operation_id) {
            self.finish_cancel(job_id, operation_id)?;
            return Ok(true);
        }
        Ok(false)
    }

    fn is_cancelled(&self, job_id: &str, operation_id: &str) -> bool {
        let operation_cancelled = self
            .library
            .download_operation(&self.authorization, operation_id)
            .is_ok_and(|operation| operation.state == DownloadOperationState::Cancelled);
        let job_cancelled = self
            .jobs
            .get_job(self.authorization.owner_scope(), job_id)
            .is_ok_and(|job| matches!(job.state, JobState::Cancelling | JobState::Cancelled));
        operation_cancelled || job_cancelled
    }

    fn finish_cancel(
        &self,
        job_id: &str,
        operation_id: &str,
    ) -> Result<(), DownloadCoordinatorError> {
        let operation = self
            .library
            .download_operation(&self.authorization, operation_id)?;
        if operation.state != DownloadOperationState::Cancelled {
            self.library
                .cancel_download_operation(&self.authorization, operation_id)?;
        }
        self.release_consumers(operation_id);
        self.jobs.cancel_at_safe_point(job_id)?;
        Ok(())
    }

    fn persist_failure(
        &self,
        job_id: &str,
        operation_id: &str,
        error: &DownloadCoordinatorError,
        item: Option<&DownloadExecutionItem>,
    ) -> Result<(), DownloadCoordinatorError> {
        let mut failure = error.app_error(operation_id, job_id);
        if let Some(item) = item {
            failure.details["failedMod"] = json!({
                "displayName": item.display_name.as_deref().filter(|name| !name.trim().is_empty()).unwrap_or(&item.mod_id),
                "profileModId": item.profile_mod_id,
                "modId": item.mod_id,
            });
        }
        let recorded = self.record_library_failure(operation_id, &mut failure);
        let job = self
            .jobs
            .get_job(self.authorization.owner_scope(), job_id)?;
        if matches!(job.state, JobState::Succeeded | JobState::Cancelled | JobState::Failed) {
            return recorded.map(|_| ()).map_err(Into::into);
        }
        if matches!(recorded, Ok(DownloadOperationState::Cancelled)) {
            self.jobs.cancel_at_safe_point(job_id)?;
            return Ok(());
        }
        let failed = matches!(recorded, Ok(DownloadOperationState::Failed));
        if !failed {
            // A lost reply can follow a committed Library transaction. Leave it recoverable.
            failure.retryable = false;
            if recorded.is_err() {
                failure.details["impact"] = "unknown".into();
            }
        }
        if failed && job.state == JobState::Committing {
            self.jobs.finish_uncommitted(job_id, Some(failure))?;
        } else if !failed && matches!(job.state, JobState::Committing | JobState::RecoveryRequired) {
            self.jobs.mark_commit_unknown_with_error(job_id, Some(failure))?;
        } else {
            let mut update = if failed {
                EventUpdate::state("download-failed", JobState::Failed)
            } else {
                EventUpdate::state("download-recovery-required", JobState::RecoveryRequired)
            };
            update.error = Some(failure);
            self.jobs.append_event(job_id, update)?;
        }
        recorded?;
        Ok(())
    }

    fn record_library_failure(
        &self,
        operation_id: &str,
        failure: &mut AppError,
    ) -> Result<DownloadOperationState, LibraryError> {
        let operation = self.library.download_operation(&self.authorization, operation_id)?;
        if operation.state.is_terminal_for_coordinator() {
            // Crash between the Library failure transaction and the job update.
            // Do not republish old free-form error messages.
            if operation.state == DownloadOperationState::Failed {
                if let Some(saved) = operation.result
                    .and_then(|value| serde_json::from_value::<FailedDownloadOperation>(value).ok())
                    .filter(|saved| saved.details["operation"] == "download")
                {
                    failure.code = saved.error_code;
                    failure.details = saved.details;
                }
            }
            return Ok(operation.state);
        }
        // The same transaction that applies versions sets the operation to succeeded.
        // Only a committed failure record proves this operation did not apply them.
        failure.details["impact"] = "profile_unchanged".into();
        self.library.fail_download_operation(
            &self.authorization,
            operation_id,
            operation.fence.fence_epoch,
            &operation.fence.owner_generation,
            &failure.code,
            failure.details.clone(),
        )?;
        Ok(DownloadOperationState::Failed)
    }

    fn track_consumer(
        &self,
        operation_id: &str,
        attachment: ConsumerAttachment,
    ) -> Result<(), DownloadCoordinatorError> {
        self.active_consumers
            .lock()
            .map_err(|_| DownloadCoordinatorError::CatalogPoisoned)?
            .entry(operation_id.to_owned())
            .or_default()
            .push(attachment);
        Ok(())
    }

    fn release_consumers(&self, operation_id: &str) {
        let attachments = self
            .active_consumers
            .lock()
            .ok()
            .and_then(|mut active| active.remove(operation_id))
            .unwrap_or_default();
        for attachment in attachments {
            let _ = self
                .transfers
                .detach_consumer(&attachment.transfer_id, &attachment.consumer_id);
        }
    }
}

trait CoordinatorOperationState {
    fn is_terminal_for_coordinator(&self) -> bool;
}

impl CoordinatorOperationState for DownloadOperationState {
    fn is_terminal_for_coordinator(&self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

fn item_mod_ref(item: &DownloadExecutionItem) -> ModRef {
    ModRef {
        source_id: item.source_id.clone(),
        remote_game_key: item.remote_game_key.clone(),
        remote_mod_id: item.source_mod_id.clone(),
        version_id: Some(item.resolved_version.clone()),
        remote_file_id: item.source_file_id.clone(),
    }
}

// Legacy imports keep the displayed version. It can be used only if the
// signed source maps it to exactly one file; never substitute the newest.
async fn resolve_item_version(
    item: &DownloadExecutionItem,
    provider: &ProviderEntry,
    game: &SourceGameBinding,
) -> Result<ModRef, DownloadCoordinatorError> {
    let mut reference = item_mod_ref(item);
    if reference.remote_file_id.is_some() {
        return Ok(reference);
    }
    let versions = provider.provider.list_versions(game, &reference, &CancellationToken::default()).await?;
    let exact = versions.iter().find(|version| version.version_id == item.resolved_version);
    let version = match exact {
        Some(version) => version,
        None => {
            let mut matching = versions.iter().filter(|version| {
                version.display_version == item.resolved_version
                    || (version.display_version.is_empty() && version.filename == item.resolved_version)
            });
            let Some(version) = matching.next() else {
                return Err(SourceError::NotFound(item.resolved_version.clone()).into());
            };
            if matching.next().is_some() {
                return Err(SourceError::InvalidArgument(format!(
                    "display version {:?} is ambiguous; select a specific file version", item.resolved_version,
                )).into());
            }
            version
        }
    };
    reference.version_id = Some(version.version_id.clone());
    reference.remote_file_id = Some(version.remote_file_id.clone());
    Ok(reference)
}

fn validate_descriptor(
    item: &DownloadExecutionItem,
    expected: &ModRef,
    descriptor: &DownloadDescriptor,
) -> Result<(), DownloadCoordinatorError> {
    let reference = &descriptor.mod_ref;
    if reference.source_id != expected.source_id
        || reference.remote_game_key != expected.remote_game_key
        || reference.remote_mod_id != expected.remote_mod_id
        || reference.version_id != expected.version_id
        || reference
            .remote_file_id
            .as_deref()
            .unwrap_or_default()
            .is_empty()
        || expected.remote_file_id != reference.remote_file_id
    {
        return Err(DownloadCoordinatorError::InvalidPlan(format!(
            "source descriptor changed fixed item {}",
            item.item_id
        )));
    }
    Ok(())
}

fn risk_target(
    item: &DownloadExecutionItem,
    descriptor: &DownloadDescriptor,
    filename: String,
    display_version: String,
) -> Result<Value, DownloadCoordinatorError> {
    let md5 = descriptor.expected_md5.as_deref()
        .filter(|hash| hash.len() == 32 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(|| SourceError::InvalidResponse("risk confirmation requires a file checksum".into()))?;
    // Bind consent to the file bytes and identity, not the short-lived CDN URL.
    Ok(json!({
        "itemId": item.item_id,
        "profileModId": item.profile_mod_id,
        "modRef": descriptor.mod_ref,
        "filename": filename,
        "displayVersion": display_version,
        "fileSize": descriptor.expected_size,
        "md5": md5,
    }))
}

fn transfer_request(
    item: &DownloadExecutionItem,
    expected: &ModRef,
    descriptor: DownloadDescriptor,
) -> Result<TransferRequest, DownloadCoordinatorError> {
    validate_descriptor(item, expected, &descriptor)?;
    let remote_file_id = descriptor.mod_ref.remote_file_id.clone().ok_or_else(|| {
        DownloadCoordinatorError::InvalidPlan("missing remote file id".to_owned())
    })?;
    Ok(TransferRequest {
        file_key: TransferFileKey {
            source_id: item.source_id.clone(),
            remote_game_key: item.remote_game_key.clone(),
            remote_mod_id: item.source_mod_id.clone(),
            resolved_version_id: descriptor.mod_ref.version_id.clone().ok_or_else(|| {
                DownloadCoordinatorError::InvalidPlan("missing remote version id".to_owned())
            })?,
            remote_file_id,
            byte_variant: item
                .validator
                .clone()
                .unwrap_or_else(|| "default".to_owned()),
        },
        sharing: TransferSharing::StableFileIdentity,
        descriptor,
        validation: TransferValidation {
            expected_sha256: item.expected_digest.clone(),
            required_prefix: Vec::new(),
            media_type: None,
        },
    })
}

fn is_sha256(value: &str) -> bool {
    value.len() == 71
        && value.starts_with("sha256:")
        && value[7..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn now_ms() -> Result<i64, DownloadCoordinatorError> {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| DownloadCoordinatorError::InvalidPlan(error.to_string()))?;
    i64::try_from(elapsed.as_millis())
        .map_err(|_| DownloadCoordinatorError::InvalidPlan("timestamp overflow".to_owned()))
}

#[cfg(test)]
mod tests;
