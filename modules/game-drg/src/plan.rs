use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

use mintcat_game_api::{
    build_plan_hash, BuiltGameOutput, DeployPrecondition, GameBuildPlan, GameBuildStep,
    GameDeployFile, GameDeployPlan, GameOutputRole, GameSettingsSnapshot, LegacyFileCandidate,
    LegacyFileDisposition, LegacyInstallReport, PlannedGameInput, PlannedGameOutput,
    ValidatedGameInstallation, GAME_PLAN_SCHEMA_VERSION,
};
use mintcat_loader_ue4ss::{
    DeploymentContentKind, DeploymentManifest, is_empty_drg_paksync_receiver,
};
use mintcat_sdk::ArtifactRef;
use serde::{Deserialize, Serialize};

use crate::{
    descriptor::{descriptor, BINARIES_PATH, PAKS_PATH},
    installation::DrgVariant,
    DrgError, DRG_GAME_ID,
};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DrgCompression {
    None,
    Zlib,
}

impl DrgCompression {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Zlib => "zlib",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DrgSettings {
    pub compression: DrgCompression,
    pub ue4ss_enabled: bool,
}

impl Default for DrgSettings {
    fn default() -> Self {
        Self {
            compression: DrgCompression::None,
            ue4ss_enabled: true,
        }
    }
}

impl DrgSettings {
    pub fn snapshot(&self, revision: u64) -> Result<GameSettingsSnapshot, DrgError> {
        Ok(GameSettingsSnapshot::new(
            DRG_GAME_ID,
            1,
            revision,
            serde_json::to_value(self)?,
        )?)
    }

    pub fn from_snapshot(snapshot: &GameSettingsSnapshot) -> Result<Self, DrgError> {
        snapshot.verify()?;
        if snapshot.game_id != DRG_GAME_ID || snapshot.schema_version != 1 {
            return Err(DrgError::InvalidRequest(
                "settings snapshot is not DRG schema version 1".to_owned(),
            ));
        }
        Ok(serde_json::from_value(snapshot.options.clone())?)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DrgBuildPlanRequest {
    pub installation: ValidatedGameInstallation,
    pub profile_revision: u64,
    pub module_lock_digest: String,
    pub settings: GameSettingsSnapshot,
    pub base_game_artifact: ArtifactRef,
    pub patch_resource_lock_digest: Option<String>,
    pub ordered_inputs: Vec<PlannedGameInput>,
    #[serde(default)]
    pub room_sync_receiver_only: bool,
}

pub fn create_build_plan(request: DrgBuildPlanRequest) -> Result<GameBuildPlan, DrgError> {
    if request.installation.game_id != DRG_GAME_ID {
        return Err(DrgError::InvalidRequest(
            "installation belongs to a different game".to_owned(),
        ));
    }
    let variant = DrgVariant::from_id(&request.installation.variant_id)?;
    let settings = DrgSettings::from_snapshot(&request.settings)?;
    if request.room_sync_receiver_only
        && (variant != DrgVariant::Steam || !settings.ue4ss_enabled || !request.ordered_inputs.is_empty())
    {
        return Err(DrgError::InvalidRequest(
            "Room Pak Sync receiver-only installation requires DRG Steam, enabled UE4SS, and no enabled inputs".into(),
        ));
    }
    if !request.base_game_artifact.verified
        || request.base_game_artifact.digest != request.installation.fingerprint
        || request.base_game_artifact.size != request.installation.main_pak_size
    {
        return Err(DrgError::InvalidRequest(
            "base game artifact differs from the validated installation fingerprint".to_owned(),
        ));
    }
    if request.module_lock_digest.trim().is_empty() {
        return Err(DrgError::InvalidRequest(
            "module lock digest is required".to_owned(),
        ));
    }
    let patch_resource_lock_digest = request
        .patch_resource_lock_digest
        .filter(|digest| !digest.trim().is_empty());
    if request.room_sync_receiver_only && patch_resource_lock_digest.is_some() {
        return Err(DrgError::InvalidRequest(
            "DRG Room Pak Sync receiver cannot request a signed patch resource".into(),
        ));
    }
    let mut input_ids = BTreeSet::new();
    for input in &request.ordered_inputs {
        if input.input_id.trim().is_empty() || !input_ids.insert(input.input_id.clone()) {
            return Err(DrgError::InvalidRequest(format!(
                "duplicate or empty input id {}",
                input.input_id
            )));
        }
        if !input.artifact.verified {
            return Err(DrgError::InvalidRequest(format!(
                "input {} is not a verified artifact",
                input.input_id
            )));
        }
        if input.remote_game_key != "drg" {
            return Err(DrgError::InvalidRequest(format!(
                "input {} has non-DRG source game key {}",
                input.input_id, input.remote_game_key
            )));
        }
        if input.sync_to_room {
            if variant != DrgVariant::Steam {
                return Err(DrgError::InvalidRequest("Room Pak Sync is only supported on DRG Steam".into()));
            }
            if !settings.ue4ss_enabled {
                return Err(DrgError::InvalidRequest("Room Pak Sync requires UE4SS to be enabled".into()));
            }
            if input.audio_only_hint {
                return Err(DrgError::InvalidInput {
                    input_id: input.input_id.clone(),
                    reason: "Room Pak Sync does not support audio-only mods".into(),
                });
            }
        }
    }
    let variant_descriptor = descriptor()
        .variants
        .into_iter()
        .find(|candidate| candidate.variant_id == variant.id())
        .expect("descriptor contains every DRG variant");
    let ordered_ids = request
        .ordered_inputs
        .iter()
        .map(|input| input.input_id.clone())
        .collect::<Vec<_>>();
    let mut steps = Vec::new();
    let mut outputs = Vec::new();
    if !request.room_sync_receiver_only {
        steps.extend([
            GameBuildStep::InspectInputs {
                input_ids: ordered_ids.clone(),
            },
            GameBuildStep::GamePatch {
                patch_contract_version: u32::from(patch_resource_lock_digest.is_some()),
                base_game_artifact: request.base_game_artifact,
                resource_lock_digest: patch_resource_lock_digest.clone(),
            },
            GameBuildStep::UnrealPakBuild {
                input_ids: ordered_ids.clone(),
                content_prefix: "FSD".to_owned(),
                version: 11,
                compression: settings.compression.as_str().to_owned(),
            },
        ]);
        outputs.push(PlannedGameOutput {
            role: GameOutputRole::ModPak,
            target_relative_path: variant_descriptor.mod_pak_relative_path,
            owner: "game:drg/integration".to_owned(),
            executable: false,
        });
        if patch_resource_lock_digest.is_some() {
            outputs.push(PlannedGameOutput {
                role: GameOutputRole::HookDll,
                target_relative_path: format!("{BINARIES_PATH}/x3daudio1_7.dll"),
                owner: "game:drg/patch-resource".to_owned(),
                executable: true,
            });
        }
    }
    if settings.ue4ss_enabled {
        steps.push(GameBuildStep::LoaderPlan {
            input_ids: ordered_ids,
            loader_id: "mintcat.loader.ue4ss".to_owned(),
        });
    }
    let game_pak_stem = match variant {
        DrgVariant::Steam => "FSD-WindowsNoEditor",
        DrgVariant::Xbox => "FSD-WinGDK",
    };
    for input in &request.ordered_inputs {
        if input.audio_only_hint {
            outputs.push(PlannedGameOutput {
                role: GameOutputRole::AudioPak,
                target_relative_path: format!(
                    "{PAKS_PATH}/{}",
                    mintcat_integrator_core::audio_pak_filename(game_pak_stem, &input.display_name)
                ),
                owner: format!("game:drg/audio/{}", input.input_id),
                executable: false,
            });
        }
    }
    let mut output_targets = BTreeSet::new();
    for output in &outputs {
        if !output_targets.insert(output.target_relative_path.to_lowercase()) {
            return Err(DrgError::InvalidRequest(format!(
                "planned output target collision: {}",
                output.target_relative_path
            )));
        }
    }
    let mut plan = GameBuildPlan {
        schema_version: GAME_PLAN_SCHEMA_VERSION,
        plan_hash: String::new(),
        game_id: DRG_GAME_ID.to_owned(),
        variant_id: variant.id().to_owned(),
        game_fingerprint: request.installation.fingerprint,
        profile_revision: request.profile_revision,
        module_lock_digest: request.module_lock_digest,
        settings: request.settings,
        ordered_inputs: request.ordered_inputs,
        steps,
        outputs,
    };
    plan.plan_hash = build_plan_hash(&plan)?;
    Ok(plan)
}

pub(crate) fn is_room_sync_receiver_only(plan: &GameBuildPlan) -> Result<bool, DrgError> {
    if !matches!(&plan.steps[..], [GameBuildStep::LoaderPlan { input_ids, loader_id }]
        if input_ids.is_empty() && loader_id == "mintcat.loader.ue4ss")
    {
        return Ok(false);
    }
    if plan.variant_id != DrgVariant::Steam.id()
        || !DrgSettings::from_snapshot(&plan.settings)?.ue4ss_enabled
        || !plan.ordered_inputs.is_empty()
        || !plan.outputs.is_empty()
    {
        return Err(DrgError::InvalidRequest(
            "invalid DRG Room Pak Sync receiver-only build plan".into(),
        ));
    }
    Ok(true)
}

pub(crate) fn validate_receiver_manifests(manifests: &[DeploymentManifest]) -> Result<(), DrgError> {
    let [ue4ss, paksync] = manifests else {
        return Err(DrgError::InvalidRequest(
            "DRG Room Pak Sync receiver requires signed UE4SS and PakSync deployments".into(),
        ));
    };
    if !matches!(ue4ss.resource_locks.as_slice(), [lock] if lock.resource_id == "resource.ue4ss")
        || ue4ss.files.is_empty()
        || !is_empty_drg_paksync_receiver(paksync, BINARIES_PATH)
    {
        return Err(DrgError::InvalidRequest(
            "DRG Room Pak Sync receiver requires signed UE4SS, receiver-capable PakSync, and an empty Pak inventory".into(),
        ));
    }
    for (manifest, owner) in [(ue4ss, "game:drg/loader-resource"), (paksync, "game:drg/room-pak-sync")] {
        for file in &manifest.files {
            let relative = file.target_relative_path.strip_prefix(BINARIES_PATH).and_then(|path| path.strip_prefix('/'));
            if file.owner != owner
                || relative.is_none_or(|path| path.eq_ignore_ascii_case("x3daudio1_7.dll"))
                || !matches!(file.content_kind, DeploymentContentKind::SignedResource
                    | DeploymentContentKind::GeneratedSettings | DeploymentContentKind::RoomPakInventory)
            {
                return Err(DrgError::InvalidRequest(
                    "DRG Room Pak Sync receiver deployment contains a non-loader file".into(),
                ));
            }
        }
    }
    Ok(())
}

pub fn create_deploy_plan(
    build_plan: &GameBuildPlan,
    built_outputs: Vec<BuiltGameOutput>,
    loader_manifests: Vec<DeploymentManifest>,
    preconditions: BTreeMap<String, DeployPrecondition>,
) -> Result<GameDeployPlan, DrgError> {
    if build_plan.game_id != DRG_GAME_ID || build_plan.plan_hash != build_plan_hash(build_plan)? {
        return Err(DrgError::InvalidRequest(
            "build plan identity or hash is invalid".to_owned(),
        ));
    }
    let deployable_patch = build_plan.steps.iter().any(|step| {
        matches!(
            step,
            GameBuildStep::GamePatch {
                patch_contract_version: 1,
                resource_lock_digest: Some(_),
                ..
            }
        )
    });
    if is_room_sync_receiver_only(build_plan)? {
        if !built_outputs.is_empty() {
            return Err(DrgError::InvalidRequest(
                "DRG Room Pak Sync receiver cannot deploy integrated outputs".into(),
            ));
        }
        validate_receiver_manifests(&loader_manifests)?;
    } else if !deployable_patch {
        return Err(DrgError::InvalidRequest(
            "pack-only DRG build plan cannot become a deployment plan without a signed patch resource"
                .to_owned(),
        ));
    }
    let mut files = Vec::new();
    for output in built_outputs {
        let precondition = find_precondition(&preconditions, &output.target_relative_path)?;
        files.push(GameDeployFile {
            target_relative_path: output.target_relative_path,
            artifact: output.artifact,
            owner: output.owner,
            executable: output.executable,
            precondition,
            approval_kinds: if output.executable {
                vec!["native-code-execution".to_owned()]
            } else {
                Vec::new()
            },
        });
    }
    for manifest in loader_manifests {
        if manifest.game_id != DRG_GAME_ID {
            return Err(DrgError::InvalidRequest(format!(
                "loader manifest belongs to {}",
                manifest.game_id
            )));
        }
        for deployment in manifest.files {
            let precondition = find_precondition(&preconditions, &deployment.target_relative_path)?;
            let approval_kinds = manifest
                .approval_requirements
                .iter()
                .filter(|approval| approval.target_relative_path == deployment.target_relative_path)
                .map(|approval| {
                    serde_json::to_value(&approval.risk)
                        .expect("risk enum serializes")
                        .as_str()
                        .expect("risk enum serializes to string")
                        .to_owned()
                })
                .collect();
            files.push(GameDeployFile {
                target_relative_path: deployment.target_relative_path,
                artifact: deployment.artifact,
                owner: deployment.owner,
                executable: deployment.executable,
                precondition,
                approval_kinds,
            });
        }
    }
    let plan = GameDeployPlan {
        schema_version: GAME_PLAN_SCHEMA_VERSION,
        game_id: DRG_GAME_ID.to_owned(),
        variant_id: build_plan.variant_id.clone(),
        game_fingerprint: build_plan.game_fingerprint.clone(),
        profile_revision: build_plan.profile_revision,
        build_plan_hash: build_plan.plan_hash.clone(),
        module_lock_digest: build_plan.module_lock_digest.clone(),
        files,
    };
    plan.validate()?;
    Ok(plan)
}

pub fn detect_legacy_install(
    root: &Path,
    variant: DrgVariant,
) -> Result<LegacyInstallReport, DrgError> {
    let variant_descriptor = descriptor()
        .variants
        .into_iter()
        .find(|candidate| candidate.variant_id == variant.id())
        .expect("descriptor contains every DRG variant");
    let mut files = Vec::new();
    for relative in [
        "FSD/Content/Paks/mods_P.pak",
        variant_descriptor.mod_pak_relative_path.as_str(),
        "FSD/Binaries/Win64/x3daudio1_7.dll",
        "FSD/Binaries/Win64/UE4SS.dll",
        "FSD/Binaries/Win64/dwmapi.dll",
        "FSD/Binaries/Win64/ue4ss/UE4SS-settings.ini",
    ] {
        if legacy_file_type(root, relative)?.is_some_and(|kind| kind.is_file()) {
            files.push(LegacyFileCandidate {
                relative_path: relative.to_owned(),
                disposition: LegacyFileDisposition::TakeoverRequired,
                reason:
                    "recognized legacy Mint/Mintcat output; backup and approve before replacement"
                        .to_owned(),
            });
        }
    }
    let paks = root.join(PAKS_PATH);
    if legacy_file_type(root, PAKS_PATH)?.is_some_and(|kind| kind.is_dir()) {
        let mut entries = fs::read_dir(&paks)
            .map_err(|source| DrgError::Io {
                scope: format!("reading legacy DRG PAK directory {}", paks.display()),
                source,
            })?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|source| DrgError::Io {
                scope: format!("reading legacy DRG PAK entries {}", paks.display()),
                source,
            })?;
        entries.sort_by_key(|entry| entry.file_name().to_string_lossy().to_lowercase());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry
                .file_type()
                .map_err(|source| DrgError::Io {
                    scope: format!("inspecting legacy DRG entry {}", entry.path().display()),
                    source,
                })?
                .is_file()
                && name.contains("_audio_")
                && name.ends_with("_P.pak")
            {
                files.push(LegacyFileCandidate {
                    relative_path: format!("{PAKS_PATH}/{name}"),
                    disposition: LegacyFileDisposition::ForeignPreserved,
                    reason: "legacy name pattern alone does not prove receipt ownership".to_owned(),
                });
            }
        }
    }
    detect_legacy_ue4ss_mods(root, &mut files)?;
    files.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
    Ok(LegacyInstallReport {
        game_id: DRG_GAME_ID.to_owned(),
        variant_id: variant.id().to_owned(),
        requires_approval: files
            .iter()
            .any(|file| file.disposition == LegacyFileDisposition::TakeoverRequired),
        files,
    })
}

fn detect_legacy_ue4ss_mods(
    root: &Path,
    files: &mut Vec<LegacyFileCandidate>,
) -> Result<(), DrgError> {
    const MODS_RELATIVE: &str = "FSD/Binaries/Win64/ue4ss/mods";
    if !legacy_file_type(root, MODS_RELATIVE)?.is_some_and(|kind| kind.is_dir()) {
        return Ok(());
    }
    let mods = root.join(MODS_RELATIVE);
    let scan_error = |source| DrgError::Io {
        scope: format!("reading legacy DRG UE4SS mods directory {}", mods.display()),
        source,
    };
    for entry in fs::read_dir(&mods).map_err(scan_error)? {
        let entry = entry.map_err(scan_error)?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !legacy_file_type(&mods, name)?.is_some_and(|kind| kind.is_dir()) {
            continue;
        }
        let mod_dir = entry.path();
        for entry_point in ["main.dll", "js/main.js", "scripts/main.lua", "dlls/main.dll"] {
            // The stock UE4SSL resource binds exactly these two entry points.
            // They are loader files, not leftover profile mods. An unrelated
            // entry point in either directory still needs to be reported.
            if (name.eq_ignore_ascii_case("UE4SSL.JavaScript") && entry_point == "main.dll")
                || (name.eq_ignore_ascii_case("UE4SSL.JavaScript.Framework")
                    && entry_point == "js/main.js")
            {
                continue;
            }
            if legacy_file_type(&mod_dir, entry_point)?.is_some_and(|kind| kind.is_file()) {
                files.push(LegacyFileCandidate {
                    relative_path: format!("{MODS_RELATIVE}/{name}/{entry_point}"),
                    disposition: LegacyFileDisposition::ForeignPreserved,
                    reason: "UE4SS mod entry point; legacy Mintcat ownership is unverified"
                        .to_owned(),
                });
            }
        }
    }
    Ok(())
}

// Check every component, not just the leaf: a real file below a symlinked
// `mods` or `js` directory is not evidence about this game installation.
fn legacy_file_type(root: &Path, relative: &str) -> Result<Option<fs::FileType>, DrgError> {
    let mut path = root.to_path_buf();
    let mut components = Path::new(relative).components();
    loop {
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(source) => {
                return Err(DrgError::Io {
                    scope: format!("inspecting legacy DRG path {}", path.display()),
                    source,
                });
            }
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Ok(None);
            }
        }
        let kind = metadata.file_type();
        if kind.is_symlink() {
            return Ok(None);
        }
        match components.next() {
            Some(component) if kind.is_dir() => path.push(component),
            Some(_) => return Ok(None),
            None => return Ok(Some(kind)),
        }
    }
}

fn find_precondition(
    preconditions: &BTreeMap<String, DeployPrecondition>,
    path: &str,
) -> Result<DeployPrecondition, DrgError> {
    let key = path.to_lowercase();
    preconditions.get(&key).cloned().ok_or_else(|| {
        DrgError::InvalidRequest(format!("deploy precondition is missing for {path}"))
    })
}
