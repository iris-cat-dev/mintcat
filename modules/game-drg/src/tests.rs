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
use mintcat_loader_ue4ss::DRG_PAKSYNC_ORDERED_RESOURCE_VERSION;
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

const TEST_PAKSYNC_KEY_ID: &str = "test-room-pak-sync";
const TEST_PAKSYNC_SIGNER: [u8; 32] = [37; 32];

#[test]
fn pack_writer_failure_survives_compatibility_context_without_private_paths() {
    #[cfg(windows)]
    let os_error = 112;
    #[cfg(not(windows))]
    let os_error = 28;
    let cause = repak::Error::Io(std::io::Error::from_raw_os_error(os_error));
    let error = DrgError::CompatibilityBuild(
        anyhow::Error::new(mintcat_unreal_pak::PakAlgorithmError::from(cause)).context("private/mod.pak"),
    );
    let report = mintcat_engine_unreal_pak::game_inputs::build_io_error("worker", &error).unwrap();
    assert_eq!(report.code, "INSUFFICIENT_SPACE");
    assert_eq!(report.details["stage"], "pack");
    assert_eq!(report.details["osError"], os_error);
    assert!(report.details.get("requiredBytes").is_none());
    assert!(!report.details.to_string().contains("private"));
}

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
        let mut trust = TrustStore::default();
        trust.trust_production_key(
            "mintcat.official",
            TEST_PAKSYNC_KEY_ID,
            ed25519_dalek::SigningKey::from_bytes(&TEST_PAKSYNC_SIGNER).verifying_key(),
        );
        let store = ArtifactStore::from_layout(
            &layout,
            RuntimeEnvironment::Test,
            "x86_64-pc-windows-msvc",
            "1",
            trust,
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
        sync_to_room: false,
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
        room_sync_receiver_only: false,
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
fn wingdk_plans_signed_loader_and_native_mod_under_the_store_exe() {
    use mintcat_engine_unreal_pak::{UnrealEngineLimits, UnrealPakEngine};
    use mintcat_game_api::{WorkerGameBuildRequest, WorkerInputGrant};
    use mintcat_sdk::{WorkerRequest, WorkerRequestKind};

    let fixture = Fixture::new();
    let xbox = fixture._sandbox.path().join("XboxGames/Deep Rock Galactic/Content");
    fs::create_dir_all(xbox.join("FSD/Content/Paks")).unwrap();
    fs::create_dir_all(xbox.join("FSD/Binaries/WinGDK")).unwrap();
    let base_bytes = base_pak();
    fs::write(xbox.join("FSD/Content/Paks/FSD-WinGDK.pak"), &base_bytes).unwrap();
    let installation = validate_installation(&xbox, DrgVariant::Xbox).unwrap();
    let (base, base_grant) = fixture.blob(&base_bytes, "application/vnd.unreal.pak");
    let mut dll = [0_u8; 88];
    dll[..2].copy_from_slice(b"MZ");
    dll[0x3c] = 64;
    dll[64..68].copy_from_slice(b"PE\0\0");
    dll[87] = 0x20;
    let archive = fixture._sandbox.path().join("wingdk-native.zip");
    zip(&archive, &[("main.dll", &dll)]);
    let (artifact, grant) = fixture.blob(&fs::read(archive).unwrap(), "application/zip");
    let mut input = planned_input("native", artifact);
    input.format = GameInputFormat::Zip;
    let plan = build_plan(installation, base, DrgSettings::default(),
        Some(format!("sha256:{:064x}", 1)), vec![input]);
    assert_eq!(plan.outputs.iter().find(|output| output.role == GameOutputRole::HookDll)
        .unwrap().target_relative_path, "FSD/Binaries/WinGDK/d3d9.dll");
    let request = WorkerRequest {
        id: "wingdk-native".into(), kind: WorkerRequestKind::Invoke, contract_id: None,
        contract_version: None, method: None, params: serde_json::Value::Null,
        grants: vec![base_grant.descriptor.clone(), grant.descriptor.clone()],
    };
    let params = WorkerGameBuildRequest {
        plan, base_grant_id: base_grant.descriptor.grant_id.clone(), dependencies: Vec::new(),
        inputs: vec![WorkerInputGrant {
            input_id: "native".into(), mod_id: "native".into(), grant_id: grant.descriptor.grant_id.clone(),
        }],
        patch_package: None, patch_archive_path: None,
        resources: vec![signed_room_package(&fixture, Some("1.1.0"))],
    };
    let engine = UnrealPakEngine::open(fixture.store.clone(),
        fixture._sandbox.path().join("wingdk-engine"), UnrealEngineLimits::default()).unwrap();
    let result = worker_execution::prepare(&request, params, &engine, &fixture.store, &|_| {}).unwrap();
    let targets: std::collections::BTreeSet<_> = result.companion_manifests.iter()
        .flat_map(|manifest| manifest.files.iter().map(|file| file.target_relative_path.as_str()))
        .collect();
    assert_eq!(targets, [
        "FSD/Binaries/WinGDK/UE4SS.dll",
        "FSD/Binaries/WinGDK/ue4ss/mods/native/main.dll",
    ].into_iter().collect());
}

fn signed_room_package(fixture: &Fixture, paksync_version: Option<&str>) -> mintcat_runtime_artifacts::WorkerModuleGrant {
    signed_room_package_with_helper(fixture, paksync_version, None)
}

fn signed_room_package_with_helper(
    fixture: &Fixture,
    paksync_version: Option<&str>,
    helper_target: Option<&str>,
) -> mintcat_runtime_artifacts::WorkerModuleGrant {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use ed25519_dalek::{Signer, SigningKey};
    use mintcat_runtime_artifacts::module_signing_digest;
    use mintcat_sdk::{ModuleFile, ModuleSignature, SignatureAlgorithm};
    use sha2::{Digest as _, Sha256};

    let root = fixture._sandbox.path().join(format!("loader-package-{}-{}", paksync_version.unwrap_or("only"), helper_target.unwrap_or("no-helper")));
    fs::create_dir(&root).unwrap();
    let add = |name: &str, bytes: &[u8], executable| {
        fs::write(root.join(name), bytes).unwrap();
        ModuleFile {
            path: name.into(),
            size: bytes.len() as u64,
            sha256: format!("sha256:{:x}", Sha256::digest(bytes)),
            executable,
        }
    };
    let mut manifest = crate::descriptor::module_manifest(
        "x86_64-pc-windows-msvc", "1", add("worker.exe", b"test signer worker", true),
    );
    manifest.files.push(add("loader.dll", b"test signed UE4SS", true));
    let mut resources = vec![json!({
        "resourceId":"resource.ue4ss", "version":"3.0.0", "deploymentBindings":[
            {"packagePath":"loader.dll", "targetRelativePath":"UE4SS.dll"}
        ]
    })];
    if let Some(version) = paksync_version {
        const HELPER: &[u8] = b"test signed PakSync helper";
        let mut config = "managed_paks=true\r\n".to_owned();
        if helper_target.is_some() {
            config.push_str(&format!("helper_sha256={:x}\r\n", Sha256::digest(HELPER)));
            manifest.files.push(add("paksync-room.exe", HELPER, true));
        }
        manifest.files.extend([
            add("paksync.dll", b"test signed PakSync", true),
            add("enabled.txt", b"", false),
            add("paksync.ini", config.as_bytes(), false),
        ]);
        let mut deployment_bindings = vec![
            json!({"packagePath":"paksync.dll", "targetRelativePath":"ue4ss/mods/UE4SSL.PakSync/main.dll"}),
            json!({"packagePath":"enabled.txt", "targetRelativePath":"ue4ss/mods/UE4SSL.PakSync/enabled.txt"}),
            json!({"packagePath":"paksync.ini", "targetRelativePath":"ue4ss/mods/UE4SSL.PakSync/config/paksync.ini"}),
        ];
        if let Some(target) = helper_target {
            deployment_bindings.push(json!({
                "packagePath":"paksync-room.exe", "targetRelativePath":format!("ue4ss/mods/UE4SSL.PakSync/{target}"),
            }));
        }
        resources.push(json!({
            "resourceId":"resource.drg.paksync", "version":version, "deploymentBindings":deployment_bindings,
        }));
    }
    manifest.contributes["bundledResources"] = json!(resources);
    let digest = module_signing_digest(&root, &manifest).unwrap();
    let signature = ModuleSignature {
        schema_version: 1,
        publisher: manifest.publisher.clone(),
        key_id: TEST_PAKSYNC_KEY_ID.into(),
        algorithm: SignatureAlgorithm::Ed25519,
        signature: STANDARD.encode(SigningKey::from_bytes(&TEST_PAKSYNC_SIGNER).sign(&digest).to_bytes()),
    };
    let package = fixture.store.publish_module(&root, &manifest, &signature).unwrap();
    let lease = fixture.store.acquire_module(&package.digest).unwrap();
    fixture.store.module_worker_grant(&lease).unwrap()
}

#[test]
fn room_sync_prepares_only_selected_integrated_paks_and_an_empty_receiver_inventory() {
    use mintcat_engine_unreal_pak::{game_inputs, UnrealEngineLimits, UnrealPakEngine};
    use mintcat_game_api::{WorkerGameBuildRequest, WorkerInputGrant};
    use mintcat_loader_ue4ss::{DeploymentContentKind, DeploymentRisk, Ue4ssSettings, DRG_PAKSYNC_RESOURCE_ID};
    use mintcat_sdk::{WorkerRequest, WorkerRequestKind, DIRECTORY_SNAPSHOT_MAGIC};

    const TARGET: &str = "FSD/Binaries/Win64/ue4ss/mods/UE4SSL.PakSync/paks";
    let fixture = Fixture::new();
    let (installation, base, base_grant) = fixture.installation_and_base();
    let package = signed_room_package(&fixture, Some("1.1.0"));
    let raw = pak(&[("FSD/Content/Raw.txt", b"room raw")]);
    let zip_pak = pak(&[("FSD/Content/Zip.txt", b"first integrated ZIP PAK")]);
    let second_zip_pak = pak(&[("FSD/Content/SecondZip.txt", b"second integrated ZIP PAK")]);
    let directory_pak = pak(&[("FSD/Content/Directory.txt", b"second directory PAK")]);
    let zip_path = fixture._sandbox.path().join("archive.zip");
    zip(&zip_path, &[("z-second.pak", &second_zip_pak), ("A-first.pak", &zip_pak), ("js/main.js", b"// local only")]);
    let js_only = fixture._sandbox.path().join("scripts.zip");
    zip(&js_only, &[("js/main.js", b"// script-only host mod")]);
    let mut snapshot = DIRECTORY_SNAPSHOT_MAGIC.to_vec();
    let entries: [(&str, &[u8]); 3] = [
        ("pak/raw-copy.PAK", &raw),
        ("pak/second.pak", &directory_pak),
        ("pak/subdir/ignored.pak", b"not integrated"),
    ];
    snapshot.extend_from_slice(&(entries.len() as u64).to_be_bytes());
    for (path, bytes) in entries {
        snapshot.extend_from_slice(&(path.len() as u32).to_be_bytes());
        snapshot.extend_from_slice(path.as_bytes());
        snapshot.extend_from_slice(&(bytes.len() as u64).to_be_bytes());
        snapshot.extend_from_slice(bytes);
    }
    let (mut inputs, grants): (Vec<_>, Vec<_>) = [
        ("raw", GameInputFormat::Pak, raw, true),
        ("zip", GameInputFormat::Zip, fs::read(zip_path).unwrap(), true),
        ("snapshot", GameInputFormat::DirectorySnapshot, snapshot, true),
        ("scripts", GameInputFormat::Zip, fs::read(js_only).unwrap(), false),
    ].into_iter().map(|(name, format, bytes, sync_to_room)| {
        let (artifact, grant) = fixture.blob(&bytes, "application/octet-stream");
        let mut input = planned_input(name, artifact);
        input.format = format;
        input.sync_to_room = sync_to_room;
        (input, grant)
    }).unzip();
    inputs[0].display_name = "自定义难度\t组合".into();
    let raw_digest = inputs[0].artifact.digest.clone();
    let engine = UnrealPakEngine::open(
        fixture.store.clone(), fixture._sandbox.path().join("engine"), UnrealEngineLimits::default(),
    ).unwrap();
    let request = WorkerRequest {
        id: "room-pak-sync".into(),
        kind: WorkerRequestKind::Invoke,
        contract_id: None,
        contract_version: None,
        method: Some("build.prepare".into()),
        params: serde_json::Value::Null,
        grants: grants.iter().map(|grant| grant.descriptor.clone()).collect(),
    };
    let prepare = |inputs: &[PlannedGameInput], resources| {
        let params = WorkerGameBuildRequest {
            plan: build_plan(installation.clone(), base.clone(), DrgSettings::default(), None, inputs.to_vec()),
            base_grant_id: base_grant.descriptor.grant_id.clone(),
            dependencies: Vec::new(),
            inputs: inputs.iter().zip(&grants).map(|(input, grant)| WorkerInputGrant {
                input_id: input.input_id.clone(),
                mod_id: input.input_id.clone(),
                grant_id: grant.descriptor.grant_id.clone(),
            }).collect(),
            patch_package: None,
            patch_archive_path: None,
            resources,
        };
        game_inputs::prepare(&request, params, &descriptor(), Ue4ssSettings::deep_rock_galactic(), &engine, &fixture.store, &|_| {})
    };
    let selected = prepare(&inputs, vec![package.clone()]).unwrap();
    let room = selected.companion_manifests.iter()
        .find(|manifest| manifest.resource_locks.iter().any(|lock| lock.resource_id == DRG_PAKSYNC_RESOURCE_ID)).unwrap();
    let mut digests = [
        (raw_digest.clone(), "自定义难度 组合.pak"),
        (fixture.blob(&zip_pak, "application/vnd.unreal.pak").0.digest, "A-first.pak"),
        (fixture.blob(&second_zip_pak, "application/vnd.unreal.pak").0.digest, "z-second.pak"),
        (fixture.blob(&directory_pak, "application/vnd.unreal.pak").0.digest, "second.pak"),
    ];
    digests.sort_unstable();
    let paks: Vec<_> = room.files.iter().filter(|file| file.content_kind == DeploymentContentKind::RoomPak).collect();
    assert_eq!(paks.len(), digests.len());
    assert!(selected.companion_manifests.iter().flat_map(|manifest| &manifest.files)
        .any(|file| file.content_kind == DeploymentContentKind::Script && !file.target_relative_path.starts_with(TARGET)));
    let mut inventory = String::new();
    let mut digest_only_inventory = String::new();
    for (file, (digest, label)) in paks.into_iter().zip(digests) {
        let hex = digest.strip_prefix("sha256:").unwrap();
        inventory.push_str(hex);
        inventory.push('\t');
        inventory.push_str(label);
        inventory.push('\n');
        digest_only_inventory.push_str(hex);
        digest_only_inventory.push('\n');
        assert_eq!(file.target_relative_path, format!("{TARGET}/mintcat-{hex}.pak"));
        assert_eq!(file.artifact.digest, digest);
        assert!(!file.executable);
    }
    let read_inventory = |manifest: &mintcat_loader_ue4ss::DeploymentManifest| {
        let file = manifest.files.iter().find(|file| file.content_kind == DeploymentContentKind::RoomPakInventory).unwrap();
        assert_eq!(file.target_relative_path, format!("{TARGET}/mintcat-paks.txt"));
        let grant = fixture.store.grant_blob(&file.artifact).unwrap();
        fs::read_to_string(grant.descriptor.path).unwrap()
    };
    assert_eq!(read_inventory(room), inventory);
    let digest_only = prepare(&inputs, vec![signed_room_package(&fixture, Some("1.0.0"))]).unwrap();
    let digest_only_room = digest_only.companion_manifests.iter()
        .find(|manifest| manifest.resource_locks.iter().any(|lock| lock.resource_id == DRG_PAKSYNC_RESOURCE_ID)).unwrap();
    assert_eq!(read_inventory(digest_only_room), digest_only_inventory);
    let missing_helper = signed_room_package(&fixture, Some("1.2.0"));
    assert!(prepare(&inputs, vec![missing_helper]).is_err());
    let wrong_target = signed_room_package_with_helper(&fixture, Some(DRG_PAKSYNC_ORDERED_RESOURCE_VERSION), Some("unrelated.exe"));
    assert!(prepare(&inputs, vec![wrong_target]).is_err());
    let ordered_package = signed_room_package_with_helper(&fixture, Some(DRG_PAKSYNC_ORDERED_RESOURCE_VERSION), Some("paksync-room.exe"));
    let ordered = prepare(&inputs, vec![ordered_package]).unwrap();
    let ordered_room = ordered.companion_manifests.iter()
        .find(|manifest| manifest.resource_locks.iter().any(|lock| lock.resource_id == DRG_PAKSYNC_RESOURCE_ID)).unwrap();
    let ordered_digests = [
        (raw_digest.as_str(), "自定义难度 组合.pak"),
        (&fixture.blob(&zip_pak, "application/vnd.unreal.pak").0.digest, "A-first.pak"),
        (&fixture.blob(&second_zip_pak, "application/vnd.unreal.pak").0.digest, "z-second.pak"),
        (&fixture.blob(&directory_pak, "application/vnd.unreal.pak").0.digest, "second.pak"),
    ];
    let mut ordered_inventory = "#paksync-order-v1\n".to_owned();
    for (digest, label) in ordered_digests {
        ordered_inventory.push_str(&format!("{}\t{label}\n", digest.strip_prefix("sha256:").unwrap()));
    }
    assert_eq!(read_inventory(ordered_room), ordered_inventory);
    assert_eq!(ordered_room.approval_requirements.len(), 2);
    assert!(ordered_room.approval_requirements.iter().any(|approval|
        approval.target_relative_path.ends_with("/paksync-room.exe")
            && approval.risk == DeploymentRisk::ExecutableResource));
    assert_eq!(room.approval_requirements.len(), 1);
    assert_eq!(room.approval_requirements[0].risk, DeploymentRisk::ExecutableResource);
    assert!(!selected.grants.iter().any(|grant| grant.digest == raw_digest));
    assert!(prepare(&inputs, Vec::new()).unwrap_err().to_string().contains("signed UE4SS resource"));
    let legacy_package = signed_room_package(&fixture, None);
    assert!(prepare(&inputs, vec![legacy_package.clone()]).unwrap_err().to_string().contains(DRG_PAKSYNC_RESOURCE_ID));
    inputs[3].sync_to_room = true;
    assert!(prepare(&inputs, vec![package.clone()]).unwrap_err().to_string().contains("ZIP has no integrated PAK payload"));

    for input in &mut inputs {
        input.sync_to_room = false;
    }
    let receiver = prepare(&inputs, vec![package]).unwrap();
    let room = receiver.companion_manifests.iter()
        .find(|manifest| manifest.resource_locks.iter().any(|lock| lock.resource_id == DRG_PAKSYNC_RESOURCE_ID)).unwrap();
    assert_eq!(room.files.len(), 4);
    assert_eq!(read_inventory(room), "");
    let legacy = prepare(&inputs, vec![legacy_package]).unwrap();
    assert!(legacy.companion_manifests.iter().flat_map(|manifest| &manifest.resource_locks)
        .all(|lock| lock.resource_id != DRG_PAKSYNC_RESOURCE_ID));
}

#[test]
fn empty_steam_receiver_builds_and_deploys_only_the_current_signed_loader() {
    use mintcat_engine_unreal_pak::{UnrealEngineLimits, UnrealPakEngine};
    use mintcat_game_api::{GameBuildStep, WorkerGameBuildRequest};
    use mintcat_loader_ue4ss::DeploymentContentKind;
    use mintcat_sdk::{WorkerRequest, WorkerRequestKind};

    let fixture = Fixture::new();
    let (installation, base, base_grant) = fixture.installation_and_base();
    let request = DrgBuildPlanRequest {
        installation,
        profile_revision: 19,
        module_lock_digest: "sha256:module-lock".into(),
        settings: DrgSettings::default().snapshot(7).unwrap(),
        base_game_artifact: base.clone(),
        patch_resource_lock_digest: None,
        ordered_inputs: Vec::new(),
        room_sync_receiver_only: true,
    };
    let mut ineligible = request.clone();
    ineligible.installation.variant_id = DrgVariant::Xbox.id().into();
    assert!(create_build_plan(ineligible).is_err());
    let mut ineligible = request.clone();
    ineligible.settings = DrgSettings { ue4ss_enabled: false, ..DrgSettings::default() }.snapshot(7).unwrap();
    assert!(create_build_plan(ineligible).is_err());
    let mut ineligible = request.clone();
    ineligible.ordered_inputs.push(planned_input("enabled", base));
    assert!(create_build_plan(ineligible).is_err());
    let mut integrated = request.clone();
    integrated.room_sync_receiver_only = false;
    assert_eq!(create_build_plan(integrated.clone()).unwrap().outputs[0].role, GameOutputRole::ModPak);
    integrated.patch_resource_lock_digest = Some(format!("sha256:{:064x}", 9));
    assert_eq!(create_build_plan(integrated).unwrap().outputs[1].role, GameOutputRole::HookDll);
    let plan = create_build_plan(request).unwrap();
    assert!(matches!(&plan.steps[..], [GameBuildStep::LoaderPlan { .. }]));
    assert!(plan.outputs.is_empty());
    assert!(create_deploy_plan(&plan, Vec::new(), Vec::new(), BTreeMap::new()).is_err());

    let request = WorkerRequest {
        id: "receiver-only".into(),
        kind: WorkerRequestKind::Invoke,
        contract_id: None,
        contract_version: None,
        method: None,
        params: serde_json::Value::Null,
        grants: vec![base_grant.descriptor.clone()],
    };
    let mut params = WorkerGameBuildRequest {
        plan: plan.clone(),
        base_grant_id: base_grant.descriptor.grant_id.clone(),
        dependencies: Vec::new(),
        inputs: Vec::new(),
        patch_package: None,
        patch_archive_path: None,
        resources: Vec::new(),
    };
    let engine = UnrealPakEngine::open(
        fixture.store.clone(), fixture._sandbox.path().join("receiver-engine"), UnrealEngineLimits::default(),
    ).unwrap();
    for version in [None, Some("1.0.0")] {
        params.resources = vec![signed_room_package(&fixture, version)];
        assert!(worker_execution::prepare(&request, params.clone(), &engine, &fixture.store, &|_| {}).is_err());
    }
    params.resources = vec![signed_room_package(&fixture, Some("1.1.0"))];
    assert!(worker_execution::prepare(&request, params.clone(), &engine, &fixture.store, &|_| {}).is_ok());
    params.resources = vec![signed_room_package_with_helper(
        &fixture, Some(DRG_PAKSYNC_ORDERED_RESOURCE_VERSION), Some("paksync-room.exe"),
    )];
    let prepared = worker_execution::prepare(&request, params.clone(), &engine, &fixture.store, &|_| {}).unwrap();
    assert!(prepared.conflicts.is_empty());
    let inventory = prepared.companion_manifests.iter().flat_map(|manifest| &manifest.files)
        .find(|file| file.content_kind == DeploymentContentKind::RoomPakInventory).unwrap();
    assert_eq!(inventory.artifact.size, 0);
    let mut unauthorized = prepared.companion_manifests.clone();
    unauthorized[1].approval_requirements.retain(|approval| !approval.target_relative_path.ends_with("/paksync-room.exe"));
    assert!(crate::plan::validate_receiver_manifests(&unauthorized).is_err());
    let mut extra_program = prepared.companion_manifests.clone();
    let mut executable = extra_program[1].files.iter().find(|file| file.executable).unwrap().clone();
    executable.target_relative_path = "FSD/Binaries/Win64/ue4ss/mods/UE4SSL.PakSync/extra.exe".into();
    extra_program[1].files.push(executable);
    assert!(crate::plan::validate_receiver_manifests(&extra_program).is_err());
    let executed = worker_execution::execute(&request, params, &fixture.builder, &fixture.store, &|stage| {
        panic!("receiver-only does not run an integration build: {stage:?}");
    }).unwrap();
    assert!(executed.outputs.is_empty());
    let preconditions = group_preconditions(prepared.companion_manifests.iter()
        .flat_map(|manifest| &manifest.files).map(|file| (file.target_relative_path.clone(), DeployPrecondition::Absent))
    ).unwrap();
    let deployment = create_deploy_plan(&plan, Vec::new(), prepared.companion_manifests, preconditions).unwrap();
    assert!(deployment.files.iter().all(|file| file.target_relative_path.starts_with("FSD/Binaries/Win64/")
        && !file.target_relative_path.ends_with("/x3daudio1_7.dll")));
    assert!(deployment.files.iter().any(|file| file.target_relative_path.ends_with("/UE4SS.dll")));
    assert!(deployment.files.iter().any(|file| file.target_relative_path.ends_with("/UE4SSL.PakSync/main.dll")
        && file.approval_kinds == ["executable-resource"]));
    assert!(deployment.files.iter().any(|file| file.target_relative_path.ends_with("/UE4SSL.PakSync/paksync-room.exe")
        && file.approval_kinds == ["executable-resource"]));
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
        room_sync_receiver_only: false,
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
    validate_patch_archive(&valid, DrgVariant::Steam, DrgBuildLimits::default()).unwrap();
    let error = validate_patch_archive(&valid, DrgVariant::Xbox, DrgBuildLimits::default())
        .unwrap_err();
    assert!(error.to_string().contains("DLLs/d3d9.dll"));

    let traversal = fixture.root.join("traversal.zip");
    zip(
        &traversal,
        &[("../escape", b"bad"), ("DLLs/x3daudio1_7.dll", b"MZ hook")],
    );
    assert!(validate_patch_archive(&traversal, DrgVariant::Steam, DrgBuildLimits::default()).is_err());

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
    let stock = ["UE4SSL.JavaScript/main.dll", "UE4SSL.JavaScript.Framework/js/main.js"];
    for entry in foreign.into_iter().chain(stock).chain([
        "not-a-mod/main.lua", "not-a-mod/js/helper.js",
    ]) {
        let path = mods.join(entry);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"fixture").unwrap();
    }
    fs::create_dir_all(mods.join("entry-is-a-directory/main.dll")).unwrap();

    let report = detect_legacy_install(root.path(), DrgVariant::Steam).unwrap();
    assert!(report.requires_approval);
    assert_eq!(report.files.len(), foreign.len() + stock.len());
    for entry in stock {
        assert!(report.files.iter().any(|file| {
            file.relative_path == format!("FSD/Binaries/Win64/ue4ss/mods/{entry}")
                && file.disposition == LegacyFileDisposition::TakeoverRequired
        }));
    }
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
