use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Cursor,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
    thread,
};

use mintcat_engine_unreal_pak::{
    UnrealEngineLimits, UnrealInput, UnrealInputFormat, UnrealPakEngine,
};
use mintcat_game_api::{
    group_preconditions, BuiltGameOutput, DeployPrecondition, GameInputFormat, GameOutputRole,
    LegacyInstallReport,
};
use mintcat_game_drg::{
    create_build_plan as create_drg_build_plan, create_deploy_plan as create_drg_deploy_plan,
    detect_legacy_install as detect_drg_legacy, validate_installation as validate_drg,
    DrgBuildInput, DrgBuildLimits, DrgBuildPlanRequest, DrgBuildRequest, DrgBuilder, DrgSettings,
    DrgVariant, DRG_GAME_ID,
};
use mintcat_game_rogue_core::{
    create_build_plan as create_rc_build_plan, create_deploy_plan as create_rc_deploy_plan,
    detect_legacy_install as detect_rc_legacy, validate_installation as validate_rc,
    RogueCoreBuildInput, RogueCoreBuildLimits, RogueCoreBuildPlanRequest, RogueCoreBuildRequest,
    RogueCoreBuilder, RogueCoreSettings, RogueCoreVariant, ROGUE_CORE_GAME_ID,
};
use mintcat_integrator_core::uasset_utils::asset_registry::{AssetRegistry, Writable};
use mintcat_library_service::{
    ContentRefRecord, DownloadOperationRecord, GameDefinition, GameInstallation,
    LibraryAuthorization, LibraryBackup, LibraryMod, LibrarySnapshot, LibraryStore,
    ModContentVersion, ProfileContentBindingRecord, ProfileModRecord, ProfileRecord,
    SetProfileModEnabled, CONTENT_WRITE_PERMISSION, LIBRARY_BACKUP_FORMAT,
};
use mintcat_library_service::{SourceAddMetadata, SourceAddRequest, SourceAddVersion};
use mintcat_loader_ue4ss::{DeploymentContentKind, DeploymentFile, DeploymentManifest};
use mintcat_runtime_artifacts::{ArtifactGrant, ArtifactStore, TrustStore};
use mintcat_runtime_file_transactions::{
    DeployFile, DeployRequest, ExpectedTarget, FileCancellation, FileTransactionError, FileTransactionManager,
};
use mintcat_runtime_kernel::{KernelDatabase, RuntimeEnvironment, RuntimePaths};
use mintcat_sdk::ArtifactRef;
use mintcat_unreal_pak::{PakBuildTarget, PakBundleWriter};
use sha2::{Digest as _, Sha256};
use tempfile::{tempdir, TempDir};

use super::*;

const OWNER: &str = "owner:test";
const PROFILE_REVISION: u64 = 7;
const CONTENT_REVISION: u64 = 3;
const DRG_BIN: &str = "FSD/Binaries/Win64";
const DRG_UE4SSL_CORE: [&str; 3] = [
    "ue4ss/UE4SSL.dll", "ue4ss/mods/UE4SSL.JavaScript/main.dll",
    "ue4ss/mods/UE4SSL.JavaScript.Framework/js/main.js",
];
const DRG_EXTERNAL_SETTING: &str = "ue4ss/external.ini";

#[derive(Clone, Copy)]
enum FixtureGame {
    Drg,
    RogueCore,
}

impl FixtureGame {
    fn game_id(self) -> &'static str {
        match self {
            Self::Drg => DRG_GAME_ID,
            Self::RogueCore => ROGUE_CORE_GAME_ID,
        }
    }

    fn game_key(self) -> &'static str {
        match self {
            Self::Drg => "drg",
            Self::RogueCore => "rogue-core",
        }
    }

    fn variant_id(self) -> &'static str {
        match self {
            Self::Drg => "steam",
            Self::RogueCore => "steam-release",
        }
    }

    fn content_prefix(self) -> &'static str {
        match self {
            Self::Drg => "FSD",
            Self::RogueCore => "RogueCore",
        }
    }
}

#[derive(Default)]
struct AdapterControl {
    fail_build: AtomicBool,
    old_drg_legacy_report: AtomicBool,
    block_guard_countdown: AtomicUsize,
    entered: (Mutex<bool>, Condvar),
    released: (Mutex<bool>, Condvar),
}

impl AdapterControl {
    fn guard(&self) -> Result<(), String> {
        if self.block_guard_countdown.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |left| left.checked_sub(1)) != Ok(1) {
            return Ok(());
        }
        let (entered, entered_cv) = &self.entered;
        *entered.lock().map_err(|_| "guard mutex poisoned")? = true;
        entered_cv.notify_all();
        let (released, released_cv) = &self.released;
        let mut released = released.lock().map_err(|_| "guard mutex poisoned")?;
        while !*released {
            released = released_cv
                .wait(released)
                .map_err(|_| "guard mutex poisoned")?;
        }
        Ok(())
    }

    fn block_guard_after(&self, allowed_calls: usize) {
        *self.entered.0.lock().unwrap() = false;
        *self.released.0.lock().unwrap() = false;
        self.block_guard_countdown.store(allowed_calls + 1, Ordering::SeqCst);
    }

    fn wait_until_entered(&self) {
        let mut entered = self.entered.0.lock().unwrap();
        while !*entered {
            entered = self.entered.1.wait(entered).unwrap();
        }
    }

    fn release(&self) {
        *self.released.0.lock().unwrap() = true;
        self.released.1.notify_all();
    }
}

struct DrgTestAdapter {
    store: ArtifactStore,
    builder: DrgBuilder,
    engine: UnrealPakEngine,
    control: Arc<AdapterControl>,
}

impl GameInstallAdapter for DrgTestAdapter {
    fn game_id(&self) -> &str {
        DRG_GAME_ID
    }

    fn validate_installation(
        &self,
        root: &Path,
        variant_id: &str,
    ) -> Result<mintcat_game_api::ValidatedGameInstallation, InstallError> {
        let variant = DrgVariant::from_id(variant_id).map_err(|error| InstallError::InvalidRequest(error.to_string()))?;
        validate_drg(root, variant).map_err(|error| InstallError::Adapter {
            game_id: DRG_GAME_ID.to_owned(), message: error.to_string(), failed_mod: None,
        })
    }

    fn ensure_stopped(&self, _root: &Path) -> Result<(), String> {
        self.control.guard()
    }

    fn detect_legacy_install(
        &self,
        root: &Path,
        variant_id: &str,
    ) -> Result<LegacyInstallReport, String> {
        let variant = DrgVariant::from_id(variant_id).map_err(|error| error.to_string())?;
        let mut report = detect_drg_legacy(root, variant).map_err(|error| error.to_string())?;
        if self.control.old_drg_legacy_report.load(Ordering::SeqCst) {
            report.files.retain(|file| !DRG_UE4SSL_CORE.iter()
                .any(|target| file.relative_path == format!("{DRG_BIN}/{target}")));
        }
        Ok(report)
    }

    fn build(&self, request: AdapterBuildRequest<'_>) -> Result<AdapterBuildProduct, AdapterBuildError> {
        if self.control.fail_build.load(Ordering::SeqCst) {
            return Err(AdapterBuildError::Message("injected build failure".to_owned()));
        }
        let root = Path::new(&request.installation.root_path);
        let base_bytes = fs::read(root.join(&request.installation.main_pak_relative_path))
            .map_err(|error| error.to_string())?;
        let base = self
            .store
            .publish_blob_reader(
                &mut Cursor::new(base_bytes),
                Some("application/vnd.unreal.pak".to_owned()),
            )
            .map_err(|error| error.to_string())?;
        let base_grant = self
            .store
            .grant_blob(&base)
            .map_err(|error| error.to_string())?;
        let inputs = request.profile.planned_inputs();
        if request.purpose == BuildPurpose::Install && inputs.is_empty()
            && DrgSettings::from_snapshot(request.settings).map_err(|error| error.to_string())?.ue4ss_enabled
        {
            return receiver_test_product(&self.store, request, base);
        }
        let pack_plan = create_drg_build_plan(DrgBuildPlanRequest {
            installation: request.installation.clone(),
            profile_revision: request.profile.profile_revision,
            module_lock_digest: request.module_closure.digest.clone(),
            settings: request.settings.clone(),
            base_game_artifact: base.clone(),
            patch_resource_lock_digest: None,
            ordered_inputs: inputs.clone(),
            room_sync_receiver_only: false,
        })
        .map_err(|error| error.to_string())?;
        let grants = request
            .input_grants
            .iter()
            .zip(&inputs)
            .map(|(artifact, input)| DrgBuildInput {
                input_id: input.input_id.clone(),
                artifact,
            })
            .collect();
        let built = self
            .builder
            .build(DrgBuildRequest {
                plan: &pack_plan,
                base_game_artifact: &base_grant,
                inputs: grants,
                patch_package: None,
            }, &|stage| (request.report)(stage, &request.profile.ordered_inputs))
            .map_err(|error| error.to_string())?;
        let conflicts = inspect_conflicts(&self.engine, &inputs, request.input_grants)?;
        if request.purpose == BuildPurpose::Pack {
            return Ok(AdapterBuildProduct {
                build_plan: pack_plan,
                outputs: built.outputs,
                deploy_plan: None,
                conflicts,
                companion_manifests: Vec::new(),
            });
        }

        let install_plan = create_drg_build_plan(DrgBuildPlanRequest {
            installation: request.installation.clone(),
            profile_revision: request.profile.profile_revision,
            module_lock_digest: request.module_closure.digest.clone(),
            settings: request.settings.clone(),
            base_game_artifact: base,
            patch_resource_lock_digest: Some(request.module_closure.digest.clone()),
            ordered_inputs: inputs,
            room_sync_receiver_only: false,
        })
        .map_err(|error| error.to_string())?;
        let mut by_path = built
            .outputs
            .into_iter()
            .map(|output| (output.target_relative_path.to_ascii_lowercase(), output))
            .collect::<BTreeMap<_, _>>();
        let mut outputs = Vec::with_capacity(install_plan.outputs.len());
        for planned in &install_plan.outputs {
            if let Some(output) = by_path.remove(&planned.target_relative_path.to_ascii_lowercase())
            {
                outputs.push(output);
            } else if planned.role == GameOutputRole::HookDll {
                let artifact = self
                    .store
                    .publish_blob_reader(
                        &mut Cursor::new(b"MZ\x90\0signed-test-hook"),
                        Some("application/vnd.microsoft.portable-executable".to_owned()),
                    )
                    .map_err(|error| error.to_string())?;
                outputs.push(BuiltGameOutput {
                    role: planned.role.clone(),
                    target_relative_path: planned.target_relative_path.clone(),
                    artifact,
                    owner: planned.owner.clone(),
                    executable: planned.executable,
                });
            } else {
                return Err(format!(
                    "test adapter has no built output {}",
                    planned.target_relative_path
                ).into());
            }
        }
        let companions = if DrgSettings::from_snapshot(request.settings).map_err(|error| error.to_string())?.ue4ss_enabled {
            vec![DeploymentManifest {
                schema_version: 1,
                game_id: DRG_GAME_ID.into(),
                files: ["dwmapi.dll"].into_iter().chain(DRG_UE4SSL_CORE).chain([DRG_EXTERNAL_SETTING])
                    .map(|path| DeploymentFile {
                        target_relative_path: format!("{DRG_BIN}/{path}"),
                        artifact: publish(&self.store, b"fixture loader deployment"),
                        owner: "game:drg/loader-resource".into(),
                        content_kind: DeploymentContentKind::SignedResource,
                        executable: false,
                    }).collect(),
                resource_locks: Vec::new(),
                approval_requirements: Vec::new(),
                ignored_inputs: Vec::new(),
            }]
        } else {
            Vec::new()
        };
        let preconditions = target_preconditions(root, outputs.iter().map(|output| &output.target_relative_path)
            .chain(companions.iter().flat_map(|manifest| manifest.files.iter().map(|file| &file.target_relative_path))))?;
        let deploy_plan =
            create_drg_deploy_plan(&install_plan, outputs.clone(), companions.clone(), preconditions)
                .map_err(|error| error.to_string())?;
        Ok(AdapterBuildProduct {
            build_plan: install_plan,
            outputs,
            deploy_plan: Some(deploy_plan),
            conflicts,
            companion_manifests: companions,
        })
    }
}

fn receiver_test_product(
    store: &ArtifactStore,
    request: AdapterBuildRequest<'_>,
    base: ArtifactRef,
) -> Result<AdapterBuildProduct, AdapterBuildError> {
    use mintcat_loader_ue4ss::{
        ApprovalRequirement, DeploymentContentKind, DeploymentFile, DeploymentManifest, DeploymentRisk,
        ResourceLock, DRG_PAKSYNC_ORDERED_RESOURCE_VERSION, DRG_PAKSYNC_RESOURCE_ID,
    };

    let plan = create_drg_build_plan(DrgBuildPlanRequest {
        installation: request.installation.clone(),
        profile_revision: request.profile.profile_revision,
        module_lock_digest: request.module_closure.digest.clone(),
        settings: request.settings.clone(),
        base_game_artifact: base,
        patch_resource_lock_digest: None,
        ordered_inputs: Vec::new(),
        room_sync_receiver_only: true,
    }).map_err(|error| error.to_string())?;
    let file = |path: &str, bytes: &[u8], owner: &str, executable, content_kind| DeploymentFile {
        target_relative_path: format!("FSD/Binaries/Win64/{path}"),
        artifact: publish(store, bytes),
        owner: owner.into(),
        content_kind,
        executable,
    };
    let manifest = |resource_id: &str, version: &str, files: Vec<DeploymentFile>| {
        let lock = ResourceLock {
            resource_id: resource_id.into(),
            version: version.into(),
            package_digest: request.module_closure.entries[0].package_digest.clone(),
            publisher: "test".into(),
            signing_key_id: "test".into(),
        };
        let approval_requirements = files.iter().filter(|file| file.executable).map(|file| ApprovalRequirement {
            risk: DeploymentRisk::ExecutableResource,
            target_relative_path: file.target_relative_path.clone(),
            artifact_digest: file.artifact.digest.clone(),
            signed_resource: Some(lock.clone()),
        }).collect();
        DeploymentManifest {
            schema_version: 1,
            game_id: DRG_GAME_ID.into(),
            resource_locks: vec![lock],
            files,
            approval_requirements,
            ignored_inputs: Vec::new(),
        }
    };
    let room_file = |path: &str, bytes: &[u8], executable, kind| {
        file(path, bytes, "game:drg/room-pak-sync", executable, kind)
    };
    let companions = vec![
        manifest("resource.ue4ss", "3.0.0", vec![file(
            "UE4SS.dll", b"test loader", "game:drg/loader-resource", true, DeploymentContentKind::SignedResource,
        )]),
        manifest(DRG_PAKSYNC_RESOURCE_ID, DRG_PAKSYNC_ORDERED_RESOURCE_VERSION, vec![
            room_file("ue4ss/mods/UE4SSL.PakSync/main.dll", b"paksync", true, DeploymentContentKind::SignedResource),
            room_file("ue4ss/mods/UE4SSL.PakSync/paksync-room.exe", b"helper", true, DeploymentContentKind::SignedResource),
            room_file("ue4ss/mods/UE4SSL.PakSync/enabled.txt", b"", false, DeploymentContentKind::SignedResource),
            room_file("ue4ss/mods/UE4SSL.PakSync/config/paksync.ini", b"managed_paks=true", false, DeploymentContentKind::SignedResource),
            room_file("ue4ss/mods/UE4SSL.PakSync/paks/mintcat-paks.txt", b"", false, DeploymentContentKind::RoomPakInventory),
        ]),
    ];
    let preconditions = group_preconditions(companions.iter().flat_map(|manifest| &manifest.files)
        .map(|file| (file.target_relative_path.clone(), DeployPrecondition::Absent))).map_err(|error| error.to_string())?;
    let deploy_plan = create_drg_deploy_plan(&plan, Vec::new(), companions.clone(), preconditions)
        .map_err(|error| error.to_string())?;
    Ok(AdapterBuildProduct {
        build_plan: plan, outputs: Vec::new(), deploy_plan: Some(deploy_plan),
        conflicts: Vec::new(), companion_manifests: companions,
    })
}

struct RogueCoreTestAdapter {
    store: ArtifactStore,
    builder: RogueCoreBuilder,
    engine: UnrealPakEngine,
    control: Arc<AdapterControl>,
}

impl GameInstallAdapter for RogueCoreTestAdapter {
    fn game_id(&self) -> &str {
        ROGUE_CORE_GAME_ID
    }

    fn validate_installation(
        &self,
        root: &Path,
        variant_id: &str,
    ) -> Result<mintcat_game_api::ValidatedGameInstallation, InstallError> {
        let variant = RogueCoreVariant::from_id(variant_id).map_err(|error| InstallError::InvalidRequest(error.to_string()))?;
        validate_rc(root, variant).map_err(|error| InstallError::Adapter {
            game_id: ROGUE_CORE_GAME_ID.to_owned(), message: error.to_string(), failed_mod: None,
        })
    }

    fn ensure_stopped(&self, _root: &Path) -> Result<(), String> {
        self.control.guard()
    }

    fn detect_legacy_install(
        &self,
        root: &Path,
        variant_id: &str,
    ) -> Result<LegacyInstallReport, String> {
        let variant = RogueCoreVariant::from_id(variant_id).map_err(|error| error.to_string())?;
        detect_rc_legacy(root, variant).map_err(|error| error.to_string())
    }

    fn build(&self, request: AdapterBuildRequest<'_>) -> Result<AdapterBuildProduct, AdapterBuildError> {
        if self.control.fail_build.load(Ordering::SeqCst) {
            return Err(AdapterBuildError::Message("injected build failure".to_owned()));
        }
        let root = Path::new(&request.installation.root_path);
        let base_bytes = fs::read(root.join(&request.installation.main_pak_relative_path))
            .map_err(|error| error.to_string())?;
        let base = self
            .store
            .publish_blob_reader(
                &mut Cursor::new(base_bytes),
                Some("application/vnd.unreal.pak".to_owned()),
            )
            .map_err(|error| error.to_string())?;
        let base_grant = self
            .store
            .grant_blob(&base)
            .map_err(|error| error.to_string())?;
        let inputs = request.profile.planned_inputs();
        let pack_plan = create_rc_build_plan(RogueCoreBuildPlanRequest {
            installation: request.installation.clone(),
            profile_revision: request.profile.profile_revision,
            module_lock_digest: request.module_closure.digest.clone(),
            settings: request.settings.clone(),
            base_game_artifact: base.clone(),
            patch_resource_lock_digest: None,
            ordered_inputs: inputs.clone(),
        })
        .map_err(|error| error.to_string())?;
        let grants = request
            .input_grants
            .iter()
            .zip(&inputs)
            .map(|(artifact, input)| RogueCoreBuildInput {
                input_id: input.input_id.clone(),
                artifact,
            })
            .collect();
        let built = self
            .builder
            .build(RogueCoreBuildRequest {
                plan: &pack_plan,
                base_game_artifact: &base_grant,
                inputs: grants,
                patch_package: None,
            }, &|stage| (request.report)(stage, &request.profile.ordered_inputs))
            .map_err(|error| error.to_string())?;
        let conflicts = inspect_conflicts(&self.engine, &inputs, request.input_grants)?;
        if request.purpose == BuildPurpose::Pack {
            return Ok(AdapterBuildProduct {
                build_plan: pack_plan,
                outputs: built.outputs,
                deploy_plan: None,
                conflicts,
                companion_manifests: Vec::new(),
            });
        }
        let install_plan = create_rc_build_plan(RogueCoreBuildPlanRequest {
            installation: request.installation.clone(),
            profile_revision: request.profile.profile_revision,
            module_lock_digest: request.module_closure.digest.clone(),
            settings: request.settings.clone(),
            base_game_artifact: base,
            patch_resource_lock_digest: Some(request.module_closure.digest.clone()),
            ordered_inputs: inputs,
        })
        .map_err(|error| error.to_string())?;
        let preconditions = target_preconditions(root, built.outputs.iter().map(|output| &output.target_relative_path))?;
        let deploy_plan = create_rc_deploy_plan(
            &install_plan,
            built.outputs.clone(),
            Vec::new(),
            preconditions,
        )
        .map_err(|error| error.to_string())?;
        Ok(AdapterBuildProduct {
            build_plan: install_plan,
            outputs: built.outputs,
            deploy_plan: Some(deploy_plan),
            conflicts,
            companion_manifests: Vec::new(),
        })
    }
}

struct GameFixture {
    _sandbox: TempDir,
    root: PathBuf,
    library: LibraryStore,
    artifacts: ArtifactStore,
    database: KernelDatabase,
    transactions: FileTransactionManager,
    service: InstallService,
    control: Arc<AdapterControl>,
    requests: Vec<BuildRequest>,
    output_path: String,
}

impl GameFixture {
    fn new(game: FixtureGame, profile_count: usize) -> Self {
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
        let descriptor = match game {
            FixtureGame::Drg => mintcat_game_drg::descriptor(),
            FixtureGame::RogueCore => mintcat_game_rogue_core::descriptor(),
        };
        let variant = descriptor
            .variants
            .iter()
            .find(|variant| variant.variant_id == game.variant_id())
            .unwrap();
        let main_path = root.join(&variant.main_pak_relative_path);
        fs::create_dir_all(main_path.parent().unwrap()).unwrap();
        fs::create_dir_all(root.join(&variant.binaries_relative_path)).unwrap();
        fs::write(
            &main_path,
            base_pak(&format!("{}/AssetRegistry.bin", game.content_prefix())),
        )
        .unwrap();

        let input_a = pak(&[
            (
                &format!("{}/Content/Mods/Shared/value.bin", game.content_prefix()),
                b"first".as_slice(),
            ),
            (
                &format!("{}/Content/Mods/First/only.bin", game.content_prefix()),
                b"one".as_slice(),
            ),
        ]);
        let input_b = pak(&[
            (
                &format!("{}/Content/Mods/Shared/value.bin", game.content_prefix()),
                b"second".as_slice(),
            ),
            (
                &format!("{}/Content/Mods/Second/only.bin", game.content_prefix()),
                b"two".as_slice(),
            ),
        ]);
        let artifact_a = publish(&store, &input_a);
        let artifact_b = publish(&store, &input_b);

        let library = LibraryStore::open(&layout).unwrap();
        let snapshot = library_snapshot(game, &root, &artifact_a, &artifact_b, profile_count);
        let backup_path = sandbox.path().join("library-backup.json");
        fs::write(
            &backup_path,
            serde_json::to_vec(&LibraryBackup {
                format: LIBRARY_BACKUP_FORMAT.to_owned(),
                exported_at_ms: 1,
                snapshot,
            })
            .unwrap(),
        )
        .unwrap();
        library.restore_from(&backup_path).unwrap();

        let control = Arc::new(AdapterControl::default());
        let engine = UnrealPakEngine::open(
            store.clone(),
            sandbox.path().join("conflicts"),
            UnrealEngineLimits::default(),
        )
        .unwrap();
        let adapter: Arc<dyn GameInstallAdapter> = match game {
            FixtureGame::Drg => Arc::new(DrgTestAdapter {
                store: store.clone(),
                builder: DrgBuilder::open(
                    store.clone(),
                    sandbox.path().join("drg-build"),
                    DrgBuildLimits::default(),
                )
                .unwrap(),
                engine,
                control: control.clone(),
            }),
            FixtureGame::RogueCore => Arc::new(RogueCoreTestAdapter {
                store: store.clone(),
                builder: RogueCoreBuilder::open(
                    store.clone(),
                    sandbox.path().join("rc-build"),
                    RogueCoreBuildLimits::default(),
                )
                .unwrap(),
                engine,
                control: control.clone(),
            }),
        };
        let database = KernelDatabase::open(&layout).unwrap();
        let transactions = FileTransactionManager::open(
            database.clone(),
            layout.state_dir.join("file-transactions"),
        )
        .unwrap();
        let closure = ModuleClosure::new(vec![ModuleClosureEntry {
            module_id: match game {
                FixtureGame::Drg => "mintcat.game.drg",
                FixtureGame::RogueCore => "mintcat.game.rogue-core",
            }
            .to_owned(),
            version: "1.0.0-test".to_owned(),
            package_digest: format!("sha256:{:064x}", 42),
        }])
        .unwrap();
        let jobs = mintcat_runtime_jobs::JobStore::open(database.clone(), "generation:test", 64).unwrap();
        let (interactions, _) = mintcat_runtime_broker::open_interaction_broker(database.clone(), jobs).unwrap();
        let local = mintcat_source_local::LocalSource::new(
            store.clone(), interactions, Default::default(), database.clone(),
        ).unwrap();
        let service = InstallService::open(
            database.clone(),
            library.clone(),
            OWNER,
            "generation:test",
            store.clone(),
            transactions.clone(),
            GameAdapterRegistry::new([(closure.clone(), adapter)]).unwrap(),
            local,
        )
        .unwrap();
        let requests = (0..profile_count)
            .map(|index| BuildRequest {
                owner_scope: OWNER.to_owned(),
                profile_id: format!("profile:{index}"),
                expected_profile_revision: PROFILE_REVISION,
                expected_content_revision: CONTENT_REVISION,
                installation_id: format!("installation:{index}"),
                variant_id: game.variant_id().to_owned(),
                settings: match game {
                    FixtureGame::Drg => DrgSettings {
                        ue4ss_enabled: false,
                        ..DrgSettings::default()
                    }
                    .snapshot(1)
                    .unwrap(),
                    FixtureGame::RogueCore => RogueCoreSettings {
                        ue4ss_enabled: false,
                        ..RogueCoreSettings::default()
                    }
                    .snapshot(1)
                    .unwrap(),
                },
                module_closure: closure.clone(),
                input_metadata: vec![
                    ContentInputMetadata {
                        profile_mod_id: format!("profile-mod:{index}:a"),
                        format: GameInputFormat::Pak,
                        audio_only_hint: false,
                    },
                    ContentInputMetadata {
                        profile_mod_id: format!("profile-mod:{index}:b"),
                        format: GameInputFormat::Pak,
                        audio_only_hint: false,
                    },
                ],
            })
            .collect();
        Self {
            _sandbox: sandbox,
            root,
            library,
            artifacts: store,
            database,
            transactions,
            service,
            control,
            requests,
            output_path: variant.mod_pak_relative_path.clone(),
        }
    }

    fn request(&self, index: usize) -> BuildRequest {
        self.requests[index].clone()
    }

    fn receipts(&self, watch: bool) -> mintcat_sdk::InstallReceiptsResult {
        self.service.receipt_summary(&mintcat_sdk::InstallReceiptsParams {
            installation_id: "installation:0".into(), watch: Some(watch),
        }).unwrap()
    }

    fn plan(&self, index: usize) -> ImmutableInstallPlan {
        self.service
            .plan_install(
                PlanInstallRequest {
                    build: self.request(index),
                    expires_in_ms: 60_000,
                },
                &FileCancellation::default(),
                &|_, _| {},
            )
            .unwrap()
    }

    fn approval(plan: &ImmutableInstallPlan) -> ApprovalGrant {
        ApprovalGrant {
            approval_ref: format!("approval:{}", plan.plan_id),
            plan_id: plan.plan_id.clone(),
            plan_hash: plan.plan_hash.clone(),
            approved_risks: plan.required_approvals.clone(),
            expires_at_ms: plan.expires_at_ms,
        }
    }
}

fn add_local_input(
    fixture: &GameFixture,
    game: FixtureGame,
    source: &Path,
    format: GameInputFormat,
    audio_only_hint: bool,
) -> BuildRequest {
    let mut build = fixture.request(0);
    let auth = LibraryAuthorization::new(OWNER, [CONTENT_WRITE_PERMISSION]);
    let artifact = publish(&fixture.artifacts, &fs::read(source).unwrap());
    let version = artifact.digest.clone();
    let request = SourceAddRequest {
        profile_id: build.profile_id.clone(),
        reference: mintcat_sdk::ModRef {
            source_id: "local".into(),
            remote_game_key: game.game_key().into(),
            remote_mod_id: version.clone(),
            version_id: Some(version.clone()),
            remote_file_id: Some(version.clone()),
        },
        expected_content_revision: build.expected_content_revision,
        group_id: None,
        include_dependencies: None,
    };
    let target = fixture.library.source_add_target(&auth, &request).unwrap();
    let added = fixture.library.commit_local_source_add(
        &auth, "local-mod", &request, &target,
        &SourceAddMetadata {
            display_name: "Local mod".into(),
            profile_url: None,
            logo_url: None,
            tags: vec![],
            approval_status: String::new(),
            online_update_at_ms: 0,
            versions: vec![SourceAddVersion {
                version_id: version.clone(), remote_file_id: None,
                file_size: artifact.size, display_version: String::new(),
            }],
            selected_version_id: Some(version),
        },
        &artifact, &source.canonicalize().unwrap(), "generation:test",
    ).unwrap();
    build.expected_content_revision = added.content_revision;
    build.input_metadata.push(ContentInputMetadata {
        profile_mod_id: added.profile_mod_id, format, audio_only_hint,
    });
    build
}

fn read_pack_entry(mut reader: impl std::io::Read + std::io::Seek, path: &str) -> Vec<u8> {
    let archive = mintcat_unreal_pak::PakArchive::open(&mut reader).unwrap();
    let stored = archive.metadata().files.iter().find(|stored| {
        mintcat_unreal_pak::normalize_entry_path(&archive.metadata().mount_point, stored).unwrap() == path
    }).unwrap();
    let mut bytes = Vec::new();
    archive.read_file_to(stored, &mut reader, &mut bytes).unwrap();
    bytes
}

#[test]
fn receipt_tracks_saved_game_options_not_the_number_of_saves() {
    let fixture = GameFixture::new(FixtureGame::Drg, 1);
    let plan = fixture.plan(0);
    fixture.service.apply(&plan.plan_id, &plan.plan_hash, &GameFixture::approval(&plan),
        &FileCancellation::default()).unwrap();
    let auth = LibraryAuthorization::new(OWNER, [mintcat_library_service::METADATA_WRITE_PERMISSION]);
    let save = |revision, compression: &str| {
        fixture.library.update_settings(&auth, &format!("save-{revision}"), &mintcat_sdk::SettingsUpdateParams {
            scope: mintcat_sdk::SettingsScope::Value(serde_json::json!({"kind":"game","gameId":DRG_GAME_ID})),
            section: "game".into(),
            values: serde_json::json!({"compression":compression, "ue4ssEnabled":false}),
            expected_revision: revision,
        }, None).unwrap();
    };
    let reason = || fixture.receipts(false).deployed_profile.unwrap().reinstall_reason;
    assert_eq!(reason(), None);
    save(0, "zlib");
    assert_eq!(reason(), Some(mintcat_sdk::ReinstallReason::SettingsChanged));
    save(1, "none");
    assert_eq!(reason(), None);
}

#[test]
fn deleting_a_deployed_pak_requires_installation_until_repaired() {
    let fixture = GameFixture::new(FixtureGame::RogueCore, 1);
    let install = || {
        let plan = fixture.plan(0);
        fixture.service.apply(&plan.plan_id, &plan.plan_hash, &GameFixture::approval(&plan),
            &FileCancellation::default()).unwrap();
    };
    install();
    let first = fixture.receipts(true);
    assert_eq!(first.deployed_profile.unwrap().reinstall_reason, None);
    let target = fixture.root.join(&fixture.output_path);
    let expected = fs::read(&target).unwrap();
    fs::remove_file(&target).unwrap();
    // Launch verification must bypass the watcher's quiet period.
    assert_eq!(fixture.receipts(false).deployed_profile.unwrap().reinstall_reason,
        Some(mintcat_sdk::ReinstallReason::DeployedFileMissing));
    install();
    assert_eq!(fs::read(target).unwrap(), expected);
    let repaired = fixture.receipts(true);
    assert_ne!(first.items[0].receipt_id, repaired.items[0].receipt_id);
    assert_eq!(repaired.deployed_profile.unwrap().reinstall_reason, None);
}

#[test]
fn rebuilding_local_pak_reads_current_bytes_but_approved_plan_keeps_its_snapshot() {
    let game = FixtureGame::Drg;
    let fixture = GameFixture::new(game, 1);
    let source = fixture._sandbox.path().join("mod.pak");
    let path = "FSD/Content/Mods/Local/edited.bin";
    let replace = |bytes: &[u8]| fs::write(&source, pak(&[(path, bytes)])).unwrap();
    replace(b"one");
    let build = add_local_input(&fixture, game, &source, GameInputFormat::Pak, false);
    let cancel = FileCancellation::default();
    let pack_entry = || {
        let result = fixture.service.pack(build.clone(), &cancel, &|_, _| {}).unwrap();
        let grant = fixture.artifacts.grant_blob(&result.outputs[0].artifact).unwrap();
        read_pack_entry(grant.open_read().unwrap(), path)
    };
    assert_eq!(pack_entry(), b"one");
    replace(b"two");
    assert_eq!(pack_entry(), b"two");

    let plan = fixture.service.plan_install(PlanInstallRequest {
        build: build.clone(), expires_in_ms: 60_000,
    }, &cancel, &|_, _| {}).unwrap();
    replace(b"six");
    fixture.service.apply(&plan.plan_id, &plan.plan_hash, &GameFixture::approval(&plan), &cancel).unwrap();
    assert_eq!(read_pack_entry(fs::File::open(fixture.root.join(&fixture.output_path)).unwrap(), path), b"two");
    assert_eq!(pack_entry(), b"six");

    let reason = || fixture.receipts(false).deployed_profile.unwrap().reinstall_reason;
    assert_eq!(fixture.receipts(true).deployed_profile.unwrap().reinstall_reason,
        Some(mintcat_sdk::ReinstallReason::LocalSourceChanged));
    let install = || {
        let plan = fixture.service.plan_install(PlanInstallRequest {
            build: build.clone(), expires_in_ms: 60_000,
        }, &cancel, &|_, _| {}).unwrap();
        fixture.service.apply(&plan.plan_id, &plan.plan_hash, &GameFixture::approval(&plan), &cancel).unwrap();
    };
    install();
    assert_eq!(fixture.receipts(true).deployed_profile.unwrap().reinstall_reason, None);
    fs::remove_file(&source).unwrap();
    assert_eq!(reason(), Some(mintcat_sdk::ReinstallReason::LocalSourceMissing));
    assert_eq!(pack_entry(), b"one");
    install();
    assert_eq!(reason(), None);
    replace(b"new");
    assert_eq!(reason(), Some(mintcat_sdk::ReinstallReason::LocalSourceChanged));
}

#[test]
fn both_games_merge_every_zip_pak_even_with_an_audio_hint() {
    use std::io::Write as _;
    use zip::{write::SimpleFileOptions, ZipWriter};

    for game in [FixtureGame::Drg, FixtureGame::RogueCore] {
        let fixture = GameFixture::new(game, 1);
        let source = fixture._sandbox.path().join("multi.zip");
        let a = format!("{}/Content/Mods/Local/a.wem", game.content_prefix());
        let b = format!("{}/Content/Mods/Local/b.wem", game.content_prefix());
        let shared = format!("{}/Content/Mods/Local/shared.wem", game.content_prefix());
        let mut archive = ZipWriter::new(fs::File::create(&source).unwrap());
        for (name, bytes) in [
            ("nested/z.PAK", pak(&[(&b, b"second asset"), (&shared, b"loses")])),
            ("A.pak", pak(&[(&a, b"first asset"), (&shared, b"wins")])),
        ] {
            archive.start_file(name, SimpleFileOptions::default()).unwrap();
            archive.write_all(&bytes).unwrap();
        }
        archive.finish().unwrap();
        let build = add_local_input(&fixture, game, &source, GameInputFormat::Zip, true);
        let result = fixture.service.pack(build, &FileCancellation::default(), &|_, _| {}).unwrap();
        let merged = result.outputs.iter().find(|output| output.role == GameOutputRole::ModPak).unwrap();
        let grant = fixture.artifacts.grant_blob(&merged.artifact).unwrap();
        let entry = |path| read_pack_entry(grant.open_read().unwrap(), path);
        assert_eq!(entry(&a), b"first asset");
        assert_eq!(entry(&b), b"second asset");
        assert_eq!(entry(&shared), b"wins");
    }
}

#[test]
fn profile_build_snapshot_carries_room_sync_only_for_enabled_inputs() {
    use mintcat_sdk::ModsSetRoomSyncParams;

    let fixture = GameFixture::new(FixtureGame::Drg, 1);
    let mut build = fixture.request(0);
    let auth = LibraryAuthorization::new(OWNER, [CONTENT_WRITE_PERMISSION.to_owned()]);
    let initial = crate::profile::capture_profile(&fixture.library.snapshot().unwrap(), &build).unwrap();
    let json = serde_json::to_value(&initial).unwrap();
    assert!(json["orderedInputs"][0]["input"].get("syncToRoom").is_none());
    let round_trip = serde_json::from_value(json).unwrap();
    crate::profile::verify_profile_snapshot(&round_trip).unwrap();
    let mut tampered = serde_json::to_value(&round_trip).unwrap();
    tampered["orderedInputs"][0]["input"]["syncToRoom"] = serde_json::json!(true);
    assert!(crate::profile::verify_profile_snapshot(&serde_json::from_value(tampered).unwrap()).is_err());

    let id = build.input_metadata[0].profile_mod_id.clone();
    let params = ModsSetRoomSyncParams {
        profile_id: build.profile_id.clone(),
        profile_mod_id: id.clone(),
        expected_content_revision: build.expected_content_revision,
        sync_to_room: true,
    };
    let changed = fixture.library.set_mod_room_sync(&auth, "enable-room-sync", &params).unwrap();
    let library = fixture.library.snapshot().unwrap();
    assert!(matches!(crate::profile::capture_profile(&library, &build), Err(InstallError::ProfileChanged { .. })));
    build.expected_content_revision = changed.content_revision;
    let opted_in = crate::profile::capture_profile(&library, &build).unwrap();
    assert!(opted_in.ordered_inputs[0].input.sync_to_room);
    assert!(!opted_in.ordered_inputs[1].input.sync_to_room);
    assert_ne!(opted_in.digest, initial.digest);

    let disabled = fixture.library.set_profile_mod_enabled(&auth, &SetProfileModEnabled {
        idempotency_key: "disable-room-sync-mod".into(),
        profile_id: build.profile_id.clone(),
        profile_mod_id: id.clone(),
        expected_content_revision: changed.content_revision,
        enabled: false,
    }).unwrap();
    build.expected_content_revision = disabled.content_revision;
    build.input_metadata.retain(|input| input.profile_mod_id != id);
    let library = fixture.library.snapshot().unwrap();
    assert!(library.profile_mods.iter().any(|row| row.profile_mod_id == id && !row.enabled && row.sync_to_room));
    let captured = crate::profile::capture_profile(&library, &build).unwrap();
    assert_eq!(captured.ordered_inputs.len(), 1);
    assert!(!captured.ordered_inputs[0].input.sync_to_room);
}

fn library_snapshot(
    game: FixtureGame,
    root: &Path,
    artifact_a: &ArtifactRef,
    artifact_b: &ArtifactRef,
    profile_count: usize,
) -> LibrarySnapshot {
    let mut snapshot = LibrarySnapshot::default();
    snapshot.games.push(GameDefinition {
        game_id: game.game_id().to_owned(),
        game_key: game.game_key().to_owned(),
        display_name: game.game_id().to_owned(),
        icon: String::new(),
        active: true,
        created_at_ms: 1,
        updated_at_ms: 1,
    });
    for index in 0..profile_count {
        snapshot.installations.push(GameInstallation {
            installation_id: format!("installation:{index}"),
            game_id: game.game_id().to_owned(),
            root_path: Some(root.to_string_lossy().into_owned()),
            state: "configured".to_owned(),
            incarnation_id: format!("installation-incarnation:{index}"),
            created_at_ms: 1,
            updated_at_ms: 1,
        });
        snapshot.profiles.push(ProfileRecord {
            profile_id: format!("profile:{index}"),
            game_id: game.game_id().to_owned(),
            owner_scope: OWNER.to_owned(),
            name: format!("profile-{index}"),
            display_name: format!("Profile {index}"),
            active: index == 0,
            description: String::new(),
            revision: PROFILE_REVISION,
            content_revision: CONTENT_REVISION,
            lease_epoch: 0,
            incarnation_id: format!("profile-incarnation:{index}"),
            last_used_at_ms: 1,
            created_at_ms: 1,
            updated_at_ms: 1,
            deleted_at_ms: None,
        });
        snapshot.download_operations.push(DownloadOperationRecord {
            operation_id: format!("download:{index}"),
            owner_scope: OWNER.to_owned(),
            idempotency_scope: "fixture".to_owned(),
            idempotency_key: format!("download:{index}"),
            inputs_hash: format!("sha256:{:064x}", index + 1),
            profile_id: format!("profile:{index}"),
            mode: "prepare-and-apply".to_owned(),
            expected_content_revision: CONTENT_REVISION,
            target_incarnation_id: format!("profile-incarnation:{index}"),
            owner_generation: "generation:fixture".to_owned(),
            fence_epoch: 1,
            state: "succeeded".to_owned(),
            result_json: Some("{}".to_owned()),
            error_code: None,
            created_at_ms: 1,
            updated_at_ms: 1,
            completed_at_ms: Some(1),
        });
        for (suffix, artifact, order) in [("a", artifact_a, 10), ("b", artifact_b, 20)] {
            let mod_id = format!("mod:{index}:{suffix}");
            let profile_mod_id = format!("profile-mod:{index}:{suffix}");
            let version_id = format!("version:{index}:{suffix}");
            snapshot.mods.push(LibraryMod {
                mod_id: mod_id.clone(),
                game_id: game.game_id().to_owned(),
                source_id: "local".to_owned(),
                remote_game_key: game.game_key().to_owned(),
                remote_mod_id: format!("{index}-{}", if suffix == "a" { "1" } else { "2" }),
                revision: 1,
                incarnation_id: format!("mod-incarnation:{index}:{suffix}"),
                name_id: format!("mod-{suffix}"),
                display_name: format!("Mod {}", suffix.to_ascii_uppercase()),
                original_name: format!("Mod {suffix}"),
                url: String::new(),
                logo_url: None,
                tags: Vec::new(),
                approval_status: "approved".to_owned(),
                dependency_mod_id: None,
                last_update_at_ms: 1,
                online_update_at_ms: 1,
                online_available: true,
                local_missing: false,
                created_at_ms: 1,
                updated_at_ms: 1,
            });
            snapshot.versions.push(ModContentVersion {
                mod_id: mod_id.clone(),
                version_id: version_id.clone(),
                remote_file_id: None,
                artifact_digest: Some(artifact.digest.clone()),
                legacy_location: None,
                availability: "remote".to_owned(),
                current: true,
                created_at_ms: 1,
                updated_at_ms: 1,
                source_url: None,
                file_size: artifact.size,
                legacy_download_status: None,
                display_version: String::new(),
            });
            snapshot.profile_mods.push(ProfileModRecord {
                profile_mod_id: profile_mod_id.clone(),
                profile_id: format!("profile:{index}"),
                mod_id,
                group_id: None,
                incarnation_id: format!("profile-mod-incarnation:{index}:{suffix}"),
                sort_order: order,
                enabled: true,
                sync_to_room: false,
                used_version: Some(version_id.clone()),
                version_selection_kind: "auto".to_owned(),
                selected_version_id: None,
                created_at_ms: 1,
                updated_at_ms: 1,
            });
            snapshot
                .profile_content_bindings
                .push(ProfileContentBindingRecord {
                    profile_mod_id,
                    version_id,
                    artifact_digest: artifact.digest.clone(),
                    operation_id: format!("download:{index}"),
                    updated_at_ms: 1,
                });
        }
    }
    for (index, artifact) in [artifact_a, artifact_b].into_iter().enumerate() {
        snapshot.content_refs.push(ContentRefRecord {
            digest: artifact.digest.clone(),
            size: artifact.size,
            verified: true,
            grant_id: format!("grant:{index}"),
            created_at_ms: 1,
        });
    }
    snapshot
}

fn inspect_conflicts(
    engine: &UnrealPakEngine,
    inputs: &[mintcat_game_api::PlannedGameInput],
    grants: &[ArtifactGrant],
) -> Result<Vec<BuildConflict>, String> {
    let inputs = inputs
        .iter()
        .zip(grants)
        .map(|(input, artifact)| UnrealInput {
            input_id: input.input_id.clone(),
            artifact,
            format: match input.format {
                GameInputFormat::Pak => UnrealInputFormat::Pak,
                GameInputFormat::Zip => UnrealInputFormat::Zip,
                GameInputFormat::DirectorySnapshot => UnrealInputFormat::DirectorySnapshot,
            },
            content_prefix: None,
        })
        .collect();
    engine
        .conflicts(inputs)
        .map_err(|error| error.to_string())
        .map(|conflicts| {
            conflicts
                .into_iter()
                .map(|conflict| BuildConflict {
                    relative_path: conflict.relative_path,
                    winner_input_id: conflict.winner_input_id,
                    shadowed_input_ids: conflict.shadowed_input_ids,
                })
                .collect()
        })
}

fn target_preconditions<'a>(
    root: &Path,
    targets: impl Iterator<Item = &'a String>,
) -> Result<BTreeMap<String, DeployPrecondition>, String> {
    group_preconditions(
        targets
            .map(|relative_path| {
                let path = root.join(relative_path);
                let precondition = if path.is_file() {
                    let bytes = fs::read(&path).map_err(|error| error.to_string())?;
                    DeployPrecondition::Digest(format!("sha256:{:x}", Sha256::digest(bytes)))
                } else {
                    DeployPrecondition::Absent
                };
                Ok((relative_path.clone(), precondition))
            })
            .collect::<Result<Vec<_>, String>>()?,
    )
    .map_err(|error| error.to_string())
}

fn base_pak(registry_path: &str) -> Vec<u8> {
    let mut registry = Vec::new();
    AssetRegistry::empty().write(&mut registry).unwrap();
    pak(&[(registry_path, &registry)])
}

fn pak(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer =
        PakBundleWriter::new(Cursor::new(Vec::new()), &[], &PakBuildTarget::default()).unwrap();
    for (path, content) in files {
        writer.write_file(path, content).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn publish(store: &ArtifactStore, bytes: &[u8]) -> ArtifactRef {
    store
        .publish_blob_reader(
            &mut Cursor::new(bytes),
            Some("application/vnd.unreal.pak".to_owned()),
        )
        .unwrap()
}

fn game_files(root: &Path) -> BTreeMap<String, Vec<u8>> {
    fn visit(root: &Path, path: &Path, files: &mut BTreeMap<String, Vec<u8>>) {
        for entry in fs::read_dir(path).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if path.is_dir() {
                visit(root, &path, files);
            } else {
                files.insert(
                    path.strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/"),
                    fs::read(path).unwrap(),
                );
            }
        }
    }
    let mut files = BTreeMap::new();
    visit(root, root, &mut files);
    files
}

fn retained_install_content(fixture: &GameFixture, now_ms: i64) -> std::collections::HashSet<String> {
    let authorization = LibraryAuthorization::new(OWNER, [mintcat_library_service::READ_PERMISSION, CONTENT_WRITE_PERMISSION]);
    let mut retained: std::collections::HashSet<_> = fixture.library.retained_artifact_digests(&authorization).unwrap().into_iter().collect();
    retained.extend(fixture.service.retained_artifact_digests(now_ms).unwrap());
    retained
}

#[test]
fn prepared_install_artifacts_survive_gc_until_plan_expiry() {
    let fixture = GameFixture::new(FixtureGame::Drg, 1);
    let plan = fixture.plan(0);
    let executable = &plan.deploy_plan.files.iter().find(|file| file.executable).unwrap().artifact;
    let valid_gc = fixture.artifacts.collect_garbage(&retained_install_content(&fixture, plan.expires_at_ms)).unwrap();
    assert!(valid_gc.retained.contains(&format!("blob:{}", executable.digest)));
    let expired_gc = fixture.artifacts.collect_garbage(&retained_install_content(&fixture, plan.expires_at_ms + 1)).unwrap();
    assert!(expired_gc.removed.contains(&format!("blob:{}", executable.digest)));
}

#[test]
fn active_receipt_artifacts_survive_expiry_and_release_after_uninstall() {
    let fixture = GameFixture::new(FixtureGame::Drg, 1);
    let plan = fixture.plan(0);
    let executable = &plan.deploy_plan.files.iter().find(|file| file.executable).unwrap().artifact;
    let applied = fixture.service.apply(&plan.plan_id, &plan.plan_hash, &GameFixture::approval(&plan), &FileCancellation::default()).unwrap();
    let receipt = applied.receipt.unwrap();
    let active_gc = fixture.artifacts.collect_garbage(&retained_install_content(&fixture, plan.expires_at_ms + 1)).unwrap();
    assert!(active_gc.retained.contains(&format!("blob:{}", executable.digest)));
    let result = fixture.service.uninstall(&UninstallRequest {
        installation_id: "installation:0".to_owned(),
        receipt_id: receipt.receipt_id,
        expected_profile_revision: PROFILE_REVISION,
    }, &FileCancellation::default()).unwrap();
    assert_eq!(result.disposition, UnifiedUninstallDisposition::Completed);
    let released_gc = fixture.artifacts.collect_garbage(&retained_install_content(&fixture, plan.expires_at_ms + 1)).unwrap();
    assert!(released_gc.removed.contains(&format!("blob:{}", executable.digest)));
}

#[test]
fn drg_pack_install_and_uninstall_run_without_a_gui_and_report_first_wins() {
    let fixture = GameFixture::new(FixtureGame::Drg, 1);
    let before_pack = game_files(&fixture.root);
    let pack = fixture
        .service
        .pack(fixture.request(0), &FileCancellation::default(), &|_, _| {})
        .unwrap();
    assert_eq!(game_files(&fixture.root), before_pack);
    assert_eq!(pack.summary.winners.len(), 1);
    assert_eq!(pack.summary.winners[0].winner_display_name, "Mod A");
    assert_eq!(pack.summary.winners[0].shadowed_display_names, ["Mod B"]);
    assert_eq!(pack.summary.winners[0].rule, "first-input-wins");

    let plan = fixture.plan(0);
    assert!(plan.required_approvals.contains("native-code-execution"));
    let summary = || fixture.receipts(false);
    assert!(summary().items.is_empty()); // Packing and planning did not deploy anything.
    let applied = fixture
        .service
        .apply(
            &plan.plan_id,
            &plan.plan_hash,
            &GameFixture::approval(&plan),
            &FileCancellation::default(),
        )
        .unwrap();
    let receipt = applied.receipt.unwrap();
    assert!(fixture.root.join(&fixture.output_path).is_file());
    assert_eq!(receipt.plan_hash, plan.plan_hash);
    let deployed = summary().deployed_profile.unwrap();
    assert_eq!(deployed.profile_id, plan.profile.profile_id);
    assert_eq!(deployed.profile_incarnation_id, plan.profile.profile_incarnation_id);
    assert_eq!(deployed.installation_incarnation_id, plan.profile.installation_incarnation_id);
    assert_eq!(deployed.variant_id, plan.variant_id);
    assert_eq!(deployed.content_revision, CONTENT_REVISION);

    let mut build = fixture.request(0);
    let authorization = LibraryAuthorization::new(OWNER, [CONTENT_WRITE_PERMISSION]);
    for input in build.input_metadata.drain(..) {
        fixture.library.set_profile_mod_enabled(&authorization, &SetProfileModEnabled {
            idempotency_key: format!("disable-{}", input.profile_mod_id),
            profile_id: build.profile_id.clone(),
            profile_mod_id: input.profile_mod_id,
            expected_content_revision: build.expected_content_revision,
            enabled: false,
        }).unwrap();
        build.expected_content_revision += 1;
    }
    let replacement_plan = fixture.service.plan_install(PlanInstallRequest { build, expires_in_ms: 60_000 },
        &FileCancellation::default(), &|_, _| {}).unwrap();
    assert!(replacement_plan.profile.ordered_inputs.is_empty());
    assert_eq!(summary().deployed_profile.unwrap().content_revision, CONTENT_REVISION);
    let replacement_receipt = fixture
        .service
        .apply(
            &replacement_plan.plan_id,
            &replacement_plan.plan_hash,
            &GameFixture::approval(&replacement_plan),
            &FileCancellation::default(),
        )
        .unwrap()
        .receipt
        .unwrap();
    assert_ne!(replacement_receipt.receipt_id, receipt.receipt_id);
    let replaced = summary();
    assert_eq!(replaced.items[0].receipt_id, replacement_receipt.receipt_id);
    assert_eq!(replaced.deployed_profile.unwrap().content_revision, CONTENT_REVISION + 2);

    let uninstalled = fixture
        .service
        .uninstall(
            &UninstallRequest {
                installation_id: "installation:0".to_owned(),
                receipt_id: replacement_receipt.receipt_id,
                expected_profile_revision: PROFILE_REVISION,
            },
            &FileCancellation::default(),
        )
        .unwrap();
    assert_eq!(
        uninstalled.disposition,
        UnifiedUninstallDisposition::Completed
    );
    assert_eq!(uninstalled.processed_receipt_ids.len(), 2);
    assert!(!fixture.root.join(&fixture.output_path).exists());
    let cleared = summary();
    assert!(cleared.items.is_empty());
    assert!(cleared.deployed_profile.is_none());
    assert!(uninstalled.foreign_files_untouched);
}

#[test]
fn drg_receiver_apply_prunes_receipt_owned_integration_and_preserves_manual_files() {
    const HOOK: &str = "FSD/Binaries/Win64/x3daudio1_7.dll";
    const LEGACY: &str = "FSD/Content/Paks/mods_P.pak";
    const XBOX: &str = "FSD/Content/Paks/FSD-WinGDK_Mods.pak";
    const MANUAL: &[u8] = b"unmanaged";
    for had_receipt in [true, false] {
        let fixture = GameFixture::new(FixtureGame::Drg, 1);
        let apply = |plan: &ImmutableInstallPlan| {
            fixture.service.apply(&plan.plan_id, &plan.plan_hash, &GameFixture::approval(plan), &FileCancellation::default())
                .unwrap().receipt.unwrap()
        };
        if had_receipt {
            apply(&fixture.plan(0));
        } else {
            fs::write(fixture.root.join(&fixture.output_path), MANUAL).unwrap();
            fs::write(fixture.root.join(HOOK), MANUAL).unwrap();
        }
        assert!(fixture.root.join(&fixture.output_path).is_file());
        assert!(fixture.root.join(HOOK).is_file());
        for target in [LEGACY, XBOX] {
            fs::write(fixture.root.join(target), MANUAL).unwrap();
        }

        let mut build = fixture.request(0);
        build.settings = DrgSettings::default().snapshot(1).unwrap();
        let authorization = LibraryAuthorization::new(OWNER, [CONTENT_WRITE_PERMISSION]);
        for input in build.input_metadata.drain(..) {
            let updated = fixture.library.set_profile_mod_enabled(&authorization, &SetProfileModEnabled {
                idempotency_key: format!("disable-{}", input.profile_mod_id),
                profile_id: build.profile_id.clone(),
                profile_mod_id: input.profile_mod_id,
                expected_content_revision: build.expected_content_revision,
                enabled: false,
            }).unwrap();
            build.expected_content_revision = updated.content_revision;
        }
        let plan = fixture.service.plan_install(PlanInstallRequest { build, expires_in_ms: 60_000 },
            &FileCancellation::default(), &|_, _| {}).unwrap();
        assert!(plan.profile.ordered_inputs.is_empty());
        assert!(plan.build_plan.outputs.is_empty());
        assert!(!plan.required_approvals.contains("legacy-install-takeover"));
        let receipt = apply(&plan);
        assert!(fixture.root.join("FSD/Binaries/Win64/ue4ss/mods/UE4SSL.PakSync/main.dll").is_file());
        assert_eq!(fs::read(fixture.root.join("FSD/Binaries/Win64/ue4ss/mods/UE4SSL.PakSync/paksync-room.exe")).unwrap(), b"helper");
        for target in [fixture.output_path.as_str(), HOOK] {
            if had_receipt {
                assert!(!fixture.root.join(target).exists());
                assert!(receipt.pruned_files.iter().any(|file| file.relative_path == target
                    && file.disposition == mintcat_runtime_file_transactions::PruneDisposition::Removed));
            } else {
                assert_eq!(fs::read(fixture.root.join(target)).unwrap(), MANUAL);
            }
        }
        for target in [LEGACY, XBOX] {
            assert_eq!(fs::read(fixture.root.join(target)).unwrap(), MANUAL);
        }
    }
}

#[test]
fn rogue_core_pack_install_and_uninstall_run_without_a_gui() {
    let fixture = GameFixture::new(FixtureGame::RogueCore, 1);
    let before_pack = game_files(&fixture.root);
    let pack = fixture
        .service
        .pack(fixture.request(0), &FileCancellation::default(), &|_, _| {})
        .unwrap();
    assert_eq!(game_files(&fixture.root), before_pack);
    assert_eq!(pack.build_plan.game_id, ROGUE_CORE_GAME_ID);
    assert_eq!(pack.summary.winners[0].winner_input_id, "profile-mod:0:a");

    let plan = fixture.plan(0);
    let applied = fixture
        .service
        .apply(
            &plan.plan_id,
            &plan.plan_hash,
            &GameFixture::approval(&plan),
            &FileCancellation::default(),
        )
        .unwrap();
    let receipt = applied.receipt.unwrap();
    assert!(fixture.root.join(&fixture.output_path).is_file());
    let uninstalled = fixture
        .service
        .uninstall(
            &UninstallRequest {
                installation_id: "installation:0".to_owned(),
                receipt_id: receipt.receipt_id,
                expected_profile_revision: PROFILE_REVISION,
            },
            &FileCancellation::default(),
        )
        .unwrap();
    assert_eq!(
        uninstalled.disposition,
        UnifiedUninstallDisposition::Completed
    );
    assert!(!fixture.root.join(&fixture.output_path).exists());
}

#[test]
fn legacy_takeover_requires_bound_approval_and_uninstall_removes_owned_file() {
    let fixture = GameFixture::new(FixtureGame::RogueCore, 1);
    let old = b"legacy managed output";
    let target = fixture.root.join(&fixture.output_path);
    fs::write(&target, old).unwrap();
    let plan = fixture.plan(0);
    assert!(plan.required_approvals.contains("legacy-install-takeover"));
    let mut incomplete = GameFixture::approval(&plan);
    incomplete.approved_risks.remove("legacy-install-takeover");
    assert!(matches!(
        fixture.service.apply(
            &plan.plan_id,
            &plan.plan_hash,
            &incomplete,
            &FileCancellation::default()
        ),
        Err(InstallError::Approval(_))
    ));
    assert_eq!(fs::read(&target).unwrap(), old);

    let receipt = fixture
        .service
        .apply(
            &plan.plan_id,
            &plan.plan_hash,
            &GameFixture::approval(&plan),
            &FileCancellation::default(),
        )
        .unwrap()
        .receipt
        .unwrap();
    assert_ne!(fs::read(&target).unwrap(), old);
    let result = fixture
        .service
        .uninstall(
            &UninstallRequest {
                installation_id: "installation:0".to_owned(),
                receipt_id: receipt.receipt_id,
                expected_profile_revision: PROFILE_REVISION,
            },
            &FileCancellation::default(),
        )
        .unwrap();
    assert_eq!(result.removed, [fixture.output_path.as_str()]);
    assert!(!target.exists());
}

#[test]
fn drg_takeover_uninstall_removes_all_six_paths_without_prompting_on_reinstall() {
    for pre_fix_receipt in [false, true] {
        let mut fixture = GameFixture::new(FixtureGame::Drg, 1);
        fixture.requests[0].settings = DrgSettings::default().snapshot(1).unwrap();
        fixture.control.old_drg_legacy_report.store(pre_fix_receipt, Ordering::SeqCst);
        let loader_paths = ["x3daudio1_7.dll", "dwmapi.dll"].into_iter().chain(DRG_UE4SSL_CORE)
            .map(|path| format!("{DRG_BIN}/{path}")).collect::<Vec<_>>();
        let takeover_paths = std::iter::once(&fixture.output_path).chain(&loader_paths).collect::<Vec<_>>();
        let external = format!("{DRG_BIN}/{DRG_EXTERNAL_SETTING}");
        let foreign_pak = "FSD/Content/Paks/FSD-WindowsNoEditor_audio_foreign_P.pak";
        let foreign_mod = format!("{DRG_BIN}/ue4ss/mods/ThirdParty/scripts/main.lua");
        for relative in takeover_paths.iter().map(|path| path.as_str()).chain([external.as_str(), foreign_pak, &foreign_mod]) {
            let path = fixture.root.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"preexisting").unwrap();
        }

        let plan = fixture.plan(0);
        assert!(plan.required_approvals.contains("legacy-install-takeover"));
        let apply = |plan: &ImmutableInstallPlan| {
            fixture.service.apply(&plan.plan_id, &plan.plan_hash, &GameFixture::approval(plan), &FileCancellation::default())
                .unwrap().receipt.unwrap()
        };
        let first = if pre_fix_receipt {
            // Commit real files with the previous runtime's disposition and only
            // its recorded top-level takeover paths in the immutable plan.
            let plans = crate::store::InstallPlanStore::open(fixture.database.clone()).unwrap();
            plans.begin_apply(&plan.plan_id, plan.created_at_ms).unwrap();
            let grants = plan.deploy_plan.files.iter().map(|file| fixture.artifacts.grant_blob(&file.artifact).unwrap())
                .collect::<Vec<_>>();
            let files = plan.deploy_plan.files.iter().zip(&grants).map(|(file, grant)| DeployFile {
                relative_path: file.target_relative_path.clone(),
                artifact: grant,
                expected_target: match &file.precondition {
                    DeployPrecondition::Absent => ExpectedTarget::Absent,
                    DeployPrecondition::Digest(digest) => ExpectedTarget::Digest(digest.clone()),
                },
                owner: file.owner.clone(),
                install_mode: file.executable.then_some(0o755),
            }).collect();
            let stopped = |_: &Path| Ok(());
            let prepared = fixture.transactions.prepare(DeployRequest {
                installation_id: plan.profile.installation_id.clone(), owner_scope: plan.owner_scope.clone(),
                root: fixture.root.clone(), game_fingerprint: plan.build_plan.game_fingerprint.clone(),
                profile_revision: plan.profile.profile_revision, plan_hash: plan.plan_hash.clone(),
                module_lock_digest: plan.module_closure.digest.clone(), files,
                discard_originals: Default::default(), prior_discards: Default::default(),
            }, &stopped).unwrap();
            let receipt = fixture.transactions.commit(prepared, &FileCancellation::default()).unwrap().receipt.unwrap();
            plans.mark_applied(&plan.plan_id, &receipt.receipt_id, plan.created_at_ms).unwrap();
            receipt
        } else {
            apply(&plan)
        };
        let reapply_plan = fixture.plan(0);
        assert!(!reapply_plan.required_approvals.contains("legacy-install-takeover"));
        let second = apply(&reapply_plan);
        let report = fixture.service.uninstall(&UninstallRequest {
            installation_id: plan.profile.installation_id.clone(),
            receipt_id: second.receipt_id.clone(),
            expected_profile_revision: PROFILE_REVISION,
        }, &FileCancellation::default()).unwrap();
        assert_eq!(report.processed_receipt_ids, [second.receipt_id, first.receipt_id]);
        for path in takeover_paths {
            assert!(report.removed.contains(path), "{path}: {report:?}");
            assert!(!fixture.root.join(path).exists());
        }
        assert_eq!(report.restored, [external.as_str()]);
        for path in [&external, foreign_pak, &foreign_mod] {
            assert_eq!(fs::read(fixture.root.join(path)).unwrap(), b"preexisting");
        }
        let reinstall = fixture.plan(0);
        assert!(!reinstall.required_approvals.contains("legacy-install-takeover"));
        apply(&reinstall);
    }
}

#[test]
fn cancellation_profile_change_target_change_and_build_failure_preserve_old_install() {
    let fixture = GameFixture::new(FixtureGame::RogueCore, 1);
    let target = fixture.root.join(&fixture.output_path);
    fs::write(&target, b"old-before-cancel").unwrap();
    let cancel_plan = fixture.plan(0);
    let cancellation = FileCancellation::default();
    cancellation.request();
    let cancelled = fixture
        .service
        .apply(
            &cancel_plan.plan_id,
            &cancel_plan.plan_hash,
            &GameFixture::approval(&cancel_plan),
            &cancellation,
        )
        .unwrap();
    assert_eq!(cancelled.disposition, ApplyDisposition::Cancelled);
    assert_eq!(fs::read(&target).unwrap(), b"old-before-cancel");

    let stale_plan = fixture.plan(0);
    let authorization = LibraryAuthorization::new(OWNER, [CONTENT_WRITE_PERMISSION]);
    fixture
        .library
        .set_profile_mod_enabled(
            &authorization,
            &SetProfileModEnabled {
                idempotency_key: "disable-after-plan".to_owned(),
                profile_id: "profile:0".to_owned(),
                profile_mod_id: "profile-mod:0:b".to_owned(),
                expected_content_revision: CONTENT_REVISION,
                enabled: false,
            },
        )
        .unwrap();
    assert!(matches!(
        fixture.service.apply(
            &stale_plan.plan_id,
            &stale_plan.plan_hash,
            &GameFixture::approval(&stale_plan),
            &FileCancellation::default()
        ),
        Err(InstallError::ProfileChanged { .. })
    ));
    assert_eq!(fs::read(&target).unwrap(), b"old-before-cancel");
    assert!(fixture.receipts(false).deployed_profile.is_none());

    let target_fixture = GameFixture::new(FixtureGame::RogueCore, 1);
    let target = target_fixture.root.join(&target_fixture.output_path);
    fs::write(&target, b"planned-old").unwrap();
    let plan = target_fixture.plan(0);
    fs::write(&target, b"externally-changed").unwrap();
    assert!(matches!(
        target_fixture.service.apply(
            &plan.plan_id,
            &plan.plan_hash,
            &GameFixture::approval(&plan),
            &FileCancellation::default()
        ),
        Err(InstallError::FileTransaction(
            FileTransactionError::TargetMismatch { .. }
        ))
    ));
    assert_eq!(fs::read(&target).unwrap(), b"externally-changed");

    let failed_fixture = GameFixture::new(FixtureGame::Drg, 1);
    let target = failed_fixture.root.join(&failed_fixture.output_path);
    fs::write(&target, b"old-before-build-failure").unwrap();
    failed_fixture
        .control
        .fail_build
        .store(true, Ordering::SeqCst);
    assert!(matches!(
        failed_fixture.service.plan_install(
            PlanInstallRequest {
                build: failed_fixture.request(0),
                expires_in_ms: 60_000,
            },
            &FileCancellation::default(),
            &|_, _| {},
        ),
        Err(InstallError::Adapter { .. })
    ));
    assert_eq!(fs::read(target).unwrap(), b"old-before-build-failure");
}

#[test]
fn backend_owned_apply_survives_client_drop_and_replays_explicit_result() {
    let fixture = GameFixture::new(FixtureGame::RogueCore, 1);
    let plan = fixture.plan(0);
    let service = fixture.service.clone();
    let plan_for_job = plan.clone();
    let job = thread::spawn(move || {
        service.apply(
            &plan_for_job.plan_id,
            &plan_for_job.plan_hash,
            &GameFixture::approval(&plan_for_job),
            &FileCancellation::default(),
        )
    });
    drop(plan);
    let applied = job.join().unwrap().unwrap();
    let receipt = applied.receipt.unwrap();
    let replay = fixture
        .service
        .apply(
            &applied.plan_id,
            &applied.plan_hash,
            &ApprovalGrant {
                approval_ref: "replay".to_owned(),
                plan_id: applied.plan_id.clone(),
                plan_hash: applied.plan_hash.clone(),
                approved_risks: BTreeSet::new(),
                expires_at_ms: i64::MAX,
            },
            &FileCancellation::default(),
        )
        .unwrap();
    assert_eq!(replay.disposition, ApplyDisposition::AlreadyCommitted);
    assert_eq!(replay.receipt.unwrap().receipt_id, receipt.receipt_id);
}

#[test]
fn same_physical_game_directory_is_mutually_exclusive_across_installations() {
    let fixture = GameFixture::new(FixtureGame::RogueCore, 2);
    let first = fixture.plan(0);
    let second = fixture.plan(1);
    // The first check precedes validation; the second holds the physical root lock.
    fixture.control.block_guard_after(1);
    let service = fixture.service.clone();
    let first_for_job = first.clone();
    let first_job = thread::spawn(move || {
        service.apply(
            &first_for_job.plan_id,
            &first_for_job.plan_hash,
            &GameFixture::approval(&first_for_job),
            &FileCancellation::default(),
        )
    });
    fixture.control.wait_until_entered();
    let second_result = fixture.service.apply(
        &second.plan_id,
        &second.plan_hash,
        &GameFixture::approval(&second),
        &FileCancellation::default(),
    );
    fixture.control.release();
    assert!(matches!(
        second_result,
        Err(InstallError::FileTransaction(
            FileTransactionError::RootBusy(_)
        ))
    ));
    assert_eq!(
        first_job.join().unwrap().unwrap().disposition,
        ApplyDisposition::Committed
    );
}

#[test]
fn storage_failures_keep_only_known_fields_through_install_and_rollback() {
    let root = tempdir().unwrap();
    let path = root.path().join("private").join("mod.pak");
    let expected = mintcat_runtime_kernel::volume_for_path(&path);
    let failure = install_app_error("apply", &FileTransactionError::InsufficientSpace {
        path: path.clone(), required: 3_000_000_000, available: 1_800_000_000,
    }.into());
    assert_eq!(failure.code, "INSUFFICIENT_SPACE");
    assert_eq!(failure.details["stage"], "install");
    assert_eq!(failure.details["volume"].as_str(), expected.as_deref());
    assert_eq!(failure.details["requiredBytes"], 3_000_000_000_u64);
    assert_eq!(failure.details["availableBytes"], 1_800_000_000_u64);
    // Staging has already created directories when it checks available space.
    assert!(failure.details.get("impact").is_none());
    assert!(!failure.details.to_string().contains("private"));

    let rolled_back = FileTransactionError::CommitRolledBack {
        transaction_id: "transaction".into(),
        source: Box::new(FileTransactionError::Io {
            path, source: std::io::ErrorKind::PermissionDenied.into(),
        }),
    };
    let denied = install_app_error("apply", &rolled_back.into());
    assert_eq!(denied.code, "PERMISSION_DENIED");
    assert_eq!(denied.details["reason"], "permission_denied");
    assert_eq!(denied.details["impact"], "rolled_back");
    assert!(denied.details.get("requiredBytes").is_none());
    assert!(!denied.details.to_string().contains("private"));
}

#[test]
fn worker_space_failure_is_bound_to_the_host_job_without_plugin_paths_or_secrets() {
    let worker = mintcat_runtime_supervisor::SupervisorError::WorkerApplication {
        code: "INSUFFICIENT_SPACE".into(), message_key: "storage.insufficient_space".into(),
        details: serde_json::json!({
            "volume":"D:", "availableBytes":0, "osError":112, "message":"private", "token":"secret",
        }),
    };
    let failure = install_app_error("pack-1", &AdapterBuildError::from(worker).into());
    assert_eq!(failure.code, "INSUFFICIENT_SPACE");
    assert_eq!(failure.job_id.as_deref(), Some("pack-1"));
    assert_eq!(failure.details, serde_json::json!({
        "stage":"pack", "reason":"insufficient_space", "volume":"D:", "availableBytes":0, "osError":112,
        "impact":"game_unchanged",
    }));
}

#[test]
fn sqlite_full_does_not_invent_a_volume_or_free_space() {
    let full = rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_FULL), None);
    let failure = install_app_error("apply", &InstallError::Database(full));
    assert_eq!(failure.code, "INSUFFICIENT_SPACE");
    assert_eq!(failure.details, serde_json::json!({"stage":"database","reason":"insufficient_space"}));
}

#[test]
fn adapter_and_app_errors_identify_the_failing_mod_by_display_name() {
    let fixture = GameFixture::new(FixtureGame::Drg, 1);
    let snapshot = fixture.plan(0).profile;
    let target_input = &snapshot.ordered_inputs[0];
    let raw = format!(
        "worker returned GAME_ADAPTER_FAILED: game.drg.request_failed (invalid loader input {}: corrupt archive)",
        target_input.profile_mod_id
    );
    let err = crate::service::adapter_error_for_profile(&snapshot, raw);
    let failed = err.failed_mod().expect("must identify failing mod");
    assert_eq!(failed.profile_mod_id, target_input.profile_mod_id);
    assert_eq!(failed.mod_id, target_input.mod_id);
    assert_eq!(failed.display_name, target_input.input.display_name);
    assert!(err.to_string().contains(&target_input.input.display_name));

    let app_err = install_app_error("job-err-1", &err);
    assert_eq!(app_err.code, "INSTALL_FAILED");
    assert_eq!(app_err.details["reason"], "mod_archive_invalid");
    assert!(!app_err.details.to_string().contains("worker returned"));
    assert_eq!(
        app_err.details["failedMod"]["displayName"],
        serde_json::json!(target_input.input.display_name)
    );
    assert_eq!(
        app_err.details["failedMod"]["profileModId"],
        serde_json::json!(target_input.profile_mod_id)
    );

    // Also match compatibility-builder staged filename (e.g. inputs/0.zip).
    let staged_err = crate::service::adapter_error_for_profile(
        &snapshot,
        "DRG compatibility builder failed: failed reading inputs/0.zip".to_owned(),
    );
    assert_eq!(
        staged_err.failed_mod().map(|m| m.display_name.as_str()),
        Some(target_input.input.display_name.as_str())
    );
}

#[test]
fn compatibility_builder_names_resolve_only_to_unique_profile_inputs() {
    let fixture = GameFixture::new(FixtureGame::Drg, 1);
    let mut snapshot = fixture.plan(0).profile;
    snapshot.ordered_inputs[0].input.display_name = "雪原扩展".into();
    let message = r#"Mod install failed: 雪原扩展: Failed to process pak for mod: 雪原扩展: Failed to populate asset registry for: "D:\private\game.pak": failed to get game path"#;
    let failure = crate::service::adapter_error_for_profile(&snapshot, message.to_owned())
        .submission_error("request", "install.plan");
    assert_eq!(failure.details["failedMod"]["displayName"], "雪原扩展");
    assert_eq!(failure.details["failedMod"]["profileModId"], snapshot.ordered_inputs[0].profile_mod_id);
    assert_eq!(failure.details["reason"], "mod_asset_path");
    assert!(!failure.details.to_string().contains("private"));

    let mut duplicate = snapshot.ordered_inputs[0].clone();
    duplicate.profile_mod_id = "another-input".into();
    snapshot.ordered_inputs.push(duplicate);
    let ambiguous = crate::service::adapter_error_for_profile(&snapshot, message.to_owned());
    assert!(ambiguous.failed_mod().is_none());
    let outside_range = crate::service::adapter_error_for_profile(&snapshot, "reading directory-10".into());
    assert!(outside_range.failed_mod().is_none());
}

#[test]
fn cloned_profile_can_be_packed_and_installed_immediately() {
    let fixture = GameFixture::new(FixtureGame::Drg, 1);
    let authorization = LibraryAuthorization::new(
        OWNER,
        [
            mintcat_library_service::READ_PERMISSION,
            mintcat_library_service::PROFILE_WRITE_PERMISSION,
            CONTENT_WRITE_PERMISSION,
        ],
    );
    let cloned = fixture
        .library
        .clone_profile(
            &authorization,
            "clone-for-pack-and-install",
            &mintcat_sdk::ProfilesCloneParams {
                source_profile_id: "profile:0".to_owned(),
                expected_content_revision: CONTENT_REVISION,
                name: "A 副本".to_owned(),
                display_name: None,
                description: None,
                active: Some(true),
            },
        )
        .unwrap();
    let snapshot = fixture.library.snapshot().unwrap();
    let mut cloned_mods: Vec<_> = snapshot
        .profile_mods
        .iter()
        .filter(|item| item.profile_id == cloned.profile_id && item.enabled)
        .collect();
    cloned_mods.sort_by_key(|item| item.sort_order);
    assert_eq!(cloned_mods.len(), 2);

    let mut request = fixture.requests[0].clone();
    request.profile_id = cloned.profile_id.clone();
    request.expected_profile_revision = cloned.revision;
    request.expected_content_revision = cloned.content_revision;
    request.input_metadata = cloned_mods
        .iter()
        .map(|item| ContentInputMetadata {
            profile_mod_id: item.profile_mod_id.clone(),
            format: GameInputFormat::Pak,
            audio_only_hint: false,
        })
        .collect();

    let packed = fixture
        .service
        .pack(request.clone(), &FileCancellation::default(), &|_, _| {})
        .unwrap();
    assert_eq!(packed.profile.profile_id, cloned.profile_id);
    assert_eq!(packed.profile.ordered_inputs.len(), 2);

    let plan = fixture
        .service
        .plan_install(
            PlanInstallRequest {
                build: request,
                expires_in_ms: 60_000,
            },
            &FileCancellation::default(),
            &|_, _| {},
        )
        .unwrap();
    let applied = fixture
        .service
        .apply(
            &plan.plan_id,
            &plan.plan_hash,
            &GameFixture::approval(&plan),
            &FileCancellation::default(),
        )
        .unwrap();
    assert_eq!(applied.disposition, ApplyDisposition::Committed);
}
