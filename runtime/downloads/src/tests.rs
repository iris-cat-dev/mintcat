use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::Cursor,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

use async_trait::async_trait;
use mintcat_library_service::{
    AppliedArtifact, ContentRefRecord, DownloadOperationRecord, GameDefinition, LibraryBackup,
    LibraryMod, LibrarySnapshot, ModContentVersion, ProfileContentBindingRecord, ProfileModRecord,
    ProfileRecord, StartDownloadOperation, StartOperationItem, CONTENT_WRITE_PERMISSION,
    LIBRARY_BACKUP_FORMAT, METADATA_WRITE_PERMISSION, PROFILE_WRITE_PERMISSION, READ_PERMISSION,
};
use mintcat_runtime_artifacts::TrustStore;
use mintcat_runtime_broker::{
    interaction_binding, CredentialVault, MemoryCredentialStore, NetworkBroker, Origin,
};
use mintcat_runtime_jobs::{
    request_hash, ActionSpec, ConfirmationPolicy, EventUpdate, JobStore, RecoveryDisposition,
    RegisterJob, ResumePolicy, WorkerCheckpoint,
};
use mintcat_runtime_kernel::{KernelDatabase, RuntimeEnvironment, RuntimePaths};
use mintcat_runtime_transfers::{TransferConfig, TransferManager};
use mintcat_sdk::{
    ActionRequired, DownloadMode, JobState, ModRef, ModsSetVersionParams, ProfilesDeleteParams,
    VersionSelection, VersionSelectionKind,
};
use mintcat_source_api::{
    DownloadDescriptor, DownloadResolution, SearchPage, SearchRequest, SourceDependency,
    SourceError, SourceGameBinding, SourceMod, SourceProvider, SourceVersion,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::Notify,
    time::{sleep, timeout, Duration},
};
use url::Url;

use super::*;

const OWNER: &str = "test-owner";
const MODULE_DIGEST: &str =
    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

#[derive(Clone)]
struct ScriptedResponse {
    status: &'static str,
    body: Vec<u8>,
    sent_first: Option<Arc<Notify>>,
    release: Option<Arc<Notify>>,
}

impl ScriptedResponse {
    fn ok(body: &[u8]) -> Self {
        Self {
            status: "200 OK",
            body: body.to_vec(),
            sent_first: None,
            release: None,
        }
    }

    fn failure() -> Self {
        Self {
            status: "500 Internal Server Error",
            body: b"error".to_vec(),
            sent_first: None,
            release: None,
        }
    }

    fn gated(body: &[u8], sent_first: Arc<Notify>, release: Arc<Notify>) -> Self {
        Self {
            status: "200 OK",
            body: body.to_vec(),
            sent_first: Some(sent_first),
            release: Some(release),
        }
    }
}

async fn scripted_server(
    responses: Vec<ScriptedResponse>,
) -> (Url, tokio::task::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move {
        let mut requests = Vec::new();
        for response in responses {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let mut buffer = [0_u8; 2048];
            loop {
                let read = socket.read(&mut buffer).await.unwrap();
                if read == 0 {
                    break;
                }
                raw.extend_from_slice(&buffer[..read]);
                if raw.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            requests.push(String::from_utf8(raw).unwrap());
            let headers = format!(
                "HTTP/1.1 {}\r\nContent-Length: {}\r\nETag: \"fixture\"\r\nConnection: close\r\n\r\n",
                response.status,
                response.body.len()
            );
            socket.write_all(headers.as_bytes()).await.unwrap();
            if let Some(first) = response.body.first() {
                let _ = socket.write_all(&[*first]).await;
            }
            if let Some(sent_first) = response.sent_first {
                sent_first.notify_one();
            }
            if let Some(release) = response.release {
                release.notified().await;
            }
            if response.body.len() > 1 {
                let _ = socket.write_all(&response.body[1..]).await;
            }
        }
        requests
    });
    (base, server)
}

#[derive(Clone)]
struct FixtureProvider {
    descriptors: Arc<Mutex<HashMap<String, DownloadDescriptor>>>,
    resolve_count: Arc<AtomicUsize>,
    interactive_jobs: Option<JobStore>,
    requires_risk_confirmation: bool,
}

impl FixtureProvider {
    fn direct(descriptors: HashMap<String, DownloadDescriptor>) -> Self {
        Self {
            descriptors: Arc::new(Mutex::new(descriptors)),
            resolve_count: Arc::new(AtomicUsize::new(0)),
            interactive_jobs: None,
            requires_risk_confirmation: false,
        }
    }

    fn interactive(descriptors: HashMap<String, DownloadDescriptor>, jobs: JobStore) -> Self {
        Self {
            descriptors: Arc::new(Mutex::new(descriptors)),
            resolve_count: Arc::new(AtomicUsize::new(0)),
            interactive_jobs: Some(jobs),
            requires_risk_confirmation: false,
        }
    }

    fn descriptor(&self, mod_ref: &ModRef) -> Result<DownloadDescriptor, SourceError> {
        self.resolve_count.fetch_add(1, Ordering::SeqCst);
        self.descriptors
            .lock().unwrap()
            .get(&mod_ref.remote_mod_id)
            .cloned()
            .ok_or_else(|| SourceError::NotFound(mod_ref.remote_mod_id.clone()))
    }
}

#[async_trait]
impl SourceProvider for FixtureProvider {
    fn source_id(&self) -> &'static str {
        "fixture"
    }

    fn parse_url(
        &self,
        _game: &SourceGameBinding,
        _url: &Url,
    ) -> Result<Option<ModRef>, SourceError> {
        Ok(None)
    }

    async fn search(
        &self,
        _game: &SourceGameBinding,
        _request: &SearchRequest,
        _cancellation: &CancellationToken,
    ) -> Result<SearchPage, SourceError> {
        Err(SourceError::Unavailable("not used by fixture".to_owned()))
    }

    async fn get_mod(
        &self,
        _game: &SourceGameBinding,
        _mod_ref: &ModRef,
        _cancellation: &CancellationToken,
    ) -> Result<SourceMod, SourceError> {
        Err(SourceError::Unavailable("not used by fixture".to_owned()))
    }

    async fn list_versions(
        &self,
        _game: &SourceGameBinding,
        _mod_ref: &ModRef,
        _cancellation: &CancellationToken,
    ) -> Result<Vec<SourceVersion>, SourceError> {
        Err(SourceError::Unavailable("not used by fixture".to_owned()))
    }

    async fn get_dependencies(
        &self,
        _game: &SourceGameBinding,
        _mod_ref: &ModRef,
        _cancellation: &CancellationToken,
    ) -> Result<Vec<SourceDependency>, SourceError> {
        Err(SourceError::Unavailable("not used by fixture".to_owned()))
    }

    async fn resolve_download(
        &self,
        _game: &SourceGameBinding,
        mod_ref: &ModRef,
        _cancellation: &CancellationToken,
    ) -> Result<DownloadDescriptor, SourceError> {
        self.descriptor(mod_ref)
    }

    async fn begin_download(
        &self,
        job_id: &str,
        context: &InteractionContext,
        _game: &SourceGameBinding,
        mod_ref: &ModRef,
        _cancellation: &CancellationToken,
    ) -> Result<DownloadResolution, SourceError> {
        if self.requires_risk_confirmation {
            return Ok(DownloadResolution::RiskConfirmationRequired {
                descriptor: self.descriptor(mod_ref)?,
                filename: format!("{}.zip", mod_ref.remote_mod_id),
                display_version: "2.0".to_owned(),
            });
        }
        let Some(jobs) = &self.interactive_jobs else {
            return self.descriptor(mod_ref).map(DownloadResolution::Ready);
        };
        let action = jobs
            .create_action(
                job_id,
                ActionSpec {
                    kind: "fixture-download".to_owned(),
                    operation_id: context.operation_id.clone(),
                    target: json!({"remoteModId": mod_ref.remote_mod_id}),
                    target_revision: context.target_revision,
                    plan_hash: context.plan_hash.clone(),
                    module_lock_digest: context.module_lock_digest.clone(),
                    expires_at_ms: context.expires_at_ms,
                    response_schema: json!({
                        "type": "object",
                        "additionalProperties": false
                    }),
                },
            )
            .map_err(|error| SourceError::InvalidResponse(error.to_string()))?;
        Ok(DownloadResolution::InteractionRequired(action))
    }

    async fn resume_download_action(
        &self,
        action: &ActionRequired,
        _game: &SourceGameBinding,
        mod_ref: &ModRef,
        _cancellation: &CancellationToken,
    ) -> Result<DownloadDescriptor, SourceError> {
        let jobs = self.interactive_jobs.as_ref().ok_or_else(|| {
            SourceError::InvalidArgument("fixture interaction is disabled".to_owned())
        })?;
        jobs.consume_action(&action.action_id, &interaction_binding(action))
            .map_err(|error| SourceError::InvalidResponse(error.to_string()))?;
        self.descriptor(mod_ref)
    }
}

struct Fixture {
    _sandbox: TempDir,
    library: LibraryStore,
    authorization: LibraryAuthorization,
    jobs: JobStore,
    artifacts: ArtifactStore,
    coordinator: DownloadCoordinator,
    catalog: DownloadCatalog,
    old_one_digest: String,
    old_two_digest: String,
}

fn fixture() -> Fixture {
    let sandbox = tempfile::tempdir().unwrap();
    let layout = RuntimePaths::new(sandbox.path().join("runtime"))
        .unwrap()
        .initialize(RuntimeEnvironment::Test)
        .unwrap();
    let artifacts = ArtifactStore::from_layout(
        &layout,
        RuntimeEnvironment::Test,
        "test-target",
        "1",
        TrustStore::default(),
    )
    .unwrap();
    let old_one = artifacts
        .publish_blob_reader(&mut Cursor::new(b"old-one"), None)
        .unwrap();
    let old_two = artifacts
        .publish_blob_reader(&mut Cursor::new(b"old-two"), None)
        .unwrap();
    let library = LibraryStore::open(&layout).unwrap();
    let backup_path = sandbox.path().join("seed.json");
    fs::write(
        &backup_path,
        serde_json::to_vec(&LibraryBackup {
            format: LIBRARY_BACKUP_FORMAT.to_owned(),
            exported_at_ms: 1,
            snapshot: seed_snapshot(&old_one, &old_two),
        })
        .unwrap(),
    )
    .unwrap();
    library.restore_from(&backup_path).unwrap();

    let database = KernelDatabase::open(&layout).unwrap();
    let jobs = JobStore::open(database.clone(), "generation-test", 256).unwrap();
    let vault = CredentialVault::new(Arc::new(MemoryCredentialStore::default()));
    let broker = NetworkBroker::new(&vault, None).unwrap();
    let transfers = TransferManager::open(
        database,
        artifacts.clone(),
        broker,
        sandbox.path().join("transfer-staging"),
        TransferConfig {
            max_bytes: 1024 * 1024,
            progress_step_bytes: 1,
        },
    )
    .unwrap();
    let authorization = LibraryAuthorization::new(
        OWNER,
        [
            READ_PERMISSION,
            PROFILE_WRITE_PERMISSION,
            CONTENT_WRITE_PERMISSION,
            METADATA_WRITE_PERMISSION,
        ],
    );
    let catalog = DownloadCatalog::default();
    let coordinator = DownloadCoordinator::new(
        library.clone(),
        authorization.clone(),
        jobs.clone(),
        transfers,
        artifacts.clone(),
        catalog.clone(),
    );
    Fixture {
        _sandbox: sandbox,
        library,
        authorization,
        jobs,
        artifacts,
        coordinator,
        catalog,
        old_one_digest: old_one.digest,
        old_two_digest: old_two.digest,
    }
}

fn seed_snapshot(
    old_one: &mintcat_sdk::ArtifactRef,
    old_two: &mintcat_sdk::ArtifactRef,
) -> LibrarySnapshot {
    let profiles = ["profile-a", "profile-b"]
        .into_iter()
        .map(|profile_id| ProfileRecord {
            profile_id: profile_id.to_owned(),
            game_id: "game".to_owned(),
            owner_scope: OWNER.to_owned(),
            name: profile_id.to_owned(),
            display_name: profile_id.to_owned(),
            active: profile_id == "profile-a",
            description: String::new(),
            revision: 1,
            content_revision: 1,
            lease_epoch: 0,
            incarnation_id: format!("incarnation:{profile_id}"),
            last_used_at_ms: 1,
            created_at_ms: 1,
            updated_at_ms: 1,
            deleted_at_ms: None,
        })
        .collect::<Vec<_>>();
    let mods = ["mod-1", "mod-2"]
        .into_iter()
        .map(|mod_id| LibraryMod {
            mod_id: mod_id.to_owned(),
            game_id: "game".to_owned(),
            source_id: "fixture".to_owned(),
            remote_game_key: "remote-game".to_owned(),
            remote_mod_id: mod_id.to_owned(),
            revision: 1,
            incarnation_id: format!("incarnation:{mod_id}"),
            name_id: mod_id.to_owned(),
            display_name: format!("Fixture title for {mod_id}"),
            original_name: mod_id.to_owned(),
            url: String::new(),
            logo_url: None,
            tags: Vec::new(),
            approval_status: "accepted".to_owned(),
            dependency_mod_id: None,
            last_update_at_ms: 1,
            online_update_at_ms: 1,
            online_available: true,
            local_missing: false,
            created_at_ms: 1,
            updated_at_ms: 1,
        })
        .collect::<Vec<_>>();
    let versions = [
        ("mod-1", "v1", "file-1", Some(old_one), false),
        ("mod-1", "v2", "file-2", None, true),
        ("mod-2", "v1", "file-1", Some(old_two), false),
        ("mod-2", "v2", "file-2", None, true),
    ]
    .into_iter()
    .map(
        |(mod_id, version_id, file_id, artifact, current)| ModContentVersion {
            mod_id: mod_id.to_owned(),
            version_id: version_id.to_owned(),
            remote_file_id: Some(file_id.to_owned()),
            artifact_digest: artifact.map(|value| value.digest.clone()),
            legacy_location: None,
            availability: "remote".to_owned(),
            current,
            created_at_ms: 1,
            updated_at_ms: 1,
            source_url: None,
            file_size: artifact.map_or(0, |value| value.size),
            legacy_download_status: None,
            display_version: String::new(),
        },
    )
    .collect::<Vec<_>>();
    let profile_mods = [
        ("pm-a-1", "profile-a", "mod-1"),
        ("pm-a-2", "profile-a", "mod-2"),
        ("pm-b-1", "profile-b", "mod-1"),
    ]
    .into_iter()
    .map(|(profile_mod_id, profile_id, mod_id)| ProfileModRecord {
        profile_mod_id: profile_mod_id.to_owned(),
        profile_id: profile_id.to_owned(),
        mod_id: mod_id.to_owned(),
        group_id: None,
        incarnation_id: format!("incarnation:{profile_mod_id}"),
        sort_order: 0,
        enabled: true,
        sync_to_room: false,
        used_version: Some("v1".to_owned()),
        version_selection_kind: "pinned".to_owned(),
        selected_version_id: Some("v1".to_owned()),
        created_at_ms: 1,
        updated_at_ms: 1,
    })
    .collect::<Vec<_>>();
    let old_operation = DownloadOperationRecord {
        operation_id: "old-operation".to_owned(),
        owner_scope: OWNER.to_owned(),
        idempotency_scope: "seed".to_owned(),
        idempotency_key: "seed".to_owned(),
        inputs_hash: MODULE_DIGEST.to_owned(),
        profile_id: "profile-a".to_owned(),
        mode: "prepare-and-apply".to_owned(),
        expected_content_revision: 0,
        target_incarnation_id: "incarnation:profile-a".to_owned(),
        owner_generation: "seed-generation".to_owned(),
        fence_epoch: 0,
        state: "succeeded".to_owned(),
        result_json: Some("{}".to_owned()),
        error_code: None,
        created_at_ms: 1,
        updated_at_ms: 1,
        completed_at_ms: Some(1),
    };
    LibrarySnapshot {
        games: vec![GameDefinition {
            game_id: "game".to_owned(),
            game_key: "game".to_owned(),
            display_name: "Game".to_owned(),
            icon: String::new(),
            active: true,
            created_at_ms: 1,
            updated_at_ms: 1,
        }],
        profiles,
        mods,
        versions,
        profile_mods,
        download_operations: vec![old_operation],
        content_refs: vec![
            ContentRefRecord {
                digest: old_one.digest.clone(),
                size: old_one.size,
                verified: true,
                grant_id: "seed-one".to_owned(),
                created_at_ms: 1,
            },
            ContentRefRecord {
                digest: old_two.digest.clone(),
                size: old_two.size,
                verified: true,
                grant_id: "seed-two".to_owned(),
                created_at_ms: 1,
            },
        ],
        profile_content_bindings: vec![
            ProfileContentBindingRecord {
                profile_mod_id: "pm-a-1".to_owned(),
                version_id: "v1".to_owned(),
                artifact_digest: old_one.digest.clone(),
                operation_id: "old-operation".to_owned(),
                updated_at_ms: 1,
            },
            ProfileContentBindingRecord {
                profile_mod_id: "pm-a-2".to_owned(),
                version_id: "v1".to_owned(),
                artifact_digest: old_two.digest.clone(),
                operation_id: "old-operation".to_owned(),
                updated_at_ms: 1,
            },
            ProfileContentBindingRecord {
                profile_mod_id: "pm-b-1".to_owned(),
                version_id: "v1".to_owned(),
                artifact_digest: old_one.digest.clone(),
                operation_id: "old-operation".to_owned(),
                updated_at_ms: 1,
            },
        ],
        ..LibrarySnapshot::default()
    }
}

fn descriptor(base: &Url, mod_id: &str, body_size: usize) -> DownloadDescriptor {
    let url = base.join(&format!("/{mod_id}.bin")).unwrap();
    DownloadDescriptor {
        mod_ref: ModRef {
            source_id: "fixture".to_owned(),
            remote_game_key: "remote-game".to_owned(),
            remote_mod_id: mod_id.to_owned(),
            version_id: Some("v2".to_owned()),
            remote_file_id: Some("file-2".to_owned()),
        },
        url: url.clone(),
        allowed_origins: vec![Origin::from_url(&url).unwrap()],
        headers: BTreeMap::new(),
        credential: None,
        expires_at: None,
        expected_size: body_size as u64,
        expected_md5: None,
    }
}

fn install_provider(fixture: &Fixture, provider: FixtureProvider) -> Arc<FixtureProvider> {
    let provider = Arc::new(provider);
    fixture
        .catalog
        .register_provider(provider.clone(), MODULE_DIGEST)
        .unwrap();
    fixture
        .catalog
        .register_game(
            "fixture",
            SourceGameBinding {
                game_id: "game".to_owned(),
                remote_game_key: "remote-game".to_owned(),
                provider_game_id: "fixture-game".to_owned(),
            },
        )
        .unwrap();
    provider
}

fn start_version(
    fixture: &Fixture,
    profile_id: &str,
    profile_mod_id: &str,
    mode: DownloadMode,
    idempotency_key: &str,
) -> mintcat_library_service::StartedDownloadOperation {
    let snapshot = fixture.library.snapshot().unwrap();
    let profile = snapshot
        .profiles
        .iter()
        .find(|profile| profile.profile_id == profile_id)
        .unwrap();
    let profile_mod = snapshot
        .profile_mods
        .iter()
        .find(|profile_mod| profile_mod.profile_mod_id == profile_mod_id)
        .unwrap();
    fixture
        .library
        .start_version_download(
            &fixture.authorization,
            idempotency_key,
            "generation-test",
            &format!("sha256:{}", "a".repeat(64)),
            &ModsSetVersionParams {
                profile_id: profile_id.to_owned(),
                profile_mod_id: profile_mod_id.to_owned(),
                incarnation_id: profile_mod.incarnation_id.clone(),
                expected_content_revision: profile.content_revision,
                selection: VersionSelection {
                    kind: VersionSelectionKind::Pinned,
                    version_id: Some("v2".to_owned()),
                },
                mode,
            },
        )
        .unwrap()
}

fn register_job(
    fixture: &Fixture,
    operation: &mintcat_library_service::DownloadOperationSnapshot,
) -> String {
    fixture
        .jobs
        .register_job(RegisterJob {
            command: "library.download.apply".to_owned(),
            owner_scope: OWNER.to_owned(),
            idempotency_key: operation.operation_id.clone(),
            request_hash: operation.inputs_hash.clone(),
            target: json!({"operationId": operation.operation_id}),
            confirmation_policy: ConfirmationPolicy::Policy,
        })
        .unwrap()
        .job
        .job_id
}

fn digest(body: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(body))
}

#[tokio::test]
async fn prepare_and_apply_updates_selection_binding_and_job_atomically() {
    let fixture = fixture();
    let body = b"new-version-one";
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(body)]).await;
    install_provider(
        &fixture,
        FixtureProvider::direct(HashMap::from([(
            "mod-1".to_owned(),
            descriptor(&base, "mod-1", body.len()),
        )])),
    );
    let started = start_version(
        &fixture,
        "profile-a",
        "pm-a-1",
        DownloadMode::PrepareAndApply,
        "apply-v2",
    );
    let job_id = register_job(&fixture, &started.operation);

    let outcome = fixture
        .coordinator
        .execute(&job_id, &started.operation.operation_id, None)
        .await
        .unwrap();
    let DownloadExecutionResult::Succeeded { result } = outcome else {
        panic!("expected successful apply");
    };
    assert!(result.applied);
    assert_eq!(result.content_revision, 2);
    assert_eq!(result.artifact_digests, vec![digest(body)]);

    let snapshot = fixture.library.snapshot().unwrap();
    let profile_mod = snapshot
        .profile_mods
        .iter()
        .find(|record| record.profile_mod_id == "pm-a-1")
        .unwrap();
    assert_eq!(profile_mod.used_version.as_deref(), Some("v2"));
    assert_eq!(profile_mod.version_selection_kind, "pinned");
    assert_eq!(profile_mod.selected_version_id.as_deref(), Some("v2"));
    let binding = snapshot
        .profile_content_bindings
        .iter()
        .find(|record| record.profile_mod_id == "pm-a-1")
        .unwrap();
    assert_eq!(binding.version_id, "v2");
    assert_eq!(binding.artifact_digest, digest(body));
    assert_eq!(
        fixture.jobs.get_job(OWNER, &job_id).unwrap().state,
        JobState::Succeeded
    );
    assert_eq!(server.await.unwrap().len(), 1);
    assert!(fixture
        .library
        .retained_artifact_digests(&fixture.authorization)
        .unwrap()
        .contains(&digest(body)));
    let replay = fixture
        .library
        .start_version_download(
            &fixture.authorization,
            "apply-v2",
            "generation-after-commit",
            &format!("sha256:{}", "a".repeat(64)),
            &ModsSetVersionParams {
                profile_id: "profile-a".to_owned(),
                profile_mod_id: "pm-a-1".to_owned(),
                incarnation_id: "incarnation:pm-a-1".to_owned(),
                expected_content_revision: 1,
                selection: VersionSelection {
                    kind: VersionSelectionKind::Pinned,
                    version_id: Some("v2".to_owned()),
                },
                mode: DownloadMode::PrepareAndApply,
            },
        )
        .unwrap();
    assert!(!replay.created);
    assert_eq!(
        replay.operation.operation_id,
        started.operation.operation_id
    );
}

#[tokio::test]
async fn explicit_cleanup_rechecks_live_downloads_and_a_retired_version_downloads_again() {
    use mintcat_library_service::{RemoteModMetadataUpdate, SourceAddVersion};
    use mintcat_runtime_transfers::invalidate_transfer_artifacts;

    let fixture = fixture();
    let library = &fixture.library;
    let auth = &fixture.authorization;
    let body = b"cached older package";
    let cached = digest(body);
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(body), ScriptedResponse::ok(body)]).await;
    install_provider(&fixture, FixtureProvider::direct(HashMap::from([
        ("mod-1".to_owned(), descriptor(&base, "mod-1", body.len())),
    ])));
    let start = |mode, key| start_version(&fixture, "profile-a", "pm-a-1", mode, key);
    let first = start(DownloadMode::CacheOnly, "cache");
    let job = register_job(&fixture, &first.operation);
    fixture.coordinator.execute(&job, &first.operation.operation_id, None).await.unwrap();
    library.sync_remote_mod_metadata(auth, &RemoteModMetadataUpdate {
        mod_id: "mod-1".into(), profile_url: None, logo_url: None, tags: None, approval_status: None,
        online_update_at_ms: None, online_available: true,
        versions: vec![SourceAddVersion {
            version_id: "v3".into(), remote_file_id: Some("file-3".into()), file_size: 42, display_version: "3".into(),
        }],
        current_version_id: Some("v3".into()),
    }).unwrap();
    let preview = library.online_cleanup_candidates(auth).unwrap();
    assert_eq!(preview, std::collections::HashSet::from([cached.clone()]));
    assert!(library.retained_artifact_digests(auth).unwrap().contains(&cached));

    let pending = start(DownloadMode::PrepareAndApply, "pending");
    assert!(library.invalidate_online_artifacts(auth, &preview).unwrap().is_empty());
    library.recover_download_operations("restart").unwrap();
    assert!(library.invalidate_online_artifacts(auth, &preview).unwrap().is_empty());
    library.cancel_download_operation(auth, &pending.operation.operation_id).unwrap();

    let invalidated = library.invalidate_online_artifacts(auth, &preview).unwrap();
    assert_eq!(invalidated, preview);
    {
        let mut db = fixture.jobs.database().connection().unwrap();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
        invalidate_transfer_artifacts(&tx, &invalidated).unwrap();
        tx.commit().unwrap();
    }
    let report = library.with_locked_artifact_retention(auth, |retained| {
        fixture.artifacts.collect_garbage(&retained).unwrap()
    }).unwrap();
    assert_eq!(report.removed, vec![format!("blob:{cached}")]);
    assert!(library.invalidate_online_artifacts(auth, &preview).unwrap().is_empty());
    assert!(library.download_execution_plan(auth, &first.operation.operation_id).unwrap().items[0].artifact.is_none());
    let again = start(DownloadMode::PrepareAndApply, "again");
    let item = &library.download_execution_plan(auth, &again.operation.operation_id).unwrap().items[0];
    assert!(item.artifact.is_none() && item.expected_digest.is_none());
    assert_eq!(item.source_file_id.as_deref(), Some("file-2"));
    let job = register_job(&fixture, &again.operation);
    let outcome = fixture.coordinator.execute(&job, &again.operation.operation_id, None).await.unwrap();
    assert!(matches!(outcome, DownloadExecutionResult::Succeeded { result } if result.applied));
    assert_eq!(server.await.unwrap().len(), 2);
    let retained = library.retained_artifact_digests(auth).unwrap();
    assert!(retained.contains(&cached) && retained.contains(&fixture.old_one_digest));
    assert!(library.online_cleanup_candidates(auth).unwrap().is_empty());
}

#[tokio::test]
async fn restart_detaches_only_consumers_of_terminal_library_operations() {
    let fixture = fixture();
    let started = start_version(&fixture, "profile-a", "pm-a-1", DownloadMode::PrepareAndApply, "recover");
    let operation = &started.operation.operation_id;
    let plan = fixture.library.download_execution_plan(&fixture.authorization, operation).unwrap();
    let remote = descriptor(&Url::parse("https://example.invalid/").unwrap(), "mod-1", 42);
    let expected = remote.mod_ref.clone();
    let request = transfer_request(&plan.items[0], &expected, remote).unwrap();
    let transfers = &fixture.coordinator.transfers;
    let consumer = format!("library-operation:{operation}:primary");
    transfers.attach(&consumer, &request).unwrap();
    transfers.attach("another-consumer", &request).unwrap();
    fixture.library.recover_download_operations("restart").unwrap();
    fixture.coordinator.release_finished_consumers().unwrap();
    assert_eq!(transfers.active_consumers().unwrap().len(), 2);
    fixture.library.cancel_download_operation(&fixture.authorization, operation).unwrap();
    fixture.coordinator.release_finished_consumers().unwrap();
    let remaining = transfers.active_consumers().unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].1, "another-consumer");
}

#[test]
fn download_space_failures_keep_known_sizes_without_exposing_paths_or_guessing_volumes() {
    let error = DownloadCoordinatorError::Transfer(TransferError::InsufficientSpace {
        path: std::env::temp_dir().join("private-directory"),
        required: Some(2048), available: Some(40),
    }).app_error("operation", "job");
    assert_eq!(error.code, "INSUFFICIENT_SPACE");
    assert_eq!(error.details["stage"], "download");
    assert_eq!(error.details["requiredBytes"], 2048);
    assert_eq!(error.details["availableBytes"], 40);
    assert!(!error.details.to_string().contains("private-directory"));
    let database = DownloadCoordinatorError::Library(LibraryError::Sqlite(
        rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_FULL), None),
    )).app_error("operation", "job");
    assert_eq!(database.code, "INSUFFICIENT_SPACE");
    assert_eq!(database.details["stage"], "database");
    assert!(database.details.get("volume").is_none());
}

#[test]
fn transfer_and_source_diagnostics_never_copy_requests_or_provider_messages() {
    let private = "https://private.invalid/path?token=secret";
    let cases = [
        (TransferError::Broker(BrokerError::Timeout { request_id: private.into() }).into(), "network_timeout"),
        (SourceError::Network(BrokerError::Transport {
            request_id: private.into(), endpoint: private.into(),
        }).into(), "network"),
        (SourceError::Network(BrokerError::Http {
            request_id: private.into(), endpoint: private.into(), status: 403,
        }).into(), "http_status"),
        (TransferError::HttpStatus(403).into(), "http_status"),
        (TransferError::SizeMismatch { expected: 20, actual: 5 }.into(), "size_mismatch"),
        (TransferError::InvalidResume.into(), "invalid_resume"),
        (TransferError::IdentityMismatch(private.into()).into(), "invalid_input"),
        (TransferError::AuthorizationExpired.into(), "authorization_expired"),
        (TransferError::FormatMismatch.into(), "format_mismatch"),
        (SourceError::InvalidResponse(private.into()).into(), "source_response"),
        (DownloadCoordinatorError::Source(SourceError::Unauthorized), "credential_missing_or_invalid"),
    ];
    for (cause, reason) in cases {
        let error = cause.app_error("operation", "job");
        assert_eq!(error.details["reason"], reason);
        assert_eq!(error.details["operation"], "download");
        assert!(error.details.get("impact").is_none());
        if reason == "http_status" {
            assert_eq!(error.details["httpStatus"], 403);
        }
        let serialized = serde_json::to_string(&error).unwrap();
        assert!(!serialized.contains("private.invalid") && !serialized.contains("secret"));
    }
}

#[tokio::test]
async fn re_downloads_the_same_verified_bytes_when_a_cached_blob_was_deleted() {
    let fixture = fixture();
    let body = b"replace missing selected version";
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(body), ScriptedResponse::ok(body)]).await;
    install_provider(&fixture, FixtureProvider::direct(HashMap::from([
        ("mod-1".to_owned(), descriptor(&base, "mod-1", body.len())),
    ])));
    for (index, key) in ["first", "repair"].into_iter().enumerate() {
        let started = start_version(&fixture, "profile-a", "pm-a-1", DownloadMode::PrepareAndApply, key);
        let job_id = register_job(&fixture, &started.operation);
        let outcome = fixture.coordinator.execute(&job_id, &started.operation.operation_id, None).await.unwrap();
        let DownloadExecutionResult::Succeeded { result } = outcome else {
            panic!("download did not restore the profile binding");
        };
        assert_eq!(result.artifact_digests, vec![digest(body)]);
        let grant = fixture.artifacts.grant_blob(&mintcat_sdk::ArtifactRef {
            digest: digest(body), size: body.len() as u64, verified: true, media_type: None,
        }).unwrap();
        let path = std::path::PathBuf::from(&grant.descriptor.path);
        drop(grant);
        assert_eq!(fs::read(&path).unwrap(), body);
        if index == 0 {
            #[cfg(windows)]
            {
                let mut permissions = fs::metadata(&path).unwrap().permissions();
                permissions.set_readonly(false);
                fs::set_permissions(&path, permissions).unwrap();
            }
            fs::remove_file(path).unwrap();
        }
    }
    assert_eq!(server.await.unwrap().len(), 2);
}

#[tokio::test]
async fn cache_only_survives_profile_deletion_without_changing_bindings() {
    let fixture = fixture();
    let body = b"cache-only-version";
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(body)]).await;
    install_provider(
        &fixture,
        FixtureProvider::direct(HashMap::from([(
            "mod-1".to_owned(),
            descriptor(&base, "mod-1", body.len()),
        )])),
    );
    let started = start_version(
        &fixture,
        "profile-a",
        "pm-a-1",
        DownloadMode::CacheOnly,
        "cache-v2",
    );
    let job_id = register_job(&fixture, &started.operation);
    fixture
        .library
        .delete_profile_command(
            &fixture.authorization,
            "delete-profile-a",
            &ProfilesDeleteParams {
                profile_id: "profile-a".to_owned(),
                expected_revision: 1,
            },
        )
        .unwrap();

    let outcome = fixture
        .coordinator
        .execute(&job_id, &started.operation.operation_id, None)
        .await
        .unwrap();
    let DownloadExecutionResult::Succeeded { result } = outcome else {
        panic!("expected successful cache fill");
    };
    assert!(!result.applied);
    let snapshot = fixture.library.snapshot().unwrap();
    assert!(snapshot
        .profiles
        .iter()
        .find(|profile| profile.profile_id == "profile-a")
        .is_some_and(|profile| profile.deleted_at_ms.is_some()));
    assert!(!snapshot
        .profile_content_bindings
        .iter()
        .any(|binding| binding.profile_mod_id == "pm-a-1"));
    let version = snapshot
        .versions
        .iter()
        .find(|version| version.mod_id == "mod-1" && version.version_id == "v2")
        .unwrap();
    assert_eq!(
        version.artifact_digest.as_deref(),
        Some(digest(body).as_str())
    );
    assert_eq!(server.await.unwrap().len(), 1);
    let replay = fixture
        .library
        .start_version_download(
            &fixture.authorization,
            "cache-v2",
            "generation-after-delete",
            &format!("sha256:{}", "a".repeat(64)),
            &ModsSetVersionParams {
                profile_id: "profile-a".to_owned(),
                profile_mod_id: "pm-a-1".to_owned(),
                incarnation_id: "incarnation:pm-a-1".to_owned(),
                expected_content_revision: 1,
                selection: VersionSelection {
                    kind: VersionSelectionKind::Pinned,
                    version_id: Some("v2".to_owned()),
                },
                mode: DownloadMode::CacheOnly,
            },
        )
        .unwrap();
    assert!(!replay.created);
    assert_eq!(
        replay.operation.operation_id,
        started.operation.operation_id
    );
}

#[tokio::test]
async fn checksum_failure_identifies_the_requested_mod_without_switching_its_version() {
    let fixture = fixture();
    let body = b"wrong-bytes";
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(body)]).await;
    let mut file = descriptor(&base, "mod-1", body.len());
    file.expected_md5 = Some("0".repeat(32));
    install_provider(&fixture, FixtureProvider::direct(HashMap::from([("mod-1".into(), file)])));
    let started = start_version(&fixture, "profile-a", "pm-a-1", DownloadMode::PrepareAndApply, "checksum");
    let job_id = register_job(&fixture, &started.operation);
    assert!(matches!(
        fixture.coordinator.execute(&job_id, &started.operation.operation_id, None).await,
        Err(DownloadCoordinatorError::Transfer(TransferError::ChecksumMismatch { .. }))
    ));
    assert_eq!(server.await.unwrap().len(), 1);
    let page = fixture.jobs.events_after(OWNER, &job_id, 0, 100).unwrap();
    assert_eq!(page.snapshot.state, JobState::Failed);
    let failure = page.snapshot.error.unwrap();
    assert_eq!(failure.details["reason"], "checksum_mismatch");
    assert_eq!(failure.details["algorithm"], "md5");
    assert_eq!(failure.details["failedMod"]["profileModId"], "pm-a-1");
    assert_eq!(failure.details["failedMod"]["displayName"], "Fixture title for mod-1");
    assert_eq!(failure.details["impact"], "profile_unchanged");
    let snapshot = fixture.library.snapshot().unwrap();
    let item = snapshot.profile_mods.iter().find(|item| item.profile_mod_id == "pm-a-1").unwrap();
    assert_eq!(item.selected_version_id.as_deref(), Some("v1"));
    assert_eq!(item.used_version.as_deref(), Some("v1"));
    let binding = snapshot.profile_content_bindings.iter().find(|item| item.profile_mod_id == "pm-a-1").unwrap();
    assert_eq!(binding.artifact_digest, fixture.old_one_digest);
}

#[tokio::test]
async fn interrupted_apply_only_reports_unchanged_after_the_failure_is_durable() {
    for interrupt_failure_record in [false, true] {
        let fixture = fixture();
        let body = b"verified-file";
        let (base, server) = scripted_server(vec![ScriptedResponse::ok(body)]).await;
        install_provider(&fixture, FixtureProvider::direct(HashMap::from([(
            "mod-1".into(), descriptor(&base, "mod-1", body.len()),
        )])));
        let started = start_version(&fixture, "profile-a", "pm-a-1", DownloadMode::PrepareAndApply, "interrupt");
        let job_id = register_job(&fixture, &started.operation);
        let db = rusqlite::Connection::open(fixture.library.database_path()).unwrap();
        db.execute_batch(
            "CREATE TRIGGER interrupt_apply BEFORE UPDATE OF used_version ON library_profile_mods
             BEGIN SELECT RAISE(ABORT, 'private-apply-error'); END;"
        ).unwrap();
        if interrupt_failure_record {
            db.execute_batch(
                "CREATE TRIGGER interrupt_record BEFORE UPDATE OF state ON library_download_operations
                 WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'private-record-error'); END;"
            ).unwrap();
        }
        assert!(fixture.coordinator.execute(&job_id, &started.operation.operation_id, None).await.is_err());
        assert_eq!(server.await.unwrap().len(), 1);
        let page = fixture.jobs.events_after(OWNER, &job_id, 0, 100).unwrap();
        let error = page.snapshot.error.unwrap();
        assert_eq!(error.details["reason"], "database_error");
        assert!(!error.details.to_string().contains("private-"));
        if interrupt_failure_record {
            assert_eq!(page.snapshot.state, JobState::RecoveryRequired);
            assert_eq!(error.details["impact"], "unknown");
        } else {
            assert_eq!(page.snapshot.state, JobState::Failed);
            assert_eq!(error.details["impact"], "profile_unchanged");
            let snapshot = fixture.library.snapshot().unwrap();
            let binding = snapshot.profile_content_bindings.iter().find(|item| item.profile_mod_id == "pm-a-1").unwrap();
            assert_eq!(binding.artifact_digest, fixture.old_one_digest);
        }
    }
}

#[tokio::test]
async fn lost_job_reply_after_profile_commit_does_not_report_an_unchanged_version() {
    let fixture = fixture();
    let body = b"committed-file";
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(body)]).await;
    install_provider(&fixture, FixtureProvider::direct(HashMap::from([(
        "mod-1".into(), descriptor(&base, "mod-1", body.len()),
    )])));
    let started = start_version(&fixture, "profile-a", "pm-a-1", DownloadMode::PrepareAndApply, "lost-reply");
    let job_id = register_job(&fixture, &started.operation);
    let operation_id = &started.operation.operation_id;
    fixture.jobs.database().connection().unwrap().execute_batch(
        "CREATE TRIGGER interrupt_reply BEFORE UPDATE OF state ON jobs
         WHEN NEW.state = 'succeeded' BEGIN SELECT RAISE(ABORT, 'lost reply'); END;"
    ).unwrap();
    assert!(fixture.coordinator.execute(&job_id, operation_id, None).await.is_err());
    assert_eq!(server.await.unwrap().len(), 1);
    let operation = fixture.library.download_operation(&fixture.authorization, operation_id).unwrap();
    assert_eq!(operation.state, DownloadOperationState::Succeeded);
    let job = fixture.jobs.events_after(OWNER, &job_id, 0, 100).unwrap().snapshot;
    assert_eq!(job.state, JobState::RecoveryRequired);
    let error = job.error.unwrap();
    assert!(error.details.get("impact").is_none());
    assert!(!error.retryable);

    fixture.jobs.database().connection().unwrap().execute_batch("DROP TRIGGER interrupt_reply").unwrap();
    fixture.coordinator.execute(&job_id, operation_id, None).await.unwrap();
    let recovered = fixture.jobs.get_job(OWNER, &job_id).unwrap();
    assert_eq!(recovered.state, JobState::Succeeded);
    assert!(recovered.error.is_none());
}

fn start_batch(fixture: &Fixture, first_body: &[u8], second_body: &[u8]) -> DownloadOperationSnapshot {
    let start_item =
        |item_id: &str, profile_mod_id: &str, mod_id: &str, expected: String| StartOperationItem {
            item_id: item_id.to_owned(),
            profile_mod_id: profile_mod_id.to_owned(),
            profile_mod_incarnation_id: format!("incarnation:{profile_mod_id}"),
            mod_id: mod_id.to_owned(),
            source_id: "fixture".to_owned(),
            source_mod_id: mod_id.to_owned(),
            remote_game_key: "remote-game".to_owned(),
            source_file_id: Some("file-2".to_owned()),
            resolved_version: "v2".to_owned(),
            expected_digest: Some(expected),
            validator: None,
            selection: Some(VersionSelection {
                kind: VersionSelectionKind::Pinned,
                version_id: Some("v2".to_owned()),
            }),
        };
    fixture
        .library
        .start_download_operation(
            &fixture.authorization,
            &StartDownloadOperation {
                idempotency_scope: "batch".to_owned(),
                idempotency_key: "batch-failure".to_owned(),
                profile_id: "profile-a".to_owned(),
                expected_content_revision: 1,
                target_incarnation_id: "incarnation:profile-a".to_owned(),
                owner_generation: "generation-test".to_owned(),
                module_lock_digest: format!("sha256:{}", "a".repeat(64)),
                mode: DownloadMode::PrepareAndApply,
                items: vec![
                    start_item("first", "pm-a-1", "mod-1", digest(first_body)),
                    start_item("second", "pm-a-2", "mod-2", digest(second_body)),
                ],
            },
        )
        .unwrap()
        .operation
}

#[tokio::test]
async fn missing_source_file_reports_the_first_unresolved_mod() {
    let fixture = fixture();
    install_provider(&fixture, FixtureProvider::direct(HashMap::new()));
    let operation = start_batch(&fixture, b"first", b"second");
    let job_id = register_job(&fixture, &operation);
    assert!(fixture.coordinator.execute(&job_id, &operation.operation_id, None).await.is_err());
    let error = fixture.jobs.events_after(OWNER, &job_id, 0, 100).unwrap().snapshot.error.unwrap();
    assert_eq!(error.details["reason"], "source_not_found");
    assert_eq!(error.details["failedMod"]["profileModId"], "pm-a-1");
    assert_eq!(error.details["failedMod"]["displayName"], "Fixture title for mod-1");
}

#[tokio::test]
async fn batch_commit_error_does_not_blame_the_last_verified_file() {
    let fixture = fixture();
    let first = b"first";
    let second = b"second";
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(first), ScriptedResponse::ok(second)]).await;
    install_provider(&fixture, FixtureProvider::direct(HashMap::from([
        ("mod-1".into(), descriptor(&base, "mod-1", first.len())),
        ("mod-2".into(), descriptor(&base, "mod-2", second.len())),
    ])));
    let operation = start_batch(&fixture, first, second);
    let job_id = register_job(&fixture, &operation);
    rusqlite::Connection::open(fixture.library.database_path()).unwrap().execute_batch(
        "CREATE TRIGGER interrupt_commit BEFORE UPDATE OF content_revision ON library_profiles
         BEGIN SELECT RAISE(ABORT, 'interrupt commit'); END;"
    ).unwrap();
    assert!(fixture.coordinator.execute(&job_id, &operation.operation_id, None).await.is_err());
    assert_eq!(server.await.unwrap().len(), 2);
    let error = fixture.jobs.events_after(OWNER, &job_id, 0, 100).unwrap().snapshot.error.unwrap();
    assert_eq!(error.details["reason"], "database_error");
    assert_eq!(error.details["impact"], "profile_unchanged");
    assert!(error.details.get("failedMod").is_none());
}

#[tokio::test]
async fn batch_failure_caches_verified_items_but_preserves_old_profile_bindings() {
    let fixture = fixture();
    let first_body = b"batch-first";
    let second_body = b"batch-second";
    let (first_base, first_server) = scripted_server(vec![ScriptedResponse::ok(first_body)]).await;
    let (second_base, second_server) = scripted_server(vec![ScriptedResponse::failure()]).await;
    install_provider(
        &fixture,
        FixtureProvider::direct(HashMap::from([
            (
                "mod-1".to_owned(),
                descriptor(&first_base, "mod-1", first_body.len()),
            ),
            (
                "mod-2".to_owned(),
                descriptor(&second_base, "mod-2", second_body.len()),
            ),
        ])),
    );
    let started = start_batch(&fixture, first_body, second_body);
    let job_id = register_job(&fixture, &started);

    assert!(fixture
        .coordinator
        .execute(&job_id, &started.operation_id, None)
        .await
        .is_err());
    assert_eq!(first_server.await.unwrap().len(), 1);
    assert_eq!(second_server.await.unwrap().len(), 1);

    let operation = fixture
        .library
        .download_operation(&fixture.authorization, &started.operation_id)
        .unwrap();
    assert_eq!(operation.state, DownloadOperationState::Failed);
    assert_eq!(
        fixture.jobs.get_job(OWNER, &job_id).unwrap().state,
        JobState::Failed
    );
    let page = fixture.jobs.events_after(OWNER, &job_id, 0, 100).unwrap();
    let error = page.snapshot.error.unwrap();
    assert_eq!(error.details["reason"], "http_status");
    assert_eq!(error.details["httpStatus"], 500);
    assert_eq!(error.details["impact"], "profile_unchanged");
    assert_eq!(error.details["failedMod"], json!({
        "profileModId": "pm-a-2", "modId": "mod-2", "displayName": "Fixture title for mod-2",
    }));
    assert_eq!(operation.result.unwrap()["details"], error.details);
    let progress = page.events.iter().filter_map(|event| {
        let key = event.message_key.as_deref()?;
        key.starts_with("download.").then(|| (
            key,
            event.completed_units,
            event.total_units,
            event.details.as_ref().and_then(|details| details["profileModId"].as_str()),
            event.details.as_ref().and_then(|details| details["displayName"].as_str()),
        ))
    }).collect::<Vec<_>>();
    assert_eq!(progress, [
        ("download.resolving", Some(0), Some(2), Some("pm-a-1"), Some("Fixture title for mod-1")),
        ("download.transferring", Some(0), Some(2), Some("pm-a-1"), Some("Fixture title for mod-1")),
        ("download.progress", Some(1), Some(2), None, None),
        ("download.resolving", Some(1), Some(2), Some("pm-a-2"), Some("Fixture title for mod-2")),
        ("download.transferring", Some(1), Some(2), Some("pm-a-2"), Some("Fixture title for mod-2")),
    ]);
    let snapshot = fixture.library.snapshot().unwrap();
    let profile = snapshot
        .profiles
        .iter()
        .find(|profile| profile.profile_id == "profile-a")
        .unwrap();
    assert_eq!(profile.content_revision, 1);
    for (profile_mod_id, old_digest) in [
        ("pm-a-1", fixture.old_one_digest.as_str()),
        ("pm-a-2", fixture.old_two_digest.as_str()),
    ] {
        let profile_mod = snapshot
            .profile_mods
            .iter()
            .find(|record| record.profile_mod_id == profile_mod_id)
            .unwrap();
        assert_eq!(profile_mod.used_version.as_deref(), Some("v1"));
        assert_eq!(profile_mod.selected_version_id.as_deref(), Some("v1"));
        let binding = snapshot
            .profile_content_bindings
            .iter()
            .find(|record| record.profile_mod_id == profile_mod_id)
            .unwrap();
        assert_eq!(binding.version_id, "v1");
        assert_eq!(binding.artifact_digest, old_digest);
    }
    let first_version = snapshot
        .versions
        .iter()
        .find(|version| version.mod_id == "mod-1" && version.version_id == "v2")
        .unwrap();
    assert_eq!(
        first_version.artifact_digest.as_deref(),
        Some(digest(first_body).as_str())
    );
    let second_version = snapshot
        .versions
        .iter()
        .find(|version| version.mod_id == "mod-2" && version.version_id == "v2")
        .unwrap();
    assert_eq!(second_version.artifact_digest, None);
}

#[tokio::test]
async fn one_transfer_serves_simultaneous_profile_operations() {
    let fixture = fixture();
    let body = b"shared-profile-version";
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(body)]).await;
    let provider = install_provider(
        &fixture,
        FixtureProvider::direct(HashMap::from([(
            "mod-1".to_owned(),
            descriptor(&base, "mod-1", body.len()),
        )])),
    );
    let first = start_version(
        &fixture,
        "profile-a",
        "pm-a-1",
        DownloadMode::PrepareAndApply,
        "simultaneous-a",
    );
    let second = start_version(
        &fixture,
        "profile-b",
        "pm-b-1",
        DownloadMode::PrepareAndApply,
        "simultaneous-b",
    );
    let first_job = register_job(&fixture, &first.operation);
    let second_job = register_job(&fixture, &second.operation);

    let (first_result, second_result) = tokio::join!(
        fixture
            .coordinator
            .execute(&first_job, &first.operation.operation_id, None),
        fixture
            .coordinator
            .execute(&second_job, &second.operation.operation_id, None)
    );
    assert!(matches!(
        first_result.unwrap(),
        DownloadExecutionResult::Succeeded { .. }
    ));
    assert!(matches!(
        second_result.unwrap(),
        DownloadExecutionResult::Succeeded { .. }
    ));
    assert_eq!(server.await.unwrap().len(), 1);
    assert_eq!(provider.resolve_count.load(Ordering::SeqCst), 2);
    let snapshot = fixture.library.snapshot().unwrap();
    for profile_mod_id in ["pm-a-1", "pm-b-1"] {
        let binding = snapshot
            .profile_content_bindings
            .iter()
            .find(|binding| binding.profile_mod_id == profile_mod_id)
            .unwrap();
        assert_eq!(binding.version_id, "v2");
        assert_eq!(binding.artifact_digest, digest(body));
    }
}

#[tokio::test]
async fn approved_interaction_resumes_the_same_fixed_plan() {
    let fixture = fixture();
    let body = b"interaction-version";
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(body)]).await;
    install_provider(
        &fixture,
        FixtureProvider::interactive(
            HashMap::from([("mod-1".to_owned(), descriptor(&base, "mod-1", body.len()))]),
            fixture.jobs.clone(),
        ),
    );
    let started = start_version(
        &fixture,
        "profile-a",
        "pm-a-1",
        DownloadMode::PrepareAndApply,
        "interaction",
    );
    let job_id = register_job(&fixture, &started.operation);
    let first = fixture
        .coordinator
        .execute(&job_id, &started.operation.operation_id, None)
        .await
        .unwrap();
    let DownloadExecutionResult::AwaitingAction { action } = first else {
        panic!("expected an interaction action");
    };
    let awaiting = fixture.jobs.get_job(OWNER, &job_id).unwrap();
    assert_eq!(awaiting.state, JobState::AwaitingApproval);
    fixture
        .jobs
        .approve_action(
            OWNER,
            &action.action_id,
            action.revision,
            &json!({}),
            "approve-interaction",
            &request_hash(&json!({"actionId": action.action_id})).unwrap(),
        )
        .unwrap();
    let approved = fixture.jobs.get_action(OWNER, &action.action_id).unwrap();
    let resumed = fixture
        .coordinator
        .execute(&job_id, &started.operation.operation_id, Some(&approved))
        .await
        .unwrap();
    assert!(matches!(resumed, DownloadExecutionResult::Succeeded { .. }));
    let page = fixture.jobs.events_after(OWNER, &job_id, awaiting.last_seq, 100).unwrap();
    let stages = page.events.iter().filter_map(|event| match event.message_key.as_deref()? {
        key @ ("download.resolving" | "job.action.consumed" | "download.transferring") => {
            Some((key, &event.state))
        }
        _ => None,
    }).collect::<Vec<_>>();
    assert_eq!(stages, [
        ("download.resolving", &JobState::AwaitingApproval),
        ("job.action.consumed", &JobState::Running),
        ("download.transferring", &JobState::Running),
    ]);
    assert_eq!(server.await.unwrap().len(), 1);
}

#[tokio::test]
async fn explicit_risk_consent_resumes_or_cancels_the_original_download() {
    for (cancel, changed) in [(false, false), (true, false), (false, true)] {
        let fixture = fixture();
        let body = b"abc";
        let (base, server) = scripted_server(vec![ScriptedResponse::ok(body)]).await;
        let mut file = descriptor(&base, "mod-1", body.len());
        let md5 = "900150983cd24fb0d6963f7d28e17f72";
        file.expected_md5 = Some(if changed { "d16fb36f0911f878998c136191af705e" } else { md5 }.to_owned());
        let mut provider = FixtureProvider::direct(HashMap::from([("mod-1".to_owned(), file)]));
        provider.requires_risk_confirmation = true;
        let provider = install_provider(&fixture, provider);
        let started = start_version(&fixture, "profile-a", "pm-a-1", DownloadMode::PrepareAndApply, "risk");
        let operation_id = &started.operation.operation_id;
        let job_id = register_job(&fixture, &started.operation);
        let DownloadExecutionResult::AwaitingAction { action } =
            fixture.coordinator.execute(&job_id, operation_id, None).await.unwrap()
        else {
            panic!("risky file did not wait for explicit consent");
        };
        assert_eq!(action.kind, DOWNLOAD_RISK_ACTION);
        assert_eq!(fixture.jobs.get_job(OWNER, &job_id).unwrap().state, JobState::AwaitingApproval);
        assert!(!server.is_finished());
        let approve = |action: &ActionRequired, answer: bool| {
            let response = json!({"acceptRisk": answer});
            fixture.jobs.approve_action(OWNER, &action.action_id, action.revision,
                &response, &action.action_id, &request_hash(&response).unwrap())
        };
        assert!(matches!(approve(&action, false), Err(JobError::InvalidResponse(_))));
        if cancel {
            let job = fixture.jobs.get_job(OWNER, &job_id).unwrap();
            fixture.jobs.request_cancel(OWNER, &job_id, job.last_seq, "risk-cancel", "risk-cancel").unwrap();
            fixture.coordinator.cancel(&job_id, operation_id).unwrap();
            assert_eq!(fixture.jobs.get_job(OWNER, &job_id).unwrap().state, JobState::Cancelled);
            assert!(matches!(approve(&action, true), Err(JobError::ActionState(_))));
            assert!(!server.is_finished());
            server.abort();
        } else {
            approve(&action, true).unwrap();
            let mut approved = fixture.jobs.get_action(OWNER, &action.action_id).unwrap();
            if changed {
                provider.descriptors.lock().unwrap().get_mut("mod-1").unwrap().expected_md5 = Some(md5.to_owned());
                let DownloadExecutionResult::AwaitingAction { action: refreshed } =
                    fixture.coordinator.execute(&job_id, operation_id, Some(&approved)).await.unwrap()
                else {
                    panic!("approval unexpectedly covered a changed checksum");
                };
                assert_ne!(refreshed.action_id, action.action_id);
                assert!(!server.is_finished());
                approve(&refreshed, true).unwrap();
                approved = fixture.jobs.get_action(OWNER, &refreshed.action_id).unwrap();
            }
            assert!(matches!(
                fixture.coordinator.execute(&job_id, operation_id, Some(&approved)).await.unwrap(),
                DownloadExecutionResult::Succeeded { .. }
            ));
            let requests = server.await.unwrap();
            assert_eq!(requests.len(), 1);
            assert!(requests[0].starts_with("GET /mod-1.bin "));
            let snapshot = fixture.library.snapshot().unwrap();
            let applied = snapshot.profile_content_bindings.iter().find(|row| row.profile_mod_id == "pm-a-1").unwrap();
            assert_eq!(applied.artifact_digest, digest(body));
        }
    }
}

#[tokio::test]
async fn cancellation_revokes_the_fence_before_a_late_transfer_can_apply() {
    let fixture = fixture();
    let body = b"cancelled-version";
    let sent_first = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (base, server) = scripted_server(vec![ScriptedResponse::gated(
        body,
        Arc::clone(&sent_first),
        Arc::clone(&release),
    )])
    .await;
    install_provider(
        &fixture,
        FixtureProvider::direct(HashMap::from([(
            "mod-1".to_owned(),
            descriptor(&base, "mod-1", body.len()),
        )])),
    );
    let started = start_version(
        &fixture,
        "profile-a",
        "pm-a-1",
        DownloadMode::PrepareAndApply,
        "cancel-race",
    );
    let job_id = register_job(&fixture, &started.operation);
    let coordinator = fixture.coordinator.clone();
    let execution_job = job_id.clone();
    let operation_id = started.operation.operation_id.clone();
    let execution = tokio::spawn(async move {
        coordinator
            .execute(&execution_job, &operation_id, None)
            .await
    });
    sent_first.notified().await;
    let transfer_progress = timeout(Duration::from_secs(5), async {
        loop {
            if let Some(progress) = fixture
                .coordinator
                .transfer_progress(&started.operation.operation_id, "primary")
                .unwrap()
            {
                if progress
                    .event
                    .as_ref()
                    .is_some_and(|event| event.downloaded_bytes >= 1)
                {
                    break progress;
                }
            }
            sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("active transfer progress was not observable");
    let transfer_event = transfer_progress.event.unwrap();
    assert_eq!(
        transfer_event.transfer_id,
        transfer_progress.transfer.transfer_id
    );
    assert!(transfer_event.attempt_id.is_some());
    assert_eq!(transfer_event.total_bytes, Some(body.len() as u64));
    let job = fixture.jobs.get_job(OWNER, &job_id).unwrap();
    let page = fixture.jobs.events_after(OWNER, &job_id, job.last_seq - 1, 1).unwrap();
    let [latest] = page.events.as_slice() else { panic!("missing live job event"); };
    assert_eq!(latest.message_key.as_deref(), Some("download.transferring"));
    assert_eq!(latest.completed_units, Some(0));
    assert_eq!(latest.total_units, Some(1));
    fixture
        .jobs
        .request_cancel(
            OWNER,
            &job_id,
            job.last_seq,
            "cancel-job",
            &request_hash(&json!({"jobId": job_id})).unwrap(),
        )
        .unwrap();
    fixture
        .coordinator
        .cancel(&job_id, &started.operation.operation_id)
        .unwrap();
    release.notify_one();
    let outcome = execution.await.unwrap().unwrap();
    assert!(matches!(outcome, DownloadExecutionResult::Cancelled { .. }));
    assert_eq!(server.await.unwrap().len(), 1);

    let operation = fixture
        .library
        .download_operation(&fixture.authorization, &started.operation.operation_id)
        .unwrap();
    assert_eq!(operation.state, DownloadOperationState::Cancelled);
    assert_eq!(
        fixture.jobs.get_job(OWNER, &job_id).unwrap().state,
        JobState::Cancelled
    );
    let snapshot = fixture.library.snapshot().unwrap();
    let binding = snapshot
        .profile_content_bindings
        .iter()
        .find(|binding| binding.profile_mod_id == "pm-a-1")
        .unwrap();
    assert_eq!(binding.version_id, "v1");
    assert_eq!(binding.artifact_digest, fixture.old_one_digest);
}

#[tokio::test]
async fn restart_resumes_a_checkpointed_operation_with_a_fresh_fence() {
    let fixture = fixture();
    let body = b"recovered-version";
    let (base, server) = scripted_server(vec![ScriptedResponse::ok(body)]).await;
    install_provider(
        &fixture,
        FixtureProvider::direct(HashMap::from([(
            "mod-1".to_owned(),
            descriptor(&base, "mod-1", body.len()),
        )])),
    );
    let started = start_version(
        &fixture,
        "profile-a",
        "pm-a-1",
        DownloadMode::PrepareAndApply,
        "recovery",
    );
    let job_id = register_job(&fixture, &started.operation);
    let preparing = fixture
        .jobs
        .append_event(
            &job_id,
            EventUpdate::state("download-preparing", JobState::Preparing),
        )
        .unwrap();
    fixture
        .jobs
        .save_checkpoint(
            &job_id,
            preparing.last_seq,
            &WorkerCheckpoint {
                step: "download-operation".to_owned(),
                payload: json!({"operationId": started.operation.operation_id}),
                resume_policy: ResumePolicy::ResumeFromCheckpoint,
            },
        )
        .unwrap();
    fixture
        .library
        .mark_download_running(
            &started.operation.operation_id,
            started.operation.fence.fence_epoch,
            &started.operation.fence.owner_generation,
        )
        .unwrap();

    let restarted_jobs =
        JobStore::open(fixture.jobs.database().clone(), "generation-restarted", 256).unwrap();
    let recovery = restarted_jobs.recover_incomplete().unwrap();
    assert_eq!(recovery.len(), 1);
    assert_eq!(
        recovery[0].disposition,
        RecoveryDisposition::ResumeCheckpoint
    );
    assert_eq!(recovery[0].snapshot.state, JobState::Queued);
    assert_eq!(
        fixture
            .library
            .recover_download_operations("generation-restarted")
            .unwrap(),
        1
    );
    let vault = CredentialVault::new(Arc::new(MemoryCredentialStore::default()));
    let transfers = TransferManager::open(
        fixture.jobs.database().clone(),
        fixture.artifacts.clone(),
        NetworkBroker::new(&vault, None).unwrap(),
        fixture._sandbox.path().join("transfer-staging"),
        TransferConfig {
            max_bytes: 1024 * 1024,
            progress_step_bytes: 1,
        },
    )
    .unwrap();
    let restarted = DownloadCoordinator::new(
        fixture.library.clone(),
        fixture.authorization.clone(),
        restarted_jobs.clone(),
        transfers,
        fixture.artifacts.clone(),
        fixture.catalog.clone(),
    );

    let outcome = restarted
        .execute(&job_id, &started.operation.operation_id, None)
        .await
        .unwrap();
    assert!(matches!(outcome, DownloadExecutionResult::Succeeded { .. }));
    let recovered_operation = fixture
        .library
        .download_operation(&fixture.authorization, &started.operation.operation_id)
        .unwrap();
    assert_eq!(recovered_operation.state, DownloadOperationState::Succeeded);
    assert!(recovered_operation.fence.fence_epoch > started.operation.fence.fence_epoch);
    assert_eq!(
        recovered_operation.fence.owner_generation,
        "generation-restarted"
    );
    assert_eq!(
        restarted_jobs.get_job(OWNER, &job_id).unwrap().state,
        JobState::Succeeded
    );
    assert_eq!(server.await.unwrap().len(), 1);
}

#[tokio::test]
async fn restart_reconciles_library_commit_without_reapplying_revision() {
    let fixture = fixture();
    let body = b"committed-before-response";
    let artifact = fixture
        .artifacts
        .publish_blob_reader(&mut Cursor::new(body), None)
        .unwrap();
    let started = fixture
        .library
        .start_download_operation(
            &fixture.authorization,
            &StartDownloadOperation {
                idempotency_scope: "commit-recovery".to_owned(),
                idempotency_key: "commit-recovery".to_owned(),
                profile_id: "profile-a".to_owned(),
                expected_content_revision: 1,
                target_incarnation_id: "incarnation:profile-a".to_owned(),
                owner_generation: "generation-test".to_owned(),
                module_lock_digest: format!("sha256:{}", "a".repeat(64)),
                mode: DownloadMode::PrepareAndApply,
                items: vec![StartOperationItem {
                    item_id: "primary".to_owned(),
                    profile_mod_id: "pm-a-1".to_owned(),
                    profile_mod_incarnation_id: "incarnation:pm-a-1".to_owned(),
                    mod_id: "mod-1".to_owned(),
                    source_id: "fixture".to_owned(),
                    source_mod_id: "mod-1".to_owned(),
                    remote_game_key: "remote-game".to_owned(),
                    source_file_id: Some("file-2".to_owned()),
                    resolved_version: "v2".to_owned(),
                    expected_digest: Some(artifact.digest.clone()),
                    validator: None,
                    selection: Some(VersionSelection {
                        kind: VersionSelectionKind::Pinned,
                        version_id: Some("v2".to_owned()),
                    }),
                }],
            },
        )
        .unwrap();
    let job_id = register_job(&fixture, &started.operation);
    fixture
        .jobs
        .append_event(
            &job_id,
            EventUpdate::state("download-preparing", JobState::Preparing),
        )
        .unwrap();
    fixture
        .jobs
        .append_event(
            &job_id,
            EventUpdate::state("download-running", JobState::Running),
        )
        .unwrap();
    fixture
        .library
        .mark_download_running(
            &started.operation.operation_id,
            started.operation.fence.fence_epoch,
            &started.operation.fence.owner_generation,
        )
        .unwrap();
    let grant = fixture.artifacts.grant_blob(&artifact).unwrap();
    fixture
        .library
        .record_download_artifact(
            &fixture.authorization,
            &started.operation.operation_id,
            started.operation.fence.fence_epoch,
            &started.operation.fence.owner_generation,
            "primary",
            &grant,
        )
        .unwrap();
    fixture.jobs.begin_commit(&job_id).unwrap();
    let committed = fixture
        .library
        .apply_download_operation(
            &fixture.authorization,
            &started.operation.operation_id,
            started.operation.fence.fence_epoch,
            &started.operation.fence.owner_generation,
            &[AppliedArtifact {
                item_id: "primary",
                grant: &grant,
            }],
        )
        .unwrap();
    assert_eq!(committed.content_revision, 2);

    let restarted_jobs = JobStore::open(
        fixture.jobs.database().clone(),
        "generation-commit-recovery",
        256,
    )
    .unwrap();
    let recovery = restarted_jobs.recover_incomplete().unwrap();
    assert_eq!(recovery.len(), 1);
    assert_eq!(recovery[0].disposition, RecoveryDisposition::InspectCommit);
    let vault = CredentialVault::new(Arc::new(MemoryCredentialStore::default()));
    let transfers = TransferManager::open(
        fixture.jobs.database().clone(),
        fixture.artifacts.clone(),
        NetworkBroker::new(&vault, None).unwrap(),
        fixture._sandbox.path().join("transfer-staging"),
        TransferConfig {
            max_bytes: 1024 * 1024,
            progress_step_bytes: 1,
        },
    )
    .unwrap();
    let restarted = DownloadCoordinator::new(
        fixture.library.clone(),
        fixture.authorization.clone(),
        restarted_jobs.clone(),
        transfers,
        fixture.artifacts.clone(),
        fixture.catalog.clone(),
    );
    let outcome = restarted
        .execute(&job_id, &started.operation.operation_id, None)
        .await
        .unwrap();
    let DownloadExecutionResult::Succeeded { result } = outcome else {
        panic!("expected recovered committed operation");
    };
    assert_eq!(result.content_revision, 2);
    assert_eq!(
        fixture
            .library
            .snapshot()
            .unwrap()
            .profiles
            .iter()
            .find(|profile| profile.profile_id == "profile-a")
            .unwrap()
            .content_revision,
        2
    );
    assert_eq!(
        restarted_jobs.get_job(OWNER, &job_id).unwrap().state,
        JobState::Succeeded
    );
}

#[test]
fn catalog_rejects_wrong_game_and_ambiguous_remote_keys_without_rebinding() {
    let catalog = DownloadCatalog::default();
    catalog.register_provider(Arc::new(FixtureProvider::direct(HashMap::new())), MODULE_DIGEST).unwrap();
    let binding = SourceGameBinding { game_id:"game".into(),remote_game_key:"remote".into(),provider_game_id:"signed-provider-game".into() };
    catalog.register_game("fixture",binding.clone()).unwrap();
    let conflict = SourceGameBinding { game_id:"different-game".into(),remote_game_key:"remote".into(),provider_game_id:"different-provider-game".into() };
    assert!(catalog.register_game("fixture",conflict).is_err());
    assert_eq!(catalog.lookup("fixture","game",Some("remote")).unwrap().1,binding);
    assert!(catalog.lookup("fixture","different-game",Some("remote")).is_err());
    assert!(catalog.lookup("fixture","game",Some("unsigned-key")).is_err());
    catalog.register_game("fixture",SourceGameBinding {game_id:"game".into(),remote_game_key:"second".into(),provider_game_id:"second-provider-game".into()}).unwrap();
    assert!(catalog.lookup("fixture","game",None).is_err());
    assert_eq!(catalog.lookup("fixture","game",Some("remote")).unwrap().1,binding);
}
