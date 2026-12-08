use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{Cursor, Write},
    path::{Path, PathBuf},
};

use mintcat_game_api::{
    group_preconditions, BuiltGameOutput, DeployPrecondition, DiscoveryConfidence, GameInputFormat,
    GameOutputRole, GameSettingsSnapshot, LegacyFileDisposition, PlannedGameInput, RunningProcess,
};
use mintcat_integrator_core::uasset_utils::asset_registry::{AssetRegistry, Writable};
use mintcat_runtime_artifacts::{ArtifactGrant, ArtifactStore, TrustStore};
use mintcat_runtime_kernel::{RuntimeEnvironment, RuntimePaths};
use mintcat_sdk::ArtifactRef;
use mintcat_unreal_pak::{normalize_entry_path, PakArchive, PakBuildTarget, PakBundleWriter};
use serde_json::json;
use tempfile::{tempdir, TempDir};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

use super::*;
use crate::{
    builder::validate_patch_archive,
    descriptor::{STEAM_MAIN_PAK, STEAM_MOD_PAK},
};

struct Fixture {
    _sandbox: TempDir,
    root: PathBuf,
    store: ArtifactStore,
    builder: DrgBuilder,
}

impl Fixture {
    fn new() -> Self {
        let sandbox = tempdir().unwrap();
        let layout = RuntimePaths::new(sandbox.path().join("runtime"))
            .unwrap()
            .initialize(RuntimeEnvironment::Test)
            .unwrap();
        let store = ArtifactStore::from_layout(
            &layout,
            RuntimeEnvironment::Test,
            "x86_64-pc-windows-msvc",
            "1",
            TrustStore::default(),
        )
        .unwrap();
        let root = sandbox.path().join("game");
        fs::create_dir_all(root.join("FSD/Content/Paks")).unwrap();
        fs::create_dir_all(root.join("FSD/Binaries/Win64")).unwrap();
        fs::write(root.join(STEAM_MAIN_PAK), base_pak()).unwrap();
        let builder = DrgBuilder::open(
            store.clone(),
            sandbox.path().join("staging"),
            DrgBuildLimits::default(),
        )
        .unwrap();
        Self {
            _sandbox: sandbox,
            root,
            store,
            builder,
        }
    }

    fn blob(&self, bytes: &[u8], media_type: &str) -> (ArtifactRef, ArtifactGrant) {
        let artifact = self
            .store
            .publish_blob_reader(&mut Cursor::new(bytes), Some(media_type.to_owned()))
            .unwrap();
        let grant = self.store.grant_blob(&artifact).unwrap();
        (artifact, grant)
    }

    fn installation_and_base(
        &self,
    ) -> (
        mintcat_game_api::ValidatedGameInstallation,
        ArtifactRef,
        ArtifactGrant,
    ) {
        let installation = validate_installation(&self.root, DrgVariant::Steam).unwrap();
        let bytes = fs::read(self.root.join(STEAM_MAIN_PAK)).unwrap();
        let (artifact, grant) = self.blob(&bytes, "application/vnd.unreal.pak");
        assert_eq!(artifact.digest, installation.fingerprint);
        (installation, artifact, grant)
    }
}

pub(super) fn base_pak() -> Vec<u8> {
    let mut registry = Vec::new();
    AssetRegistry::empty().write(&mut registry).unwrap();
    pak(&[("FSD/AssetRegistry.bin", &registry)])
}

pub(super) fn pak(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer =
        PakBundleWriter::new(Cursor::new(Vec::new()), &[], &PakBuildTarget::default()).unwrap();
    for (path, content) in files {
        writer.write_file(path, content).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn planned_input(id: &str, artifact: ArtifactRef) -> PlannedGameInput {
    PlannedGameInput {
        input_id: id.to_owned(),
        display_name: format!("Mod {id}"),
        source_id: "modio".to_owned(),
        remote_game_key: "drg".to_owned(),
        remote_mod_id: "12345".to_owned(),
        format: GameInputFormat::Pak,
        artifact,
        audio_only_hint: false,
    }
}

fn build_plan(
    installation: mintcat_game_api::ValidatedGameInstallation,
    base: ArtifactRef,
    settings: DrgSettings,
    patch: Option<String>,
    inputs: Vec<PlannedGameInput>,
) -> mintcat_game_api::GameBuildPlan {
    create_build_plan(DrgBuildPlanRequest {
        installation,
        profile_revision: 19,
        module_lock_digest: "sha256:module-lock".to_owned(),
        settings: settings.snapshot(7).unwrap(),
        base_game_artifact: base,
        patch_resource_lock_digest: patch,
        ordered_inputs: inputs,
    })
    .unwrap()
}

fn read_pak_file(store: &ArtifactStore, artifact: &ArtifactRef, normalized_path: &str) -> Vec<u8> {
    let grant = store.grant_blob(artifact).unwrap();
    let mut reader = grant.open_read().unwrap();
    let archive = PakArchive::open(&mut reader).unwrap();
    let stored = archive
        .metadata()
        .files
        .iter()
        .find(|stored| {
            normalize_entry_path(&archive.metadata().mount_point, stored)
                .is_ok_and(|path| path.eq_ignore_ascii_case(normalized_path))
        })
        .unwrap()
        .clone();
    let mut bytes = Vec::new();
    archive
        .read_file_to(&stored, &mut reader, &mut bytes)
        .unwrap();
    bytes
}

pub(super) fn zip(path: &Path, files: &[(&str, &[u8])]) {
    let file = File::create(path).unwrap();
    let mut writer = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, bytes) in files {
        writer.start_file(*name, options).unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap();
}

#[test]
fn native_only_zip_requires_ue4ss_instead_of_a_pak() {
    use mintcat_engine_unreal_pak::{game_inputs, UnrealEngineLimits, UnrealPakEngine};
    use mintcat_game_api::{WorkerGameBuildRequest, WorkerInputGrant};
    use mintcat_loader_ue4ss::Ue4ssSettings;
    use mintcat_sdk::{WorkerRequest, WorkerRequestKind};

    let fixture = Fixture::new();
    let (installation, base, base_grant) = fixture.installation_and_base();
    let mut dll = [0_u8; 88];
    dll[..2].copy_from_slice(b"MZ");
    dll[0x3c] = 64;
    dll[64..68].copy_from_slice(b"PE\0\0");
    dll[87] = 0x20;
    let path = fixture._sandbox.path().join("native.zip");
    zip(&path, &[("main.dll", &dll), ("config.txt", b"settings")]);
    let (artifact, grant) = fixture.blob(&fs::read(path).unwrap(), "application/zip");
    let mut input = planned_input("native", artifact);
    input.format = GameInputFormat::Zip;
    let plan = build_plan(
        installation,
        base,
        DrgSettings {
            ue4ss_enabled: false,
            ..DrgSettings::default()
        },
        None,
        vec![input],
    );
    let params = WorkerGameBuildRequest {
        plan,
        base_grant_id: base_grant.descriptor.grant_id.clone(),
        dependencies: Vec::new(),
        inputs: vec![WorkerInputGrant {
            input_id: "native".to_owned(),
            mod_id: "native".to_owned(),
            grant_id: grant.descriptor.grant_id.clone(),
        }],
        patch_package: None,
        patch_archive_path: None,
        resources: Vec::new(),
    };
    let request = WorkerRequest {
        id: "native-only-zip".to_owned(),
        kind: WorkerRequestKind::Invoke,
        contract_id: None,
        contract_version: None,
        method: Some("build.prepare".to_owned()),
        params: serde_json::Value::Null,
        grants: vec![base_grant.descriptor.clone(), grant.descriptor.clone()],
    };
    let engine = UnrealPakEngine::open(
        fixture.store.clone(),
        fixture._sandbox.path().join("engine"),
        UnrealEngineLimits::default(),
    )
    .unwrap();
    let error = game_inputs::prepare(
        &request,
        params,
        &descriptor(),
        Ue4ssSettings::deep_rock_galactic(),
        &engine,
        &fixture.store,
        &|_| {},
    )
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("native requires UE4SS, but it is disabled"),
        "{error}"
    );
}

#[test]
fn discovers_validates_and_guards_exact_drg_processes() {
    let fixture = Fixture::new();
    let candidates =
        discover_roots([(fixture.root.clone(), DiscoveryConfidence::UserSelected)]).unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].variant_id, "steam");

    let validated = validate_installation(&fixture.root, DrgVariant::Steam).unwrap();
    assert_eq!(validated.main_pak_relative_path, STEAM_MAIN_PAK);
    assert_eq!(validated.target, "x86_64-pc-windows-msvc");
    let (root, variant) = validate_main_pak_path(&fixture.root.join(STEAM_MAIN_PAK)).unwrap();
    assert_eq!(
        root.canonicalize().unwrap(),
        fixture.root.canonicalize().unwrap()
    );
    assert_eq!(variant, DrgVariant::Steam);
    assert!(DrgVariant::from_main_pak(Path::new("Unknown.pak")).is_err());

    ensure_not_running(
        DrgVariant::Steam,
        &[RunningProcess {
            pid: 10,
            executable_name: "Unrelated.exe".to_owned(),
        }],
    )
    .unwrap();
    assert!(ensure_not_running(
        DrgVariant::Steam,
        &[RunningProcess {
            pid: 11,
            executable_name: "fsd-win64-shipping.exe".to_owned(),
        }],
    )
    .is_err());
}

#[test]
fn builds_a_legacy_compatible_mod_pak_from_a_gbk_zip() {
    let fixture = Fixture::new();
    let (installation, base, base_grant) = fixture.installation_and_base();
    let mod_bytes = pak(&[(
        "FSD/Content/Mods/Example/payload.bin",
        b"representative mod",
    )]);
    let zip_path = fixture.root.join("legacy.zip");
    let placeholder = "legacy01.pak";
    let gbk_name = b"\xc4\xa3\xd7\xe9\xb1\xb8\xb5\xaf.pak";
    zip(&zip_path, &[(placeholder, &mod_bytes)]);
    let mut zip_bytes = fs::read(zip_path).unwrap();
    let names: Vec<_> = zip_bytes
        .windows(placeholder.len())
        .enumerate()
        .filter_map(|(offset, name)| (name == placeholder.as_bytes()).then_some(offset))
        .collect();
    assert_eq!(names.len(), 2); // Local and central ZIP headers.
    for offset in names {
        zip_bytes[offset..offset + gbk_name.len()].copy_from_slice(gbk_name);
    }
    let (mod_artifact, mod_grant) = fixture.blob(&zip_bytes, "application/zip");
    let mut input = planned_input("mod-a", mod_artifact);
    input.format = GameInputFormat::Zip;
    let plan = build_plan(
        installation,
        base,
        DrgSettings {
            compression: DrgCompression::Zlib,
            ue4ss_enabled: false,
        },
        None,
        vec![input],
    );

    let result = fixture
        .builder
        .build(DrgBuildRequest {
            plan: &plan,
            base_game_artifact: &base_grant,
            inputs: vec![DrgBuildInput {
                input_id: "mod-a".to_owned(),
                artifact: &mod_grant,
            }],
            patch_package: None,
        }, &|_| {})
        .unwrap();

    assert_eq!(result.outputs.len(), 1);
    assert_eq!(result.outputs[0].target_relative_path, STEAM_MOD_PAK);
    assert_eq!(result.manifest.plan_hash, plan.plan_hash);
    let metadata = &result.manifest.pak_metadata[STEAM_MOD_PAK];
    assert_eq!(metadata.codecs, [mintcat_unreal_pak::PakCodec::Zlib]);
    assert_eq!(metadata.mount_point, "../../../");
    assert_eq!(
        read_pak_file(
            &fixture.store,
            &result.outputs[0].artifact,
            "FSD/Content/Mods/Example/payload.bin"
        ),
        b"representative mod"
    );
    assert!(!read_pak_file(
        &fixture.store,
        &result.outputs[0].artifact,
        "FSD/AssetRegistry.bin"
    )
    .is_empty());
}

#[test]
fn compatibility_build_error_identifies_the_mod_and_its_invalid_asset() {
    let fixture = Fixture::new();
    let (installation, base, base_grant) = fixture.installation_and_base();
    let asset = "FSD/Content/Mods/Example/Broken.uasset";
    let mod_bytes = pak(&[
        (asset, b"not an Unreal asset"),
        ("FSD/Content/Mods/Example/Broken.uexp", b"invalid export"),
    ]);
    let (mod_artifact, mod_grant) = fixture.blob(&mod_bytes, "application/vnd.unreal.pak");
    let plan = build_plan(
        installation,
        base,
        DrgSettings {
            compression: DrgCompression::None,
            ue4ss_enabled: false,
        },
        None,
        vec![planned_input("mod-a", mod_artifact)],
    );

    let error = fixture
        .builder
        .build(DrgBuildRequest {
            plan: &plan,
            base_game_artifact: &base_grant,
            inputs: vec![DrgBuildInput {
                input_id: "mod-a".to_owned(),
                artifact: &mod_grant,
            }],
            patch_package: None,
        }, &|_| {})
        .unwrap_err();
    let message = error.to_string();
    assert!(message.contains("Mod mod-a") && message.contains(asset), "{message}");
}

#[test]
fn settings_are_game_bound_and_deployment_requires_the_signed_patch_plan() {
    let fixture = Fixture::new();
    let (installation, base, _) = fixture.installation_and_base();
    let pack_only = build_plan(
        installation.clone(),
        base.clone(),
        DrgSettings::default(),
        None,
        Vec::new(),
    );
    assert!(create_deploy_plan(&pack_only, Vec::new(), Vec::new(), BTreeMap::new()).is_err());

    let rc_settings = GameSettingsSnapshot::new(
        "game:rogue-core",
        1,
        7,
        json!({"compression": "none", "ue4ssEnabled": true}),
    )
    .unwrap();
    let cross_game = create_build_plan(DrgBuildPlanRequest {
        installation: installation.clone(),
        profile_revision: 19,
        module_lock_digest: "sha256:module-lock".to_owned(),
        settings: rc_settings,
        base_game_artifact: base.clone(),
        patch_resource_lock_digest: None,
        ordered_inputs: Vec::new(),
    });
    assert!(cross_game.is_err());

    let installable = build_plan(
        installation,
        base,
        DrgSettings::default(),
        Some(format!("sha256:{:064x}", 9)),
        Vec::new(),
    );
    let outputs = installable
        .outputs
        .iter()
        .map(|planned| {
            let bytes = if planned.role == GameOutputRole::HookDll {
                b"MZ signed hook".as_slice()
            } else {
                b"built pak".as_slice()
            };
            let (artifact, _) = fixture.blob(bytes, "application/octet-stream");
            BuiltGameOutput {
                role: planned.role.clone(),
                target_relative_path: planned.target_relative_path.clone(),
                artifact,
                owner: planned.owner.clone(),
                executable: planned.executable,
            }
        })
        .collect::<Vec<_>>();
    let preconditions = group_preconditions(outputs.iter().map(|output| {
        (
            output.target_relative_path.clone(),
            DeployPrecondition::Absent,
        )
    }))
    .unwrap();
    let deployment = create_deploy_plan(&installable, outputs, Vec::new(), preconditions).unwrap();
    assert_eq!(deployment.files.len(), 2);
    assert_eq!(
        deployment
            .files
            .iter()
            .find(|file| file.executable)
            .unwrap()
            .approval_kinds,
        vec!["native-code-execution"]
    );
}

#[test]
fn patch_archives_and_legacy_takeover_are_strict_and_non_destructive() {
    let fixture = Fixture::new();
    let valid = fixture.root.join("valid-patch.zip");
    zip(
        &valid,
        &[
            ("DLLs/x3daudio1_7.dll", b"MZ hook"),
            (
                "Paks/_AssemblyStorm/ModIntegration/MI_SpawnMods.uasset",
                b"asset",
            ),
            (
                "Paks/_AssemblyStorm/ModIntegration/MI_SpawnMods.uexp",
                b"export",
            ),
        ],
    );
    validate_patch_archive(&valid, DrgBuildLimits::default()).unwrap();

    let traversal = fixture.root.join("traversal.zip");
    zip(
        &traversal,
        &[("../escape", b"bad"), ("DLLs/x3daudio1_7.dll", b"MZ hook")],
    );
    assert!(validate_patch_archive(&traversal, DrgBuildLimits::default()).is_err());

    fs::write(fixture.root.join(STEAM_MOD_PAK), b"old managed output").unwrap();
    fs::write(
        fixture
            .root
            .join("FSD/Content/Paks/FSD-WindowsNoEditor_audio_foreign_P.pak"),
        b"foreign audio",
    )
    .unwrap();
    fs::create_dir_all(
        fixture
            .root
            .join("FSD/Binaries/Win64/ue4ss/mods/third-party"),
    )
    .unwrap();
    fs::write(
        fixture
            .root
            .join("FSD/Binaries/Win64/ue4ss/mods/third-party/main.lua"),
        b"foreign loader mod",
    )
    .unwrap();
    let report = detect_legacy_install(&fixture.root, DrgVariant::Steam).unwrap();
    assert!(report.requires_approval);
    assert!(report.files.iter().any(|file| {
        file.relative_path == STEAM_MOD_PAK
            && file.disposition == LegacyFileDisposition::TakeoverRequired
    }));
    assert!(report.files.iter().any(|file| {
        file.relative_path.contains("_audio_foreign_P.pak")
            && file.disposition == LegacyFileDisposition::ForeignPreserved
    }));
    assert!(!report
        .files
        .iter()
        .any(|file| file.relative_path.contains("third-party")));
}

#[test]
fn legacy_ue4ss_detection_reports_entry_points_without_claiming_the_mods() {
    let root = tempdir().unwrap();
    let mods = root.path().join("FSD/Binaries/Win64/ue4ss/mods");
    let foreign = [
        "旧模组/main.dll",
        "script mod/js/main.js",
        "lua/scripts/main.lua",
        "native/dlls/main.dll",
        "UE4SSL.JavaScript/js/main.js",
    ];
    for entry in foreign.into_iter().chain([
        "UE4SSL.JavaScript/main.dll",
        "UE4SSL.JavaScript.Framework/js/main.js",
        "not-a-mod/main.lua",
        "not-a-mod/js/helper.js",
    ]) {
        let path = mods.join(entry);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"fixture").unwrap();
    }
    fs::create_dir_all(mods.join("entry-is-a-directory/main.dll")).unwrap();

    let report = detect_legacy_install(root.path(), DrgVariant::Steam).unwrap();
    assert!(!report.requires_approval);
    assert_eq!(report.files.len(), foreign.len());
    for entry in foreign {
        assert!(report.files.iter().any(|file| {
            file.relative_path == format!("FSD/Binaries/Win64/ue4ss/mods/{entry}")
                && file.disposition == LegacyFileDisposition::ForeignPreserved
        }));
        assert_eq!(fs::read(mods.join(entry)).unwrap(), b"fixture");
    }
}

#[cfg(unix)]
#[test]
fn legacy_ue4ss_detection_does_not_follow_links() {
    use std::os::unix::fs::symlink;

    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    fs::create_dir_all(outside.path().join("real-mod/js")).unwrap();
    fs::write(outside.path().join("real-mod/main.dll"), b"native").unwrap();
    fs::write(outside.path().join("real-mod/js/main.js"), b"script").unwrap();

    let loader = root.path().join("FSD/Binaries/Win64/ue4ss");
    fs::create_dir_all(&loader).unwrap();
    let mods = loader.join("mods");
    symlink(outside.path(), &mods).unwrap();
    assert!(detect_legacy_install(root.path(), DrgVariant::Steam).unwrap().files.is_empty());

    fs::remove_file(&mods).unwrap();
    fs::create_dir_all(mods.join("linked-js")).unwrap();
    fs::create_dir_all(mods.join("linked-dll")).unwrap();
    symlink(outside.path().join("real-mod"), mods.join("linked-mod")).unwrap();
    symlink(outside.path().join("real-mod/js"), mods.join("linked-js/js")).unwrap();
    symlink(outside.path().join("real-mod/main.dll"), mods.join("linked-dll/main.dll")).unwrap();
    assert!(detect_legacy_install(root.path(), DrgVariant::Steam).unwrap().files.is_empty());
}
