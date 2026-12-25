use std::path::PathBuf;

use super::*;
use mintcat_feature_backup::MaintenanceGate;
use mintcat_sdk::ApplicationCommand as Command;
use serde::{de::DeserializeOwned, Serialize};

type Result<T, E = Box<AppError>> = std::result::Result<T, E>;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiscoveryRoot {
    root_path: PathBuf,
    variant_id: String,
}

pub(super) fn failure(id: &str, code: &str, key: &str, details: Value) -> Box<AppError> {
    Box::new(AppError { code: code.into(), message_key: key.into(), details, request_id: id.into(), job_id: None, retryable: false, recovery_actions: Vec::new() })
}
fn value<T: Serialize>(id: &str, value: T) -> Result<Value> {
    serde_json::to_value(value).map_err(|error| Box::new(internal_error(id, error.to_string())))
}
fn params<T: DeserializeOwned>(request: &ValidatedRequest) -> Result<T> {
    serde_json::from_value(request.envelope.params.clone()).map_err(|error| failure(&rpc_id_string(&request.envelope.id), "INVALID_ARGUMENT", "command.params", json!({"message":error.to_string()})))
}
fn updates<'a>(state: &'a DaemonState, id: &str) -> Result<&'a UpdatesCoordinator> {
    state.updates.as_ref().ok_or_else(|| failure(id, "MODULE_UNAVAILABLE", "updates.unprovisioned", json!({"required":"configured signed game repository"})))
}
fn update_error(id: &str, error: mintcat_runtime_updates::UpdateError) -> Box<AppError> {
    use mintcat_runtime_updates::UpdateError;
    let storage = match &error {
        UpdateError::Transfer(TransferError::InsufficientSpace { path, required, available }) => {
            let mut details = json!({"reason":"insufficient_space","stage":"download"});
            if let Some(volume) = mintcat_runtime_kernel::volume_for_path(path) { details["volume"] = volume.into(); }
            if let Some(bytes) = required { details["requiredBytes"] = (*bytes).into(); }
            if let Some(bytes) = available { details["availableBytes"] = (*bytes).into(); }
            Some(details)
        }
        UpdateError::Artifact(ArtifactError::Write { path, source }) |
        UpdateError::Transfer(TransferError::Write { path, source }) =>
            Some(mintcat_runtime_kernel::filesystem_details("download", Some(path), source)),
        UpdateError::Artifact(ArtifactError::CacheLocationRequired | ArtifactError::InvalidCacheDirectory(_)) |
        UpdateError::Transfer(TransferError::Artifact(ArtifactError::CacheLocationRequired | ArtifactError::InvalidCacheDirectory(_))) =>
            Some(json!({"reason":"cache_location_required","stage":"download"})),
        UpdateError::Io(source) | UpdateError::Artifact(ArtifactError::Io(source)) |
        UpdateError::Transfer(TransferError::Io(source)) =>
            Some(mintcat_runtime_kernel::filesystem_details("download", None, source)),
        _ => None,
    };
    if let Some(details) = storage {
        return storage::write_failure(id, details, "UPDATE_FAILED", "updates.operation");
    }
    let code = match &error {
        UpdateError::Busy(_) | UpdateError::Maintenance(mintcat_feature_backup::BackupError::Busy(_)) => "RESOURCE_BUSY",
        UpdateError::ArtifactRevoked(_) => "ARTIFACT_REVOKED",
        UpdateError::MetadataExpired { .. } => "METADATA_EXPIRED",
        UpdateError::Blocked(_) => "RECOVERY_REQUIRED",
        _ => "UPDATE_FAILED",
    };
    failure(id, code, "updates.operation", json!({"message":error.to_string()}))
}
fn source(state: &DaemonState, id: &str) -> Result<SourceApplication> {
    state.sources.read().map_err(|error| Box::new(internal_error(id,error.to_string())))?.as_ref()
        .map(|source| source.application.clone()).ok_or_else(|| failure(id,"SOURCE_UNAVAILABLE","source.unprovisioned",json!({"required":"configured builtin sources"})))
}
fn source_error(id: &str, error: mintcat_source_service::SourceApplicationError) -> Box<AppError> {
    use mintcat_source_service::SourceApplicationError;
    match error {
        SourceApplicationError::Library(error) => Box::new(library_error(id,error)),
        SourceApplicationError::Job(error) => Box::new(job_error(id,error)),
        SourceApplicationError::Source(error) => {
            failure(id,error.app_code(),"source.operation",json!({"reason":error.diagnostic_reason()}))
        }
        error => {
            let code = match &error {
                SourceApplicationError::Invalid(_) => "INVALID_ARGUMENT",
                SourceApplicationError::Maintenance(_) => "RESOURCE_BUSY",
                _ => "SOURCE_UNAVAILABLE",
            };
            let reason = match error {
                SourceApplicationError::Invalid(_) => "source_configuration",
                SourceApplicationError::Maintenance(_) => "resource_busy",
                _ => "source_unavailable",
            };
            failure(id,code,"source.operation",json!({"reason":reason}))
        }
    }
}

fn source_credential_error(id: &str, error: super::sources::CredentialMutationError) -> Box<AppError> {
    use super::sources::CredentialMutationError;
    match error {
        CredentialMutationError::Empty => failure(id, "INVALID_ARGUMENT", "source.credential_empty", json!({"reason": "credential_empty"})),
        CredentialMutationError::InvalidFormat => failure(id, "INVALID_ARGUMENT", "source.credential_format", json!({"reason": "credential_invalid_format"})),
        CredentialMutationError::NotConfigured(source_id) => failure(id, "NOT_FOUND", "source.not_configured", json!({"sourceId": source_id})),
        CredentialMutationError::VaultUnavailable => failure(id, "SOURCE_UNAVAILABLE", "source.credential_vault", json!({"reason": "credential_vault_unavailable"})),
        CredentialMutationError::Unavailable => failure(id, "SOURCE_UNAVAILABLE", "source.credential_operation", json!({"reason": "source_unavailable"})),
    }
}

pub(super) async fn handle_request(state: Arc<DaemonState>, request: ValidatedRequest, principal: Principal) -> Result<Value> {
    let _source_generation = if matches!(
        request.descriptor.method,
        "sources.list"
            | "sources.credentials.set"
            | "sources.credentials.clear"
            | "mods.add"
            | "mods.importLocal"
            | "mods.setVersion"
            | "mods.updateBatch"
            | "system.setCacheDirectory"
            | "system.storagePreview"
            | "system.storageCleanup"
            | "system.migrateCache"
    ) {
        Some(state.composition_lock.lock().await)
    } else { None };
    dispatch(state.clone(), request, principal).await
}
async fn dispatch(state: Arc<DaemonState>, request: ValidatedRequest, principal: Principal) -> Result<Value> {
    let id = rpc_id_string(&request.envelope.id);
    let method = request.descriptor.method;
    if principal == Principal::Agent && !request.descriptor.agent_exposed {
        return Err(failure(&id,"PERMISSION_DENIED","agent.command_not_exposed",json!({"method":method})));
    }
    let rescue = state.bootstrap_error.lock().clone();
    if let Some(reason) = rescue {
        let readable = request.descriptor.classification == "read";
        if !readable && !matches!(method,"backup.recover"|"updates.rollback") {
            return Err(failure(&id,"RECOVERY_REQUIRED","runtime.readonly_rescue",json!({"reason":reason,"method":method})));
        }
    }
    if method.starts_with("drg.") {
        return super::authoring::handle(&state, request, principal).await;
    }
    if let Some(result) = agent_proxy::handle(&state, &request).await {
        return result;
    }
    if method.starts_with("backup.") || matches!(method,"library.import-legacy"|"library.config-import") {
        return backup::handle(state.clone(),method,request.envelope.params.clone(),request.envelope.idempotency_key.as_deref(),&id).await;
    }
    if method.starts_with("updates.") {
        return update_command(state, &request).await;
    }
    match &request.command {
        Command::SupporterStatus(_) | Command::SupporterSignIn(_) | Command::SupporterSignOut(_) =>
            super::supporter::handle(&state, &request.command, &id).await,
        Command::SystemStoragePreview(_) | Command::SystemStorageCleanup(_) | Command::SystemMigrateCache(_) => {
            let id2 = id.clone();
            tokio::task::spawn_blocking(move || storage::run(&state, &id2, &request.command))
                .await.map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::SystemSetCacheDirectory(input) => {
            let directory = input.directory.clone().map(PathBuf::from);
            let id2 = id.clone();
            tokio::task::spawn_blocking(move || {
                let _admission = MaintenanceGate::enter_mutation(&state.layout)
                    .map_err(|error| failure(&id2, "RESOURCE_BUSY", "runtime.maintenance", json!({"message":error.to_string()})))?;
                let cache_dir = state.artifacts.set_blob_directory(directory.as_deref())
                    .map_err(|error| {
                        let details = match error {
                            ArtifactError::Io(source) => mintcat_runtime_kernel::filesystem_details("cache", None, &source),
                            ArtifactError::CacheLocationRequired => json!({"reason":"cache_location_required"}),
                            _ => json!({"reason":"invalid_path"}),
                        };
                        storage::write_failure(&id2, details, "INVALID_ARGUMENT", "settings.cache_directory")
                    })?;
                value(&id2, json!({"cacheDir":cache_dir,"cacheIsDefault":directory.is_none()}))
            }).await.map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::ModulesList(_) => {
            let id2 = id.clone();
            // Signed inventory hashes package bytes. Keep it off IPC workers so
            // concurrent authenticated handshakes retain their bounded deadline.
            tokio::task::spawn_blocking(move || {
                if state.updates.is_none() { return Ok(json!({"generationId":state.generation_id,"modules":[]})); }
                value(&id2, updates(&state, &id2)?.module_inventory().map_err(|error| update_error(&id2, error))?)
            }).await.map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::ModulesInspect(input) => {
            let coordinator=updates(&state,&id)?;
            let environment=coordinator.environment().map_err(|error|update_error(&id,error))?;
            let record=environment.scopes.values().flat_map(|scope|scope.targets.signed.packages.values())
                .find(|record|record.manifest.id==input.module_id)
                .ok_or_else(||failure(&id,"NOT_FOUND","modules.not_found",json!({"moduleId":input.module_id})))?;
            value(&id,mintcat_sdk::ModuleInspectResult {manifest:record.manifest.clone(),status:"active".into(),reason:None})
        }
        Command::SourcesList(_) => super::sources::list(&state).map_err(|message|failure(&id,"SOURCE_UNAVAILABLE","source.configuration",json!({"message":message}))),
        Command::SourcesCredentialsSet(input) => {
            let source_id = input.source_id.clone();
            let secret = super::sources::parse_secret_input(&input.secret).map_err(|error| source_credential_error(&id, error))?;
            let id2 = id.clone();
            tokio::task::spawn_blocking(move || {
                let _admission = MaintenanceGate::enter_mutation(&state.layout).map_err(|error| failure(&id2, "RESOURCE_BUSY", "runtime.maintenance", json!({"message":error.to_string()})))?;
                let result = super::sources::set_credential(&state, &source_id, secret).map_err(|error| source_credential_error(&id2, error))?;
                value(&id2, result)
            }).await.map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::SourcesCredentialsClear(input) => {
            let source_id = input.source_id.clone();
            let id2 = id.clone();
            tokio::task::spawn_blocking(move || {
                let _admission = MaintenanceGate::enter_mutation(&state.layout).map_err(|error| failure(&id2, "RESOURCE_BUSY", "runtime.maintenance", json!({"message":error.to_string()})))?;
                let result = super::sources::clear_credential(&state, &source_id).map_err(|error| source_credential_error(&id2, error))?;
                value(&id2, result)
            }).await.map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::GamesRegister(input) => {
            let input=input.clone(); let id2=id.clone(); let key=request.envelope.idempotency_key.clone().expect("validated mutation key");
            let adapter=state.install.catalog().current(&input.game_id).map_err(|error|Box::new(mintcat_install::install_app_error(&id,&error)))?;
            tokio::task::spawn_blocking(move || {
                let _admission=MaintenanceGate::enter_mutation(&state.layout).map_err(|error|failure(&id2,"RESOURCE_BUSY","runtime.maintenance",json!({"message":error.to_string()})))?;
                let installation = adapter.validate_selected_installation(Path::new(&input.root_path), &input.variant_id).map_err(|error| {
                    match error {
                        mintcat_install::InstallError::InvalidGameDirectory { reason, .. } =>
                            failure(&id2, "INVALID_ARGUMENT", "game.installation.invalid_directory", json!({"reason":reason})),
                        _ => failure(&id2, "INVALID_ARGUMENT", "game.installation", json!({"message":error.to_string()})),
                    }
                })?;
                library_value(&id2,state.library.register_game(&state.library_authorization,&key,&mintcat_library_service::GameEnrollmentRequest {signed_descriptor:adapter.descriptor().clone(),installation:Some(installation)}))
            }).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))?
        }
        Command::GamesDiscover(input) => {
            let input=input.clone(); let id2=id.clone();
            let adapter=state.install.catalog().current(&input.game_id).map_err(|error|Box::new(mintcat_install::install_app_error(&id,&error)))?;
            tokio::task::spawn_blocking(move || {
                let roots = input.roots.unwrap_or_default().into_iter()
                    .map(serde_json::from_value::<DiscoveryRoot>)
                    .collect::<std::result::Result<Vec<_>, _>>()
                    .map_err(|error| failure(&id2, "INVALID_ARGUMENT", "game.discovery_roots", json!({"message":error.to_string()})))?
                    .into_iter().map(|hint| (hint.root_path, hint.variant_id)).collect::<Vec<_>>();
                let items=adapter.discover_installations(&roots,input.include_steam.unwrap_or(false)).map_err(|message|failure(&id2,"INVALID_ARGUMENT","game.discovery",json!({"message":message})))?;
                value(&id2,json!({"items":items}))
            }).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))?
        }
        Command::SourcesSearch(input) => {
            let application = {
                let _source_generation = state.composition_lock.lock().await;
                source(&state, &id)?
            };
            let sort_field = input
                .sort_field
                .as_deref()
                .map(|raw| match raw {
                    "updated" => Ok(mintcat_source_api::SearchSortField::Updated),
                    "downloads" => Ok(mintcat_source_api::SearchSortField::Downloads),
                    "subscribers" => Ok(mintcat_source_api::SearchSortField::Subscribers),
                    "rating" => Ok(mintcat_source_api::SearchSortField::Rating),
                    "name" => Ok(mintcat_source_api::SearchSortField::Name),
                    _ => Err(failure(
                        &id,
                        "INVALID_ARGUMENT",
                        "sources.search.sort",
                        json!({"sortField": raw}),
                    )),
                })
                .transpose()?;
            let sort_direction = input
                .sort_direction
                .as_deref()
                .map(|raw| match raw {
                    "ascending" => Ok(mintcat_source_api::SortDirection::Ascending),
                    "descending" => Ok(mintcat_source_api::SortDirection::Descending),
                    _ => Err(failure(
                        &id,
                        "INVALID_ARGUMENT",
                        "sources.search.sort",
                        json!({"sortDirection": raw}),
                    )),
                })
                .transpose()?;
            let result = application
                .search(
                    &mintcat_source_service::SourceSearchRequest {
                        source_id: input.source_id.clone(),
                        game_id: input.game_id.clone(),
                        remote_game_key: input.remote_game_key.clone(),
                        query: input.query.clone(),
                        cursor: input.cursor.clone(),
                        page_size: input.page_size.unwrap_or(20) as u32,
                        sort_field,
                        sort_direction,
                    },
                    &mintcat_runtime_broker::CancellationToken::default(),
                )
                .await
                .map_err(|error| source_error(&id, error))?;
            value(&id, result)
        }
        Command::SourcesResolveUrl(input) => {
            let application = {
                let _source_generation = state.composition_lock.lock().await;
                source(&state, &id)?
            };
            let result = application
                .resolve_url(
                    &input.game_id,
                    &input.url,
                    &mintcat_runtime_broker::CancellationToken::default(),
                )
                .await
                .map_err(|error| source_error(&id, error))?;
            value(&id, result)
        }
        Command::SourcesListSubscribed(input) => {
            let application = {
                let _source_generation = state.composition_lock.lock().await;
                source(&state, &id)?
            };
            let result = application
                .list_subscribed(
                    &input.source_id,
                    &input.game_id,
                    input.remote_game_key.as_deref(),
                    input.cursor.as_deref(),
                    input.page_size.unwrap_or(50) as u32,
                    &mintcat_runtime_broker::CancellationToken::default(),
                )
                .await
                .map_err(|error| source_error(&id, error))?;
            value(&id, result)
        }
        Command::ModsRefreshLogo(input) => {
            let application = {
                let _source_generation = state.composition_lock.lock().await;
                source(&state, &id)?
            };
            let summary = application
                .refresh_mod_logo(input, &mintcat_runtime_broker::CancellationToken::default())
                .await
                .map_err(|error| source_error(&id, error))?;
            value(&id, summary)
        }
        Command::ModsRefreshVersions(input) => {
            let application = {
                let _source_generation = state.composition_lock.lock().await;
                source(&state, &id)?
            };
            let result = application
                .refresh_mod_versions(
                    &input.profile_id,
                    &input.profile_mod_id,
                    &mintcat_runtime_broker::CancellationToken::default(),
                )
                .await
                .map_err(|error| source_error(&id, error))?;
            value(&id, result)
        }
        Command::ModsCheckUpdates(input) => {
            let application = {
                let _source_generation = state.composition_lock.lock().await;
                source(&state, &id)?
            };
            let result = application
                .check_updates(
                    &input.profile_id,
                    input.profile_mod_ids.as_deref(),
                    &mintcat_runtime_broker::CancellationToken::default(),
                )
                .await
                .map_err(|error| source_error(&id, error))?;
            value(&id, result)
        }
        Command::ModsCheckConflicts(input) => {
            let input = input.clone();
            let id2 = id.clone();
            tokio::task::spawn_blocking(move || {
                let result = super::artifacts_ops::check_profile_conflicts(
                    &state,
                    &id2,
                    &input.profile_id,
                    input.profile_mod_ids.as_deref(),
                )?;
                value(&id2, result)
            })
            .await
            .map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::ModsExportArtifact(input) => {
            let input = input.clone();
            let id2 = id.clone();
            tokio::task::spawn_blocking(move || {
                let result = super::artifacts_ops::export_mod_artifact(&state, &id2, &input)?;
                value(&id2, result)
            })
            .await
            .map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::InstallReceipts(input) => {
            let input = input.clone();
            let id2 = id.clone();
            tokio::task::spawn_blocking(move || {
                let summary = state
                    .install
                    .service()
                    .receipt_summary(&input)
                    .map_err(|error| Box::new(mintcat_install::install_app_error(&id2, &error)))?;
                value(&id2, summary)
            })
            .await
            .map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::InstallDetectInputs(input) => {
            let profile_id = input.profile_id.clone();
            let id2 = id.clone();
            tokio::task::spawn_blocking(move || {
                let result = super::artifacts_ops::detect_install_inputs(&state, &id2, &profile_id)?;
                value(&id2, result)
            })
            .await
            .map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::InstallRestoreLegacyCache(input) => {
            let input = input.clone();
            let id2 = id.clone();
            let key = request.envelope.idempotency_key.clone().expect("validated mutation key");
            tokio::task::spawn_blocking(move || {
                let _admission = MaintenanceGate::enter_mutation(&state.layout)
                    .map_err(|error| failure(&id2, "RESOURCE_BUSY", "runtime.maintenance", json!({"message":error.to_string()})))?;
                let result = super::legacy_cache::restore_available(&state, &id2, &input.profile_id, input.expected_content_revision, &key)?;
                value(&id2, result)
            }).await.map_err(|error| Box::new(internal_error(&id, error.to_string())))?
        }
        Command::ModsAdd(_) => {
            let application=source(&state,&id)?; let input:mintcat_library_service::SourceAddRequest=params(&request)?;
            let key=request.envelope.idempotency_key.clone().expect("validated mutation key"); let id2=id.clone();
            tokio::task::spawn_blocking(move || tokio::runtime::Handle::current().block_on(async {
                let job = application.add(&key, input, move |job_id, params| super::sources::submit_add_download(&state, job_id, params))
                    .await.map_err(|error| source_error(&id2, error))?;
                value(&id2, job)
            })).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))?
        }
        Command::ModsImportLocal(_) => {
            let application=source(&state,&id)?; let input:mintcat_source_service::ImportLocalRequest=params(&request)?;
            let key=request.envelope.idempotency_key.clone().expect("validated mutation key"); let id2=id.clone();
            tokio::task::spawn_blocking(move || value(&id2,application.import_local(&key,input).map_err(|error|source_error(&id2,error))?)).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))?
        }
        Command::SettingsGet(input) => {
            let input=input.clone(); let id2=id.clone();
            tokio::task::spawn_blocking(move || library_value(&id2,state.library.get_settings(&state.library_authorization,&input))).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))?
        }
        Command::SettingsUpdate(input) => {
            let input=input.clone(); let key=request.envelope.idempotency_key.clone().expect("validated mutation key"); let id2=id.clone();
            let scope=serde_json::to_value(&input.scope).map_err(|error|Box::new(internal_error(&id,error.to_string())))?;
            let is_global_network = scope["kind"]=="global" && input.section=="network";
            let proxy_update = if is_global_network {
                Some(super::parse_network_proxy_setting(&input.values).map_err(|message| failure(&id, "INVALID_ARGUMENT", "settings.network", json!({"message": message})))?)
            } else { None };
            let schema=if scope["kind"]=="game" && input.section=="game" {
                let game=scope["gameId"].as_str().ok_or_else(||failure(&id,"INVALID_ARGUMENT","settings.game",json!({})))?;
                Some(state.install.catalog().current(game).map_err(|error|Box::new(mintcat_install::install_app_error(&id,&error)))?.descriptor().settings_schema.clone())
            } else {None};
            tokio::task::spawn_blocking(move || {
                let _admission=MaintenanceGate::enter_mutation(&state.layout).map_err(|error|failure(&id2,"RESOURCE_BUSY","runtime.maintenance",json!({"message":error.to_string()})))?;
                let updated = state.library.update_settings(&state.library_authorization,&key,&input,schema.as_ref());
                if let (Ok(_), Some(proxy_url)) = (&updated, proxy_update) {
                    if let Err(error) = state.network_broker.set_http_proxy(proxy_url.as_ref()) {
                        return Err(failure(&id2, "INVALID_ARGUMENT", "settings.network", json!({"message": error.to_string()})));
                    }
                }
                library_value(&id2, updated)
            }).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))?
        }
        Command::InstallPlan(_) | Command::ModsPack(_) | Command::InstallApply(_) | Command::InstallUninstall(_) => {
            let method=method.to_owned(); let key=request.envelope.idempotency_key.clone().expect("validated mutation key"); let id2=id.clone();
            tokio::task::spawn_blocking(move || {
                let _admission=MaintenanceGate::enter_mutation(&state.layout).map_err(|error|failure(&id2,"RESOURCE_BUSY","runtime.maintenance",json!({"message":error.to_string()})))?;
                let job=match method.as_str() {
                    "install.plan" => state.install.submit_build(params(&request)?,false,&key),
                    "mods.pack" => state.install.submit_build(params(&request)?,true,&key),
                    "install.apply" => state.install.submit_apply(params(&request)?,&key),
                    "install.uninstall" => state.install.submit_uninstall(params(&request)?,&key),
                    _ => unreachable!(),
                }.map_err(|error|Box::new(error.submission_error(&id2,&method)))?;
                value(&id2,job)
            }).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))?
        }
        Command::ActionsApprove(_) | Command::ActionsReject(_) | Command::JobsCancel(_) => action_command(state,request).await,
        _ => {
            let mutating=request.descriptor.classification=="mutation";
            let id2=id.clone();
            tokio::task::spawn_blocking(move || {
                let _admission=if mutating {Some(MaintenanceGate::enter_mutation(&state.layout).map_err(|error|failure(&id2,"RESOURCE_BUSY","runtime.maintenance",json!({"message":error.to_string()})))?)}else{None};
                handle_core_request(&state,request)
            }).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))?
        }
    }
}

fn approve_browser_download(
    state: &DaemonState,
    id: &str,
    action: ActionRequired,
    expected_revision: u64,
    callback: &url::Url,
    key: &str,
) -> Result<Value> {
    use mintcat_runtime_broker::BrokerError;
    use mintcat_sdk::ActionState;

    let job_failure = |error| Box::new(job_error(id, error));
    if action.revision != expected_revision {
        return Err(job_failure(JobError::RevisionConflict {
            expected: expected_revision, actual: action.revision,
        }));
    }
    if action.state != ActionState::Pending {
        return Err(failure(id, "CONFLICT", "actions.invalid_state", json!({"state":action.state})));
    }
    let now = now_ms().map_err(|error| Box::new(internal_error(id, error.to_string())))?;
    if action.target["expiresAtMs"].as_i64().is_none_or(|expires| expires <= now) {
        return Err(job_failure(JobError::ActionExpired));
    }
    if !mintcat_source_service::validate_nexus_download_callback(&action, callback) {
        return Err(failure(id, "INVALID_ARGUMENT", "actions.response_invalid", json!({"reason":"invalid_callback"})));
    }

    // Resolve the frozen download before issuing a one-time grant. A new provider
    // configuration must never receive an authorization for an older operation.
    let job = state.jobs.action_job(LOCAL_OWNER_SCOPE, &action.action_id).map_err(job_failure)?;
    let snapshot = state.jobs.get_job(LOCAL_OWNER_SCOPE, &job.job_id).map_err(job_failure)?;
    let target = state.jobs.get_job_target(LOCAL_OWNER_SCOPE, &job.job_id).map_err(job_failure)?;
    if snapshot.command != "library.download.apply" || snapshot.state != JobState::AwaitingApproval
        || target["operationId"] != action.operation_id
        || target["inputsHash"] != action.plan_hash
        || target["moduleLockDigest"] != action.module_lock_digest
    {
        return Err(job_failure(JobError::StalePlan));
    }
    let generation = sources::for_job(state, &job.job_id)
        .map_err(|_| failure(id, "MODULE_UNAVAILABLE", "source.frozen_generation", json!({})))?;
    state.interaction_host.complete_browser_download(
        LOCAL_OWNER_SCOPE, &action.action_id, expected_revision, callback, key,
    ).map_err(|error| match error {
        BrokerError::Jobs(error) => job_failure(error),
        BrokerError::InteractionMismatch(_) => failure(id, "INVALID_ARGUMENT", "actions.response_invalid", json!({"reason":"invalid_callback"})),
        BrokerError::GrantUnavailable(_) => failure(id, "CONFLICT", "actions.invalid_state", json!({"reason":"already_submitted"})),
        _ => failure(id, "INTERNAL", "jobs.storage_failed", json!({"category":"interaction"})),
    })?;
    spawn_download(generation.downloads, job.job_id.clone(), action.operation_id.clone(), Some(action));
    value(id, job)
}

async fn action_command(state:Arc<DaemonState>,request:ValidatedRequest)->Result<Value> {
    let id=rpc_id_string(&request.envelope.id);
    if let Command::ActionsApprove(input)=&request.command {
        let action=state.jobs.get_action(LOCAL_OWNER_SCOPE,&input.action_id).map_err(|error|Box::new(job_error(&id,error)))?;
        let key=request.envelope.idempotency_key.as_deref().expect("validated mutation key");
        if action.kind == "browser-download" {
            // Never pass a client-supplied grantId (or the callback itself) to generic approval.
            let callback = input.response.as_object().filter(|fields| fields.len() == 1)
                .and_then(|fields| fields.get("callbackUrl")?.as_str())
                .and_then(|raw| url::Url::parse(raw).ok())
                .ok_or_else(|| failure(&id, "INVALID_ARGUMENT", "actions.response_invalid", json!({"required":"callbackUrl"})))?;
            let revision = input.expected_revision;
            let key = key.to_owned();
            let request_id = id.clone();
            return tokio::task::spawn_blocking(move || {
                approve_browser_download(&state, &request_id, action, revision, &callback, &key)
            }).await.map_err(|_| failure(&id, "INTERNAL", "jobs.storage_failed", json!({"category":"interaction"})))?;
        }
        if matches!(action.kind.as_str(),"select-file"|"select-directory") {
            let path=input.response.get("selectedPath").and_then(Value::as_str).ok_or_else(||failure(&id,"INVALID_ARGUMENT","interaction.selected_path",json!({"required":"selectedPath"})))?;
            let input=input.clone(); let path=PathBuf::from(path); let state2=state.clone(); let key=key.to_owned(); let id2=id.clone();
            tokio::task::spawn_blocking(move || {
                let job=state2.jobs.action_job(LOCAL_OWNER_SCOPE,&input.action_id).map_err(|error|Box::new(job_error(&id2,error)))?;
                let generation=sources::for_job(&state2,&job.job_id).map_err(|message| failure(&id2,"MODULE_UNAVAILABLE","source.frozen_generation",json!({"message":message})))?;
                let result=if action.kind=="select-file" {state2.interaction_host.complete_file_selection(LOCAL_OWNER_SCOPE,&input.action_id,input.expected_revision,&path,&key)}else{state2.interaction_host.complete_directory_selection(LOCAL_OWNER_SCOPE,&input.action_id,input.expected_revision,&path,&key)};
                result.map_err(|error|failure(&id2,"INVALID_ARGUMENT","interaction.selection",json!({"message":error.to_string()})))?;
                let approved=state2.jobs.get_action(LOCAL_OWNER_SCOPE,&input.action_id).map_err(|error|Box::new(job_error(&id2,error)))?;
                generation.application.continue_local_import(&job.job_id,&approved).map_err(|error|source_error(&id2,error))?;
                value(&id2,job)
            }).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))?
        } else {
            let state2=state.clone(); let request2=request.clone();
            let result=tokio::task::spawn_blocking(move ||handle_core_request(&state2,request2)).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))??;
            let approved=state.jobs.get_action(LOCAL_OWNER_SCOPE,&input.action_id).map_err(|error|Box::new(job_error(&id,error)))?;
            if backup::owns_action(&approved) {backup::resume_action(state.clone(),&approved)?;}
            state.install.resume_action(&approved).map_err(|error|Box::new(error.submission_error(&id,"install.uninstall")))?;
            state.features.resume_action(&input.action_id).await?;
            Ok(result)
        }
    } else {
        let job_id=match &request.command {
            Command::JobsCancel(input)=>Some(input.job_id.clone()),
            Command::ActionsReject(input)=>Some(state.jobs.action_job(LOCAL_OWNER_SCOPE,&input.action_id).map_err(|error|Box::new(job_error(&id,error)))?.job_id),
            _=>None,
        };
        let state2=state.clone();
        let result=tokio::task::spawn_blocking(move ||handle_core_request(&state2,request)).await.map_err(|error|Box::new(internal_error(&id,error.to_string())))??;
        if let Some(job_id)=job_id {
            let snapshot = state.jobs.get_job(LOCAL_OWNER_SCOPE, &job_id).map_err(|error| Box::new(job_error(&id, error)))?;
            if matches!(snapshot.command.as_str(), "install.plan" | "mods.pack" | "install.apply" | "install.uninstall") {
                state.install.cancel(&job_id).map_err(|error|Box::new(mintcat_install::install_app_error(&id,&error)))?;
            }
            state.features.cancel(&job_id).await?;
            backup::release_terminal_lease(&state,&job_id)?;
        }
        Ok(result)
    }
}

async fn update_command(state:Arc<DaemonState>,request:&ValidatedRequest)->Result<Value> {
    let id=rpc_id_string(&request.envelope.id);
    let coordinator=updates(&state,&id)?.clone();
    if request.descriptor.method=="updates.operations" {
        let (recovery_reason,scope_blockers)=coordinator.rescue_status().map_err(|error|update_error(&id,error))?;
        return value(&id,json!({"operations":coordinator.operations().map_err(|error|update_error(&id,error))?,"recoveryReason":recovery_reason,"scopeBlockers":scope_blockers}));
    }
    if request.descriptor.method=="updates.gc" {
        let _serial=state.composition_lock.lock().await;
        sources::collect_obsolete(&state).await.map_err(|message|failure(&id,"RECOVERY_REQUIRED","source.collection",json!({"message":message})))?;
        let now = unix_seconds().map_err(|error| Box::new(internal_error(&id, error.to_string())))?;
        let _lifecycle = coordinator.prepare_garbage_collection(now).await.map_err(|error| update_error(&id, error))?;
        let state2 = state.clone();
        let id2 = id.clone();
        let command = request.command.clone();
        return tokio::task::spawn_blocking(move || storage::run(&state2, &id2, &command))
            .await.map_err(|error| Box::new(internal_error(&id, error.to_string())))?;
    }
    let key=request.envelope.idempotency_key.as_deref().expect("validated mutation key");
    let hash=request_hash(&request.envelope.params).map_err(|error|Box::new(job_error(&id,error)))?;
    let job=state.jobs.register_job(RegisterJob {command:request.descriptor.method.into(),owner_scope:LOCAL_OWNER_SCOPE.into(),idempotency_key:key.into(),request_hash:hash,target:request.envelope.params.clone(),confirmation_policy:if request.descriptor.confirmation=="required"{ConfirmationPolicy::Required}else{ConfirmationPolicy::None}}).map_err(|error|Box::new(job_error(&id,error)))?;
    if job.created {
        let state=state.clone(); let request=request.clone(); let job_id=job.job.job_id.clone();
        // Lifecycle callbacks verify signed bytes and may wait on native owners.
        // Keep their synchronous work off the authenticated IPC executor.
        let runtime = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || runtime.block_on(async move {
            let _serial = state.composition_lock.lock().await;
            let result:Result<Value>=async {
                state.jobs.append_event(&job_id,mintcat_runtime_jobs::EventUpdate::state("update-preparing",JobState::Preparing)).map_err(|error|Box::new(job_error(&job_id,error)))?;
                state.jobs.append_event(&job_id,mintcat_runtime_jobs::EventUpdate::state("update-running",JobState::Running)).map_err(|error|Box::new(job_error(&job_id,error)))?;
                let now=unix_seconds().map_err(|error|Box::new(internal_error(&job_id,error.to_string())))?;
                let result=match &request.command {
                    Command::UpdatesStage(input)=> {
                        if let Some(path)=&input.repository_path {
                            let repository=mintcat_runtime_release::LocalRepository::open(Path::new(path)).map_err(|error|failure(&job_id,"UPDATE_FAILED","updates.repository",json!({"message":error.to_string()})))?;
                            value(&job_id,coordinator.stage_local(&repository,&input.scope_id,&input.channel,input.expected_scope_revision,now).await.map_err(|error|update_error(&job_id,error))?)?
                        } else if let Some(url)=&input.repository_url {
                            let base = url::Url::parse(url).map_err(|error| failure(&job_id,"INVALID_ARGUMENT","updates.repository_url",json!({"message":error.to_string()})))?;
                            let origins = vec![mintcat_runtime_broker::Origin::from_url(&base).map_err(|error| failure(&job_id,"INVALID_ARGUMENT","updates.repository_origin",json!({"message":error.to_string()})))?];
                            let bundle = coordinator.fetch_repository(&state.network_broker,&base,origins.clone()).await.map_err(|error|update_error(&job_id,error))?;
                            value(&job_id,coordinator.stage_network(bundle,&base,origins,&state.transfers,&input.scope_id,&input.channel,input.expected_scope_revision,now).await.map_err(|error|update_error(&job_id,error))?)?
                        } else {return Err(failure(&job_id,"INVALID_ARGUMENT","updates.repository_required",json!({"required":"repositoryPath or repositoryUrl"})));}
                    },
                    Command::UpdatesPrepare(input)=>value(&job_id,coordinator.prepare(&input.operation_id,now).await.map_err(|error|update_error(&job_id,error))?)?,
                    Command::UpdatesActivate(input)=>value(&job_id,coordinator.activate(&input.operation_id,now).map_err(|error|update_error(&job_id,error))?)?,
                    Command::UpdatesConfirm(input)=>value(&job_id,coordinator.confirm(&input.operation_id,now).await.map_err(|error|update_error(&job_id,error))?)?,
                    Command::UpdatesRollback(input)=>value(&job_id,coordinator.rollback(&input.operation_id,input.reason.as_deref().unwrap_or("explicit human rollback")).await.map_err(|error|update_error(&job_id,error))?)?,
                    Command::UpdatesChannel(input)=>{coordinator.authorize_channel(&input.scope_id,&input.channel,input.expected_scope_revision).map_err(|error|update_error(&job_id,error))?;json!({"scopeId":input.scope_id,"channel":input.channel})},
                    _=>return Err(failure(&job_id,"INVALID_ARGUMENT","updates.unsupported",json!({"method":request.descriptor.method}))),
                };
                composition::refresh(&state).await.map_err(|message|failure(&job_id,"RECOVERY_REQUIRED","runtime.composition",json!({"message":message})))?;
                Ok(result)
            }.await;
            let mut event=mintcat_runtime_jobs::EventUpdate::state(if result.is_ok(){"update-complete"}else{"update-failed"},if result.is_ok(){JobState::Succeeded}else{JobState::Failed});
            match result {Ok(result)=>event.result=Some(result),Err(error)=>event.error=Some(*error)};
            if let Err(error)=state.jobs.append_event(&job_id,event) {eprintln!("update terminal persistence failed for {job_id}: {error}");}
        }));
    }
    value(&id,job.job)
}

#[cfg(test)]
mod source_error_tests {
    use super::*;
    use mintcat_source_api::SourceError;
    use mintcat_source_service::SourceApplicationError;

    #[test]
    fn source_rpc_preserves_category_safe_reason_and_request_id() {
        for (error,code,reason) in [
            (SourceError::Unauthorized,"SOURCE_UNAUTHORIZED","credential_missing_or_invalid"),
            (SourceError::InvalidArgument("private configuration".into()),"INVALID_ARGUMENT","source_configuration"),
            (SourceError::RateLimited,"SOURCE_RATE_LIMITED","source_rate_limited"),
            (SourceError::InvalidResponse("private response".into()),"SOURCE_INVALID_RESPONSE","source_response"),
            (SourceError::Network(mintcat_runtime_broker::BrokerError::Transport {
                request_id:"private-network-request".into(),
                endpoint:"https://example.invalid/?token=private-value".into(),
            }),"SOURCE_UNAVAILABLE","source_network"),
            (SourceError::Network(mintcat_runtime_broker::BrokerError::CredentialStore),"SOURCE_UNAVAILABLE","credential_vault_unavailable"),
        ] {
            let error = source_error("request-source-test",SourceApplicationError::Source(error));
            assert_eq!(error.code,code);
            assert_eq!(error.message_key,"source.operation");
            assert_eq!(error.request_id,"request-source-test");
            assert_eq!(error.details,json!({"reason":reason}));
            assert!(error.job_id.is_none());
        }
    }
}
