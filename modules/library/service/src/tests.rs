use std::{
    cell::RefCell,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Barrier},
};

use mintcat_runtime_artifacts::{ArtifactStore, TrustStore};
use mintcat_runtime_kernel::{RuntimeEnvironment, RuntimePaths};
use mintcat_sdk::{
    BatchVersionPolicy, DownloadMode, GamesListParams, GroupsCreateParams, GroupsListParams,
    GroupsMoveParams, GroupsUpdateParams, ModsCleanupMissingParams, ModsGetParams, ModsListParams,
    ModsMoveBatchParams, ModsMoveParams, ModsReorderParams,
    ModsRemoveParams, ModsRenameParams, ModsSetEnabledBatchParams, ModsSetRoomSyncParams, ModsSetVersionParams,
    ModsUpdateBatchParams, ProfilesActivateParams, ProfilesCloneParams, ProfilesCreateParams,
    ProfilesDeleteParams, ProfilesListParams, ProfilesUpdateParams, VersionSelection,
    VersionSelectionKind,
};
use rusqlite::Connection;
use sha2::{Digest as _, Sha256};
use tempfile::tempdir;

use crate::{
    AppliedArtifact, CancelOperationResult, CredentialVault, DeleteProfileMod, LegacyCredential,
    LibraryAuthorization, LibraryError, LibraryMod, OwnerStore, ModContentVersion,
    ProfileModRecord, ProfileRecord, SetProfileModEnabled, StartDownloadOperation,
    StartOperationItem, CONTENT_WRITE_PERMISSION, GLOBAL_SETTING_SCOPE, METADATA_WRITE_PERMISSION,
    PROFILE_WRITE_PERMISSION, READ_PERMISSION,
};

#[derive(Default)]
struct RecordingVault {
    stored: RefCell<Vec<(String, String, String)>>,
    deleted: RefCell<Vec<String>>,
}

impl CredentialVault for RecordingVault {
    fn store(&self, credential: LegacyCredential<'_>) -> Result<String, String> {
        let mut stored = self.stored.borrow_mut();
        let reference = format!(
            "keychain://test/{}/{}",
            credential.provider,
            stored.len() + 1
        );
        stored.push((
            credential.provider.to_owned(),
            credential.secret.to_owned(),
            reference.clone(),
        ));
        Ok(reference)
    }

    fn delete(&self, credential_ref: &str) -> Result<(), String> {
        self.deleted.borrow_mut().push(credential_ref.to_owned());
        Ok(())
    }
}

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../fixtures/baseline/legacy/mintcat-v0.6.sqlite")
}

fn open_store(root: &Path) -> OwnerStore {
    let layout = RuntimePaths::new(root.join("data"))
        .unwrap()
        .initialize(RuntimeEnvironment::Test)
        .unwrap();
    OwnerStore::open(&layout).unwrap()
}

#[test]
fn builtin_library_migrates_every_historical_schema_without_losing_settings() {
    for version in 1usize..=9 {
        let sandbox = tempdir().unwrap();
        let layout = RuntimePaths::new(sandbox.path().join("data")).unwrap().initialize(RuntimeEnvironment::Test).unwrap();
        let directory = layout.config_dir.clone();
        fs::create_dir_all(&directory).unwrap();
        let database = Connection::open(directory.join("library.sqlite")).unwrap();
        database.execute_batch("CREATE TABLE library_schema(version INTEGER PRIMARY KEY,applied_at_ms INTEGER NOT NULL);").unwrap();
        for (index, migration) in [
            crate::schema::MIGRATION_1,
            crate::schema::MIGRATION_2,
            crate::schema::MIGRATION_3,
            crate::schema::MIGRATION_4,
            crate::schema::MIGRATION_5,
            crate::schema::MIGRATION_6,
            crate::schema::MIGRATION_7,
            crate::schema::MIGRATION_8,
            crate::schema::MIGRATION_9,
        ].iter().take(version).enumerate() {
            database.execute_batch(migration).unwrap();
            database.execute("INSERT INTO library_schema VALUES(?1,0)", [index + 1]).unwrap();
        }
        database.execute("INSERT INTO library_settings VALUES(?1,'retained','historical-value',1,1)", [GLOBAL_SETTING_SCOPE]).unwrap();
        drop(database);
        let library = crate::LibraryStore::open(&layout).unwrap();
        assert_eq!(library.get_global_setting("retained").unwrap().as_deref(), Some("historical-value"));
    }
}

#[test]
fn legacy_mod_dates_survive_import_schema_upgrade_and_old_snapshot_restore() {
    let sandbox = tempdir().unwrap();
    let source = copy_fixture(sandbox.path(), "legacy-dates.sqlite");
    Connection::open(&source).unwrap().execute_batch(
        "UPDATE mod_status SET last_update_date = 1719601530123 WHERE mod_id = 1;
         UPDATE mod_status SET online_update_date = 1719601530000 WHERE mod_id = 3;",
    ).unwrap();
    let store = open_store(sandbox.path());
    store.import_legacy(&source, &RecordingVault::default()).unwrap();
    let expected = store.snapshot().unwrap();
    assert_eq!(expected.mods[0].last_update_at_ms, 1_719_601_530_123);
    assert_eq!(expected.mods[0].online_update_at_ms, 1_704_067_200_000);
    assert_eq!(expected.mods[1].online_update_at_ms, 0);
    assert_eq!(expected.mods[2].online_update_at_ms, 1_719_601_530_000);

    let mut old = serde_json::to_value(&expected).unwrap();
    assert!(old["mods"][0].get("logoUrl").is_none());
    old["mods"][0]["lastUpdateAtMs"] = serde_json::json!(1_719_601_530_123_000_i64);
    old["mods"][2]["onlineUpdateAtMs"] = serde_json::json!(1_719_601_530_000_000_i64);
    let restored = open_store(&sandbox.path().join("restored"));
    restored.import_empty_snapshot(&serde_json::from_value(old).unwrap()).unwrap();
    assert_eq!(restored.snapshot().unwrap(), expected);

    store.connection().unwrap().execute_batch(
        "ALTER TABLE library_mods DROP COLUMN logo_url;
         DELETE FROM library_schema WHERE version = 10;
         UPDATE library_mods SET last_update_at_ms = last_update_at_ms * 1000 WHERE mod_id = 'mod:legacy:1';
         UPDATE library_mods SET online_update_at_ms = online_update_at_ms * 1000 WHERE mod_id = 'mod:legacy:3';",
    ).unwrap();
    drop(store);
    assert_eq!(open_store(sandbox.path()).snapshot().unwrap(), expected);
}


fn copy_fixture(root: &Path, name: &str) -> PathBuf {
    let destination = root.join(name);
    fs::copy(fixture(), &destination).unwrap();
    destination
}

fn digest(path: &Path) -> String {
    format!("{:x}", Sha256::digest(fs::read(path).unwrap()))
}

fn open_legacy_replacement_store(root: &Path) -> crate::LibraryStore {
    let layout = RuntimePaths::new(root.join("data"))
        .unwrap()
        .initialize(RuntimeEnvironment::Test)
        .unwrap();
    crate::LibraryStore::open(&layout).unwrap()
}

#[test]
fn legacy_replacement_reimports_same_source_with_fresh_identities_and_retained_enrollment() {
    let sandbox = tempdir().unwrap();
    let original = copy_fixture(sandbox.path(), "legacy.sqlite");
    let source = sandbox.path().join("frozen.sqlite");
    crate::LibraryStore::snapshot_legacy_database(&original, &source).unwrap();
    let digest = crate::LibraryStore::legacy_source_digest(&source).unwrap();
    let store = open_legacy_replacement_store(sandbox.path());
    let authorization = full_authorization("local-user");
    let root = sandbox.path().join("game");
    fs::create_dir_all(root.join("Content")).unwrap();
    fs::write(root.join("Content/main.pak"), b"fixture").unwrap();
    let request = crate::GameEnrollmentRequest {
        signed_descriptor: serde_json::from_value(serde_json::json!({
            "schemaVersion": 1, "gameId": "game:drg", "displayName": "Registered DRG",
            "adapterVersion": "1", "settingsSchemaVersion": 1, "settingsSchema": {},
            "variants": [{"variantId": "steam", "displayName": "Steam", "store": "steam",
                "storeAppId": null, "target": "fixture-target", "mainPakRelativePath": "Content/main.pak",
                "paksRelativePath": "Content", "binariesRelativePath": "Binaries",
                "modPakRelativePath": "Content/mod.pak", "processNames": ["Fixture.exe"]}],
            "inputFormats": ["pak"], "sourceBindings": [], "resources": [], "capabilities": []
        })).unwrap(),
        installation: Some(mintcat_game_api::ValidatedGameInstallation {
            game_id: "game:drg".into(), variant_id: "steam".into(),
            root_path: root.canonicalize().unwrap().to_str().unwrap().into(),
            main_pak_relative_path: "Content/main.pak".into(), target: "fixture-target".into(),
            fingerprint: format!("sha256:{}", "a".repeat(64)), main_pak_size: 7,
        }),
    };
    let registration = store.register_game(&authorization, "register", &request).unwrap();
    let installation = registration.installation.unwrap();
    store.import_legacy_checked(&source, &digest, None).unwrap();
    store.set_global_setting("obsolete-library-setting", "remove").unwrap();
    let connection = Connection::open(store.database_path()).unwrap();
    connection.execute_batch(
        "INSERT INTO library_credentials VALUES
           ('credential:legacy:preserved', 'local-user', 'modio', 'keychain://test/retained', 1, 1);
         INSERT INTO library_profile_content_guards
           VALUES ('released-resource', 'released-guard', 'profile:legacy:1', 'local-user',
                   'retired-generation', 1, 1, 'incarnation:profile:legacy:1', 'released', 1, 1, 1);
         INSERT INTO library_download_operations (
           operation_id, owner_scope, idempotency_scope, idempotency_key, inputs_hash, profile_id,
           mode, expected_content_revision, target_incarnation_id, owner_generation, fence_epoch,
           state, created_at_ms, updated_at_ms
         ) VALUES ('retired-download', 'local-user', 'download', 'retired', 'hash', 'profile:legacy:1',
                   'cache-only', 1, 'incarnation:profile:legacy:1', 'retired-generation', 1, 'failed', 1, 1);"
    ).unwrap();
    let before = store.snapshot().unwrap();
    let old_outbox_seq = before.outbox.last().unwrap().event_seq;
    let vault = RecordingVault::default();
    let epoch = store.write_epoch().unwrap();
    connection.execute("UPDATE library_profile_content_guards SET state = 'active'", []).unwrap();
    assert!(matches!(
        store.replace_legacy_checked(&source, &digest, epoch, "blocked-replacement", Some(&vault)),
        Err(LibraryError::ResourceBusy { .. })
    ));
    assert_eq!(store.snapshot().unwrap(), before);
    assert_eq!(store.write_epoch().unwrap(), epoch);
    connection.execute("UPDATE library_profile_content_guards SET state = 'released'", []).unwrap();
    let mut previous = before.clone();
    for operation_id in ["first-replacement", "second-replacement"] {
        let epoch = store.write_epoch().unwrap();
        let report = store.replace_legacy_checked(&source, &digest, epoch, operation_id, Some(&vault)).unwrap();
        assert!(!report.already_imported);
        assert_eq!(report.imported_credentials, 0);
        let outcome = store.legacy_import_outcome(&digest).unwrap().unwrap();
        assert_eq!(outcome.result, report);
        assert_eq!(outcome.write_epoch, epoch + 1);
        let after = store.snapshot().unwrap();
        assert_eq!(outcome.snapshot_digest, crate::LibraryStore::snapshot_digest(&after).unwrap());
        assert_eq!(after.games, before.games);
        assert_eq!(after.installations.iter().find(|row| row.game_id == "game:drg"), Some(&installation));
        assert_ne!(
            after.installations.iter().find(|row| row.game_id == "game:rogue-core"),
            previous.installations.iter().find(|row| row.game_id == "game:rogue-core"),
        );
        assert_eq!(
            store.registered_installation(&authorization, &installation.installation_id).unwrap(),
            request.installation.clone().unwrap(),
        );
        for setting in before.settings.iter().filter(|row| row.scope_id.starts_with("enrollment:")) {
            assert!(after.settings.contains(setting));
        }
        assert!(after.credentials.contains(&before.credentials[0]));
        assert!(!after.settings.iter().any(|row| row.name == "obsolete-library-setting"));
        assert!(after.download_operations.is_empty());
        assert!(after.outbox.is_empty());
        assert_eq!(after.mutation_results.len(), 1);
        for mapping in &previous.legacy_mappings {
            if matches!(mapping.entity_kind.as_str(), "profile" | "mod" | "group" | "profile-mod") {
                let replacement = after.legacy_mappings.iter().find(|row| {
                    row.entity_kind == mapping.entity_kind && row.legacy_id == mapping.legacy_id
                }).unwrap();
                assert_ne!(replacement.new_id, mapping.new_id);
            }
        }
        let old_membership = &previous.profile_mods[0];
        let old_profile = previous.profiles.iter().find(|row| row.profile_id == old_membership.profile_id).unwrap();
        assert!(matches!(store.set_profile_mod_enabled(&authorization, &SetProfileModEnabled {
            idempotency_key: "retained-command".into(),
            profile_id: old_profile.profile_id.clone(),
            profile_mod_id: old_membership.profile_mod_id.clone(),
            expected_content_revision: old_profile.content_revision,
            enabled: !old_membership.enabled,
        }), Err(LibraryError::NotFound(_))));
        previous = after;
    }
    let guard_count: u64 = connection.query_row(
        "SELECT COUNT(*) FROM library_profile_content_guards", [], |row| row.get(0),
    ).unwrap();
    assert_eq!(guard_count, 0);
    store.register_game(&authorization, "register", &request).unwrap();
    assert!(store.snapshot().unwrap().outbox[0].event_seq > old_outbox_seq);
}

#[test]
fn legacy_replacement_rolls_back_deleted_rows_and_rejects_a_stale_epoch() {
    let sandbox = tempdir().unwrap();
    let source = copy_fixture(sandbox.path(), "legacy.sqlite");
    let digest = crate::LibraryStore::legacy_source_digest(&source).unwrap();
    let store = open_legacy_replacement_store(sandbox.path());
    store.import_legacy_checked(&source, &digest, None).unwrap();
    let stale_epoch = store.write_epoch().unwrap();
    store.set_global_setting("retain-on-error", "untouched").unwrap();
    let before = store.snapshot().unwrap();
    assert!(matches!(
        store.replace_legacy_checked(&source, &digest, stale_epoch, "stale-approval", None),
        Err(LibraryError::StaleOperation)
    ));
    assert_eq!(store.snapshot().unwrap(), before);

    let connection = Connection::open(store.database_path()).unwrap();
    connection.execute_batch(
        "CREATE TRIGGER reject_replacement_outcome BEFORE INSERT ON library_mutation_results
         WHEN NOT EXISTS (SELECT 1 FROM library_settings WHERE name = 'retain-on-error')
         BEGIN SELECT RAISE(ABORT, 'fixture rejects replacement after owner deletion'); END;"
    ).unwrap();
    let epoch = store.write_epoch().unwrap();
    let error = store.replace_legacy_checked(&source, &digest, epoch, "fails-after-delete", None).unwrap_err();
    assert!(matches!(&error, LibraryError::Sqlite(_)));
    assert!(error.to_string().contains("fixture rejects replacement after owner deletion"));
    assert_eq!(store.snapshot().unwrap(), before);
    assert_eq!(store.write_epoch().unwrap(), epoch);
}

#[test]
fn legacy_replacement_requires_a_sqlite_source() {
    let sandbox = tempdir().unwrap();
    let original = copy_fixture(sandbox.path(), "legacy.sqlite");
    let dump = crate::legacy::read_legacy_dump(&original).unwrap();
    let source = sandbox.path().join("legacy.json");
    fs::write(&source, crate::legacy_archive::serialize_frozen_envelope(&dump).unwrap()).unwrap();
    let target = sandbox.path().join("frozen.sqlite");
    assert!(matches!(
        crate::LibraryStore::snapshot_legacy_database(&source, &target),
        Err(LibraryError::UnsupportedBackup(_))
    ));
    assert!(!target.exists());
    let digest = crate::LibraryStore::legacy_source_digest(&source).unwrap();
    let store = open_legacy_replacement_store(sandbox.path());
    assert!(matches!(
        store.replace_legacy_checked(&source, &digest, store.write_epoch().unwrap(), "legacy-json", None),
        Err(LibraryError::UnsupportedBackup(_))
    ));
}

#[test]
fn legacy_import_uses_profile_names_when_display_labels_are_copied() {
    let sandbox = tempdir().unwrap();
    let source = copy_fixture(sandbox.path(), "legacy.sqlite");
    Connection::open(&source).unwrap().execute(
        "INSERT INTO profiles (game_id, user_id, name, display_name)
         SELECT game_id, user_id, 'second-drg', display_name FROM profiles WHERE id = 1",
        [],
    ).unwrap();
    let store = open_store(sandbox.path());
    store.import_legacy(&source, &RecordingVault::default()).unwrap();
    let snapshot = store.snapshot().unwrap();
    let label = |name| snapshot.profiles.iter().find(|profile| profile.name == name).unwrap().display_name.as_str();
    assert_eq!(label("baseline-drg"), "baseline-drg");
    assert_eq!(label("second-drg"), "second-drg");
    assert_eq!(label("baseline-rc"), "Baseline RC");
}

#[test]
fn imports_real_legacy_copy_with_wal_order_identity_and_unverified_hints() {
    let sandbox = tempdir().unwrap();
    let legacy_path = copy_fixture(sandbox.path(), "legacy.sqlite");
    let writer = Connection::open(&legacy_path).unwrap();
    writer
        .execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             BEGIN IMMEDIATE;
             INSERT INTO settings(name, value) VALUES ('wal-visible', 'yes');
             INSERT INTO settings(name, value) VALUES ('game_1_shared-setting', 'drg-value');
             INSERT INTO settings(name, value) VALUES ('game_2_shared-setting', 'rc-value');
             COMMIT;",
        )
        .unwrap();
    let source_digest_before = digest(&legacy_path);

    let store = open_store(sandbox.path());
    let vault = RecordingVault::default();
    let report = store.import_legacy(&legacy_path, &vault).unwrap();
    assert!(!report.already_imported);
    assert_eq!(report.counts.games, 2);
    assert_eq!(report.counts.installations, 2);
    assert_eq!(report.counts.profiles, 2);
    assert_eq!(report.counts.groups, 3);
    assert_eq!(report.counts.mods, 3);
    assert_eq!(report.counts.versions, 4);
    assert_eq!(report.counts.profile_mods, 3);
    assert_eq!(report.counts.settings, 5);
    assert_eq!(report.counts.legacy_install_hints, 2);
    assert_eq!(report.imported_credentials, 0);
    assert!(vault.stored.borrow().is_empty());

    let snapshot = store.snapshot().unwrap();
    assert_eq!(
        snapshot
            .games
            .iter()
            .map(|game| (game.game_key.as_str(), game.active))
            .collect::<Vec<_>>(),
        vec![("drg", true), ("rogue-core", false)]
    );
    assert_eq!(
        snapshot
            .installations
            .iter()
            .map(|installation| installation.state.as_str())
            .collect::<Vec<_>>(),
        vec!["unresolved", "unresolved"]
    );
    assert_eq!(snapshot.games[1].game_id, "game:rogue-core");
    assert_eq!(snapshot.profiles.iter().find(|profile| profile.profile_id == "profile:legacy:2").unwrap().game_id, "game:rogue-core");
    assert_eq!(snapshot.mods.iter().find(|item| item.mod_id == "mod:legacy:3").unwrap().game_id, "game:rogue-core");
    assert_eq!(snapshot.installations.iter().find(|installation| installation.installation_id == "installation:legacy:2").unwrap().game_id, "game:rogue-core");

    let drg_memberships = snapshot
        .profile_mods
        .iter()
        .filter(|record| record.profile_id == "profile:legacy:1")
        .collect::<Vec<_>>();
    assert_eq!(drg_memberships.len(), 2);
    assert_eq!(drg_memberships[0].sort_order, 0);
    assert!(drg_memberships[0].enabled);
    assert_eq!(drg_memberships[0].used_version.as_deref(), Some("1.0.0"));
    assert_eq!(drg_memberships[1].sort_order, 1);
    assert!(!drg_memberships[1].enabled);
    assert_eq!(drg_memberships[1].used_version, None);
    assert_ne!(
        drg_memberships[0].incarnation_id,
        drg_memberships[1].incarnation_id
    );

    let nested = snapshot
        .groups
        .iter()
        .find(|group| group.group_id == "group:legacy:2")
        .unwrap();
    assert_eq!(nested.parent_group_id.as_deref(), Some("group:legacy:1"));
    let online = snapshot
        .mods
        .iter()
        .find(|record| record.mod_id == "mod:legacy:1")
        .unwrap();
    assert_eq!(online.source_id, "modio");
    assert_eq!(online.remote_game_key, "drg");
    assert_eq!(online.remote_mod_id, "1001");
    let local = snapshot
        .mods
        .iter()
        .find(|record| record.mod_id == "mod:legacy:2")
        .unwrap();
    assert_eq!(local.source_id, "local");
    assert_eq!(local.remote_mod_id, "legacy-local:2");

    let cached_versions = snapshot
        .versions
        .iter()
        .filter(|version| version.legacy_location.is_some())
        .collect::<Vec<_>>();
    assert_eq!(cached_versions.len(), 3);
    assert!(cached_versions
        .iter()
        .all(|version| version.artifact_digest.is_none()
            && version.availability == "legacy-unverified"));
    assert!(snapshot
        .legacy_install_hints
        .iter()
        .all(|hint| hint.claim_status == "unverified"));
    assert!(snapshot
        .legacy_mappings
        .iter()
        .any(|mapping| mapping.entity_kind == "profile-mod"
            && mapping.legacy_id == "2"
            && mapping.new_id == "profile-mod:legacy:2"));
    assert_eq!(
        store.get_global_setting("wal-visible").unwrap().as_deref(),
        Some("yes")
    );
    assert_eq!(
        store
            .get_game_setting("game:drg", "shared-setting")
            .unwrap()
            .as_deref(),
        Some("drg-value")
    );
    assert_eq!(
        store
            .get_game_setting("game:rogue-core", "shared-setting")
            .unwrap()
            .as_deref(),
        Some("rc-value")
    );
    assert!(!snapshot
        .settings
        .iter()
        .any(|setting| setting.name.ends_with("installHash")));
    assert_eq!(digest(&legacy_path), source_digest_before);

    store
        .set_game_setting("game:drg", "same-key", "drg")
        .unwrap();
    store.set_game_setting("game:rogue-core", "same-key", "rc").unwrap();
    assert_eq!(
        store
            .get_game_setting("game:drg", "same-key")
            .unwrap()
            .as_deref(),
        Some("drg")
    );
    assert_eq!(
        store
            .get_game_setting("game:rogue-core", "same-key")
            .unwrap()
            .as_deref(),
        Some("rc")
    );
    assert!(matches!(
        store.set_game_setting("game:missing", "key", "value"),
        Err(LibraryError::InvalidRecord(_))
    ));

    assert!(matches!(store.import_legacy(&legacy_path, &vault), Err(LibraryError::StaleOperation)));
    drop(writer);
}

#[test]
fn credentials_become_references_and_logical_backup_restores_exact_snapshot() {
    let sandbox = tempdir().unwrap();
    let legacy_path = copy_fixture(sandbox.path(), "legacy-with-token.sqlite");
    let legacy = Connection::open(&legacy_path).unwrap();
    legacy
        .execute(
            "UPDATE oauths SET oauth = 'super-secret-token' WHERE platform = 'mod.io'",
            [],
        )
        .unwrap();
    drop(legacy);

    let store = open_store(&sandbox.path().join("source"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            fs::metadata(store.database_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(store.database_path().parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
    }
    let vault = RecordingVault::default();
    let report = store.import_legacy(&legacy_path, &vault).unwrap();
    assert_eq!(report.imported_credentials, 1);
    let stored = vault.stored.borrow();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].0, "modio");
    assert_eq!(stored[0].1, "super-secret-token");
    drop(stored);

    let snapshot = store.snapshot().unwrap();
    let modio = snapshot
        .credentials
        .iter()
        .find(|record| record.provider == "modio")
        .unwrap();
    assert_eq!(
        modio.credential_ref.as_deref(),
        Some("keychain://test/modio/1")
    );
    assert!(snapshot
        .credentials
        .iter()
        .all(|record| record.credential_ref.as_deref() != Some("super-secret-token")));
    assert_eq!(
        snapshot
            .settings
            .iter()
            .filter(|setting| setting.scope_id == GLOBAL_SETTING_SCOPE)
            .count(),
        2
    );

    let database_path = store.database_path();
    for path in [
        database_path.to_path_buf(),
        PathBuf::from(format!("{}-wal", database_path.display())),
    ] {
        if path.exists() {
            assert!(!fs::read(path)
                .unwrap()
                .windows(b"super-secret-token".len())
                .any(|window| window == b"super-secret-token"));
        }
    }

    let backup = serde_json::to_vec(&snapshot).unwrap();
    assert!(!backup
        .windows(b"super-secret-token".len())
        .any(|window| window == b"super-secret-token"));
    let restored_snapshot = serde_json::from_slice(&backup).unwrap();
    let restored_store = open_store(&sandbox.path().join("restored"));
    restored_store.import_empty_snapshot(&restored_snapshot).unwrap();
    assert_eq!(restored_store.snapshot().unwrap(), snapshot);
    assert!(matches!(
        restored_store.import_empty_snapshot(&restored_snapshot),
        Err(LibraryError::LibraryNotEmpty)
    ));
}

#[derive(Clone)]
struct GateFixture {
    store: OwnerStore,
    authorization: LibraryAuthorization,
    profile: ProfileRecord,
    profile_mod: ProfileModRecord,
    library_mod: LibraryMod,
    version: ModContentVersion,
}

impl GateFixture {
    fn request(
        &self,
        idempotency_key: &str,
        owner_generation: &str,
        expected_digest: Option<String>,
    ) -> StartDownloadOperation {
        StartDownloadOperation {
            idempotency_scope: "library.download".to_owned(),
            idempotency_key: idempotency_key.to_owned(),
            profile_id: self.profile.profile_id.clone(),
            expected_content_revision: self.profile.content_revision,
            target_incarnation_id: self.profile.incarnation_id.clone(),
            owner_generation: owner_generation.to_owned(),
            module_lock_digest: format!("sha256:{}", "a".repeat(64)),
            mode: DownloadMode::PrepareAndApply,
            items: vec![StartOperationItem {
                item_id: "primary".to_owned(),
                profile_mod_id: self.profile_mod.profile_mod_id.clone(),
                profile_mod_incarnation_id: self.profile_mod.incarnation_id.clone(),
                mod_id: self.library_mod.mod_id.clone(),
                source_id: self.library_mod.source_id.clone(),
                source_mod_id: self.library_mod.remote_mod_id.clone(),
                remote_game_key: self.library_mod.remote_game_key.clone(),
                source_file_id: self.version.remote_file_id.clone(),
                resolved_version: self.version.version_id.clone(),
                expected_digest,
                validator: Some("fixture-validator".to_owned()),
                selection: None,
            }],
        }
    }
}

fn gate_fixture(root: &Path) -> GateFixture {
    fs::create_dir_all(root).unwrap();
    let legacy_path = copy_fixture(root, "gate-legacy.sqlite");
    let store = open_store(root);
    store
        .import_legacy(&legacy_path, &RecordingVault::default())
        .unwrap();
    let snapshot = store.snapshot().unwrap();
    let profile = snapshot
        .profiles
        .iter()
        .find(|record| record.profile_id == "profile:legacy:1")
        .unwrap()
        .clone();
    let profile_mod = snapshot
        .profile_mods
        .iter()
        .find(|record| record.profile_id == profile.profile_id && record.enabled)
        .unwrap()
        .clone();
    let library_mod = snapshot
        .mods
        .iter()
        .find(|record| record.mod_id == profile_mod.mod_id)
        .unwrap()
        .clone();
    let version = snapshot
        .versions
        .iter()
        .find(|record| {
            record.mod_id == library_mod.mod_id
                && Some(record.version_id.as_str()) == profile_mod.used_version.as_deref()
        })
        .unwrap()
        .clone();
    let authorization = LibraryAuthorization::new(
        profile.owner_scope.clone(),
        [CONTENT_WRITE_PERMISSION.to_owned()],
    );
    GateFixture {
        store,
        authorization,
        profile,
        profile_mod,
        library_mod,
        version,
    }
}

#[test]
fn filling_a_missing_logo_is_identity_fenced_and_changes_only_the_logo() {
    let sandbox = tempdir().unwrap();
    let source = copy_fixture(sandbox.path(), "legacy-logo.sqlite");
    let store = open_legacy_replacement_store(sandbox.path());
    store.import_legacy(&source, &RecordingVault::default()).unwrap();
    let auth = full_authorization("local-user");
    let get = ModsGetParams {
        profile_id: "profile:legacy:1".into(),
        profile_mod_id: "profile-mod:legacy:1".into(),
    };
    let (game_id, mut summary) = store.get_mod_summary(&auth, &get).unwrap();
    assert_eq!(game_id, "game:drg");
    assert!(summary.logo_url.is_none());
    let mut expected = store.snapshot().unwrap();
    let logo = "https://example.org/cover.jpg";
    let reader = LibraryAuthorization::new("local-user", [READ_PERMISSION]);
    let other = full_authorization("other");
    assert!(matches!(store.get_mod_summary(&other, &get), Err(LibraryError::PermissionDenied(_))));
    for denied in [&reader, &other] {
        assert!(matches!(store.fill_mod_logo(denied, &summary, logo), Err(LibraryError::PermissionDenied(_))));
    }
    for field in 0..6 {
        let mut stale = summary.clone();
        let id = match field {
            0 => &mut stale.profile_mod_id,
            1 => &mut stale.incarnation_id,
            2 => &mut stale.mod_id,
            3 => &mut stale.r#mod.source_id,
            4 => &mut stale.r#mod.remote_game_key,
            _ => &mut stale.r#mod.remote_mod_id,
        };
        id.push_str("-stale");
        assert!(matches!(store.fill_mod_logo(&auth, &stale, logo), Err(LibraryError::NotFound(_))));
    }
    let local = ModsGetParams { profile_id: get.profile_id.clone(), profile_mod_id: "profile-mod:legacy:2".into() };
    let (_, local) = store.get_mod_summary(&auth, &local).unwrap();
    assert!(store.fill_mod_logo(&auth, &local, logo).is_err());
    assert_eq!(store.snapshot().unwrap(), expected);

    let epoch = store.write_epoch().unwrap();
    store.fill_mod_logo(&auth, &summary, logo).unwrap();
    assert!(store.write_epoch().unwrap() > epoch);
    store.fill_mod_logo(&auth, &summary, "https://example.org/late.jpg").unwrap();
    summary.logo_url = Some(logo.into());
    expected.mods.iter_mut().find(|item| item.mod_id == summary.mod_id).unwrap().logo_url = Some(logo.into());
    assert_eq!(store.snapshot().unwrap(), expected);
    assert_eq!(store.get_mod(&auth, &get).unwrap().summary, summary);
    let listed = store.list_mods(&auth, &ModsListParams {
        profile_id: get.profile_id.clone(), page_size: 10, cursor: None, query: None,
        source_id: Some("modio".into()), enabled: None, group_id: None,
    }).unwrap();
    assert_eq!(listed.items, vec![summary]);
    let restored = open_store(&sandbox.path().join("restored"));
    restored.import_empty_snapshot(&serde_json::from_slice(&serde_json::to_vec(&expected).unwrap()).unwrap()).unwrap();
    assert_eq!(restored.snapshot().unwrap(), expected);
}

#[test]
fn room_sync_is_revision_fenced_and_persists_per_drg_membership() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(sandbox.path());
    let store = &fixture.store;
    let auth = full_authorization(&fixture.profile.owner_scope);
    let get = ModsGetParams {
        profile_id: fixture.profile.profile_id.clone(),
        profile_mod_id: fixture.profile_mod.profile_mod_id.clone(),
    };
    assert_eq!(store.get_mod(&auth, &get).unwrap().summary.sync_to_room, Some(false));
    let clone = store.clone_profile(&auth, "clone-before-sync", &ProfilesCloneParams {
        source_profile_id: get.profile_id.clone(),
        expected_content_revision: fixture.profile.content_revision,
        name: "Room sync off".into(),
        display_name: None,
        description: None,
        active: Some(false),
    }).unwrap();
    let mut request = ModsSetRoomSyncParams {
        profile_id: get.profile_id.clone(),
        profile_mod_id: get.profile_mod_id.clone(),
        expected_content_revision: fixture.profile.content_revision,
        sync_to_room: true,
    };
    let read_only = LibraryAuthorization::new(fixture.profile.owner_scope.clone(), [READ_PERMISSION.to_owned()]);
    assert!(matches!(store.set_mod_room_sync(&read_only, "sync", &request), Err(LibraryError::PermissionDenied(_))));
    assert!(matches!(store.set_mod_room_sync(&full_authorization("another-user"), "sync", &request), Err(LibraryError::PermissionDenied(_))));
    let mut wrong_profile = request.clone();
    wrong_profile.profile_id = clone.profile_id.clone();
    wrong_profile.expected_content_revision = clone.content_revision;
    assert!(matches!(store.set_mod_room_sync(&auth, "wrong-profile", &wrong_profile), Err(LibraryError::NotFound(_))));

    let result = store.set_mod_room_sync(&auth, "sync", &request).unwrap();
    assert!(result.changed);
    assert_eq!(result.content_revision, fixture.profile.content_revision + 1);
    assert_eq!(store.set_mod_room_sync(&auth, "sync", &request).unwrap(), result);
    assert!(matches!(store.set_mod_room_sync(&auth, "stale", &request), Err(LibraryError::RevisionConflict { .. })));
    request.expected_content_revision = result.content_revision;
    assert!(matches!(store.set_mod_room_sync(&auth, "sync", &request), Err(LibraryError::IdempotencyConflict)));
    let unchanged = store.set_mod_room_sync(&auth, "unchanged", &request).unwrap();
    assert!(!unchanged.changed);
    assert_eq!(unchanged.content_revision, result.content_revision);
    let summary = store.get_mod(&auth, &get).unwrap().summary;
    assert_eq!(summary.sync_to_room, Some(true));
    let list = |profile_id| store.list_mods(&auth, &ModsListParams {
        profile_id, page_size: 10, cursor: None, query: None, source_id: None,
        enabled: None, group_id: None,
    }).unwrap();
    assert_eq!(list(get.profile_id.clone()).items.iter().find(|item| item.profile_mod_id == get.profile_mod_id).unwrap().sync_to_room, Some(true));
    assert!(list(clone.profile_id).items.iter().all(|item| item.sync_to_room == Some(false)));
    let events = store.snapshot().unwrap().outbox;
    assert_eq!(events.iter().filter(|event| event.event_type == "profile.content.changed").count(), 1);

    let disabled = store.set_mods_enabled_batch(&auth, "disable-synced", &ModsSetEnabledBatchParams {
        profile_id: get.profile_id.clone(),
        profile_mod_ids: vec![get.profile_mod_id.clone()],
        expected_content_revision: result.content_revision,
        enabled: false,
    }).unwrap();
    let clone = store.clone_profile(&auth, "clone-after-sync", &ProfilesCloneParams {
        source_profile_id: get.profile_id.clone(),
        expected_content_revision: disabled.content_revision,
        name: "Room sync on".into(),
        display_name: None,
        description: None,
        active: Some(false),
    }).unwrap();
    let cloned_items = list(clone.profile_id).items;
    let cloned_mod = cloned_items.iter().find(|item| item.mod_id == fixture.library_mod.mod_id).unwrap();
    assert!(!cloned_mod.enabled);
    assert_eq!(cloned_mod.sync_to_room, Some(true));

    let snapshot = store.backup_snapshot().unwrap();
    let other = snapshot.profiles.iter().find(|profile| profile.game_id == "game:rogue-core").unwrap();
    let other_mod = snapshot.profile_mods.iter().find(|row| row.profile_id == other.profile_id).unwrap();
    assert!(matches!(store.set_mod_room_sync(&auth, "unsupported-game", &ModsSetRoomSyncParams {
        profile_id: other.profile_id.clone(),
        profile_mod_id: other_mod.profile_mod_id.clone(),
        expected_content_revision: other.content_revision,
        sync_to_room: true,
    }), Err(LibraryError::InvalidRecord(_))));
    let restored = open_store(&sandbox.path().join("restored"));
    restored.import_empty_snapshot(&serde_json::from_slice(&serde_json::to_vec(&snapshot).unwrap()).unwrap()).unwrap();
    let restored_mod = restored.get_mod(&auth, &get).unwrap().summary;
    assert!(!restored_mod.enabled);
    assert_eq!(restored_mod.sync_to_room, Some(true));
    request.expected_content_revision = disabled.content_revision;
    request.sync_to_room = false;
    assert!(restored.set_mod_room_sync(&auth, "room-sync-off", &request).unwrap().changed);
    assert_eq!(restored.get_mod(&auth, &get).unwrap().summary.sync_to_room, Some(false));
}

#[test]
fn batch_move_is_atomic_and_keeps_request_order() {
    let temporary = tempdir().unwrap();
    let fixture = gate_fixture(temporary.path());
    let before = fixture.store.snapshot().unwrap();
    let profile_id = &fixture.profile.profile_id;
    let mut selected = before
        .profile_mods
        .iter()
        .filter(|item| &item.profile_id == profile_id)
        .map(|item| item.profile_mod_id.clone())
        .collect::<Vec<_>>();
    selected.reverse();
    let foreign = before.profile_mods.iter().find(|item| &item.profile_id != profile_id).unwrap();
    let mut request = ModsMoveBatchParams {
        profile_id: profile_id.clone(),
        profile_mod_ids: selected.clone(),
        group_id: None,
        expected_content_revision: fixture.profile.content_revision,
    };
    request.profile_mod_ids.push(foreign.profile_mod_id.clone());
    assert!(matches!(
        fixture.store.move_mods_batch(&fixture.authorization, "foreign-member", &request),
        Err(LibraryError::NotFound(id)) if id == foreign.profile_mod_id
    ));
    assert_eq!(fixture.store.snapshot().unwrap().profile_mods, before.profile_mods);

    request.profile_mod_ids.pop();
    let result = fixture.store.move_mods_batch(&fixture.authorization, "move-to-root", &request).unwrap();
    assert_eq!(result.content_revision, request.expected_content_revision + 1);
    let after = fixture.store.snapshot().unwrap();
    let moved = after.profile_mods.iter()
        .filter(|item| &item.profile_id == profile_id)
        .map(|item| (item.profile_mod_id.as_str(), item.group_id.as_deref(), item.sort_order))
        .collect::<Vec<_>>();
    assert_eq!(moved, vec![(selected[0].as_str(), None, 0), (selected[1].as_str(), None, 1)]);

    let replay = fixture.store.move_mods_batch(&fixture.authorization, "move-to-root", &request).unwrap();
    assert_eq!(replay.operation_id, result.operation_id);
    request.expected_content_revision = result.content_revision;
    request.profile_mod_ids.reverse();
    let already_there = fixture.store.move_mods_batch(&fixture.authorization, "already-at-root", &request).unwrap();
    assert_eq!(already_there.content_revision, result.content_revision);
    assert_eq!(fixture.store.snapshot().unwrap().profile_mods, after.profile_mods);
}

#[test]
fn reorder_commits_one_complete_permutation_or_leaves_the_library_unchanged() {
    let temporary = tempdir().unwrap();
    let fixture = gate_fixture(temporary.path());
    let before = fixture.store.snapshot().unwrap();
    let profile_id = &fixture.profile.profile_id;
    let ids = before.profile_mods.iter()
        .filter(|item| &item.profile_id == profile_id)
        .map(|item| item.profile_mod_id.clone())
        .collect::<Vec<_>>();
    let root = fixture.store.move_mods_batch(
        &fixture.authorization, "prepare-reorder", &ModsMoveBatchParams {
            profile_id: profile_id.clone(),
            profile_mod_ids: ids.clone(),
            group_id: None,
            expected_content_revision: fixture.profile.content_revision,
        },
    ).unwrap();
    let initial = fixture.store.snapshot().unwrap();
    let mut request = ModsReorderParams {
        profile_id: profile_id.clone(),
        profile_mod_ids: vec![ids[1].clone(), ids[1].clone()],
        expected_content_revision: root.content_revision,
    };
    assert!(matches!(
        fixture.store.reorder_mods(&fixture.authorization, "duplicate", &request),
        Err(LibraryError::InvalidRecord(_))
    ));
    assert_eq!(fixture.store.snapshot().unwrap().profile_mods, initial.profile_mods);

    request.profile_mod_ids[1] = ids[0].clone();
    let result = fixture.store.reorder_mods(&fixture.authorization, "reverse", &request).unwrap();
    assert!(result.changed);
    assert_eq!(result.content_revision, root.content_revision + 1);
    let saved = fixture.store.snapshot().unwrap();
    let associations = saved.profile_mods.iter().filter(|mod_| &mod_.profile_id == profile_id)
        .map(|mod_| (mod_.profile_mod_id.as_str(), mod_.group_id.as_deref(), mod_.sort_order))
        .collect::<Vec<_>>();
    assert_eq!(associations, vec![(ids[1].as_str(), None, 0), (ids[0].as_str(), None, 1)]);
    let replay = fixture.store.reorder_mods(&fixture.authorization, "reverse", &request).unwrap();
    assert_eq!(replay.operation_id, result.operation_id);
    assert!(matches!(
        fixture.store.reorder_mods(&fixture.authorization, "stale", &request),
        Err(LibraryError::RevisionConflict { .. })
    ));
    request.expected_content_revision = result.content_revision;
    let unchanged = fixture.store.reorder_mods(&fixture.authorization, "unchanged", &request).unwrap();
    assert!(!unchanged.changed);
    assert_eq!(unchanged.content_revision, result.content_revision);
}

fn artifact_store(root: &Path) -> ArtifactStore {
    let layout = RuntimePaths::new(root.join("data"))
        .unwrap()
        .initialize(RuntimeEnvironment::Test)
        .unwrap();
    ArtifactStore::from_layout(
        &layout,
        RuntimeEnvironment::Test,
        "test-target",
        "1",
        TrustStore::default(),
    )
    .unwrap()
}

fn publish_fixture_artifact(root: &Path, artifacts: &ArtifactStore) -> mintcat_sdk::ArtifactRef {
    let payload = root.join("downloaded.mod");
    fs::write(&payload, b"verified fixture artifact").unwrap();
    artifacts
        .publish_blob_file(&payload, Some("application/octet-stream".to_owned()))
        .unwrap()
}

#[test]
fn selected_batch_repairs_a_migrated_pin_and_an_older_auto_binding_without_upgrading() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(sandbox.path());
    let store = &fixture.store;
    let auth = &fixture.authorization;
    let artifacts = artifact_store(sandbox.path());
    let artifact = publish_fixture_artifact(sandbox.path(), &artifacts);
    let grant = artifacts.grant_blob(&artifact).unwrap();
    let profile_mod_id = &fixture.profile_mod.profile_mod_id;
    let version_id = &fixture.version.version_id;
    assert_eq!(fixture.profile_mod.selected_version_id.as_ref(), Some(version_id));
    assert_eq!(fixture.version.remote_file_id, None);

    store.connection().unwrap().execute(
        "UPDATE library_mod_versions SET current = 0 WHERE mod_id = ?1",
        [&fixture.library_mod.mod_id],
    ).unwrap();
    store.connection().unwrap().execute(
        "INSERT INTO library_mod_versions
         (mod_id, version_id, remote_file_id, file_size, availability, current, created_at_ms, updated_at_ms)
         VALUES (?1, 'newest', 'newest-file', 0, 'remote', 1, 0, 0)",
        [&fixture.library_mod.mod_id],
    ).unwrap();

    let mut request = ModsUpdateBatchParams {
        profile_id: fixture.profile.profile_id.clone(),
        expected_content_revision: fixture.profile.content_revision,
        profile_mod_ids: Some(vec![profile_mod_id.clone()]),
        version_policy: Some(BatchVersionPolicy::Selected),
        mode: None,
    };
    let lock = format!("sha256:{}", "a".repeat(64));
    for invalid_ids in [None, Some(Vec::new())] {
        let invalid = ModsUpdateBatchParams { profile_mod_ids: invalid_ids, ..request.clone() };
        assert!(matches!(
            store.start_batch_version_download(auth, "invalid", "generation", &lock, &invalid),
            Err(LibraryError::InvalidRecord(message)) if message.contains("explicit profile mod ids")
        ));
    }
    store.connection().unwrap().execute(
        "UPDATE library_profile_mods SET selected_version_id = 'missing-pin' WHERE profile_mod_id = ?1",
        [profile_mod_id],
    ).unwrap();
    assert!(matches!(
        store.start_batch_version_download(auth, "missing", "generation", &lock, &request),
        Err(LibraryError::InvalidRecord(message)) if message.contains("select a specific version")
    ));
    store.connection().unwrap().execute(
        "UPDATE library_profile_mods SET selected_version_id = ?2 WHERE profile_mod_id = ?1",
        [profile_mod_id, version_id],
    ).unwrap();
    store.connection().unwrap().execute(
        "UPDATE library_profile_mods SET enabled = 0 WHERE profile_mod_id = ?1",
        [profile_mod_id],
    ).unwrap();
    assert!(matches!(
        store.start_batch_version_download(auth, "disabled", "generation", &lock, &request),
        Err(LibraryError::InvalidRecord(message)) if message.contains("no enabled mods")
    ));
    store.connection().unwrap().execute(
        "UPDATE library_profile_mods SET enabled = 1 WHERE profile_mod_id = ?1",
        [profile_mod_id],
    ).unwrap();

    let pinned = store.start_batch_version_download(auth, "pin", "generation", &lock, &request).unwrap();
    let pinned_plan = store.download_execution_plan(auth, &pinned.operation.operation_id).unwrap();
    let [item] = pinned_plan.items.as_slice() else { panic!("expected exactly one requested item"); };
    assert_eq!(&item.profile_mod_id, profile_mod_id);
    assert_eq!(&item.resolved_version, version_id);
    assert_eq!(item.source_file_id, None);
    assert_eq!(item.selection, None);
    let applied = store.apply_download_operation(
        auth, &pinned.operation.operation_id, pinned.operation.fence.fence_epoch, "generation",
        &[AppliedArtifact { item_id: &item.item_id, grant: &grant }],
    ).unwrap();
    assert!(applied.applied);
    let snapshot = store.snapshot().unwrap();
    let membership = snapshot.profile_mods.iter().find(|m| &m.profile_mod_id == profile_mod_id).unwrap();
    assert_eq!(membership.version_selection_kind, "pinned");
    assert_eq!(membership.selected_version_id.as_ref(), Some(version_id));

    // Model an Auto membership that had previously applied this older version.
    store.connection().unwrap().execute(
        "UPDATE library_profile_mods SET version_selection_kind = 'auto', selected_version_id = NULL
         WHERE profile_mod_id = ?1",
        [profile_mod_id],
    ).unwrap();
    request.expected_content_revision = applied.content_revision;
    let retained = store.start_batch_version_download(auth, "repair", "generation", &lock, &request).unwrap();
    let retained_plan = store.download_execution_plan(auth, &retained.operation.operation_id).unwrap();
    let [item] = retained_plan.items.as_slice() else { panic!("expected exactly one requested item"); };
    assert_eq!(&item.resolved_version, version_id);
    assert_eq!(item.expected_digest.as_ref(), Some(&artifact.digest));
    assert_eq!(item.selection, None);
    let applied = store.apply_download_operation(
        auth, &retained.operation.operation_id, retained.operation.fence.fence_epoch, "generation",
        &[AppliedArtifact { item_id: &item.item_id, grant: &grant }],
    ).unwrap();
    let snapshot = store.snapshot().unwrap();
    let membership = snapshot.profile_mods.iter().find(|m| &m.profile_mod_id == profile_mod_id).unwrap();
    assert_eq!(membership.version_selection_kind, "auto");
    assert_eq!(membership.used_version.as_ref(), Some(version_id));

    request.expected_content_revision = applied.content_revision;
    request.version_policy = None;
    let latest = store.start_batch_version_download(auth, "repair", "generation", &lock, &request).unwrap();
    assert_ne!(latest.operation.operation_id, retained.operation.operation_id);
    let latest_plan = store.download_execution_plan(auth, &latest.operation.operation_id).unwrap();
    let [item] = latest_plan.items.as_slice() else { panic!("expected exactly one requested item"); };
    assert_eq!(item.resolved_version, "newest");
    assert_eq!(item.selection.as_ref().unwrap().kind, VersionSelectionKind::Auto);
}

#[test]
fn operation_gate_linearizes_start_edit_and_delete_and_deduplicates_two_clients() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(&sandbox.path().join("edit"));
    let request = fixture.request("start-edit", "generation-1", None);
    let edit = SetProfileModEnabled {
        idempotency_key: "edit-during-start".to_owned(),
        profile_id: fixture.profile.profile_id.clone(),
        profile_mod_id: fixture.profile_mod.profile_mod_id.clone(),
        expected_content_revision: fixture.profile.content_revision,
        enabled: !fixture.profile_mod.enabled,
    };
    let barrier = Arc::new(Barrier::new(3));
    let (start_result, edit_result) = std::thread::scope(|scope| {
        let start_store = fixture.store.clone();
        let start_authorization = fixture.authorization.clone();
        let start_barrier = Arc::clone(&barrier);
        let start = scope.spawn(move || {
            start_barrier.wait();
            start_store.start_download_operation(&start_authorization, &request)
        });
        let edit_store = fixture.store.clone();
        let edit_authorization = fixture.authorization.clone();
        let edit_barrier = Arc::clone(&barrier);
        let edit = scope.spawn(move || {
            edit_barrier.wait();
            edit_store.set_profile_mod_enabled(&edit_authorization, &edit)
        });
        barrier.wait();
        (start.join().unwrap(), edit.join().unwrap())
    });
    assert_ne!(start_result.is_ok(), edit_result.is_ok());
    if let Ok(started) = start_result {
        assert!(matches!(
            edit_result,
            Err(LibraryError::ResourceBusy { .. })
        ));
        let replay = fixture
            .store
            .start_download_operation(
                &fixture.authorization,
                &fixture.request("start-edit", "generation-1", None),
            )
            .unwrap();
        assert!(!replay.created);
        assert_eq!(
            replay.operation.operation_id,
            started.operation.operation_id
        );
        let snapshot = fixture.store.snapshot().unwrap();
        assert_eq!(
            snapshot
                .profiles
                .iter()
                .find(|record| record.profile_id == fixture.profile.profile_id)
                .unwrap()
                .content_revision,
            fixture.profile.content_revision
        );
    } else {
        assert!(matches!(
            start_result,
            Err(LibraryError::RevisionConflict { .. })
        ));
        let edited = edit_result.unwrap();
        assert_eq!(
            edited.content_revision,
            fixture.profile.content_revision + 1
        );
    }

    let delete_fixture = gate_fixture(&sandbox.path().join("delete"));
    let start_request = delete_fixture.request("start-delete", "generation-1", None);
    let delete_request = DeleteProfileMod {
        idempotency_key: "delete-during-start".to_owned(),
        profile_id: delete_fixture.profile.profile_id.clone(),
        profile_mod_id: delete_fixture.profile_mod.profile_mod_id.clone(),
        expected_content_revision: delete_fixture.profile.content_revision,
    };
    let barrier = Arc::new(Barrier::new(3));
    let (start_result, delete_result) = std::thread::scope(|scope| {
        let start_store = delete_fixture.store.clone();
        let start_authorization = delete_fixture.authorization.clone();
        let start_barrier = Arc::clone(&barrier);
        let start = scope.spawn(move || {
            start_barrier.wait();
            start_store.start_download_operation(&start_authorization, &start_request)
        });
        let delete_store = delete_fixture.store.clone();
        let delete_authorization = delete_fixture.authorization.clone();
        let delete_barrier = Arc::clone(&barrier);
        let delete = scope.spawn(move || {
            delete_barrier.wait();
            delete_store.delete_profile_mod(&delete_authorization, &delete_request)
        });
        barrier.wait();
        (start.join().unwrap(), delete.join().unwrap())
    });
    assert_ne!(start_result.is_ok(), delete_result.is_ok());
    let membership_exists = delete_fixture
        .store
        .snapshot()
        .unwrap()
        .profile_mods
        .iter()
        .any(|record| record.profile_mod_id == delete_fixture.profile_mod.profile_mod_id);
    if start_result.is_ok() {
        assert!(matches!(
            delete_result,
            Err(LibraryError::ResourceBusy { .. })
        ));
        assert!(membership_exists);
    } else {
        assert!(matches!(
            start_result,
            Err(LibraryError::RevisionConflict { .. })
        ));
        assert!(delete_result.is_ok());
        assert!(!membership_exists);
    }

    let clients_fixture = gate_fixture(&sandbox.path().join("clients"));
    let first_request = clients_fixture.request("client-a", "generation-1", None);
    let second_request = clients_fixture.request("client-b", "generation-1", None);
    let barrier = Arc::new(Barrier::new(3));
    let (first, second) = std::thread::scope(|scope| {
        let first_store = clients_fixture.store.clone();
        let first_authorization = clients_fixture.authorization.clone();
        let first_barrier = Arc::clone(&barrier);
        let first = scope.spawn(move || {
            first_barrier.wait();
            first_store.start_download_operation(&first_authorization, &first_request)
        });
        let second_store = clients_fixture.store.clone();
        let second_authorization = clients_fixture.authorization.clone();
        let second_barrier = Arc::clone(&barrier);
        let second = scope.spawn(move || {
            second_barrier.wait();
            second_store.start_download_operation(&second_authorization, &second_request)
        });
        barrier.wait();
        (first.join().unwrap(), second.join().unwrap())
    });
    assert_ne!(first.is_ok(), second.is_ok());
    let winner = first
        .as_ref()
        .ok()
        .or_else(|| second.as_ref().ok())
        .unwrap();
    let loser = if first.is_err() { &first } else { &second };
    assert!(matches!(loser, Err(LibraryError::ResourceBusy { .. })));
    assert_eq!(
        clients_fixture
            .store
            .pending_outbox("kernel-job", 10)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        clients_fixture
            .store
            .download_operation(
                &clients_fixture.authorization,
                &winner.operation.operation_id
            )
            .unwrap()
            .state,
        crate::DownloadOperationState::Queued
    );
    let winning_key = if first.is_ok() {
        "client-a"
    } else {
        "client-b"
    };
    let replay = clients_fixture
        .store
        .start_download_operation(
            &clients_fixture.authorization,
            &clients_fixture.request(winning_key, "generation-1", None),
        )
        .unwrap();
    assert!(!replay.created);
    assert_eq!(replay.operation.operation_id, winner.operation.operation_id);
    assert!(matches!(
        clients_fixture.store.start_download_operation(
            &clients_fixture.authorization,
            &clients_fixture.request(
                winning_key,
                "generation-1",
                Some(format!("sha256:{}", "0".repeat(64))),
            ),
        ),
        Err(LibraryError::IdempotencyConflict)
    ));
    let denied = LibraryAuthorization::new(
        clients_fixture.profile.owner_scope.clone(),
        Vec::<String>::new(),
    );
    assert!(matches!(
        clients_fixture.store.set_profile_mod_enabled(
            &denied,
            &SetProfileModEnabled {
                idempotency_key: "denied-edit".to_owned(),
                profile_id: clients_fixture.profile.profile_id.clone(),
                profile_mod_id: clients_fixture.profile_mod.profile_mod_id.clone(),
                expected_content_revision: clients_fixture.profile.content_revision,
                enabled: !clients_fixture.profile_mod.enabled,
            },
        ),
        Err(LibraryError::PermissionDenied(_))
    ));
}

#[test]
fn cancel_and_apply_have_one_durable_winner_and_cancel_revokes_late_callbacks() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(&sandbox.path().join("race"));
    let artifacts = artifact_store(&sandbox.path().join("race"));
    let artifact = publish_fixture_artifact(sandbox.path(), &artifacts);
    let grant = artifacts.grant_blob(&artifact).unwrap();
    let started = fixture
        .store
        .start_download_operation(
            &fixture.authorization,
            &fixture.request("cancel-race", "generation-1", Some(artifact.digest.clone())),
        )
        .unwrap();
    let operation_id = started.operation.operation_id.clone();
    let fence_epoch = started.operation.fence.fence_epoch;
    let barrier = Arc::new(Barrier::new(3));
    let (apply_result, cancel_result) = std::thread::scope(|scope| {
        let apply_store = fixture.store.clone();
        let apply_authorization = fixture.authorization.clone();
        let apply_operation_id = operation_id.clone();
        let apply_barrier = Arc::clone(&barrier);
        let apply = scope.spawn(move || {
            apply_barrier.wait();
            apply_store.apply_download_operation(
                &apply_authorization,
                &apply_operation_id,
                fence_epoch,
                "generation-1",
                &[AppliedArtifact {
                    item_id: "primary",
                    grant: &grant,
                }],
            )
        });
        let cancel_store = fixture.store.clone();
        let cancel_authorization = fixture.authorization.clone();
        let cancel_operation_id = operation_id.clone();
        let cancel_barrier = Arc::clone(&barrier);
        let cancel = scope.spawn(move || {
            cancel_barrier.wait();
            cancel_store.cancel_download_operation(&cancel_authorization, &cancel_operation_id)
        });
        barrier.wait();
        (apply.join().unwrap(), cancel.join().unwrap())
    });
    assert_ne!(
        apply_result.is_ok(),
        matches!(cancel_result, Ok(CancelOperationResult::Cancelled))
    );
    let operation = fixture
        .store
        .download_operation(&fixture.authorization, &operation_id)
        .unwrap();
    match operation.state {
        crate::DownloadOperationState::Succeeded => {
            assert!(apply_result.is_ok());
            assert!(matches!(
                cancel_result,
                Ok(CancelOperationResult::AlreadyCompleted(_))
            ));
            assert!(fixture
                .store
                .profile_content_binding(&fixture.profile_mod.profile_mod_id)
                .unwrap()
                .is_some());
        }
        crate::DownloadOperationState::Cancelled => {
            assert!(apply_result.is_err());
            assert!(matches!(
                cancel_result,
                Ok(CancelOperationResult::Cancelled)
            ));
            assert!(fixture
                .store
                .profile_content_binding(&fixture.profile_mod.profile_mod_id)
                .unwrap()
                .is_none());
        }
        state => panic!("unexpected terminal state {state:?}"),
    }

    let late_fixture = gate_fixture(&sandbox.path().join("late"));
    let late_artifacts = artifact_store(&sandbox.path().join("late"));
    let late_artifact = publish_fixture_artifact(&sandbox.path().join("late"), &late_artifacts);
    let late_grant = late_artifacts.grant_blob(&late_artifact).unwrap();
    let late_started = late_fixture
        .store
        .start_download_operation(
            &late_fixture.authorization,
            &late_fixture.request(
                "late-callback",
                "generation-1",
                Some(late_artifact.digest.clone()),
            ),
        )
        .unwrap();
    late_fixture
        .store
        .cancel_download_operation(
            &late_fixture.authorization,
            &late_started.operation.operation_id,
        )
        .unwrap();
    assert!(late_fixture
        .store
        .apply_download_operation(
            &late_fixture.authorization,
            &late_started.operation.operation_id,
            late_started.operation.fence.fence_epoch,
            "generation-1",
            &[AppliedArtifact {
                item_id: "primary",
                grant: &late_grant,
            }],
        )
        .is_err());
    assert!(late_fixture
        .store
        .profile_content_binding(&late_fixture.profile_mod.profile_mod_id)
        .unwrap()
        .is_none());
}

#[test]
fn owner_restart_requires_explicit_resume_and_rejects_the_old_fence() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(sandbox.path());
    let artifacts = artifact_store(sandbox.path());
    let artifact = publish_fixture_artifact(sandbox.path(), &artifacts);
    let grant = artifacts.grant_blob(&artifact).unwrap();
    let started = fixture
        .store
        .start_download_operation(
            &fixture.authorization,
            &fixture.request("restart", "generation-1", Some(artifact.digest.clone())),
        )
        .unwrap();
    assert_eq!(
        fixture
            .store
            .recover_download_operations("generation-2")
            .unwrap(),
        1
    );
    let capability = fixture
        .store
        .profile_content_capability(&fixture.authorization, &fixture.profile.profile_id)
        .unwrap();
    assert!(!capability.writable);
    assert!(capability.recovery_required);
    assert!(matches!(
        fixture.store.set_profile_mod_enabled(
            &fixture.authorization,
            &SetProfileModEnabled {
                idempotency_key: "blocked-edit".to_owned(),
                profile_id: fixture.profile.profile_id.clone(),
                profile_mod_id: fixture.profile_mod.profile_mod_id.clone(),
                expected_content_revision: fixture.profile.content_revision,
                enabled: !fixture.profile_mod.enabled,
            },
        ),
        Err(LibraryError::ResourceBusy { .. })
    ));
    let resumed = fixture
        .store
        .resume_download_operation(
            &fixture.authorization,
            &started.operation.operation_id,
            fixture.profile.content_revision,
            "generation-2",
        )
        .unwrap();
    assert!(resumed.fence.fence_epoch > started.operation.fence.fence_epoch);
    assert!(matches!(
        fixture.store.apply_download_operation(
            &fixture.authorization,
            &resumed.operation_id,
            started.operation.fence.fence_epoch,
            "generation-1",
            &[AppliedArtifact {
                item_id: "primary",
                grant: &grant,
            }],
        ),
        Err(LibraryError::StaleFence { .. })
    ));
    let applied = fixture
        .store
        .apply_download_operation(
            &fixture.authorization,
            &resumed.operation_id,
            resumed.fence.fence_epoch,
            "generation-2",
            &[AppliedArtifact {
                item_id: "primary",
                grant: &grant,
            }],
        )
        .unwrap();
    assert!(applied.applied);
    assert_eq!(
        fixture
            .store
            .profile_content_binding(&fixture.profile_mod.profile_mod_id)
            .unwrap()
            .unwrap()
            .0,
        fixture.version.version_id
    );
    let complete_snapshot = fixture.store.snapshot().unwrap();
    assert_eq!(complete_snapshot.download_operations.len(), 1);
    assert_eq!(complete_snapshot.content_refs.len(), 1);
    assert_eq!(complete_snapshot.profile_content_bindings.len(), 1);
    let restored = open_store(&sandbox.path().join("restored"));
    restored.import_empty_snapshot(&complete_snapshot).unwrap();
    assert_eq!(restored.snapshot().unwrap(), complete_snapshot);
}

fn full_authorization(owner_scope: &str) -> LibraryAuthorization {
    LibraryAuthorization::new(
        owner_scope.to_owned(),
        [
            READ_PERMISSION.to_owned(),
            PROFILE_WRITE_PERMISSION.to_owned(),
            CONTENT_WRITE_PERMISSION.to_owned(),
            METADATA_WRITE_PERMISSION.to_owned(),
        ],
    )
}

#[test]
fn library_queries_are_side_effect_free_bound_and_idempotent() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(sandbox.path());
    let authorization = full_authorization(&fixture.profile.owner_scope);
    let before_reads = fixture.store.snapshot().unwrap();

    let first_games = fixture
        .store
        .list_games(
            &authorization,
            &GamesListParams {
                game_id: None,
                cursor: None,
                page_size: 1,
            },
        )
        .unwrap();
    assert_eq!(first_games.items.len(), 1);
    let second_games = fixture
        .store
        .list_games(
            &authorization,
            &GamesListParams {
                game_id: None,
                cursor: first_games.next_cursor.clone(),
                page_size: 1,
            },
        )
        .unwrap();
    assert_eq!(second_games.items.len(), 1);
    assert_ne!(first_games.items[0].game_id, second_games.items[0].game_id);
    assert!(fixture
        .store
        .list_games(
            &authorization,
            &GamesListParams {
                game_id: Some(first_games.items[0].game_id.clone()),
                cursor: first_games.next_cursor,
                page_size: 1,
            },
        )
        .is_err());
    fixture
        .store
        .list_profiles(
            &authorization,
            &ProfilesListParams {
                game_id: fixture.profile.game_id.clone(),
                cursor: None,
                page_size: 100,
            },
        )
        .unwrap();
    assert_eq!(fixture.store.snapshot().unwrap(), before_reads);

    let alpha_request = ProfilesCreateParams {
        game_id: fixture.profile.game_id.clone(),
        name: "Alpha".to_owned(),
        display_name: None,
        description: Some("first".to_owned()),
        active: Some(false),
    };
    let alpha = fixture
        .store
        .create_profile(&authorization, "create-alpha", &alpha_request)
        .unwrap();
    let alpha_replay = fixture
        .store
        .create_profile(&authorization, "create-alpha", &alpha_request)
        .unwrap();
    assert_eq!(alpha_replay, alpha);
    let mut conflicting_create = alpha_request.clone();
    conflicting_create.name = "Different".to_owned();
    assert!(matches!(
        fixture
            .store
            .create_profile(&authorization, "create-alpha", &conflicting_create,),
        Err(LibraryError::IdempotencyConflict)
    ));
    fixture
        .store
        .create_profile(
            &authorization,
            "create-beta",
            &ProfilesCreateParams {
                game_id: fixture.profile.game_id.clone(),
                name: "Beta".to_owned(),
                display_name: None,
                description: None,
                active: Some(false),
            },
        )
        .unwrap();
    let first_profiles = fixture
        .store
        .list_profiles(
            &authorization,
            &ProfilesListParams {
                game_id: fixture.profile.game_id.clone(),
                cursor: None,
                page_size: 1,
            },
        )
        .unwrap();
    let stale_cursor = first_profiles.next_cursor.unwrap();
    fixture
        .store
        .update_profile(
            &authorization,
            "update-alpha",
            &ProfilesUpdateParams {
                profile_id: alpha.profile_id.clone(),
                expected_revision: alpha.revision,
                name: Some("Alpha renamed".to_owned()),
                display_name: None,
                description: None,
            },
        )
        .unwrap();
    assert!(fixture
        .store
        .list_profiles(
            &authorization,
            &ProfilesListParams {
                game_id: fixture.profile.game_id.clone(),
                cursor: Some(stale_cursor),
                page_size: 1,
            },
        )
        .is_err());
    let profiles = fixture
        .store
        .list_profiles(
            &authorization,
            &ProfilesListParams {
                game_id: fixture.profile.game_id.clone(),
                cursor: None,
                page_size: 100,
            },
        )
        .unwrap();
    assert_eq!(
        profiles
            .items
            .iter()
            .filter(|profile| profile.active)
            .count(),
        1
    );
    assert!(
        profiles
            .items
            .iter()
            .find(|profile| profile.profile_id == fixture.profile.profile_id)
            .unwrap()
            .active
    );
}

#[test]
fn profile_group_and_mod_commands_preserve_explicit_targets_and_shared_metadata() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(sandbox.path());
    let authorization = full_authorization(&fixture.profile.owner_scope);
    let initial_groups = fixture
        .store
        .list_groups(
            &authorization,
            &GroupsListParams {
                profile_id: fixture.profile.profile_id.clone(),
            },
        )
        .unwrap();
    let original_group = initial_groups.items[0].clone();
    let created_group = fixture
        .store
        .create_group(
            &authorization,
            "group-create",
            &GroupsCreateParams {
                profile_id: fixture.profile.profile_id.clone(),
                expected_content_revision: initial_groups.content_revision,
                parent_group_id: None,
                name: "Pinned".to_owned(),
                group_type: "custom".to_owned(),
                position: 0,
                expanded: Some(true),
            },
        )
        .unwrap();
    let after_create = fixture
        .store
        .list_groups(
            &authorization,
            &GroupsListParams {
                profile_id: fixture.profile.profile_id.clone(),
            },
        )
        .unwrap();
    assert_eq!(
        after_create
            .items
            .iter()
            .filter(|group| group.parent_group_id.is_none())
            .map(|group| group.sort_order)
            .collect::<Vec<_>>(),
        vec![0, 1]
    );
    let folded = fixture
        .store
        .update_group(
            &authorization,
            "group-fold",
            &GroupsUpdateParams {
                profile_id: fixture.profile.profile_id.clone(),
                group_id: created_group.group_id.clone(),
                expected_content_revision: after_create.content_revision,
                name: None,
                expanded: Some(false),
            },
        )
        .unwrap();
    assert!(!folded.expanded);
    let after_fold = fixture
        .store
        .list_groups(
            &authorization,
            &GroupsListParams {
                profile_id: fixture.profile.profile_id.clone(),
            },
        )
        .unwrap();
    assert_eq!(after_fold.content_revision, after_create.content_revision);
    assert!(!after_fold.items.iter().find(|group| group.group_id == folded.group_id).unwrap().expanded);
    fixture
        .store
        .update_group(
            &authorization,
            "group-update",
            &GroupsUpdateParams {
                profile_id: fixture.profile.profile_id.clone(),
                group_id: created_group.group_id.clone(),
                expected_content_revision: after_create.content_revision,
                name: Some("Pinned versions".to_owned()),
                expanded: Some(true),
            },
        )
        .unwrap();
    let after_update = fixture
        .store
        .list_groups(
            &authorization,
            &GroupsListParams {
                profile_id: fixture.profile.profile_id.clone(),
            },
        )
        .unwrap();
    assert_eq!(after_update.content_revision, after_create.content_revision + 1);
    fixture
        .store
        .move_group(
            &authorization,
            "group-move",
            &GroupsMoveParams {
                profile_id: fixture.profile.profile_id.clone(),
                group_id: created_group.group_id.clone(),
                expected_content_revision: after_update.content_revision,
                parent_group_id: Some(original_group.group_id.clone()),
                position: 0,
            },
        )
        .unwrap();
    let after_group_move = fixture
        .store
        .list_groups(
            &authorization,
            &GroupsListParams {
                profile_id: fixture.profile.profile_id.clone(),
            },
        )
        .unwrap();
    assert_eq!(
        after_group_move
            .items
            .iter()
            .find(|group| group.group_id == created_group.group_id)
            .unwrap()
            .parent_group_id
            .as_deref(),
        Some(original_group.group_id.as_str())
    );

    let cloned = fixture
        .store
        .clone_profile(
            &authorization,
            "clone-profile",
            &ProfilesCloneParams {
                source_profile_id: fixture.profile.profile_id.clone(),
                expected_content_revision: after_group_move.content_revision,
                name: "Clone".to_owned(),
                display_name: None,
                description: None,
                active: Some(false),
            },
        )
        .unwrap();
    let cloned_groups = fixture
        .store
        .list_groups(
            &authorization,
            &GroupsListParams {
                profile_id: cloned.profile_id.clone(),
            },
        )
        .unwrap();
    assert_eq!(cloned_groups.items.len(), after_group_move.items.len());

    let other_profile = fixture
        .store
        .list_profiles(
            &authorization,
            &ProfilesListParams {
                game_id: "game:rogue-core".to_owned(),
                cursor: None,
                page_size: 10,
            },
        )
        .unwrap()
        .items
        .remove(0);
    fixture
        .store
        .activate_profile(
            &authorization,
            "activate-other-game",
            &ProfilesActivateParams {
                game_id: other_profile.game_id.clone(),
                profile_id: other_profile.profile_id,
                expected_revision: other_profile.revision,
            },
        )
        .unwrap();

    let original_mods = fixture
        .store
        .list_mods(
            &authorization,
            &ModsListParams {
                profile_id: fixture.profile.profile_id.clone(),
                cursor: None,
                page_size: 100,
                query: None,
                source_id: None,
                enabled: None,
                group_id: None,
            },
        )
        .unwrap();
    let profile_mod_ids = original_mods
        .items
        .iter()
        .map(|item| item.profile_mod_id.clone())
        .collect::<Vec<_>>();
    let disabled = fixture
        .store
        .set_mods_enabled_batch(
            &authorization,
            "disable-original-profile",
            &ModsSetEnabledBatchParams {
                profile_id: fixture.profile.profile_id.clone(),
                profile_mod_ids,
                expected_content_revision: after_group_move.content_revision,
                enabled: false,
            },
        )
        .unwrap();
    assert!(fixture
        .store
        .list_mods(
            &authorization,
            &ModsListParams {
                profile_id: fixture.profile.profile_id.clone(),
                cursor: None,
                page_size: 100,
                query: None,
                source_id: None,
                enabled: Some(true),
                group_id: None,
            },
        )
        .unwrap()
        .items
        .is_empty());

    let selected = &original_mods.items[0];
    let renamed = fixture
        .store
        .rename_mod(
            &authorization,
            "rename-shared-mod",
            &ModsRenameParams {
                mod_id: selected.mod_id.clone(),
                display_name: "Shared display name".to_owned(),
                expected_entity_revision: selected.entity_revision,
                scope: "shared".to_owned(),
            },
        )
        .unwrap();
    assert!(renamed.changed);
    let cloned_mods = fixture
        .store
        .list_mods(
            &authorization,
            &ModsListParams {
                profile_id: cloned.profile_id.clone(),
                cursor: None,
                page_size: 100,
                query: Some("Shared display".to_owned()),
                source_id: None,
                enabled: None,
                group_id: None,
            },
        )
        .unwrap();
    assert_eq!(cloned_mods.items.len(), 1);

    let moved = fixture
        .store
        .move_mod(
            &authorization,
            "move-mod",
            &ModsMoveParams {
                profile_id: fixture.profile.profile_id.clone(),
                profile_mod_id: selected.profile_mod_id.clone(),
                group_id: Some(created_group.group_id.clone()),
                position: 0,
                expected_content_revision: disabled.content_revision,
            },
        )
        .unwrap();
    let chosen_version = fixture
        .store
        .snapshot()
        .unwrap()
        .versions
        .into_iter()
        .find(|version| version.mod_id == selected.mod_id)
        .unwrap();
    let version_download = fixture
        .store
        .start_version_download(
            &authorization,
            "set-version-download",
            "generation-version",
            &format!("sha256:{}", "a".repeat(64)),
            &ModsSetVersionParams {
                profile_id: fixture.profile.profile_id.clone(),
                profile_mod_id: selected.profile_mod_id.clone(),
                incarnation_id: selected.incarnation_id.clone(),
                expected_content_revision: moved.content_revision,
                selection: VersionSelection {
                    kind: VersionSelectionKind::Pinned,
                    version_id: Some(chosen_version.version_id),
                },
                mode: DownloadMode::PrepareAndApply,
            },
        )
        .unwrap();
    assert!(version_download.created);
    assert_eq!(
        fixture
            .store
            .pending_outbox("kernel-job", 10)
            .unwrap()
            .len(),
        1
    );
    fixture
        .store
        .cancel_download_operation(&authorization, &version_download.operation.operation_id)
        .unwrap();
    {
        let connection = fixture.store.connection().unwrap();
        connection
            .execute(
                "UPDATE library_mods SET local_missing = 1 WHERE mod_id = ?1",
                [&selected.mod_id],
            )
            .unwrap();
    }
    assert!(matches!(
        fixture.store.cleanup_missing_mods(
            &authorization,
            "cleanup-wrong-game",
            &ModsCleanupMissingParams {
                game_id: "game:other".to_owned(),
                profile_id: fixture.profile.profile_id.clone(),
                expected_content_revision: moved.content_revision,
            },
        ),
        Err(LibraryError::InvalidRecord(_))
    ));
    let skipped_remote = fixture
        .store
        .cleanup_missing_mods(
            &authorization,
            "cleanup-missing-skips-remote",
            &ModsCleanupMissingParams {
                game_id: fixture.profile.game_id.clone(),
                profile_id: fixture.profile.profile_id.clone(),
                expected_content_revision: moved.content_revision,
            },
        )
        .unwrap();
    assert!(!skipped_remote.changed);
    {
        let connection = fixture.store.connection().unwrap();
        connection
            .execute(
                "UPDATE library_mods SET source_id = 'local', local_missing = 1 WHERE mod_id = ?1",
                [&selected.mod_id],
            )
            .unwrap();
    }
    let cleaned = fixture
        .store
        .cleanup_missing_mods(
            &authorization,
            "cleanup-missing",
            &ModsCleanupMissingParams {
                game_id: fixture.profile.game_id.clone(),
                profile_id: fixture.profile.profile_id.clone(),
                expected_content_revision: moved.content_revision,
            },
        )
        .unwrap();
    assert!(cleaned.changed);
    let after_cleanup = fixture.store.snapshot().unwrap();
    assert!(after_cleanup
        .mods
        .iter()
        .any(|record| record.mod_id == selected.mod_id));
    assert!(after_cleanup
        .profile_mods
        .iter()
        .any(|record| record.profile_id == cloned.profile_id && record.mod_id == selected.mod_id));
    let cloned_association = cloned_mods.items.first().unwrap();
    fixture
        .store
        .remove_mod(
            &authorization,
            "remove-cloned-association",
            &ModsRemoveParams {
                profile_id: cloned.profile_id.clone(),
                profile_mod_id: cloned_association.profile_mod_id.clone(),
                expected_content_revision: cloned_mods.content_revision,
            },
        )
        .unwrap();
    assert!(fixture
        .store
        .snapshot()
        .unwrap()
        .mods
        .iter()
        .any(|record| record.mod_id == selected.mod_id));

    let transient = fixture
        .store
        .create_profile(
            &authorization,
            "create-active-transient",
            &ProfilesCreateParams {
                game_id: fixture.profile.game_id.clone(),
                name: "Transient".to_owned(),
                display_name: None,
                description: None,
                active: Some(true),
            },
        )
        .unwrap();
    fixture
        .store
        .delete_profile_command(
            &authorization,
            "delete-active-transient",
            &ProfilesDeleteParams {
                profile_id: transient.profile_id,
                expected_revision: transient.revision,
            },
        )
        .unwrap();
    assert!(fixture
        .store
        .list_profiles(
            &authorization,
            &ProfilesListParams {
                game_id: fixture.profile.game_id.clone(),
                cursor: None,
                page_size: 100,
            },
        )
        .unwrap()
        .items
        .iter()
        .all(|profile| !profile.active));
}

#[test]
fn every_profile_content_command_obeys_the_backend_gate_while_metadata_remains_editable() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(sandbox.path());
    let authorization = full_authorization(&fixture.profile.owner_scope);
    let started = fixture
        .store
        .start_download_operation(
            &authorization,
            &fixture.request("gate-all-content", "generation-1", None),
        )
        .unwrap();
    let profile_mods = fixture
        .store
        .snapshot()
        .unwrap()
        .profile_mods
        .into_iter()
        .filter(|record| record.profile_id == fixture.profile.profile_id)
        .collect::<Vec<_>>();
    let first = &profile_mods[0];
    let version = fixture
        .store
        .snapshot()
        .unwrap()
        .versions
        .into_iter()
        .find(|record| record.mod_id == first.mod_id)
        .unwrap();
    let blocked = [
        fixture
            .store
            .create_group(
                &authorization,
                "blocked-group",
                &GroupsCreateParams {
                    profile_id: fixture.profile.profile_id.clone(),
                    expected_content_revision: fixture.profile.content_revision,
                    parent_group_id: None,
                    name: "Blocked".to_owned(),
                    group_type: "custom".to_owned(),
                    position: 0,
                    expanded: None,
                },
            )
            .map(|_| ()),
        fixture
            .store
            .set_mods_enabled_batch(
                &authorization,
                "blocked-enable",
                &ModsSetEnabledBatchParams {
                    profile_id: fixture.profile.profile_id.clone(),
                    profile_mod_ids: vec![first.profile_mod_id.clone()],
                    expected_content_revision: fixture.profile.content_revision,
                    enabled: !first.enabled,
                },
            )
            .map(|_| ()),
        fixture
            .store
            .set_mod_room_sync(
                &authorization,
                "blocked-room-sync",
                &ModsSetRoomSyncParams {
                    profile_id: fixture.profile.profile_id.clone(),
                    profile_mod_id: first.profile_mod_id.clone(),
                    expected_content_revision: fixture.profile.content_revision,
                    sync_to_room: true,
                },
            )
            .map(|_| ()),
        fixture
            .store
            .move_mod(
                &authorization,
                "blocked-move",
                &ModsMoveParams {
                    profile_id: fixture.profile.profile_id.clone(),
                    profile_mod_id: first.profile_mod_id.clone(),
                    group_id: first.group_id.clone(),
                    position: 0,
                    expected_content_revision: fixture.profile.content_revision,
                },
            )
            .map(|_| ()),
        fixture
            .store
            .remove_mod(
                &authorization,
                "blocked-remove",
                &ModsRemoveParams {
                    profile_id: fixture.profile.profile_id.clone(),
                    profile_mod_id: first.profile_mod_id.clone(),
                    expected_content_revision: fixture.profile.content_revision,
                },
            )
            .map(|_| ()),
        fixture
            .store
            .start_version_download(
                &authorization,
                "blocked-version",
                "generation-blocked",
                &format!("sha256:{}", "a".repeat(64)),
                &ModsSetVersionParams {
                    profile_id: fixture.profile.profile_id.clone(),
                    profile_mod_id: first.profile_mod_id.clone(),
                    incarnation_id: first.incarnation_id.clone(),
                    expected_content_revision: fixture.profile.content_revision,
                    selection: VersionSelection {
                        kind: VersionSelectionKind::Pinned,
                        version_id: Some(version.version_id),
                    },
                    mode: DownloadMode::PrepareAndApply,
                },
            )
            .map(|_| ()),
        fixture
            .store
            .delete_profile_command(
                &authorization,
                "blocked-profile-delete",
                &ProfilesDeleteParams {
                    profile_id: fixture.profile.profile_id.clone(),
                    expected_revision: fixture.profile.revision,
                },
            )
            .map(|_| ()),
    ];
    assert!(blocked.iter().all(|result| {
        matches!(
            result,
            Err(LibraryError::ResourceBusy {
                owner_operation_id
            }) if owner_operation_id == &started.operation.operation_id
        )
    }));

    let updated = fixture
        .store
        .update_profile(
            &authorization,
            "allowed-profile-name",
            &ProfilesUpdateParams {
                profile_id: fixture.profile.profile_id.clone(),
                expected_revision: fixture.profile.revision,
                name: Some("Renamed while downloading".to_owned()),
                display_name: None,
                description: None,
            },
        )
        .unwrap();
    assert_eq!(updated.name, "Renamed while downloading");
    let library_mod = fixture
        .store
        .snapshot()
        .unwrap()
        .mods
        .into_iter()
        .find(|record| record.mod_id == first.mod_id)
        .unwrap();
    assert!(
        fixture
            .store
            .rename_mod(
                &authorization,
                "allowed-mod-name",
                &ModsRenameParams {
                    mod_id: library_mod.mod_id,
                    display_name: "Renamed metadata".to_owned(),
                    expected_entity_revision: library_mod.revision,
                    scope: "shared".to_owned(),
                },
            )
            .unwrap()
            .changed
    );
}

#[test]
fn deleting_profile_allows_recreating_same_name_with_or_without_operation_history() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(sandbox.path());
    let authorization = full_authorization(&fixture.profile.owner_scope);

    // 1. Unreferenced profile: hard-deleted from SQLite and name immediately reusable.
    let unreferenced = fixture
        .store
        .create_profile(
            &authorization,
            "create-profile-a",
            &ProfilesCreateParams {
                game_id: fixture.profile.game_id.clone(),
                name: "配置A".to_owned(),
                display_name: None,
                description: None,
                active: Some(false),
            },
        )
        .unwrap();
    fixture
        .store
        .delete_profile_command(
            &authorization,
            "delete-profile-a",
            &ProfilesDeleteParams {
                profile_id: unreferenced.profile_id.clone(),
                expected_revision: unreferenced.revision,
            },
        )
        .unwrap();
    assert!(!fixture
        .store
        .snapshot()
        .unwrap()
        .profiles
        .iter()
        .any(|p| p.profile_id == unreferenced.profile_id));
    let recreated = fixture
        .store
        .create_profile(
            &authorization,
            "recreate-profile-a",
            &ProfilesCreateParams {
                game_id: fixture.profile.game_id.clone(),
                name: "配置A".to_owned(),
                display_name: None,
                description: None,
                active: Some(false),
            },
        )
        .unwrap();
    assert_ne!(recreated.profile_id, unreferenced.profile_id);
    assert_eq!(recreated.name, "配置A");

    // 2. Referenced profile (has a completed download operation): soft-deleted tombstone
    // preserves FK integrity while allowing a new active profile with the exact same name.
    let started = fixture
        .store
        .start_download_operation(
            &authorization,
            &fixture.request("ref-op-before-delete", "generation-1", None),
        )
        .unwrap();
    fixture
        .store
        .cancel_download_operation(&authorization, &started.operation.operation_id)
        .unwrap();
    let original_name = fixture.profile.name.clone();
    fixture
        .store
        .delete_profile_command(
            &authorization,
            "delete-referenced-profile",
            &ProfilesDeleteParams {
                profile_id: fixture.profile.profile_id.clone(),
                expected_revision: fixture.profile.revision,
            },
        )
        .unwrap();
    let snapshot = fixture.store.snapshot().unwrap();
    assert!(snapshot
        .profiles
        .iter()
        .any(|p| p.profile_id == fixture.profile.profile_id && p.deleted_at_ms.is_some()));
    let recreated_referenced = fixture
        .store
        .create_profile(
            &authorization,
            "recreate-referenced-name",
            &ProfilesCreateParams {
                game_id: fixture.profile.game_id.clone(),
                name: original_name.clone(),
                display_name: None,
                description: None,
                active: Some(true),
            },
        )
        .unwrap();
    assert_eq!(recreated_referenced.name, original_name);

    // Active duplicate name must still be rejected.
    assert!(matches!(
        fixture.store.create_profile(
            &authorization,
            "duplicate-live-name",
            &ProfilesCreateParams {
                game_id: fixture.profile.game_id.clone(),
                name: original_name,
                display_name: None,
                description: None,
                active: Some(false),
            },
        ),
        Err(LibraryError::InvalidRecord(_))
    ));
}

#[test]
fn cloning_profile_preserves_verified_content_bindings_and_used_versions() {
    let sandbox = tempdir().unwrap();
    let fixture = gate_fixture(sandbox.path());
    let authorization = full_authorization(&fixture.profile.owner_scope);
    let artifacts_store = artifact_store(sandbox.path());
    let artifact = publish_fixture_artifact(sandbox.path(), &artifacts_store);
    let grant = artifacts_store.grant_blob(&artifact).unwrap();
    let digest = artifact.digest.clone();

    let started = fixture
        .store
        .start_download_operation(
            &authorization,
            &fixture.request("bind-source-profile", "generation-1", Some(digest.clone())),
        )
        .unwrap();
    fixture
        .store
        .mark_download_running(
            &started.operation.operation_id,
            started.operation.fence.fence_epoch,
            "generation-1",
        )
        .unwrap();
    fixture
        .store
        .record_download_artifact(
            &authorization,
            &started.operation.operation_id,
            started.operation.fence.fence_epoch,
            "generation-1",
            "primary",
            &grant,
        )
        .unwrap();
    let applied = fixture
        .store
        .apply_download_operation(
            &authorization,
            &started.operation.operation_id,
            started.operation.fence.fence_epoch,
            "generation-1",
            &[AppliedArtifact {
                item_id: "primary",
                grant: &grant,
            }],
        )
        .unwrap();

    let cloned = fixture
        .store
        .clone_profile(
            &authorization,
            "clone-bound-profile",
            &ProfilesCloneParams {
                source_profile_id: fixture.profile.profile_id.clone(),
                expected_content_revision: applied.content_revision,
                name: "A 副本".to_owned(),
                display_name: None,
                description: None,
                active: Some(true),
            },
        )
        .unwrap();

    let snapshot = fixture.store.snapshot().unwrap();
    let cloned_pm = snapshot
        .profile_mods
        .iter()
        .find(|item| item.profile_id == cloned.profile_id && item.mod_id == fixture.profile_mod.mod_id)
        .unwrap();
    assert_eq!(cloned_pm.used_version.as_deref(), Some(fixture.version.version_id.as_str()));
    let cloned_binding = snapshot
        .profile_content_bindings
        .iter()
        .find(|binding| binding.profile_mod_id == cloned_pm.profile_mod_id)
        .expect("cloned profile mod must preserve verified content binding");
    assert_eq!(cloned_binding.version_id, fixture.version.version_id);
    assert_eq!(cloned_binding.artifact_digest, digest);

    let artifacts = fixture
        .store
        .list_profile_mod_artifacts(&authorization, &cloned.profile_id, None, true)
        .unwrap();
    assert!(artifacts
        .iter()
        .any(|item| item.profile_mod_id == cloned_pm.profile_mod_id
            && item.artifact_digest.as_deref() == Some(digest.as_str())));

    // Deleting the source profile must keep the cloned profile's binding and FK valid.
    let source_after_clone = fixture
        .store
        .list_profiles(
            &authorization,
            &ProfilesListParams {
                game_id: fixture.profile.game_id.clone(),
                cursor: None,
                page_size: 100,
            },
        )
        .unwrap()
        .items
        .into_iter()
        .find(|p| p.profile_id == fixture.profile.profile_id)
        .unwrap();
    fixture
        .store
        .delete_profile_command(
            &authorization,
            "delete-source-after-clone",
            &ProfilesDeleteParams {
                profile_id: source_after_clone.profile_id,
                expected_revision: source_after_clone.revision,
            },
        )
        .unwrap();
    let after_delete = fixture.store.snapshot().unwrap();
    assert!(after_delete
        .profile_content_bindings
        .iter()
        .any(|binding| binding.profile_mod_id == cloned_pm.profile_mod_id && binding.artifact_digest == digest));
}

#[test]
fn migration_7_frees_soft_deleted_profile_names_and_backfills_cloned_bindings() {
    let sandbox = tempdir().unwrap();
    let layout = RuntimePaths::new(sandbox.path().join("data"))
        .unwrap()
        .initialize(RuntimeEnvironment::Test)
        .unwrap();
    let directory = layout.config_dir.clone();
    fs::create_dir_all(&directory).unwrap();
    let database = Connection::open(directory.join("library.sqlite")).unwrap();
    database
        .execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE library_schema(version INTEGER PRIMARY KEY,applied_at_ms INTEGER NOT NULL);",
        )
        .unwrap();
    for (index, migration) in [
        crate::schema::MIGRATION_1,
        crate::schema::MIGRATION_2,
        crate::schema::MIGRATION_3,
        crate::schema::MIGRATION_4,
        crate::schema::MIGRATION_5,
        crate::schema::MIGRATION_6,
    ]
    .iter()
    .enumerate()
    {
        database.execute_batch(migration).unwrap();
        database
            .execute("INSERT INTO library_schema VALUES(?1, 0)", [index + 1])
            .unwrap();
    }
    let digest = format!("sha256:{}", "c".repeat(64));
    database
        .execute_batch(&format!(
            "INSERT INTO library_games VALUES('game:drg','drg','DRG','',1,0,0);
             INSERT INTO library_profiles(
               profile_id,game_id,owner_scope,name,display_name,active,description,
               revision,content_revision,incarnation_id,last_used_at_ms,created_at_ms,updated_at_ms,lease_epoch,deleted_at_ms
             ) VALUES
               ('profile:deleted','game:drg','local-user','A','A',0,'',2,2,'inc:del',0,0,0,0,12345),
               ('profile:src','game:drg','local-user','Orig','Orig',0,'',1,1,'inc:src',0,0,0,1,NULL),
               ('profile:clone','game:drg','local-user','Orig 副本','Orig 副本',1,'',1,1,'inc:clone',0,0,0,0,NULL);
             INSERT INTO library_mods(
               mod_id,game_id,source_id,remote_game_key,remote_mod_id,name_id,display_name,original_name,url,tags_json,
               approval_status,last_update_at_ms,online_update_at_ms,online_available,local_missing,created_at_ms,updated_at_ms,revision,incarnation_id
             ) VALUES('mod:1','game:drg','local','drg','{digest}','mod-1','Mod 1','Mod 1','','[]','Verified',0,0,0,0,0,0,1,'inc:mod:1');
             INSERT INTO library_mod_versions(
               mod_id,version_id,remote_file_id,artifact_digest,legacy_location,source_url,file_size,legacy_download_status,availability,current,created_at_ms,updated_at_ms,display_version
             ) VALUES('mod:1','{digest}',NULL,'{digest}',NULL,NULL,123,NULL,'metadata-only',1,0,0,'1.0');
             INSERT INTO library_profile_mods(
               profile_mod_id,profile_id,mod_id,group_id,incarnation_id,sort_order,enabled,used_version,created_at_ms,updated_at_ms,version_selection_kind,selected_version_id
             ) VALUES
               ('pm:src','profile:src','mod:1',NULL,'inc:pm:src',0,1,'{digest}',0,0,'pinned','{digest}'),
               ('pm:clone','profile:clone','mod:1',NULL,'inc:pm:clone',0,1,NULL,0,0,'pinned','{digest}');
             INSERT INTO library_download_operations(
               operation_id,owner_scope,idempotency_scope,idempotency_key,inputs_hash,profile_id,mode,expected_content_revision,target_incarnation_id,owner_generation,fence_epoch,state,created_at_ms,updated_at_ms,completed_at_ms
             ) VALUES('op:1','local-user','mods.importLocal','k1','h1','profile:src','prepare-and-apply',1,'inc:src','gen:1',1,'succeeded',0,0,0);
             INSERT INTO library_content_refs VALUES('{digest}',123,1,'{digest}',0);
             INSERT INTO library_profile_content_bindings VALUES('pm:src','{digest}','{digest}','op:1',0);
             INSERT INTO library_outbox(event_id,operation_id,event_type,destination,payload_json,delivery_state,created_at_ms)
             VALUES('evt:clone',NULL,'profile.cloned','application-events','{{\"operationId\":\"op:clone\",\"sourceProfileId\":\"profile:src\",\"profile\":{{\"profileId\":\"profile:clone\"}}}}','delivered',0);"
        ))
        .unwrap();
    drop(database);

    let store = OwnerStore::open(&layout).unwrap();
    let authorization = full_authorization("local-user");

    // Creating profile 'A' succeeds despite existing soft-deleted 'profile:deleted' named 'A'.
    let created = store
        .create_profile(
            &authorization,
            "create-after-migration",
            &ProfilesCreateParams {
                game_id: "game:drg".to_owned(),
                name: "A".to_owned(),
                display_name: None,
                description: None,
                active: Some(false),
            },
        )
        .unwrap();
    assert_eq!(created.name, "A");

    // Previously cloned profile had its missing content binding and used_version repaired.
    let snapshot = store.snapshot().unwrap();
    let cloned_pm = snapshot
        .profile_mods
        .iter()
        .find(|item| item.profile_mod_id == "pm:clone")
        .unwrap();
    assert_eq!(cloned_pm.used_version.as_deref(), Some(digest.as_str()));
    assert!(snapshot.profile_mods.iter().all(|item| !item.sync_to_room));
    let cloned_binding = snapshot
        .profile_content_bindings
        .iter()
        .find(|binding| binding.profile_mod_id == "pm:clone")
        .expect("migration 7 must backfill cloned binding");
    assert_eq!(cloned_binding.artifact_digest, digest);
    assert_eq!(cloned_binding.operation_id, "op:1");
}

#[test]
fn legacy_import_normalizes_empty_mod_names_dash_used_version_and_installed_hash() {
    let sandbox = tempdir().unwrap();
    let source = copy_fixture(sandbox.path(), "legacy-edge.sqlite");
    let long_name = "模".repeat(240);
    {
        let conn = Connection::open(&source).unwrap();
        conn.execute(
            "INSERT INTO mods(mod_id, platform_id, game_id, name_id, display_name, original_name, url, source_type, tags, approval_status, depend_mod_id, created_at, updated_at)
             VALUES (10, 0, 1, '', '', '', 'https://mod.io/g/drg/m/sliders-for-encounters#3506167', 'Local', '[]', '', 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mods(mod_id, platform_id, game_id, name_id, display_name, original_name, url, source_type, tags, approval_status, depend_mod_id, created_at, updated_at)
             VALUES (11, 0, 1, '', '   ', '', '', 'Local', '[]', '', 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mods(mod_id, platform_id, game_id, name_id, display_name, original_name, url, source_type, tags, approval_status, depend_mod_id, created_at, updated_at)
             VALUES (12, 0, 1, 'long-mod', ?1, '', 'https://example.invalid/long-mod', 'Local', '[]', '', 0, 1, 1)",
            [&long_name],
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO mod_versions(mod_id, current_version, available_versions, created_at, updated_at)
             VALUES (10, '-', '[]', 1, 1), (11, '-', '[\"-\"]', 1, 1), (12, '-', '[]', 1, 1);
             INSERT INTO profile_mods(id, profile_id, mod_id, parent_folder_id, sort_order, is_enabled, used_version, created_at, updated_at)
             VALUES
               (10, 1, 10, NULL, 10, 0, '', 1, 1),
               (11, 1, 11, NULL, 11, 1, '-', 1, 1),
               (12, 1, 12, NULL, 12, 1, '-', 1, 1);
             INSERT INTO settings(name, value, created_at, updated_at)
             VALUES ('game_1_installedHash', 'hash-from-060', 1, 1);",
        )
        .unwrap();
    }

    let store = open_store(sandbox.path());
    let vault = RecordingVault::default();
    store.import_legacy(&source, &vault).unwrap();
    let snapshot = store.snapshot().unwrap();

    let mod_10 = snapshot.mods.iter().find(|m| m.mod_id == "mod:legacy:10").unwrap();
    let mod_11 = snapshot.mods.iter().find(|m| m.mod_id == "mod:legacy:11").unwrap();
    let mod_12 = snapshot.mods.iter().find(|m| m.mod_id == "mod:legacy:12").unwrap();
    assert_eq!(mod_10.display_name, "Sliders For Encounters");
    assert_eq!(mod_11.display_name, "mod-11");
    assert_eq!(mod_12.display_name.chars().count(), 200);

    let pm_11 = snapshot.profile_mods.iter().find(|pm| pm.profile_mod_id == "profile-mod:legacy:11").unwrap();
    assert_eq!(pm_11.used_version, None);
    assert_eq!(pm_11.selected_version_id, None);
    assert_eq!(pm_11.version_selection_kind, "auto");
    assert!(!snapshot.versions.iter().any(|v| v.version_id == "-"));

    let drg_hint = snapshot.legacy_install_hints.iter().find(|h| h.game_id == "game:drg").unwrap();
    assert_eq!(drg_hint.installed_hash, "hash-from-060");
    assert!(!snapshot.settings.iter().any(|s| s.name == "installedHash"));

    let authorization = full_authorization("local-user");
    let listed = store
        .list_mods(
            &authorization,
            &ModsListParams {
                profile_id: "profile:legacy:1".to_owned(),
                cursor: None,
                page_size: 100,
                query: None,
                enabled: None,
                group_id: None,
                source_id: None,
            },
        )
        .unwrap();
    assert!(listed.items.iter().all(|item| {
        let len = item.display_name.chars().count();
        (1..=200).contains(&len)
    }));

    // Existing databases that already stored an empty display_name must also satisfy mods.list contract.
    Connection::open(store.database_path())
        .unwrap()
        .execute(
            "UPDATE library_mods SET display_name = '' WHERE mod_id = 'mod:legacy:10'",
            [],
        )
        .unwrap();
    let listed_after_empty = store
        .list_mods(
            &authorization,
            &ModsListParams {
                profile_id: "profile:legacy:1".to_owned(),
                cursor: None,
                page_size: 100,
                query: None,
                enabled: None,
                group_id: None,
                source_id: None,
            },
        )
        .unwrap();
    let repaired = listed_after_empty
        .items
        .iter()
        .find(|item| item.mod_id == "mod:legacy:10")
        .unwrap();
    assert_eq!(repaired.display_name, "Sliders For Encounters");
}

#[test]
fn snapshot_legacy_database_converts_wal_to_delete_and_reads_from_readonly_directory() {
    let sandbox = tempdir().unwrap();
    let wal_dir = sandbox.path().join("wal-source");
    fs::create_dir_all(&wal_dir).unwrap();
    let source = copy_fixture(&wal_dir, "mintcat.sqlite");
    {
        let writer = Connection::open(&source).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 PRAGMA wal_autocheckpoint = 0;
                 BEGIN IMMEDIATE;
                 INSERT INTO settings(name, value) VALUES ('ro-wal-setting', 'preserved');
                 COMMIT;",
            )
            .unwrap();
        // Copy main + wal while uncommitted checkpoint keeps the WAL frame in -wal,
        // simulating a WAL database detached from -shm or placed in a read-only folder.
        let wal_file = wal_dir.join("mintcat.sqlite-wal");
        assert!(wal_file.exists());
        let ro_dir = sandbox.path().join("readonly-wal");
        fs::create_dir_all(&ro_dir).unwrap();
        let ro_source = ro_dir.join("mintcat.sqlite");
        let ro_wal = ro_dir.join("mintcat.sqlite-wal");
        fs::copy(&source, &ro_source).unwrap();
        fs::copy(&wal_file, &ro_wal).unwrap();
        drop(writer);

        // 1. Writable WAL source produces a DELETE-mode frozen file ([1, 1] header).
        let frozen = sandbox.path().join("frozen-writable.input");
        crate::LibraryStore::snapshot_legacy_source(&source, &frozen).unwrap();
        let frozen_header = fs::read(&frozen).unwrap();
        assert_eq!(&frozen_header[18..20], &[1, 1]);
        let (digest_val, _) = crate::LibraryStore::inspect_legacy_source(&frozen).unwrap();
        let store = open_legacy_replacement_store(&sandbox.path().join("writable-store"));
        store.import_legacy_checked(&frozen, &digest_val, None).unwrap();
        assert_eq!(
            store.get_global_setting("ro-wal-setting").unwrap().as_deref(),
            Some("preserved")
        );

        // 2. Read-only WAL file inside a read-only directory (no -shm present) still freezes and imports
        // without mutating the source directory and without losing committed -wal frames.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&ro_source, fs::Permissions::from_mode(0o444)).unwrap();
            fs::set_permissions(&ro_wal, fs::Permissions::from_mode(0o444)).unwrap();
            fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).unwrap();

            let ro_frozen = sandbox.path().join("frozen-readonly.input");
            let snap_res = crate::LibraryStore::snapshot_legacy_database(&ro_source, &ro_frozen);
            let direct_store = open_store(&sandbox.path().join("direct-ro-store"));
            let direct_res = direct_store.import_legacy(&ro_source, &RecordingVault::default());

            // Restore permissions before asserting so tempdir cleanup always succeeds.
            let _ = fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o755));
            let _ = fs::set_permissions(&ro_source, fs::Permissions::from_mode(0o644));
            let _ = fs::set_permissions(&ro_wal, fs::Permissions::from_mode(0o644));

            snap_res.unwrap();
            direct_res.unwrap();
            assert!(!ro_dir.join("mintcat.sqlite-shm").exists());
            let ro_header = fs::read(&ro_frozen).unwrap();
            assert_eq!(&ro_header[18..20], &[1, 1]);
            let (ro_digest, _) = crate::LibraryStore::inspect_legacy_source(&ro_frozen).unwrap();
            let ro_store = open_legacy_replacement_store(&sandbox.path().join("ro-store"));
            ro_store.import_legacy_checked(&ro_frozen, &ro_digest, None).unwrap();
            assert_eq!(
                ro_store.get_global_setting("ro-wal-setting").unwrap().as_deref(),
                Some("preserved")
            );
            assert_eq!(
                direct_store.get_global_setting("ro-wal-setting").unwrap().as_deref(),
                Some("preserved")
            );
        }
    }
}
