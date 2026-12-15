//! Unreal input and UE4SS planning called explicitly by Unreal game workers.
use std::{collections::{BTreeMap, BTreeSet}, error::Error, io, path::PathBuf};

use mintcat_game_api::{
    GameBuildProgress, GameContractError, GameDescriptor, GameInputFormat, WorkerGameBuildRequest,
    WorkerGameConflict, WorkerGamePreparationResponse,
};
use mintcat_loader_ue4ss::{
    DeploymentContentKind, JsDeploymentRequest, JsInputFormat, LoaderLimits, ResourceDeploymentRequest,
    ResourceFileBinding, Ue4ssLoader, Ue4ssSettings, DRG_PAKSYNC_RESOURCE_ID,
};
use mintcat_runtime_artifacts::{ArtifactGrant, ArtifactStore, ModuleLease, WorkerModuleGrant};
use mintcat_runtime_kernel::{filesystem_details, volume_for_path};
use mintcat_sdk::{worker_app_error, AppError, WorkerRequest, WORKER_WORKSPACE_ENV};
use serde::Deserialize;

use crate::{
    input::{MaterializedInputs, RoomPakRequest},
    resolve_claims, UnrealEngineError, UnrealInput, UnrealInputFormat, UnrealPakEngine,
};

pub(crate) fn io_source<'a>(mut error: &'a (dyn Error + 'static)) -> Option<&'a io::Error> {
    loop {
        if let Some(source) = error.downcast_ref::<io::Error>() {
            return Some(source);
        }
        error = error.source()?;
    }
}

/// Only the worker workspace is writable during a build. Read failures may
/// instead concern a borrowed game or mod file, so don't infer their volume.
pub fn build_io_error(request_id: &str, error: &(dyn Error + 'static)) -> Option<Box<AppError>> {
    let source = io_source(error)?;
    let mut details = filesystem_details("pack", None, source);
    let (code, key) = match details["reason"].as_str()? {
        "insufficient_space" | "quota_exceeded" => {
            if let Some(volume) = std::env::var_os(WORKER_WORKSPACE_ENV)
                .and_then(|root| volume_for_path(&PathBuf::from(root)))
            {
                details["volume"] = volume.into();
            }
            ("INSUFFICIENT_SPACE", "storage.insufficient_space")
        }
        "permission_denied" => ("PERMISSION_DENIED", "storage.permission_denied"),
        _ if source.raw_os_error().is_none() => return None,
        _ => ("IO_ERROR", "storage.io_error"),
    };
    Some(worker_app_error(request_id, code, key, details))
}

fn input_error(error: impl Error + Send + Sync + 'static) -> GameContractError {
    GameContractError::Input(Box::new(error))
}

pub fn prepare(
    request: &WorkerRequest,
    params: WorkerGameBuildRequest,
    descriptor: &GameDescriptor,
    settings: Ue4ssSettings,
    engine: &UnrealPakEngine,
    artifacts: &ArtifactStore,
    report: &dyn Fn(GameBuildProgress),
) -> Result<WorkerGamePreparationResponse, GameContractError> {
    if params.plan.game_id != descriptor.game_id
        || params.plan.plan_hash != mintcat_game_api::build_plan_hash(&params.plan)?
    {
        return Err(GameContractError::Invalid("game build plan identity or hash is invalid".into()));
    }
    let loader_enabled = params
        .plan
        .settings
        .options
        .get("ue4ssEnabled")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(|| {
            GameContractError::Invalid("game settings do not declare ue4ssEnabled".to_owned())
        })?;
    let drg = descriptor.game_id == "game:drg";
    let drg_steam = drg && params.plan.variant_id == "steam";
    let room_selected = params.plan.ordered_inputs.iter().any(|input| input.sync_to_room);
    if room_selected && !drg_steam {
        return Err(GameContractError::Invalid("Room Pak Sync is only supported on DRG Steam".into()));
    }
    if room_selected && !loader_enabled {
        return Err(GameContractError::Invalid("Room Pak Sync requires UE4SS to be enabled".into()));
    }
    if let Some(input) = params.plan.ordered_inputs.iter().find(|input| input.sync_to_room && input.audio_only_hint) {
        return Err(GameContractError::Invalid(format!("Room Pak Sync input {} is audio-only", input.input_id)));
    }
    let resources = if loader_enabled {
        load_resources(params.resources, drg_steam)?
    } else {
        GameResources::default()
    };
    if room_selected && resources.ue4ss.is_none() {
        return Err(GameContractError::Invalid("Room Pak Sync requires the signed UE4SS resource".into()));
    }
    if room_selected && resources.paksync.is_none() {
        return Err(GameContractError::Invalid(format!("Room Pak Sync requires signed {DRG_PAKSYNC_RESOURCE_ID}")));
    }
    let loader = Ue4ssLoader::new(artifacts.clone(), LoaderLimits::default())
        .map_err(input_error)?;
    let inputs = params
        .inputs
        .iter()
        .map(|input| {
            let grant = ArtifactGrant::from_worker_request(request, &input.grant_id)
                .map_err(input_error)?;
            Ok((input.input_id.as_str(), (input, grant)))
        })
        .collect::<Result<BTreeMap<_, _>, GameContractError>>()?;
    let workspace = engine.workspace().map_err(input_error)?;
    let mut materialized = MaterializedInputs::new(engine.limits, params.plan.ordered_inputs.len());
    let mut room_paks = Vec::new();
    let mut reused_pak_digests = BTreeSet::new();
    let mut companion_manifests = Vec::new();
    for (index, input) in params.plan.ordered_inputs.iter().enumerate() {
        if input.audio_only_hint {
            continue;
        }
        report(GameBuildProgress::Scan(index));
        let (binding, grant) = inputs.get(input.input_id.as_str()).ok_or_else(|| {
            GameContractError::Invalid(format!("input {} has no authorized grant", input.input_id))
        })?;
        if !input.artifact.verified || grant.descriptor.digest != input.artifact.digest
            || grant.descriptor.size != input.artifact.size
        {
            return Err(GameContractError::Invalid(format!("grant for input {} differs from the build plan", input.input_id)));
        }
        let format = match input.format {
            GameInputFormat::Pak => UnrealInputFormat::Pak,
            GameInputFormat::Zip => UnrealInputFormat::Zip,
            GameInputFormat::DirectorySnapshot => UnrealInputFormat::DirectorySnapshot,
        };
        let unreal = UnrealInput {
            input_id: input.input_id.clone(),
            artifact: grant,
            format,
            content_prefix: (drg && format == UnrealInputFormat::DirectorySnapshot).then(|| "FSD".into()),
        };
        let loader_request = |format| JsDeploymentRequest {
            game_id: descriptor.game_id.clone(),
            owner: format!("{}/loader/{}", descriptor.game_id, input.input_id),
            mod_id: binding.mod_id.replace(':', "-"),
            input_id: input.input_id.clone(),
            artifact: grant,
            format,
        };
        let room = input.sync_to_room.then_some(RoomPakRequest {
            artifacts,
            input: &input.artifact,
            display_name: &input.display_name,
        });
        let mut inspected = match materialized.open_game_input(unreal, workspace.path(), drg, room) {
            Err(error) if io_source(&error).is_some() => return Err(input_error(error)),
            result => result,
        };
        if input.sync_to_room {
            let room_error = |detail: &dyn std::fmt::Display| {
                GameContractError::Invalid(format!("Room Pak Sync input {}: {detail}", input.input_id))
            };
            match &mut inspected {
                Ok(paks) => room_paks.append(paks),
                Err(UnrealEngineError::ZipPakCount { found: 0, .. }) => {
                    return Err(room_error(&"ZIP has no integrated PAK payload"));
                }
                Err(error) => return Err(room_error(error)),
            }
            if format == UnrealInputFormat::Pak {
                reused_pak_digests.insert(input.artifact.digest.as_str());
            }
        }
        match inspected {
            Ok(_) => match input.format {
                GameInputFormat::Zip if loader_enabled => {
                    companion_manifests.extend(loader.plan_zip_mods(loader_request(JsInputFormat::Zip))
                        .map_err(input_error)?);
                }
                GameInputFormat::DirectorySnapshot => {
                    let inspected = materialized.inspections.last().expect("input was just inspected");
                    let has_game_content = !inspected.files.is_empty() || !inspected.pak_containers.is_empty();
                    if loader_enabled || !has_game_content {
                        let js = loader.plan_optional_js_mod(loader_request(JsInputFormat::DirectorySnapshot))
                            .map_err(input_error)?;
                        if !has_game_content && js.is_none() {
                            return Err(GameContractError::Invalid(format!(
                                "directory input {} has no integrated assets, PAKs, or js/main.js mod tree", input.input_id
                            )));
                        }
                        if !loader_enabled {
                            return Err(GameContractError::Invalid(format!(
                                "input {} requires UE4SS, but it is disabled", input.input_id
                            )));
                        }
                        companion_manifests.extend(js);
                    }
                }
                _ => {}
            },
            Err(pak_error) => {
                let manifests = match (input.format, &pak_error) {
                    (GameInputFormat::Zip, UnrealEngineError::ZipPakCount { found: 0, .. }) => {
                        loader.plan_zip_mods(loader_request(JsInputFormat::Zip))
                    }
                    (GameInputFormat::DirectorySnapshot, _) => loader
                        .plan_js_mod(loader_request(JsInputFormat::DirectorySnapshot))
                        .map(|manifest| vec![manifest]),
                    _ => return Err(input_error(pak_error)),
                }
                .map_err(|loader_error| {
                    if io_source(&loader_error).is_some() {
                        return input_error(loader_error);
                    }
                    GameContractError::Invalid(format!(
                        "invalid game input: {pak_error}; {loader_error}"
                    ))
                })?;
                if manifests.is_empty() {
                    return Err(GameContractError::Invalid(format!(
                        "invalid game input: {pak_error}; ZIP has neither a root main.dll nor a js/main.js mod tree"
                    )));
                }
                if !loader_enabled {
                    return Err(GameContractError::Invalid(format!(
                        "input {} requires UE4SS, but it is disabled",
                        input.input_id,
                    )));
                }
                companion_manifests.extend(manifests);
            }
        }
    }
    if loader_enabled {
        report(GameBuildProgress::Loader);
        let package = resources.ue4ss.map(|index| &resources.packages[index]).ok_or_else(|| {
            GameContractError::Invalid(
                "UE4SS is enabled but its signed data is absent from the game bundle".to_owned(),
            )
        })?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Binding {
            package_path: String,
            target_relative_path: String,
            media_type: Option<String>,
        }
        let bundled = mintcat_game_api::bundled_resources(&package.module().manifest)?
            .into_iter().find(|resource| resource.resource_id == "resource.ue4ss");
        let bindings: Vec<Binding> = if let Some(resource) = bundled {
            resource.deployment_bindings.into_iter().map(|binding| Binding {
                package_path: binding.package_path, target_relative_path: binding.target_relative_path,
                media_type: binding.media_type,
            }).collect()
        } else {
            serde_json::from_value(package.module().manifest.contributes.get("deploymentBindings").cloned()
                .ok_or_else(|| GameContractError::Invalid("signed historical UE4SS resource omits deploymentBindings".into()))?)?
        };
        companion_manifests.insert(
            0,
            loader
                .plan_resource_package(ResourceDeploymentRequest {
                    game_id: descriptor.game_id.clone(),
                    owner: format!("{}/loader-resource", descriptor.game_id),
                    package,
                    files: bindings
                        .into_iter()
                        .map(|binding| ResourceFileBinding {
                            package_path: binding.package_path,
                            target_relative_path: binding.target_relative_path,
                            media_type: binding.media_type,
                        })
                        .collect(),
                    settings,
                })
                .map_err(input_error)?,
        );
        if let Some(index) = resources.paksync {
            companion_manifests.push(loader.plan_drg_room_pak_sync(&resources.packages[index], room_paks)
                .map_err(input_error)?);
        }
    }
    let variant = descriptor
        .variants
        .iter()
        .find(|variant| variant.variant_id == params.plan.variant_id)
        .ok_or_else(|| {
            GameContractError::Invalid("variant is absent from the signed descriptor".to_owned())
        })?;
    let mut grants = BTreeMap::new();
    for manifest in &mut companion_manifests {
        for file in &mut manifest.files {
            file.target_relative_path = format!(
                "{}/{}",
                variant.binaries_relative_path, file.target_relative_path
            );
            if file.content_kind == DeploymentContentKind::RoomPak
                && reused_pak_digests.contains(file.artifact.digest.as_str())
            {
                // The host already owns this exact verified input artifact.
                continue;
            }
            if !grants.contains_key(&file.artifact.digest) {
                let grant = artifacts
                    .grant_blob(&file.artifact)
                    .map_err(input_error)?;
                grants.insert(file.artifact.digest.clone(), grant.descriptor);
            }
        }
        for approval in &mut manifest.approval_requirements {
            approval.target_relative_path = format!(
                "{}/{}",
                variant.binaries_relative_path, approval.target_relative_path
            );
        }
    }
    report(GameBuildProgress::Conflicts);
    let conflicts = resolve_claims(&materialized)
        .filter_map(|(_, conflict)| conflict)
        .map(|conflict| WorkerGameConflict {
            relative_path: conflict.relative_path,
            winner_input_id: conflict.winner_input_id,
            shadowed_input_ids: conflict.shadowed_input_ids,
        })
        .collect();
    Ok(WorkerGamePreparationResponse {
        conflicts,
        companion_manifests,
        grants: grants.into_values().collect(),
    })
}

#[derive(Default)]
struct GameResources {
    packages: Vec<ModuleLease>,
    ue4ss: Option<usize>,
    paksync: Option<usize>,
}

fn load_resources(
    grants: Vec<WorkerModuleGrant>,
    drg_steam: bool,
) -> Result<GameResources, GameContractError> {
    let mut result = GameResources::default();
    for grant in grants {
        let bundled = mintcat_game_api::bundled_resources(&grant.manifest)?;
        let ue4ss = grant.manifest.id == "resource.ue4ss"
            || bundled.iter().any(|resource| resource.resource_id == "resource.ue4ss");
        let paksync = drg_steam && bundled.iter().any(|resource| resource.resource_id == DRG_PAKSYNC_RESOURCE_ID);
        if !ue4ss && !paksync {
            continue;
        }
        let index = result.packages.len();
        if (ue4ss && result.ue4ss.replace(index).is_some())
            || (paksync && result.paksync.replace(index).is_some())
        {
            return Err(GameContractError::Invalid("multiple signed providers for a game loader resource".into()));
        }
        result.packages.push(ModuleLease::from_worker_grant(grant)
            .map_err(|error| GameContractError::Invalid(format!("verifying signed game loader resource: {error}")))?);
    }
    Ok(result)
}
