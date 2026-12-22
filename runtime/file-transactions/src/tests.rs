use std::{fs, io::Cursor, path::Path};

use mintcat_runtime_artifacts::{ArtifactGrant, ArtifactStore, TrustStore};
use mintcat_runtime_kernel::{KernelDatabase, RuntimeEnvironment, RuntimePaths};
use tempfile::{tempdir, TempDir};

use super::*;

fn stopped(_: &Path) -> Result<(), String> {
    Ok(())
}

fn running(_: &Path) -> Result<(), String> {
    Err("game.exe (pid 42)".to_owned())
}

fn content_digest(bytes: &[u8]) -> String {
    format!("sha256:{}", sha256_bytes(bytes))
}

struct Fixture {
    _sandbox: TempDir,
    database: KernelDatabase,
    artifacts: ArtifactStore,
    manager: FileTransactionManager,
    root: PathBuf,
    manager_state: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let sandbox = tempdir().unwrap();
        let layout = RuntimePaths::new(sandbox.path().join("runtime"))
            .unwrap()
            .initialize(RuntimeEnvironment::Test)
            .unwrap();
        let database = KernelDatabase::open(&layout).unwrap();
        let artifacts = ArtifactStore::from_layout(
            &layout,
            RuntimeEnvironment::Test,
            "test-target",
            "1",
            TrustStore::default(),
        )
        .unwrap();
        let root = sandbox.path().join("game");
        fs::create_dir(&root).unwrap();
        let manager_state = sandbox.path().join("file-transactions");
        let manager = FileTransactionManager::open(database.clone(), &manager_state).unwrap();
        Self {
            _sandbox: sandbox,
            database,
            artifacts,
            manager,
            root,
            manager_state,
        }
    }

    fn grant(&self, bytes: &[u8]) -> ArtifactGrant {
        let artifact = self
            .artifacts
            .publish_blob_reader(&mut Cursor::new(bytes), None)
            .unwrap();
        self.artifacts.grant_blob(&artifact).unwrap()
    }

    fn reopen_manager(&self) -> FileTransactionManager {
        FileTransactionManager::open(self.database.clone(), &self.manager_state).unwrap()
    }

    fn request<'a>(&self, files: Vec<DeployFile<'a>>) -> DeployRequest<'a> {
        DeployRequest {
            installation_id: "install-1".to_owned(),
            owner_scope: "profile:profile-1".to_owned(),
            root: self.root.clone(),
            game_fingerprint: "game-fingerprint".to_owned(),
            profile_revision: 7,
            plan_hash: "sha256:plan".to_owned(),
            module_lock_digest: "sha256:module-lock".to_owned(),
            files,
            discard_originals: BTreeSet::new(),
            prior_discards: PriorOriginalDiscards::new(),
        }
    }

    fn prepare_replacement_and_new(&self) -> PreparedTransaction {
        fs::create_dir_all(self.root.join("bin")).unwrap();
        fs::write(self.root.join("bin/game.dat"), b"old-game").unwrap();
        let replacement = self.grant(b"new-game");
        let addition = self.grant(b"new-config");
        self.manager
            .prepare(
                self.request(vec![
                    DeployFile {
                        relative_path: "bin/game.dat".to_owned(),
                        artifact: &replacement,
                        expected_target: ExpectedTarget::Digest(content_digest(b"old-game")),
                        owner: "module:loader".to_owned(),
                        install_mode: None,
                    },
                    DeployFile {
                        relative_path: "config/mintcat.ini".to_owned(),
                        artifact: &addition,
                        expected_target: ExpectedTarget::Absent,
                        owner: "profile:profile-1".to_owned(),
                        install_mode: None,
                    },
                ]),
                &stopped,
            )
            .unwrap()
    }

    fn prepare_files(&self, files: &[(&str, &[u8])]) -> PreparedTransaction {
        let grants: Vec<_> = files.iter().map(|(_, bytes)| self.grant(bytes)).collect();
        let deployment = files.iter().zip(&grants).map(|((path, _), grant)| {
            let existing = self.root.join(path);
            DeployFile {
                relative_path: (*path).to_owned(),
                artifact: grant,
                expected_target: match fs::read(&existing) {
                    Ok(bytes) => ExpectedTarget::Digest(content_digest(&bytes)),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => ExpectedTarget::Absent,
                    Err(error) => panic!("{error}"),
                },
                owner: "module:loader".to_owned(),
                install_mode: None,
            }
        }).collect();
        self.manager.prepare(self.request(deployment), &stopped).unwrap()
    }

    fn install_files(&self, files: &[(&str, &[u8])]) -> InstallReceipt {
        self.manager.commit(self.prepare_files(files), &FileCancellation::default())
            .unwrap().receipt.unwrap()
    }
}

fn transaction_bytes(root: &Path, bucket: &str) -> u64 {
    fs::read_dir(root.join(TARGET_TRANSACTION_DIR)).unwrap().map(|tx| {
        let path = tx.unwrap().path().join(bucket);
        if !path.is_dir() { return 0; }
        fs::read_dir(path).unwrap().map(|file| file.unwrap().metadata().unwrap().len()).sum::<u64>()
    }).sum()
}

fn backup_path(fixture: &Fixture, receipt: &InstallReceipt) -> PathBuf {
    fixture.root.join(TARGET_TRANSACTION_DIR).join(&receipt.transaction_id)
        .join(receipt.files[0].backup_relative_path.as_ref().unwrap())
}

#[test]
fn matching_external_creation_is_not_owned_before_the_staged_rename() {
    for interrupted in [false, true] {
        let fixture = Fixture::new();
        let prepared = fixture.prepare_files(&[("data", b"planned")]);
        let target = fixture.root.join("data");
        fs::write(&target, b"planned").unwrap();
        if interrupted {
            drop(prepared);
            let reports = fixture.reopen_manager().recover_incomplete(&stopped).unwrap();
            assert_eq!(reports[0].disposition, RecoveryDisposition::RolledBack);
        } else {
            assert!(matches!(fixture.manager.commit(prepared, &FileCancellation::default()),
                Err(FileTransactionError::CommitRolledBack { .. })));
        }
        assert_eq!(fs::read(target).unwrap(), b"planned");
        assert!(fixture.manager.active_receipts_for_installation("install-1").unwrap().is_empty());
    }
}

#[test]
fn original_is_retained_when_uninstall_preserves_an_external_change() {
    let fixture = Fixture::new();
    let target = fixture.root.join("data");
    fs::write(&target, b"original").unwrap();
    let first = fixture.install_files(&[("data", b"managed")]);
    let backup = backup_path(&fixture, &first);
    fs::write(&target, b"edited").unwrap();
    let report = fixture.manager.uninstall_chain(&[first.receipt_id], &stopped, &FileCancellation::default(), &Default::default()).unwrap();
    assert_eq!(report.preserved_modified, ["data"]);
    assert_eq!(fixture.manager.cleanup_history(&fixture.root).unwrap(),
        TransactionCleanup { files: 0, bytes: 0, retained_bytes: 8 });
    assert_eq!(fs::read(target).unwrap(), b"edited");
    assert_eq!(fs::read(backup).unwrap(), b"original");
}

#[test]
fn repairing_a_deleted_managed_file_keeps_the_original_for_uninstall() {
    let fixture = Fixture::new();
    let target = fixture.root.join("data");
    fs::write(&target, b"original").unwrap();
    let first = fixture.install_files(&[("data", b"mod")]);
    fs::remove_file(&target).unwrap();
    let repair = fixture.install_files(&[("data", b"mod")]);
    assert_eq!(fs::read(&target).unwrap(), b"mod");
    fixture.manager.uninstall_chain(
        &[repair.receipt_id, first.receipt_id], &stopped, &FileCancellation::default(), &Default::default(),
    ).unwrap();
    assert_eq!(fs::read(target).unwrap(), b"original");
}

#[test]
fn cleanup_failure_does_not_reverse_a_committed_install() {
    let fixture = Fixture::new();
    let first = fixture.install_files(&[("data", b"first")]);
    let marker = fixture.root.join(TARGET_TRANSACTION_DIR).join(first.transaction_id).join("COMMITTED");
    fs::write(&marker, b"damaged").unwrap();
    let second = fixture.install_files(&[("data", b"second")]);
    let backup = backup_path(&fixture, &second);
    assert_eq!(fixture.manager.receipt(&second.receipt_id).unwrap(), second);
    assert!(fixture.manager.cleanup_history(&fixture.root).is_err());
    assert_eq!(fs::read(&backup).unwrap(), b"first");
    assert_eq!(fs::read(fixture.root.join("data")).unwrap(), b"second");
    fs::write(marker, COMMIT_MARKER).unwrap();
    assert!(fixture.reopen_manager().recover_incomplete(&stopped).unwrap().is_empty());
    assert!(!backup.exists());
}

#[test]
fn ten_identical_and_ten_changing_megabyte_installs_leave_no_intermediate_files() {
    const MIB: usize = 1024 * 1024;
    for changing in [false, true] {
        let fixture = Fixture::new();
        let mut ids = Vec::new();
        for index in 0..10 {
            let bytes = vec![if changing { index } else { 1 }; MIB];
            let prepared = fixture.prepare_files(&[("data", &bytes)]);
            let unchanged = !changing && index != 0;
            assert_eq!(prepared.journal.entries[0].unchanged(), unchanged);
            assert_eq!(transaction_bytes(&fixture.root, "staged"), if unchanged { 0 } else { MIB as u64 });
            let receipt = fixture.manager.commit(prepared, &FileCancellation::default()).unwrap().receipt.unwrap();
            assert_eq!(receipt.files.len(), 1);
            assert!(receipt.pruned_files.is_empty());
            assert_eq!(fs::read(fixture.root.join("data")).unwrap(), bytes);
            assert_eq!(transaction_bytes(&fixture.root, "backups"), 0);
            assert_eq!(transaction_bytes(&fixture.root, "staged"), 0);
            ids.push(receipt.receipt_id);
        }
        ids.reverse();
        fixture.manager.uninstall_chain(&ids, &stopped, &FileCancellation::default(), &Default::default()).unwrap();
        assert!(!fixture.root.join("data").exists());
        assert_eq!(transaction_bytes(&fixture.root, "backups"), 0);
        assert_eq!(transaction_bytes(&fixture.root, "saved"), 0);
    }
}

#[test]
fn unchanged_path_requires_ownership_mode_and_current_plan_and_never_rolls_back_user_edits() {
    let fixture = Fixture::new();
    let target = fixture.root.join("data");
    fs::write(&target, b"same").unwrap();
    let grant = fixture.grant(b"same");
    let deploy = |owner: &str, install_mode| fixture.manager.prepare(
        fixture.request(vec![DeployFile {
            relative_path: "data".into(), artifact: &grant,
            expected_target: ExpectedTarget::Digest(content_digest(b"same")), owner: owner.to_owned(), install_mode,
        }]), &stopped,
    ).unwrap();
    // A planned takeover of a same-content third-party file must still preserve the original.
    let first = deploy("first", None);
    assert!(!first.journal.entries[0].unchanged());
    let first = fixture.manager.commit(first, &FileCancellation::default()).unwrap().receipt.unwrap();
    assert_eq!(fs::read(backup_path(&fixture, &first)).unwrap(), b"same");
    for (owner, install_mode) in [("second", None), ("second", Some(0o755))] {
        let prepared = deploy(owner, install_mode);
        assert!(!prepared.journal.entries[0].unchanged());
        fixture.manager.commit(prepared, &FileCancellation::default()).unwrap();
        assert_eq!(transaction_bytes(&fixture.root, "backups"), 4);
    }
    let prepared = deploy("second", Some(0o755));
    assert!(prepared.journal.entries[0].unchanged());
    fs::write(&target, b"user edit").unwrap();
    assert!(matches!(fixture.manager.commit(prepared, &FileCancellation::default()),
        Err(FileTransactionError::CommitRolledBack { .. })));
    assert_eq!(fs::read(&target).unwrap(), b"user edit");
    assert_eq!(fs::read(backup_path(&fixture, &first)).unwrap(), b"same");
}

#[test]
fn preflight_sums_only_new_staging_and_restored_originals() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("retire"), b"original").unwrap();
    fixture.install_files(&[("retire", b"managed"), ("replace", b"old"), ("same", b"same")]);
    let mut replacement = fixture.grant(b"new");
    // The preflight must run before staging this deliberately oversized descriptor.
    replacement.descriptor.size = u64::MAX - b"original".len() as u64;
    let same = fixture.grant(b"same");
    let request = fixture.request(vec![
        DeployFile { relative_path: "replace".into(), artifact: &replacement,
            expected_target: ExpectedTarget::Digest(content_digest(b"old")), owner: "module:loader".into(), install_mode: None },
        DeployFile { relative_path: "same".into(), artifact: &same,
            expected_target: ExpectedTarget::Digest(content_digest(b"same")), owner: "module:loader".into(), install_mode: None },
    ]);
    assert!(matches!(fixture.manager.prepare(request, &stopped),
        Err(FileTransactionError::InsufficientSpace { path, required: u64::MAX, .. }) if path == fs::canonicalize(&fixture.root).unwrap()));
    assert_eq!(transaction_bytes(&fixture.root, "staged"), 0);
    assert_eq!(fs::read(fixture.root.join("retire")).unwrap(), b"managed");
}

#[test]
fn takeover_backup_survives_a_crash_until_the_commit_decision() {
    for crash in 1..=3 {
        let fixture = Fixture::new();
        let target = fixture.root.join("data");
        fs::write(&target, b"legacy").unwrap();
        let grant = fixture.grant(b"installed");
        let mut request = fixture.request(vec![DeployFile {
            relative_path: "data".into(), artifact: &grant,
            expected_target: ExpectedTarget::Digest(content_digest(b"legacy")),
            owner: "module:loader".into(), install_mode: None,
        }]);
        request.discard_originals.insert("data".into());
        let prepared = fixture.manager.prepare(request, &stopped).unwrap();
        assert!(matches!(fixture.manager.commit_with_crash(prepared, crash), Err(FileTransactionError::SimulatedCrash)));
        assert_eq!(transaction_bytes(&fixture.root, "backups"), 6);
        let manager = fixture.reopen_manager();
        let mut reports = manager.recover_incomplete(&stopped).unwrap();
        let recovered = reports.pop().unwrap();
        if crash == 3 {
            assert_eq!(recovered.disposition, RecoveryDisposition::RecoveredCommitted);
            assert_eq!(fs::read(&target).unwrap(), b"installed");
            assert_eq!(transaction_bytes(&fixture.root, "backups"), 0);
            let receipt = recovered.receipt.unwrap();
            let result = manager.uninstall_chain(
                &[receipt.receipt_id], &stopped, &FileCancellation::default(), &Default::default(),
            ).unwrap();
            assert_eq!(result.removed, ["data"]);
            assert!(!target.exists());
        } else {
            assert_eq!(recovered.disposition, RecoveryDisposition::RolledBack);
            assert_eq!(fs::read(&target).unwrap(), b"legacy");
        }
    }
}

#[test]
fn replacing_a_pre_fix_takeover_prunes_without_reviving_the_old_file() {
    let fixture = Fixture::new();
    let retired = fixture.root.join("retired");
    fs::write(&retired, b"legacy").unwrap();
    let pre_fix = fixture.install_files(&[("retired", b"installed")]);
    let grant = fixture.grant(b"next");
    let mut request = fixture.request(vec![DeployFile {
        relative_path: "next".into(), artifact: &grant, expected_target: ExpectedTarget::Absent,
        owner: "module:loader".into(), install_mode: None,
    }]);
    request.prior_discards.insert(pre_fix.receipt_id, ["retired".into()].into());
    let replacement = fixture.manager.prepare(request, &stopped).unwrap();
    let receipt = fixture.manager.commit(replacement, &FileCancellation::default()).unwrap().receipt.unwrap();
    assert_eq!(receipt.pruned_files, [PrunedFile {
        relative_path: "retired".into(), disposition: PruneDisposition::Removed,
    }]);
    assert!(!retired.exists());
    assert_eq!(transaction_bytes(&fixture.root, "backups"), 0);
}

#[test]
fn recovery_releases_only_after_a_durable_index_and_keeps_originals_until_restored() {
    for crash in 1..=3 {
        let fixture = Fixture::new();
        let target = fixture.root.join("data");
        fs::write(&target, b"original").unwrap();
        let original = fixture.install_files(&[("data", b"one")]);
        let prepared = fixture.prepare_files(&[("data", b"two")]);
        assert!(matches!(fixture.manager.commit_with_crash(prepared, crash), Err(FileTransactionError::SimulatedCrash)));
        let manager = fixture.reopen_manager();
        assert!(matches!(manager.cleanup_history(&fixture.root), Err(FileTransactionError::RootBusy(_))));
        assert_eq!(transaction_bytes(&fixture.root, "backups"), 11);
        let reports = manager.recover_incomplete(&stopped).unwrap();
        let mut ids = Vec::new();
        if crash == 3 {
            assert_eq!(reports[0].disposition, RecoveryDisposition::RecoveredCommitted);
            ids.push(reports[0].receipt.as_ref().unwrap().receipt_id.clone());
            assert_eq!(fs::read(&target).unwrap(), b"two");
        } else {
            assert_eq!(reports[0].disposition, RecoveryDisposition::RolledBack);
            assert_eq!(fs::read(&target).unwrap(), b"one");
        }
        ids.push(original.receipt_id);
        assert_eq!(transaction_bytes(&fixture.root, "backups"), 8);
        manager.uninstall_chain(&ids, &stopped, &FileCancellation::default(), &Default::default()).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"original");
        assert_eq!(transaction_bytes(&fixture.root, "backups"), 0);
        assert_eq!(transaction_bytes(&fixture.root, "saved"), 0);
    }
}

#[test]
fn historical_cleanup_is_opt_in_revalidates_and_does_not_scan_unknown_files() {
    let fixture = Fixture::new();
    let target = fixture.root.join("data");
    fs::write(&target, b"original").unwrap();
    let first = fixture.install_files(&[("data", b"one")]);
    let second = fixture.install_files(&[("data", b"two")]);
    // Recreate the old layout using the actual retained receipts and journal paths.
    let old = backup_path(&fixture, &second);
    let unknown = old.with_file_name("not-in-journal");
    fs::write(&old, b"one").unwrap();
    fs::write(&unknown, b"user").unwrap();
    let third = fixture.install_files(&[("data", b"three")]);
    let manager = fixture.reopen_manager();
    assert!(manager.recover_incomplete(&stopped).unwrap().is_empty());
    assert_eq!(manager.transaction_roots().unwrap(), [fs::canonicalize(&fixture.root).unwrap()]);
    let preview = manager.preview_cleanup(&fixture.root).unwrap();
    assert_eq!(preview, TransactionCleanup { files: 1, bytes: 3, retained_bytes: 8 });
    assert_eq!(fs::read(&old).unwrap(), b"one");
    fs::write(&target, b"external").unwrap();
    assert_eq!(manager.cleanup_history(&fixture.root).unwrap().bytes, 0);
    assert_eq!(fs::read(&target).unwrap(), b"external");
    fs::write(&target, b"three").unwrap();
    fs::write(&old, b"outside").unwrap();
    assert_eq!(manager.cleanup_history(&fixture.root).unwrap().bytes, 0);
    fs::write(&old, b"one").unwrap();
    let original = backup_path(&fixture, &first);
    fs::write(&original, b"corrupt").unwrap();
    assert_eq!(manager.cleanup_history(&fixture.root).unwrap().bytes, 0);
    fs::write(&original, b"original").unwrap();
    assert_eq!(manager.cleanup_history(&fixture.root).unwrap(), preview);
    assert_eq!(manager.cleanup_history(&fixture.root).unwrap().bytes, 0);
    assert!(!old.exists());
    assert_eq!(fs::read(&unknown).unwrap(), b"user");
    manager.uninstall_chain(&[third.receipt_id, second.receipt_id, first.receipt_id], &stopped, &FileCancellation::default(), &Default::default()).unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"original");
    let id: String = fixture.database.connection().unwrap().query_row(
        "SELECT transaction_id FROM file_transactions WHERE kind='uninstall'", [], |row| row.get(0),
    ).unwrap();
    let saved = fixture.root.join(TARGET_TRANSACTION_DIR).join(id).join("saved/00000000");
    fs::write(&saved, b"three").unwrap();
    fs::write(&original, b"original").unwrap();
    assert_eq!(manager.preview_cleanup(&fixture.root).unwrap().bytes, 13);
    fs::write(&target, b"after uninstall").unwrap();
    assert_eq!(manager.cleanup_history(&fixture.root).unwrap().bytes, 0);
    fs::write(&target, b"original").unwrap();
    assert_eq!(manager.cleanup_history(&fixture.root).unwrap().bytes, 13);
    assert_eq!(manager.cleanup_history(&fixture.root).unwrap(), TransactionCleanup::default());
    assert!(!original.exists() && !saved.exists());
    assert_eq!(fs::read(&unknown).unwrap(), b"user");
}

#[test]
fn pending_post_commit_cleanup_resumes_but_does_not_collect_linked_or_unindexed_bytes() {
    let fixture = Fixture::new();
    let first = fixture.install_files(&[("data", b"one")]);
    let second = fixture.install_files(&[("data", b"two")]);
    let old = backup_path(&fixture, &second);
    fs::write(&old, b"one").unwrap();
    fixture.database.connection().unwrap().execute(
        "UPDATE file_transactions SET journal_json=json_set(journal_json,'$.cleanupPending',json('true')) WHERE transaction_id=?1",
        [&second.transaction_id],
    ).unwrap();
    let manager = fixture.reopen_manager();
    assert!(manager.recover_incomplete(&stopped).unwrap().is_empty());
    assert!(!old.exists());
    let outside = fixture._sandbox.path().join("outside");
    fs::write(&outside, b"one").unwrap();
    fs::hard_link(&outside, &old).unwrap();
    assert_eq!(manager.cleanup_history(&fixture.root).unwrap().bytes, 0);
    assert!(old.is_file());
    assert_eq!(fs::read(outside).unwrap(), b"one");
    fs::remove_file(&old).unwrap();
    fs::write(&old, b"one").unwrap();
    fixture.database.connection().unwrap().execute(
        "DELETE FROM file_transactions WHERE transaction_id=?1", [&first.transaction_id],
    ).unwrap();
    assert!(manager.cleanup_history(&fixture.root).is_err());
    assert_eq!(fs::read(old).unwrap(), b"one");
}

#[cfg(unix)]
#[test]
fn cleanup_never_follows_redirected_game_or_transaction_paths() {
    use std::os::unix::fs::symlink;
    let fixture = Fixture::new();
    fixture.install_files(&[("mods/data", b"one")]);
    let second = fixture.install_files(&[("mods/data", b"two")]);
    let old = backup_path(&fixture, &second);
    fs::write(&old, b"one").unwrap();
    for (index, path) in [fixture.root.join("mods"), old.parent().unwrap().to_path_buf()].into_iter().enumerate() {
        let outside = fixture._sandbox.path().join(format!("outside-{index}"));
        fs::rename(&path, &outside).unwrap();
        symlink(&outside, &path).unwrap();
        assert_eq!(fixture.manager.cleanup_history(&fixture.root).unwrap().bytes, 0);
        assert_eq!(fs::read(&old).unwrap(), b"one");
        fs::remove_file(&path).unwrap();
        fs::rename(outside, path).unwrap();
    }
}

#[test]
fn commit_persists_complete_receipt_and_uninstall_preserves_modified_and_foreign_files() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("foreign.txt"), b"foreign").unwrap();
    let prepared = fixture.prepare_replacement_and_new();

    assert_eq!(
        fs::read(fixture.root.join("bin/game.dat")).unwrap(),
        b"old-game"
    );
    assert!(!fixture.root.join("config/mintcat.ini").exists());
    assert!(fixture
        .root
        .join(TARGET_TRANSACTION_DIR)
        .join(prepared.transaction_id())
        .join("staged")
        .is_dir());

    let outcome = fixture
        .manager
        .commit(prepared, &FileCancellation::default())
        .unwrap();
    assert_eq!(outcome.disposition, CommitDisposition::Committed);
    assert!(!outcome.cancel_requested_during_commit);
    let receipt = outcome.receipt.unwrap();

    assert_eq!(receipt.installation_id, "install-1");
    assert_eq!(receipt.owner_scope, "profile:profile-1");
    assert_eq!(receipt.game_fingerprint, "game-fingerprint");
    assert_eq!(receipt.profile_revision, 7);
    assert_eq!(receipt.plan_hash, "sha256:plan");
    assert_eq!(receipt.module_lock_digest, "sha256:module-lock");
    assert_eq!(receipt.files.len(), 2);
    assert_eq!(
        fs::read(fixture.root.join("bin/game.dat")).unwrap(),
        b"new-game"
    );
    assert_eq!(
        fs::read(fixture.root.join("config/mintcat.ini")).unwrap(),
        b"new-config"
    );
    assert!(fixture
        .root
        .join(TARGET_TRANSACTION_DIR)
        .join(&receipt.transaction_id)
        .join("COMMITTED")
        .is_file());
    assert_eq!(
        fixture.manager.receipt(&receipt.receipt_id).unwrap(),
        receipt
    );

    fs::write(fixture.root.join("config/mintcat.ini"), b"user-edit").unwrap();
    let report = fixture
        .manager
        .uninstall_chain(&[receipt.receipt_id.clone()], &stopped, &FileCancellation::default(), &Default::default())
        .unwrap();

    assert_eq!(
        report.disposition,
        UninstallDisposition::CompletedWithPreservedFiles
    );
    assert_eq!(report.restored, ["bin/game.dat"]);
    assert!(report.removed.is_empty());
    assert_eq!(report.preserved_modified, ["config/mintcat.ini"]);
    assert!(report.missing.is_empty());
    assert!(report.foreign_files_untouched);
    assert_eq!(
        fs::read(fixture.root.join("bin/game.dat")).unwrap(),
        b"old-game"
    );
    assert_eq!(
        fs::read(fixture.root.join("config/mintcat.ini")).unwrap(),
        b"user-edit"
    );
    assert_eq!(
        fs::read(fixture.root.join("foreign.txt")).unwrap(),
        b"foreign"
    );
    assert!(matches!(
        fixture.manager.receipt(&receipt.receipt_id),
        Err(FileTransactionError::ReceiptInactive(_))
    ));
}

#[test]
fn cancellation_is_truthful_before_and_during_commit() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("target.bin"), b"old").unwrap();
    let first = fixture.grant(b"new");
    let prepared = fixture
        .manager
        .prepare(
            fixture.request(vec![DeployFile {
                relative_path: "target.bin".to_owned(),
                artifact: &first,
                expected_target: ExpectedTarget::Digest(content_digest(b"old")),
                owner: "module:first".to_owned(),
                install_mode: None,
            }]),
            &stopped,
        )
        .unwrap();
    let cancellation = FileCancellation::default();
    cancellation.request();
    let outcome = fixture.manager.commit(prepared, &cancellation).unwrap();
    assert_eq!(outcome.disposition, CommitDisposition::Cancelled);
    assert!(outcome.receipt.is_none());
    assert_eq!(fs::read(fixture.root.join("target.bin")).unwrap(), b"old");

    let second = fixture.grant(b"new");
    let prepared = fixture
        .manager
        .prepare(
            fixture.request(vec![DeployFile {
                relative_path: "target.bin".to_owned(),
                artifact: &second,
                expected_target: ExpectedTarget::Digest(content_digest(b"old")),
                owner: "module:second".to_owned(),
                install_mode: None,
            }]),
            &stopped,
        )
        .unwrap();
    let cancellation = FileCancellation::default();
    let outcome = fixture
        .manager
        .commit_with_cancel_after_mutation(prepared, &cancellation, 1)
        .unwrap();
    assert_eq!(outcome.disposition, CommitDisposition::Committed);
    assert!(outcome.cancel_requested_during_commit);
    assert!(outcome.receipt.is_some());
    assert_eq!(fs::read(fixture.root.join("target.bin")).unwrap(), b"new");
}

#[test]
fn preparation_rejects_running_processes_bad_paths_mismatches_and_altered_grants() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("target.bin"), b"old").unwrap();
    let grant = fixture.grant(b"new");
    let error = fixture
        .manager
        .prepare(
            fixture.request(vec![DeployFile {
                relative_path: "target.bin".to_owned(),
                artifact: &grant,
                expected_target: ExpectedTarget::Digest(content_digest(b"old")),
                owner: "module:test".to_owned(),
                install_mode: None,
            }]),
            &running,
        )
        .unwrap_err();
    assert!(matches!(error, FileTransactionError::TargetRunning(_)));

    let error = fixture
        .manager
        .prepare(
            fixture.request(vec![DeployFile {
                relative_path: "../escape.bin".to_owned(),
                artifact: &grant,
                expected_target: ExpectedTarget::Absent,
                owner: "module:test".to_owned(),
                install_mode: None,
            }]),
            &stopped,
        )
        .unwrap_err();
    assert!(matches!(error, FileTransactionError::InvalidPath(_)));

    let error = fixture
        .manager
        .prepare(
            fixture.request(vec![DeployFile {
                relative_path: "target.bin".to_owned(),
                artifact: &grant,
                expected_target: ExpectedTarget::Digest(content_digest(b"not-old")),
                owner: "module:test".to_owned(),
                install_mode: None,
            }]),
            &stopped,
        )
        .unwrap_err();
    assert!(matches!(error, FileTransactionError::TargetMismatch { .. }));

    let mut altered = fixture.grant(b"newer");
    altered.descriptor.digest = sha256_bytes(b"forged");
    let error = fixture
        .manager
        .prepare(
            fixture.request(vec![DeployFile {
                relative_path: "other.bin".to_owned(),
                artifact: &altered,
                expected_target: ExpectedTarget::Absent,
                owner: "module:test".to_owned(),
                install_mode: None,
            }]),
            &stopped,
        )
        .unwrap_err();
    assert!(matches!(error, FileTransactionError::Artifact(_)));

    let transaction_parent = fixture.root.join(TARGET_TRANSACTION_DIR);
    if transaction_parent.exists() {
        assert_eq!(fs::read_dir(transaction_parent).unwrap().count(), 0);
    }
}

#[cfg(unix)]
#[test]
fn physical_aliases_share_identity_and_lock() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new();
    let alias = fixture._sandbox.path().join("game-alias");
    symlink(&fixture.root, &alias).unwrap();
    assert_eq!(
        physical_root_identity(&fixture.root).unwrap(),
        physical_root_identity(&alias).unwrap()
    );

    let first = fixture.grant(b"first");
    let prepared = fixture
        .manager
        .prepare(
            fixture.request(vec![DeployFile {
                relative_path: "first.bin".to_owned(),
                artifact: &first,
                expected_target: ExpectedTarget::Absent,
                owner: "module:first".to_owned(),
                install_mode: None,
            }]),
            &stopped,
        )
        .unwrap();

    let second = fixture.grant(b"second");
    let error = fixture
        .manager
        .prepare(
            DeployRequest {
                root: alias,
                files: vec![DeployFile {
                    relative_path: "second.bin".to_owned(),
                    artifact: &second,
                    expected_target: ExpectedTarget::Absent,
                    owner: "module:second".to_owned(),
                    install_mode: None,
                }],
                ..fixture.request(Vec::new())
            },
            &stopped,
        )
        .unwrap_err();
    assert!(matches!(error, FileTransactionError::RootBusy(_)));
    drop(prepared);
}

#[test]
fn every_filesystem_mutation_before_commit_marker_recovers_to_old_state() {
    for crash_after in 1..=3 {
        let fixture = Fixture::new();
        let prepared = fixture.prepare_replacement_and_new();
        let error = fixture
            .manager
            .commit_with_crash(prepared, crash_after)
            .unwrap_err();
        assert!(matches!(error, FileTransactionError::SimulatedCrash));

        let reports = fixture
            .reopen_manager()
            .recover_incomplete(&stopped)
            .unwrap();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].disposition, RecoveryDisposition::RolledBack);
        assert_eq!(
            fs::read(fixture.root.join("bin/game.dat")).unwrap(),
            b"old-game",
            "crash point {crash_after}"
        );
        assert!(
            !fixture.root.join("config/mintcat.ini").exists(),
            "crash point {crash_after}"
        );
    }
}

#[test]
fn committed_marker_recovers_receipt_after_database_commit_is_interrupted() {
    let fixture = Fixture::new();
    let prepared = fixture.prepare_replacement_and_new();
    let transaction_id = prepared.transaction_id().to_owned();
    let error = fixture.manager.commit_with_crash(prepared, 5).unwrap_err();
    assert!(matches!(error, FileTransactionError::SimulatedCrash));

    let manager = fixture.reopen_manager();
    let reports = manager.recover_incomplete(&stopped).unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].transaction_id, transaction_id);
    assert_eq!(
        reports[0].disposition,
        RecoveryDisposition::RecoveredCommitted
    );
    let receipt = reports[0].receipt.as_ref().unwrap();
    assert_eq!(manager.receipt(&receipt.receipt_id).unwrap(), *receipt);
    assert_eq!(
        fs::read(fixture.root.join("bin/game.dat")).unwrap(),
        b"new-game"
    );
    assert_eq!(
        fs::read(fixture.root.join("config/mintcat.ini")).unwrap(),
        b"new-config"
    );
}

#[test]
fn recovery_never_overwrites_an_external_change() {
    let fixture = Fixture::new();
    let prepared = fixture.prepare_replacement_and_new();
    let error = fixture.manager.commit_with_crash(prepared, 2).unwrap_err();
    assert!(matches!(error, FileTransactionError::SimulatedCrash));
    fs::write(fixture.root.join("bin/game.dat"), b"external-change").unwrap();

    let reports = fixture
        .reopen_manager()
        .recover_incomplete(&stopped)
        .unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(
        reports[0].disposition,
        RecoveryDisposition::RecoveryRequired
    );
    assert!(reports[0].detail.contains("externally modified"));
    assert_eq!(
        fs::read(fixture.root.join("bin/game.dat")).unwrap(),
        b"external-change"
    );
}

#[test]
fn uninstall_recovers_every_rename_before_phase_update_and_the_commit_decision() {
    // replacement: quarantine + restore; addition: quarantine; decision: fourth crash point.
    for crash in 1..=4 {
        let fixture = Fixture::new();
        fs::write(fixture.root.join("original"), b"original").unwrap();
        let receipt = fixture.install_files(&[("original", b"installed"), ("added", b"addition")]);
        let ids = vec![receipt.receipt_id.clone()];
        let error = fixture.manager.uninstall_chain_internal(
            &ids, &stopped, &FileCancellation::default(), &Default::default(), Some(crash), None,
        ).unwrap_err();
        assert!(matches!(error, FileTransactionError::SimulatedCrash));
        let manager = fixture.reopen_manager();
        assert!(manager.has_unresolved().unwrap());
        let reports = manager.recover_incomplete(&stopped).unwrap();
        if crash == 4 {
            assert_eq!(reports[0].disposition, RecoveryDisposition::RecoveredCommitted);
            assert_eq!(fs::read(fixture.root.join("original")).unwrap(), b"original");
            assert!(!fixture.root.join("added").exists());
            assert!(matches!(manager.receipt(&receipt.receipt_id), Err(FileTransactionError::ReceiptInactive(_))));
            assert_eq!(transaction_bytes(&fixture.root, "backups"), 0);
            assert_eq!(transaction_bytes(&fixture.root, "saved"), 0);
        } else {
            assert_eq!(reports[0].disposition, RecoveryDisposition::RolledBack);
            assert_eq!(fs::read(fixture.root.join("original")).unwrap(), b"installed");
            assert_eq!(fs::read(fixture.root.join("added")).unwrap(), b"addition");
            assert_eq!(manager.receipt(&receipt.receipt_id).unwrap(), receipt);
        }
        assert!(!manager.has_unresolved().unwrap());
    }
}

#[test]
fn uninstall_validates_all_original_backups_before_any_target_write() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("a"), b"original-a").unwrap();
    fs::write(fixture.root.join("b"), b"original-b").unwrap();
    let receipt = fixture.install_files(&[("a", b"installed-a"), ("b", b"installed-b")]);
    let backup = fixture.root.join(TARGET_TRANSACTION_DIR).join(&receipt.transaction_id)
        .join(receipt.files[1].backup_relative_path.as_ref().unwrap());
    fs::write(backup, b"corruption").unwrap();
    assert!(matches!(
        fixture.manager.uninstall_chain(&[receipt.receipt_id.clone()], &stopped, &FileCancellation::default(), &Default::default()),
        Err(FileTransactionError::RecoveryRequired { .. })
    ));
    assert_eq!(fs::read(fixture.root.join("a")).unwrap(), b"installed-a");
    assert_eq!(fs::read(fixture.root.join("b")).unwrap(), b"installed-b");
    assert_eq!(fixture.manager.receipt(&receipt.receipt_id).unwrap(), receipt);
}

#[test]
fn uninstall_chain_restores_oldest_original_once_and_rejects_partial_or_wrong_order() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("shared"), b"original").unwrap();
    let oldest = fixture.install_files(&[("shared", b"first"), ("first-only", b"one")]);
    let newest = fixture.install_files(&[("shared", b"second"), ("second-only", b"two")]);
    assert!(!fixture.root.join("first-only").exists());
    for invalid in [vec![newest.receipt_id.clone()], vec![oldest.receipt_id.clone(), newest.receipt_id.clone()]] {
        assert!(matches!(
            fixture.manager.uninstall_chain(&invalid, &stopped, &FileCancellation::default(), &Default::default()),
            Err(FileTransactionError::InvalidRequest(_))
        ));
        assert_eq!(fs::read(fixture.root.join("shared")).unwrap(), b"second");
    }
    let ids = vec![newest.receipt_id.clone(), oldest.receipt_id.clone()];
    let report = fixture.manager.uninstall_chain(&ids, &stopped, &FileCancellation::default(), &Default::default()).unwrap();
    assert_eq!(report.processed_receipt_ids, ids);
    assert_eq!(report.restored, ["shared"]);
    assert_eq!(report.removed, ["second-only"]);
    assert_eq!(fs::read(fixture.root.join("shared")).unwrap(), b"original");
    assert!(!fixture.root.join("second-only").exists());
    assert!(fixture.manager.active_receipts_for_installation("install-1").unwrap().is_empty());
}

#[test]
fn uninstall_cancellation_before_mutation_keeps_receipts_and_during_commit_completes_chain() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("shared"), b"original").unwrap();
    let oldest = fixture.install_files(&[("shared", b"first")]);
    let newest = fixture.install_files(&[("shared", b"second"), ("new", b"new")]);
    let ids = vec![newest.receipt_id.clone(), oldest.receipt_id.clone()];
    let cancelled = FileCancellation::default();
    cancelled.request();
    let report = fixture.manager.uninstall_chain(&ids, &stopped, &cancelled, &Default::default()).unwrap();
    assert_eq!(report.disposition, UninstallDisposition::Cancelled);
    assert!(report.processed_receipt_ids.is_empty());
    assert_eq!(fs::read(fixture.root.join("shared")).unwrap(), b"second");
    assert_eq!(fixture.manager.active_receipts_for_installation("install-1").unwrap(), [newest, oldest]);
    let during = FileCancellation::default();
    let report = fixture.manager.uninstall_chain_internal(&ids, &stopped, &during, &Default::default(), None, Some(1)).unwrap();
    assert_eq!(report.disposition, UninstallDisposition::Completed);
    assert!(report.cancel_requested_during_commit);
    assert_eq!(report.processed_receipt_ids, ids);
    assert_eq!(fs::read(fixture.root.join("shared")).unwrap(), b"original");
    assert!(!fixture.root.join("new").exists());
    assert!(fixture.manager.active_receipts_for_installation("install-1").unwrap().is_empty());
}

#[test]
fn uninstall_recovery_fences_unknown_external_changes_and_blocks_new_installs() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("original"), b"original").unwrap();
    let receipt = fixture.install_files(&[("original", b"installed"), ("added", b"addition")]);
    let ids = vec![receipt.receipt_id.clone()];
    assert!(matches!(
        fixture.manager.uninstall_chain_internal(&ids, &stopped, &FileCancellation::default(), &Default::default(), Some(2), None),
        Err(FileTransactionError::SimulatedCrash)
    ));
    fs::write(fixture.root.join("original"), b"user-change").unwrap();
    let manager = fixture.reopen_manager();
    let reports = manager.recover_incomplete(&stopped).unwrap();
    assert_eq!(reports[0].disposition, RecoveryDisposition::RecoveryRequired);
    assert_eq!(fs::read(fixture.root.join("original")).unwrap(), b"user-change");
    assert_eq!(fs::read(fixture.root.join("added")).unwrap(), b"addition");
    assert_eq!(manager.receipt(&receipt.receipt_id).unwrap(), receipt);
    let grant = fixture.grant(b"other");
    assert!(matches!(
        manager.prepare(fixture.request(vec![DeployFile {
            relative_path: "other".to_owned(), artifact: &grant, expected_target: ExpectedTarget::Absent,
            owner: "module:loader".to_owned(), install_mode: None,
        }]), &stopped),
        Err(FileTransactionError::RootBusy(_))
    ));
}

#[test]
fn uninstall_preserves_missing_and_modified_paths_across_entire_chain() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("foreign"), b"foreign").unwrap();
    let oldest = fixture.install_files(&[("modified", b"first"), ("missing", b"first")]);
    let newest = fixture.install_files(&[("modified", b"second"), ("missing", b"second")]);
    fs::write(fixture.root.join("modified"), b"user").unwrap();
    fs::remove_file(fixture.root.join("missing")).unwrap();
    let report = fixture.manager.uninstall_chain(
        &[newest.receipt_id, oldest.receipt_id], &stopped, &FileCancellation::default(), &Default::default(),
    ).unwrap();
    assert_eq!(report.preserved_modified, ["modified"]);
    assert_eq!(report.missing, ["missing"]);
    assert_eq!(fs::read(fixture.root.join("modified")).unwrap(), b"user");
    assert!(!fixture.root.join("missing").exists());
    assert_eq!(fs::read(fixture.root.join("foreign")).unwrap(), b"foreign");
}

#[cfg(unix)]
#[test]
fn uninstall_physical_root_alias_excludes_conflicting_operation() {
    let fixture = Fixture::new();
    let receipt = fixture.install_files(&[("installed", b"installed")]);
    let alias = fixture.root.with_file_name("alias");
    std::os::unix::fs::symlink(&fixture.root, &alias).unwrap();
    let grant = fixture.grant(b"new");
    let mut request = fixture.request(vec![DeployFile {
        relative_path: "new".to_owned(), artifact: &grant, expected_target: ExpectedTarget::Absent,
        owner: "module:loader".to_owned(), install_mode: None,
    }]);
    request.root = alias;
    let held = fixture.manager.prepare(request, &stopped).unwrap();
    assert!(matches!(
        fixture.reopen_manager().uninstall_chain(&[receipt.receipt_id.clone()], &stopped, &FileCancellation::default(), &Default::default()),
        Err(FileTransactionError::RootBusy(_))
    ));
    assert_eq!(fs::read(fixture.root.join("installed")).unwrap(), b"installed");
    drop(held);
    assert_eq!(fixture.manager.recover_incomplete(&stopped).unwrap()[0].disposition, RecoveryDisposition::RolledBack);
    let report = fixture.manager.uninstall_chain(&[receipt.receipt_id], &stopped, &FileCancellation::default(), &Default::default()).unwrap();
    assert_eq!(report.removed, ["installed"]);
}

#[test]
fn interrupted_multi_receipt_uninstall_keeps_the_whole_newest_install_active() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("shared"), b"original").unwrap();
    let oldest = fixture.install_files(&[("shared", b"first"), ("old-added", b"old-added")]);
    let newest = fixture.install_files(&[("shared", b"second"), ("old-added", b"old-added"), ("new-added", b"new-added")]);
    let ids = vec![newest.receipt_id.clone(), oldest.receipt_id.clone()];
    assert!(matches!(
        fixture.manager.uninstall_chain_internal(&ids, &stopped, &FileCancellation::default(), &Default::default(), Some(3), None),
        Err(FileTransactionError::SimulatedCrash)
    ));
    let manager = fixture.reopen_manager();
    assert_eq!(manager.recover_incomplete(&stopped).unwrap()[0].disposition, RecoveryDisposition::RolledBack);
    assert_eq!(fs::read(fixture.root.join("shared")).unwrap(), b"second");
    assert_eq!(fs::read(fixture.root.join("old-added")).unwrap(), b"old-added");
    assert_eq!(fs::read(fixture.root.join("new-added")).unwrap(), b"new-added");
    assert_eq!(manager.active_receipts_for_installation("install-1").unwrap(), [newest, oldest]);
    let report = manager.uninstall_chain(&ids, &stopped, &FileCancellation::default(), &Default::default()).unwrap();
    assert_eq!(report.processed_receipt_ids, ids);
    assert_eq!(fs::read(fixture.root.join("shared")).unwrap(), b"original");
    assert!(!fixture.root.join("old-added").exists());
    assert!(!fixture.root.join("new-added").exists());
}

#[test]
fn reapply_reconciles_pre_upgrade_receipts_without_reclaiming_pruned_paths() {
    const V1: &str = "ue4ss/mods/v1/main.dll";
    const V2: &str = "ue4ss/mods/v2/main.dll";
    const ORIGINAL: &str = "original";
    let fixture = Fixture::new();
    fs::write(fixture.root.join(ORIGINAL), b"external original").unwrap();
    let first = fixture.install_files(&[
        ("pack", b"first"), (V1, b"v1"), (ORIGINAL, b"managed"),
        ("modified", b"managed"), ("missing", b"managed"),
    ]);
    // On upgrade, an older write-only apply may already have dropped the old paths
    // from the head receipt without touching them on disk.
    let mut old_apply = fixture.prepare_files(&[("pack", b"second")]);
    old_apply.journal.entries.retain(|entry| !entry.retires_path);
    old_apply.journal.preserved_prunes.clear();
    old_apply.journal.pruned_parent_dirs.clear();
    fixture.manager.persist_journal(&mut old_apply.journal).unwrap();
    let second = fixture.manager.commit(old_apply, &FileCancellation::default())
        .unwrap().receipt.unwrap();
    fs::write(fixture.root.join("modified"), b"user changes").unwrap();
    fs::remove_file(fixture.root.join("missing")).unwrap();

    let third = fixture.install_files(&[("pack", b"third"), (V2, b"v2")]);
    assert!(!fixture.root.join(V1).parent().unwrap().exists());
    assert_eq!(fs::read(fixture.root.join(V2)).unwrap(), b"v2");
    assert_eq!(fs::read(fixture.root.join(ORIGINAL)).unwrap(), b"external original");
    assert_eq!(transaction_bytes(&fixture.root, "backups"), 0);
    assert_eq!(fs::read(fixture.root.join("modified")).unwrap(), b"user changes");
    assert!(!fixture.root.join("missing").exists());
    let dispositions: std::collections::BTreeMap<_, _> = third.pruned_files.iter()
        .map(|file| (file.relative_path.as_str(), file.disposition)).collect();
    assert_eq!(dispositions, [
        (V1, PruneDisposition::Removed),
        (ORIGINAL, PruneDisposition::Restored),
        ("modified", PruneDisposition::PreservedModified),
        ("missing", PruneDisposition::Missing),
    ].into());

    // A later reinstall takes a new original, even if the path was owned before.
    fs::write(fixture.root.join(ORIGINAL), b"new external original").unwrap();
    let fourth = fixture.install_files(&[("pack", b"fourth"), (V2, b"v2"), (ORIGINAL, b"installed again")]);
    // Manually added files with the same digest must not revive retired ownership.
    fs::create_dir_all(fixture.root.join(V1).parent().unwrap()).unwrap();
    fs::write(fixture.root.join(V1), b"v1").unwrap();
    fs::write(fixture.root.join("modified"), b"managed").unwrap();
    let ids = [fourth, third, second, first].map(|receipt| receipt.receipt_id);
    fixture.manager.uninstall_chain(&ids, &stopped, &FileCancellation::default(), &Default::default()).unwrap();
    assert_eq!(fs::read(fixture.root.join(ORIGINAL)).unwrap(), b"new external original");
    assert_eq!(fs::read(fixture.root.join(V1)).unwrap(), b"v1");
    assert_eq!(fs::read(fixture.root.join("modified")).unwrap(), b"managed");
    assert!(!fixture.root.join(V2).exists());
    assert_eq!(transaction_bytes(&fixture.root, "backups"), 0);
    assert_eq!(transaction_bytes(&fixture.root, "saved"), 0);
}

#[test]
fn reapply_recovers_writes_and_prunes_to_the_same_commit_decision() {
    for crash in [1, 2, 3, 4, 7] {
        let fixture = Fixture::new();
        fs::write(fixture.root.join("overwritten"), b"external original").unwrap();
        let previous = fixture.install_files(&[("overwritten", b"old deployed"), ("mods/stale/main.dll", b"stale")]);
        let prepared = fixture.prepare_files(&[("mods/new/main.dll", b"new")]);
        assert!(matches!(fixture.manager.commit_with_crash(prepared, crash), Err(FileTransactionError::SimulatedCrash)));
        let manager = fixture.reopen_manager();
        let reports = manager.recover_incomplete(&stopped).unwrap();
        let active = manager.active_receipts_for_installation("install-1").unwrap();
        if crash == 7 {
            assert_eq!(reports[0].disposition, RecoveryDisposition::RecoveredCommitted);
            assert_eq!(active, [reports[0].receipt.clone().unwrap(), previous]);
            assert_eq!(fs::read(fixture.root.join("overwritten")).unwrap(), b"external original");
            assert_eq!(fs::read(fixture.root.join("mods/new/main.dll")).unwrap(), b"new");
            assert!(!fixture.root.join("mods/stale").exists());
            assert_eq!(transaction_bytes(&fixture.root, "backups"), 0);
        } else {
            assert_eq!(reports[0].disposition, RecoveryDisposition::RolledBack);
            assert_eq!(active, [previous]);
            assert_eq!(fs::read(fixture.root.join("overwritten")).unwrap(), b"old deployed");
            assert_eq!(fs::read(fixture.root.join("mods/stale/main.dll")).unwrap(), b"stale");
            assert!(!fixture.root.join("mods/new").exists());
        }
    }
}

#[cfg(unix)]
#[test]
fn reapply_preserves_a_stale_path_redirected_outside_the_game() {
    use std::os::unix::fs::symlink;

    let fixture = Fixture::new();
    let first = fixture.install_files(&[("mods/old/main.dll", b"installed")]);
    let outside = fixture._sandbox.path().join("other-mod");
    let old_mod = fixture.root.join("mods/old");
    fs::rename(&old_mod, &outside).unwrap();
    symlink(&outside, &old_mod).unwrap();

    let second = fixture.install_files(&[("new.dll", b"new")]);
    assert_eq!(second.pruned_files, [PrunedFile {
        relative_path: "mods/old/main.dll".to_owned(),
        disposition: PruneDisposition::PreservedModified,
    }]);
    fixture.manager.uninstall_chain(
        &[second.receipt_id, first.receipt_id], &stopped, &FileCancellation::default(), &Default::default(),
    ).unwrap();
    assert_eq!(fs::read_link(&old_mod).unwrap(), outside);
    assert_eq!(fs::read(outside.join("main.dll")).unwrap(), b"installed");
}

#[test]
fn committed_uninstall_lookup_recovers_exact_chain_result_without_replaying_files() {
    let fixture = Fixture::new();
    fs::write(fixture.root.join("shared"), b"original").unwrap();
    let oldest = fixture.install_files(&[("shared", b"first")]);
    let newest = fixture.install_files(&[("shared", b"second"), ("added", b"addition")]);
    let ids = vec![newest.receipt_id.clone(), oldest.receipt_id.clone()];
    assert_eq!(fixture.manager.committed_uninstall_result(&newest.receipt_id).unwrap(), None);
    assert!(!fixture.manager.has_unresolved_for_installation("install-1").unwrap());
    let cancellation = FileCancellation::default();
    assert!(matches!(
        fixture.manager.uninstall_chain_internal(&ids, &stopped, &cancellation, &Default::default(), Some(4), Some(1)),
        Err(FileTransactionError::SimulatedCrash)
    ));
    let manager = fixture.reopen_manager();
    assert!(manager.has_unresolved_for_installation("install-1").unwrap());
    assert!(!manager.has_unresolved_for_installation("other-installation").unwrap());
    assert_eq!(manager.committed_uninstall_result(&newest.receipt_id).unwrap(), None);
    assert_eq!(manager.recover_incomplete(&stopped).unwrap()[0].disposition, RecoveryDisposition::RecoveredCommitted);
    let expected = UninstallChainReport {
        processed_receipt_ids: ids, disposition: UninstallDisposition::Completed,
        restored: vec!["shared".to_owned()], removed: vec!["added".to_owned()],
        preserved_modified: Vec::new(), missing: Vec::new(), foreign_files_untouched: true,
        cancel_requested_during_commit: true,
    };
    assert_eq!(manager.committed_uninstall_result(&newest.receipt_id).unwrap(), Some(expected.clone()));
    assert_eq!(manager.committed_uninstall_result(&oldest.receipt_id).unwrap(), None);
    assert_eq!(manager.committed_uninstall_result("unknown-receipt").unwrap(), None);
    // A completed job replay must not perform a second uninstall or undo later user edits.
    fs::write(fixture.root.join("shared"), b"later-user-edit").unwrap();
    fs::write(fixture.root.join("added"), b"later-user-file").unwrap();
    assert_eq!(manager.committed_uninstall_result(&newest.receipt_id).unwrap(), Some(expected));
    assert_eq!(fs::read(fixture.root.join("shared")).unwrap(), b"later-user-edit");
    assert_eq!(fs::read(fixture.root.join("added")).unwrap(), b"later-user-file");
}
