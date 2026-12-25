use std::{collections::BTreeMap, fs::{self, File, Metadata}, io::ErrorKind, path::{Path, PathBuf}, sync::Arc, time::Duration};

use mintcat_game_api::{
    DeployPrecondition, GameBuildPlan, GameBuildProgress, GameDescriptor, GameVariantDescriptor, LegacyInstallReport,
    ValidatedGameInstallation, WorkerGameBuildRequest, WorkerGameBuildResponse,
    WorkerGameDependency, WorkerGameDeployRequest, WorkerGamePreparationResult, WorkerInputGrant,
    GAME_ADAPTER_CONTRACT_ID, GAME_ADAPTER_CONTRACT_VERSION,
    MAX_PREPARATION_REPORT_BYTES,
};
use mintcat_loader_ue4ss::{
    DeploymentContentKind, DRG_PAKSYNC_RESOURCE_ID, supports_drg_paksync_receiver,
};
use mintcat_runtime_artifacts::{digest_reader, ArtifactGrant, ArtifactStore, BorrowedFile, ModuleLease};
use mintcat_runtime_supervisor::{Invocation, ModuleSupervisor, SupervisorError, WorkerOutputs};
use mintcat_sdk::{ArtifactGrantDescriptor, ArtifactRef, ScopedProviderBinding};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use sysinfo::{ProcessesToUpdate, System};
use tokio::runtime::Handle;

use crate::{AdapterBuildError, AdapterBuildProduct, AdapterBuildRequest, BuildConflict, BuildPurpose, GameInstallAdapter, InstallError, ModuleClosure};

/// One exact signed package closure. The supervisor binding is private to this
/// closure, so changing the active game scope cannot redirect an in-flight job.
pub struct WorkerGameAdapter {
    supervisor: ModuleSupervisor,
    artifacts: ArtifactStore,
    handle: Handle,
    scope: String,
    descriptor: GameDescriptor,
    closure: ModuleClosure,
    modules: Vec<ModuleLease>,
    dependencies: Vec<WorkerGameDependency>,
    has_room_sync_receiver: bool,
}

impl WorkerGameAdapter {
    pub async fn activate(
        supervisor: ModuleSupervisor,
        game_id: &str,
        game_package_digest: &str,
        closure: ModuleClosure,
    ) -> Result<Arc<Self>, String> {
        closure.verify().map_err(|error| error.to_string())?;
        let artifacts = supervisor.artifacts().clone();
        let mut modules = Vec::with_capacity(closure.entries.len());
        for entry in &closure.entries {
            let lease = artifacts.acquire_module(&entry.package_digest).map_err(|error| error.to_string())?;
            if lease.module().manifest.id != entry.module_id || lease.module().manifest.version != entry.version {
                return Err(format!("closure entry {} differs from its signed package", entry.module_id));
            }
            modules.push(lease);
        }
        let game = modules.iter().find(|lease| lease.module().digest == game_package_digest)
            .ok_or_else(|| "game package is absent from the module closure".to_owned())?;
        let descriptors: Vec<GameDescriptor> = serde_json::from_value(
            game.module().manifest.contributes.get("games").cloned()
                .ok_or_else(|| "signed game package has no games contribution".to_owned())?,
        ).map_err(|error| error.to_string())?;
        let descriptor = descriptors.into_iter().find(|descriptor| descriptor.game_id == game_id)
            .ok_or_else(|| format!("signed game package does not contribute {game_id}"))?;
        descriptor.validate().map_err(|error| error.to_string())?;
        let has_room_sync_receiver = game_id == "game:drg"
            && mintcat_game_api::bundled_resources(&game.module().manifest).is_ok_and(|resources| {
                resources.iter().any(|resource| resource.resource_id == DRG_PAKSYNC_RESOURCE_ID
                    && supports_drg_paksync_receiver(&resource.version))
            });
        let scope = format!("{game_id}@{}", closure.digest);
        let mut dependencies = Vec::with_capacity(game.module().manifest.requires.len());
        for requirement in &game.module().manifest.requires {
            if requirement.binding_scope.as_deref() == Some("host") { continue; }
            let mut selected = None;
            for provider in &modules {
                for contract in &provider.module().manifest.provides {
                    if contract.contract_id != requirement.contract_id
                        || !mintcat_runtime_release::version_matches(&requirement.version_range, contract.version)
                            .map_err(|error| error.to_string())? {
                        continue;
                    }
                    if selected.is_some() {
                        return Err(format!("game closure has multiple providers for {}@{}",
                            requirement.contract_id, requirement.version_range));
                    }
                    selected = Some((provider, contract));
                }
            }
            let Some((provider, contract)) = selected else {
                if requirement.optional { continue; }
                return Err(format!("game closure has no declared provider for {}@{}",
                    requirement.contract_id, requirement.version_range));
            };
            supervisor.activate(ScopedProviderBinding {
                scope_id: scope.clone(), contract_id: contract.contract_id.clone(),
                contract_version: contract.version,
                provider_module_id: provider.module().manifest.id.clone(),
                provider_digest: provider.module().digest.clone(),
            }).await.map_err(|error| error.to_string())?;
            dependencies.push(WorkerGameDependency {
                contract_id: contract.contract_id.clone(), contract_version: contract.version,
                package_digest: provider.module().digest.clone(),
            });
        }
        supervisor.activate(ScopedProviderBinding {
            scope_id: scope.clone(), contract_id: GAME_ADAPTER_CONTRACT_ID.to_owned(),
            contract_version: GAME_ADAPTER_CONTRACT_VERSION,
            provider_module_id: game.module().manifest.id.clone(),
            provider_digest: game.module().digest.clone(),
        }).await.map_err(|error| error.to_string())?;
        Ok(Arc::new(Self {
            supervisor, artifacts, handle: Handle::current(), scope, descriptor, closure,
            modules, dependencies, has_room_sync_receiver,
        }))
    }

    pub fn descriptor(&self) -> &GameDescriptor { &self.descriptor }
    pub fn closure(&self) -> &ModuleClosure { &self.closure }
    /// Normalize explicit PAK selections using the signed layout. The native
    /// game still owns discovery within each root and in Steam.
    pub fn discover_installations(
        &self,
        roots: &[(PathBuf, String)],
        include_steam: bool,
    ) -> Result<Vec<mintcat_game_api::GameInstallationCandidate>, String> {
        const INVALID_HINT: &str = "discovery hints must be at most 32 bounded absolute roots with signed variants";
        if roots.len() > 32 {
            return Err(INVALID_HINT.into());
        }
        let mut hints = Vec::with_capacity(roots.len());
        for (path, variant_id) in roots {
            if !path.is_absolute() || path.as_os_str().len() > 4096 {
                return Err(INVALID_HINT.into());
            }
            let variant = self.descriptor.variants.iter().find(|v| v.variant_id == *variant_id)
                .ok_or(INVALID_HINT)?;
            let root = selected_pak_root(path, variant).unwrap_or(path);
            hints.push(json!({"rootPath":root,"variantId":variant_id}));
        }
        let candidates: Vec<mintcat_game_api::GameInstallationCandidate> = self.invoke(
            "installation.discover",
            json!({"roots":hints,"includeSteam":include_steam}),
            &[],
        )?;
        if candidates.iter().any(|candidate| candidate.game_id != self.descriptor.game_id
            || !self.descriptor.variants.iter().any(|v| v.variant_id == candidate.variant_id)
            || !Path::new(&candidate.root_path).is_absolute()) {
            return Err("native discovery returned an installation outside the signed game scope".into());
        }
        Ok(candidates)
    }

    pub fn validate_selected_installation(
        &self,
        root: &Path,
        variant_id: &str,
    ) -> Result<ValidatedGameInstallation, InstallError> {
        let pak_root = self.descriptor.variants.iter().find(|v| v.variant_id == variant_id)
            .and_then(|variant| selected_pak_root(root, variant));
        let root = pak_root.unwrap_or(root);
        self.ensure_stopped(root).map_err(|message| InstallError::FileTransaction(
            mintcat_runtime_file_transactions::FileTransactionError::TargetRunning(message)
        ))?;
        let result = <Self as GameInstallAdapter>::validate_installation(self, root, variant_id);
        let Err(error @ InstallError::InvalidGameDirectory { .. }) = result else {
            return result;
        };
        // A selected PAK identifies one exact installation, not a parent to search.
        if pak_root.is_some() || !root.is_absolute() || !root.is_dir() {
            return Err(error);
        }
        let Ok(selected_root) = root.canonicalize() else {
            return Err(error);
        };
        // Resolve only this explicit folder, never a different Steam installation.
        let hint = (selected_root, variant_id.to_owned());
        let candidates = self.discover_installations(std::slice::from_ref(&hint), false)
            .map_err(|message| InstallError::Adapter { game_id: self.descriptor.game_id.clone(), message, failed_mod: None })?;
        let [candidate] = candidates.as_slice() else {
            return Err(error);
        };
        let Ok(candidate_root) = Path::new(&candidate.root_path).canonicalize() else {
            return Err(error);
        };
        let selected_root = hint.0;
        if candidate.variant_id != variant_id
            || candidate_root == selected_root
            || !candidate_root.starts_with(&selected_root)
        {
            return Err(error);
        }
        <Self as GameInstallAdapter>::validate_installation(self, &candidate_root, variant_id)
    }
    pub fn settings_snapshot(
        &self,
        revision: u64,
        mut options: Value,
    ) -> Result<mintcat_game_api::GameSettingsSnapshot, String> {
        fill_default_game_settings(
            &self.descriptor.game_id,
            self.descriptor.settings_schema_version,
            self.has_resource("resource.ue4ss"),
            &mut options,
        );
        self.invoke("settings.snapshot", json!({"revision":revision,"options":options}), &[])
    }

    fn has_resource(&self, resource_id: &str) -> bool {
        self.modules.iter().any(|package| {
            package.module().manifest.id == resource_id
                || mintcat_game_api::bundled_resources(&package.module().manifest)
                    .is_ok_and(|resources| resources.iter().any(|resource| resource.resource_id == resource_id))
        })
    }

    fn invoke<T: DeserializeOwned>(&self, method: &str, params: Value, grants: &[ArtifactGrant]) -> Result<T, String> {
        self.invoke_typed(method, params, grants).map_err(|error| error.to_string())
    }

    fn invoke_typed<T: DeserializeOwned>(&self, method: &str, params: Value, grants: &[ArtifactGrant]) -> Result<T, SupervisorError> {
        let value = self.handle.block_on(self.supervisor.invoke(Invocation {
            scope_id: &self.scope, contract_id: GAME_ADAPTER_CONTRACT_ID,
            contract_version: GAME_ADAPTER_CONTRACT_VERSION, method, params, grants,
            deadline: Duration::from_secs(60 * 30),
        }))?;
        serde_json::from_value(value).map_err(|error| SupervisorError::InvalidOutput(error.to_string()))
    }

    fn patch_package(&self) -> Result<Option<&ModuleLease>, String> {
        let mut required = self.descriptor.resources.iter().filter(|resource| !resource.optional);
        let Some(requirement) = required.next() else { return Ok(None); };
        if required.next().is_some() {
            return Err("game adapter must identify one required patch resource".to_owned());
        }
        let package = self.modules.iter().find(|package| package.module().manifest.id == requirement.resource_id
            || mintcat_game_api::bundled_resources(&package.module().manifest)
                .is_ok_and(|resources| resources.iter().any(|resource| resource.resource_id == requirement.resource_id)));
        if let Some(package) = package {
            let bundled = mintcat_game_api::bundled_resources(&package.module().manifest).map_err(|error| error.to_string())?
                .into_iter().find(|resource| resource.resource_id == requirement.resource_id);
            let version = semver::Version::parse(bundled.as_ref().map_or(package.module().manifest.version.as_str(), |resource| resource.version.as_str())).map_err(|error| error.to_string())?;
            let range = semver::VersionReq::parse(&requirement.version_range).map_err(|error| error.to_string())?;
            if !range.matches(&version) { return Err("signed patch version is outside the game descriptor range".to_owned()); }
        }
        Ok(package)
    }

    fn adopt_output(outputs: &WorkerOutputs<'_>, artifact: &ArtifactRef, descriptor: &ArtifactGrantDescriptor) -> Result<(), SupervisorError> {
        if !artifact.verified || descriptor.digest != artifact.digest || descriptor.size != artifact.size {
            return Err(SupervisorError::InvalidOutput("worker output descriptor differs from the built artifact".to_owned()));
        }
        let published = outputs.adopt(descriptor)?;
        if published.digest != artifact.digest || published.size != artifact.size || !published.verified {
            return Err(SupervisorError::InvalidOutput("worker output changed before host publication".to_owned()));
        }
        Ok(())
    }
}

fn selected_pak_root<'a>(selected: &'a Path, variant: &GameVariantDescriptor) -> Option<&'a Path> {
    if !selected.is_absolute() {
        return None;
    }
    let strip_layout = |relative: &str| {
        let mut root = selected;
        for part in Path::new(relative).iter().rev() {
            let name = root.file_name()?;
            if name != part && !(cfg!(windows) && name.eq_ignore_ascii_case(part)) {
                return None;
            }
            root = root.parent()?;
        }
        Some(root)
    };
    strip_layout(&variant.main_pak_relative_path)
        .filter(|_| selected.symlink_metadata().is_ok_and(|m| m.is_file()))
        .or_else(|| strip_layout(&variant.paks_relative_path)
            .filter(|_| selected.symlink_metadata().is_ok_and(|m| m.is_dir())))
}

fn missing_or_wrong_type(path: &Path, metadata: fn(&Metadata) -> bool) -> bool {
    match fs::metadata(path) {
        Ok(value) => !metadata(&value),
        Err(error) => matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory),
    }
}

impl GameInstallAdapter for WorkerGameAdapter {
    fn game_id(&self) -> &str { &self.descriptor.game_id }

    fn validate_installation(&self, root: &Path, variant_id: &str) -> Result<ValidatedGameInstallation, InstallError> {
        let adapter_error = |message| InstallError::Adapter {
            game_id: self.descriptor.game_id.clone(), message, failed_mod: None,
        };
        let directory_error = |path: &Path| InstallError::InvalidGameDirectory {
            game_id: self.descriptor.game_id.clone(),
            reason: format!("{} is not a valid installation path for {variant_id}", path.display()),
        };
        let variant = self.descriptor.variants.iter().find(|variant| variant.variant_id == variant_id)
            .ok_or_else(|| adapter_error("selected variant is absent from the signed descriptor".to_owned()))?;
        if !root.is_absolute() || missing_or_wrong_type(root, Metadata::is_dir) {
            return Err(directory_error(root));
        }
        let main_pak = root.join(&variant.main_pak_relative_path);
        if missing_or_wrong_type(&main_pak, Metadata::is_file) {
            return Err(directory_error(&main_pak));
        }
        for relative in [&variant.paks_relative_path, &variant.binaries_relative_path] {
            let path = root.join(relative);
            if missing_or_wrong_type(&path, Metadata::is_dir) {
                return Err(directory_error(&path));
            }
        }
        let installation: ValidatedGameInstallation = self.invoke("installation.validate", json!({"rootPath":root,"variantId":variant_id}), &[]).map_err(adapter_error)?;
        if installation.game_id != self.descriptor.game_id || installation.variant_id != variant_id
            || installation.main_pak_relative_path != variant.main_pak_relative_path
            || installation.target != variant.target
            || root.canonicalize().map_err(|error| adapter_error(error.to_string()))? != Path::new(&installation.root_path) {
            return Err(adapter_error("native validation returned an installation outside the signed game scope".to_owned()));
        }
        Ok(installation)
    }

    fn ensure_stopped(&self, _root: &Path) -> Result<(), String> {
        let mut system = System::new();
        system.refresh_processes(ProcessesToUpdate::All, true);
        for process in system.processes().values() {
            if self.descriptor.variants.iter().flat_map(|variant| &variant.process_names)
                .any(|name| process.name().to_string_lossy().eq_ignore_ascii_case(name)) {
                return Err(format!("game process {} ({}) is running", process.name().to_string_lossy(), process.pid()));
            }
        }
        Ok(())
    }

    fn detect_legacy_install(&self, root: &Path, variant_id: &str) -> Result<LegacyInstallReport, String> {
        self.invoke("legacy.detect", json!({"rootPath":root,"variantId":variant_id}), &[])
    }

    fn build(&self, request: AdapterBuildRequest<'_>) -> Result<AdapterBuildProduct, AdapterBuildError> {
        if request.module_closure != &self.closure {
            return Err(AdapterBuildError::Message("requested module closure differs from the pinned worker closure".to_owned()));
        }
        if request.cancellation.is_requested() { return Err(AdapterBuildError::Message("build was cancelled".to_owned())); }
        let report = |stage| (request.report)(stage, &request.profile.ordered_inputs);
        let worker_progress = |value| {
            if let Ok(stage) = serde_json::from_value::<GameBuildProgress>(value) {
                report(stage);
            }
        };
        report(GameBuildProgress::Game);
        let root = Path::new(&request.installation.root_path);
        let base = ArtifactRef {
            digest: request.installation.fingerprint.clone(),
            size: request.installation.main_pak_size,
            verified: true,
            media_type: None,
        };
        let (base_file, base_grant) = BorrowedFile::open(root, &request.installation.main_pak_relative_path, &base)?;
        let room_sync_receiver_only = self.has_room_sync_receiver
            && request.purpose == BuildPurpose::Install
            && request.installation.variant_id == "steam"
            && request.settings.options.get("ue4ssEnabled").and_then(Value::as_bool) == Some(true)
            && request.profile.ordered_inputs.is_empty();
        let patch = if room_sync_receiver_only { None } else { self.patch_package()? };
        if request.purpose == BuildPurpose::Install && !room_sync_receiver_only && patch.is_none()
            && self.descriptor.resources.iter().any(|resource| !resource.optional) {
            return Err(AdapterBuildError::Message("install requires the signed patch package in the module closure".to_owned()));
        }
        report(GameBuildProgress::Prepare);
        let mut plan_params = json!({
            "installation":request.installation, "profileRevision":request.profile.profile_revision,
            "moduleLockDigest":self.closure.digest, "settings":request.settings,
            "baseGameArtifact":base, "patchResourceLockDigest":patch.map(|patch| &patch.module().digest),
            "orderedInputs":request.profile.planned_inputs(),
        });
        if room_sync_receiver_only {
            plan_params["roomSyncReceiverOnly"] = json!(true);
        }
        let build_plan: GameBuildPlan = self.invoke_typed("build.plan", plan_params, &[])?;
        let mut grants = Vec::with_capacity(request.input_grants.len() + 1);
        grants.push(base_grant);
        for input in &request.profile.ordered_inputs {
            grants.push(self.artifacts.grant_blob(&input.input.artifact)?);
        }
        let patch_package = patch.map(|package| self.artifacts.module_worker_grant(package)).transpose()?;
        let patch_archive_path = patch.map(|package| {
            let resources = mintcat_game_api::bundled_resources(&package.module().manifest).map_err(|error| error.to_string())?;
            if let Some(resource) = resources.into_iter().find(|resource| self.descriptor.resources.iter().any(|requirement| !requirement.optional && requirement.resource_id == resource.resource_id)) {
                return resource.archive_path.ok_or_else(|| "bundled patch requires an exact signed archive path".to_owned());
            }
            if package.module().manifest.files.len() != 1 { return Err("historical patch package must contain exactly one archive".to_owned()); }
            Ok(package.module().manifest.files[0].path.clone())
        }).transpose()?;
        let mut resources = Vec::new();
        for package in &self.modules {
            let bundled = mintcat_game_api::bundled_resources(&package.module().manifest).map_err(|error| error.to_string())?;
            if self.descriptor.resources.iter().any(|resource| resource.optional && (resource.resource_id == package.module().manifest.id
                || bundled.iter().any(|bundled| bundled.resource_id == resource.resource_id))) {
                resources.push(self.artifacts.module_worker_grant(package)?);
            }
        }
        let params = serde_json::to_value(WorkerGameBuildRequest {
            plan: build_plan.clone(), base_grant_id: grants[0].descriptor.grant_id.clone(),
            dependencies: self.dependencies.clone(),
            inputs: request.profile.ordered_inputs.iter().zip(&grants[1..]).map(|(input, grant)| WorkerInputGrant {
                input_id: input.profile_mod_id.clone(), grant_id: grant.descriptor.grant_id.clone(),
                mod_id: input.mod_id.clone(),
            }).collect(), patch_package, patch_archive_path, resources,
        }).map_err(|error| error.to_string())?;
        let invocation = |method, params| Invocation {
            scope_id: &self.scope, contract_id: GAME_ADAPTER_CONTRACT_ID,
            contract_version: GAME_ADAPTER_CONTRACT_VERSION, method, params, grants: &grants,
            deadline: Duration::from_secs(60 * 30),
        };
        let room_pak_inputs = build_plan.ordered_inputs.iter()
            .filter(|input| input.sync_to_room && input.format == mintcat_game_api::GameInputFormat::Pak)
            .map(|input| (input.artifact.digest.as_str(), input.artifact.size))
            .collect::<BTreeMap<_, _>>();
        let (companion_manifests, conflicts) = self.handle.block_on(self.supervisor.invoke_game_build(
            invocation("build.prepare", params.clone()), Some(&worker_progress), |value, outputs| {
                if request.cancellation.is_requested() {
                    return Err(SupervisorError::BuildCancelled);
                }
                let preparation = match serde_json::from_value(value)
                    .map_err(|error| SupervisorError::InvalidOutput(error.to_string()))? {
                    WorkerGamePreparationResult::Inline(preparation) => preparation,
                    WorkerGamePreparationResult::Report(report) =>
                        outputs.read_json(&report.preparation_report, MAX_PREPARATION_REPORT_BYTES)?,
                };
                let prepared_grants: BTreeMap<_, _> = preparation.grants.iter()
                    .map(|grant| (grant.digest.as_str(), grant)).collect();
                for file in preparation.companion_manifests.iter().flat_map(|manifest| &manifest.files) {
                    if file.content_kind == DeploymentContentKind::RoomPak
                        && !file.executable && file.artifact.verified
                        && room_pak_inputs.get(file.artifact.digest.as_str()) == Some(&file.artifact.size)
                    {
                        // Reuse the exact authorized library PAK already in the host artifact store.
                        continue;
                    }
                    let grant = prepared_grants.get(file.artifact.digest.as_str())
                        .ok_or_else(|| SupervisorError::InvalidOutput("prepared deployment artifact has no authenticated grant".to_owned()))?;
                    Self::adopt_output(outputs, &file.artifact, grant)?;
                }
                let conflicts = preparation.conflicts.into_iter().map(|conflict| BuildConflict {
                    relative_path: conflict.relative_path, winner_input_id: conflict.winner_input_id,
                    shadowed_input_ids: conflict.shadowed_input_ids,
                }).collect();
                Ok((preparation.companion_manifests, conflicts))
            },
        ))?;
        report(GameBuildProgress::Prepare);
        if request.cancellation.is_requested() { return Err(AdapterBuildError::Message("build was cancelled".to_owned())); }
        let outputs: Vec<_> = self.handle.block_on(self.supervisor.invoke_game_build(
            invocation("build.execute", params), Some(&worker_progress), |value, outputs| {
                if request.cancellation.is_requested() {
                    return Err(SupervisorError::BuildCancelled);
                }
                base_file.verify_unchanged()?;
                let exported: WorkerGameBuildResponse = serde_json::from_value(value)
                    .map_err(|error| SupervisorError::InvalidOutput(error.to_string()))?;
                exported.outputs.into_iter().map(|exported| {
                    Self::adopt_output(outputs, &exported.output.artifact, &exported.grant)?;
                    Ok(exported.output)
                }).collect()
            },
        ))?;
        report(GameBuildProgress::Publish);
        let deploy_plan = if request.purpose == BuildPurpose::Install {
            report(GameBuildProgress::Plan);
            let mut preconditions = BTreeMap::new();
            for target in outputs.iter().map(|output| &output.target_relative_path)
                .chain(companion_manifests.iter().flat_map(|manifest| manifest.files.iter().map(|file| &file.target_relative_path))) {
                let path = root.join(target);
                let expected = match File::open(&path) {
                    Ok(mut file) => DeployPrecondition::Digest(digest_reader(&mut file)?.0),
                    Err(error) if error.kind() == ErrorKind::NotFound => DeployPrecondition::Absent,
                    Err(source) => return Err(AdapterBuildError::Target { path, source }),
                };
                preconditions.insert(target.to_ascii_lowercase(), expected);
            }
            Some(self.invoke_typed("deploy.plan", serde_json::to_value(WorkerGameDeployRequest {
                build_plan: build_plan.clone(), built_outputs: outputs.clone(),
                loader_manifests: companion_manifests.clone(), preconditions,
            }).map_err(|error| error.to_string())?, &[])? )
        } else { None };
        Ok(AdapterBuildProduct { build_plan, outputs, deploy_plan, conflicts, companion_manifests })
    }
}

fn fill_default_game_settings(
    game_id: &str,
    settings_schema_version: u32,
    has_ue4ss_resource: bool,
    options: &mut Value,
) {
    // Migrated and newly registered games may not have persisted this
    // section yet. These two v1 contracts require both fields on the wire.
    if settings_schema_version == 1 && matches!(game_id, "game:drg" | "game:rogue-core") {
        if let Some(values) = options.as_object_mut() {
            values.entry("compression").or_insert_with(|| json!("none"));
            values.entry("ue4ssEnabled").or_insert_with(|| json!(has_ue4ss_resource));
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{fill_default_game_settings, selected_pak_root};

    #[test]
    fn pak_selection_requires_the_selected_variants_full_layout() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let descriptor = mintcat_game_drg::descriptor();
        let steam = descriptor.variants.iter().find(|v| v.variant_id == "steam").unwrap();
        let xbox = descriptor.variants.iter().find(|v| v.variant_id == "xbox").unwrap();
        let paks = root.join(&steam.paks_relative_path);
        let main = root.join(&steam.main_pak_relative_path);
        let mods = root.join(&steam.mod_pak_relative_path);
        let misplaced = root.join(main.file_name().unwrap());
        std::fs::create_dir_all(&paks).unwrap();
        for path in [&main, &mods, &misplaced] {
            std::fs::write(path, b"fixture").unwrap();
        }

        assert_eq!(selected_pak_root(&main, steam), Some(root));
        assert_eq!(selected_pak_root(&paks, steam), Some(root));
        assert_eq!(selected_pak_root(&main, xbox), None);
        assert_eq!(selected_pak_root(&mods, steam), None);
        assert_eq!(selected_pak_root(&misplaced, steam), None);
    }

    #[test]
    fn unsaved_game_settings_enable_ue4ss_only_when_resource_is_bundled() {
        let mut without_ue4ss = json!({});
        fill_default_game_settings("game:drg", 1, false, &mut without_ue4ss);
        assert_eq!(without_ue4ss, json!({"compression": "none", "ue4ssEnabled": false}));

        let mut with_ue4ss = json!({});
        fill_default_game_settings("game:rogue-core", 1, true, &mut with_ue4ss);
        assert_eq!(with_ue4ss, json!({"compression": "none", "ue4ssEnabled": true}));

        let mut explicit = json!({"compression": "zlib", "ue4ssEnabled": true});
        fill_default_game_settings("game:drg", 1, false, &mut explicit);
        assert_eq!(explicit, json!({"compression": "zlib", "ue4ssEnabled": true}));
    }
}
