use super::uninstall::{Phase, Snapshot, UninstallJournal};
use super::*;
use std::collections::HashSet;

/// Only journal-owned backups and uninstall quarantines, not the whole game directory.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct TransactionCleanup {
    pub files: u64,
    pub bytes: u64,
    pub retained_bytes: u64,
}

impl FileTransactionManager {
    pub fn transaction_roots(&self) -> Result<Vec<PathBuf>, FileTransactionError> {
        let connection = self.database.connection()?;
        let mut statement = connection.prepare(
            "SELECT DISTINCT root_path FROM file_transactions WHERE state != 'rolled-back' ORDER BY root_path",
        )?;
        let paths = statement.query_map([], |row| row.get::<_, String>(0).map(PathBuf::from))?;
        Ok(paths.collect::<Result<_, _>>()?)
    }

    pub fn preview_cleanup(&self, root: &Path) -> Result<TransactionCleanup, FileTransactionError> {
        self.inspect_history(root, false)
    }

    /// Rebuild the proof under the physical-root lock. A preview never authorizes a deletion.
    pub fn cleanup_history(&self, root: &Path) -> Result<TransactionCleanup, FileTransactionError> {
        self.inspect_history(root, true)
    }

    fn inspect_history(
        &self,
        root: &Path,
        remove: bool,
    ) -> Result<TransactionCleanup, FileTransactionError> {
        if target_metadata(root)?.is_none() {
            return Err(inconsistent());
        }
        let root = canonical_directory(root)?;
        let identity = physical_root_identity(&root)?;
        let _lock = self.acquire_root_lock(&identity)?;
        self.sweep(&root, &identity, None, remove)
    }

    pub(super) fn finish_install(&self, journal: &FileTransactionJournal) {
        let root = Path::new(&journal.root_path);
        if journal.cleanup_pending {
            self.finish_cleanup(root, &journal.root_identity, &journal.transaction_id);
        }
        remove_empty_dirs(root, &journal.pruned_parent_dirs);
    }

    // Called with the root locked. Automatic cleanup is deliberately limited to this
    // decision's own rollback bytes and originals it has just restored, never old debris.
    pub(super) fn finish_cleanup(&self, root: &Path, identity: &str, id: &str) {
        if self.sweep(root, identity, Some(id), true).is_ok() {
            if let Ok(connection) = self.database.connection() {
                let _ = connection.execute(
                    "UPDATE file_transactions SET journal_json=json_remove(journal_json,'$.cleanupPending')
                     WHERE transaction_id=?1 AND state='committed'",
                    [id],
                );
            }
        }
    }

    // A crash between the atomic DB decision and the best-effort sweep leaves a bit
    // in the existing journal. Legacy journals have no such opt-in.
    pub(super) fn resume_cleanup(&self) {
        let pending = (|| -> Result<Vec<(String, String, String)>, FileTransactionError> {
            let connection = self.database.connection()?;
            let mut statement = connection.prepare(
                "SELECT transaction_id,root_identity,root_path FROM file_transactions
                 WHERE state='committed' AND json_extract(journal_json,'$.cleanupPending')=1",
            )?;
            let rows =
                statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })();
        if let Ok(rows) = pending {
            for (id, identity, path) in rows {
                if let Ok(_lock) = self.acquire_root_lock(&identity) {
                    self.finish_cleanup(Path::new(&path), &identity, &id);
                }
            }
        }
    }

    fn sweep(
        &self,
        root: &Path,
        identity: &str,
        only: Option<&str>,
        remove: bool,
    ) -> Result<TransactionCleanup, FileTransactionError> {
        if canonical_directory(root)? != root || physical_root_identity(root)? != identity {
            return Err(inconsistent());
        }
        self.ensure_no_active_transaction(identity)?;
        let decisions = {
            let connection = self.database.connection()?;
            // A missing transaction must not turn a later backup into the original.
            let broken: bool = connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM install_receipts i WHERE i.root_identity=?1
                 AND NOT EXISTS(SELECT 1 FROM file_transactions t WHERE t.transaction_id=i.receipt_id
                   AND t.root_identity=i.root_identity AND t.kind='install' AND t.state='committed'))",
                [identity], |row| row.get(0),
            )?;
            if broken {
                return Err(inconsistent());
            }
            let mut statement = connection.prepare(
                "SELECT t.transaction_id,t.kind,t.installation_id,t.owner_scope,t.root_path,t.journal_json,
                        i.state,i.receipt_json
                 FROM file_transactions t LEFT JOIN install_receipts i ON i.receipt_id=t.transaction_id
                   AND i.installation_id=t.installation_id AND i.owner_scope=t.owner_scope
                   AND i.root_identity=t.root_identity AND i.receipt_json=t.receipt_json
                 WHERE t.root_identity=?1 AND t.state='committed'
                   AND (?2 IS NULL OR t.rowid > COALESCE((SELECT MAX(rowid) FROM file_transactions
                       WHERE root_identity=?1 AND kind='uninstall' AND state='committed' AND transaction_id!=?2),0))
                 ORDER BY t.rowid",
            )?;
            let rows = statement.query_map(params![identity, only], |row| {
                Ok(Decision {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    installation: row.get(2)?,
                    owner: row.get(3)?,
                    root: row.get(4)?,
                    journal: row.get(5)?,
                    state: row.get(6)?,
                    receipt: row.get(7)?,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let last = decisions.last().ok_or_else(inconsistent)?;
        if only.is_some_and(|id| id != last.id) {
            // An older failed sweep may no longer assume it describes the live targets.
            return Ok(TransactionCleanup::default());
        }
        let mut history = History::default();
        let mut chain = Vec::new();
        let mut scope = None;
        for row in &decisions {
            let selected = only.is_none() || only == Some(&row.id);
            if Path::new(&row.root) != root || !transaction_id(&row.id) {
                return Err(inconsistent());
            }
            match row.kind.as_str() {
                "install" => {
                    let state = row.state.as_deref().ok_or_else(inconsistent)?;
                    let next = (&row.installation, &row.owner, state);
                    if scope.replace(next).is_some_and(|previous| previous != next) {
                        return Err(inconsistent());
                    }
                    let journal: FileTransactionJournal = serde_json::from_str(&row.journal)?;
                    if journal.state != FileTransactionState::Committed
                        || journal.transaction_id != row.id
                        || journal.installation_id != row.installation
                        || journal.owner_scope != row.owner
                        || journal.root_path != row.root
                        || journal.root_identity != identity
                    {
                        return Err(inconsistent());
                    }
                    let receipt = read_decision(&journal)?;
                    if receipt
                        != serde_json::from_str::<InstallReceipt>(
                            row.receipt.as_deref().ok_or_else(inconsistent)?,
                        )?
                    {
                        return Err(inconsistent());
                    }
                    chain.push(&row.id);
                    history.install(&journal, receipt, selected)?;
                }
                "uninstall" => {
                    let journal: UninstallJournal = serde_json::from_str(&row.journal)?;
                    let disk: UninstallJournal =
                        serde_json::from_slice(&decision_bytes(root, &row.id, "uninstall.json")?)?;
                    let state = if journal
                        .entries
                        .iter()
                        .any(|e| !e.mutate && e.before != Snapshot::Missing)
                    {
                        "uninstalled-preserved"
                    } else {
                        "uninstalled"
                    };
                    if scope.take() != Some((&row.installation, &row.owner, state))
                        || journal.schema_version != 1
                        || !journal.commit_decided
                        || journal.state != FileTransactionState::Committed
                        || journal.transaction_id != row.id
                        || journal.installation_id != row.installation
                        || journal.owner_scope != row.owner
                        || journal.root_path != row.root
                        || journal.root_identity != identity
                        || journal.receipt_ids.iter().ne(chain.drain(..).rev())
                        || !disk.commit_decided
                        || disk.schema_version != 1
                        || disk.transaction_id != row.id
                        || disk.root_identity != identity
                        || disk.root_path != row.root
                        || disk.installation_id != row.installation
                        || disk.owner_scope != row.owner
                        || disk.receipt_ids != journal.receipt_ids
                        || disk.entries != journal.entries
                    {
                        return Err(inconsistent());
                    }
                    history.uninstall(journal, selected)?;
                }
                _ => return Err(inconsistent()),
            }
        }
        if scope.is_some_and(|(_, _, state)| state != "active") {
            return Err(inconsistent());
        }
        let mut report = TransactionCleanup::default();
        for segment in history.active.into_values().chain(history.retired) {
            if only.is_some() && segment.intermediate.is_empty() {
                continue;
            }
            segment.inspect(root, remove, &mut report)?;
        }
        Ok(report)
    }
}

struct Decision {
    id: String,
    kind: String,
    installation: String,
    owner: String,
    root: String,
    journal: String,
    state: Option<String>,
    receipt: Option<String>,
}

fn inconsistent() -> FileTransactionError {
    FileTransactionError::InvalidRequest(
        "transaction history or physical root does not match its receipts".to_owned(),
    )
}

fn transaction_id(value: &str) -> bool {
    Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value)
}

pub(super) fn decision_bytes(
    root: &Path,
    id: &str,
    name: &str,
) -> Result<Vec<u8>, FileTransactionError> {
    if !transaction_id(id) {
        return Err(inconsistent());
    }
    let relative = Path::new(TARGET_TRANSACTION_DIR).join(id).join(name);
    regular_file(root, &relative)?.ok_or_else(inconsistent)?;
    let path = root.join(relative);
    fs::read(&path).map_err(|source| io_error(path, source))
}

/// Both recovery and collection require a complete durable marker and the exact
/// decision produced by this journal, including skipped files and retirements.
pub(super) fn read_decision(
    journal: &FileTransactionJournal,
) -> Result<InstallReceipt, FileTransactionError> {
    let root = Path::new(&journal.root_path);
    let id = &journal.transaction_id;
    if journal.schema_version != 1
        || !transaction_id(id)
        || journal.receipt_id != *id
        || decision_bytes(root, id, "COMMITTED")? != COMMIT_MARKER
    {
        return Err(inconsistent());
    }
    let receipt: InstallReceipt =
        serde_json::from_slice(&decision_bytes(root, id, "receipt.json")?)?;
    if receipt.schema_version != 1
        || receipt.transaction_id != *id
        || receipt.receipt_id != *id
        || receipt.root_identity != journal.root_identity
        || receipt.root_path != journal.root_path
        || receipt.installation_id != journal.installation_id
        || receipt.owner_scope != journal.owner_scope
        || receipt.plan_hash != journal.plan_hash
        || receipt.module_lock_digest != journal.module_lock_digest
        || receipt.game_fingerprint != journal.game_fingerprint
        || receipt.profile_revision != journal.profile_revision
        || !receipt.pruned_files.starts_with(&journal.preserved_prunes)
    {
        return Err(inconsistent());
    }
    let mut files = receipt.files.iter();
    let mut prunes = receipt.pruned_files[journal.preserved_prunes.len()..].iter();
    let mut paths = HashSet::new();
    for preserved in &journal.preserved_prunes {
        if !matches!(
            preserved.disposition,
            PruneDisposition::Missing | PruneDisposition::PreservedModified
        ) || !paths.insert(path_identity_key(&checked_relative_path(
            &preserved.relative_path,
        )?)) {
            return Err(inconsistent());
        }
    }
    for (index, entry) in journal.entries.iter().enumerate() {
        if entry.state != EntryState::Verified
            || !paths.insert(path_identity_key(&checked_relative_path(
                &entry.relative_path,
            )?))
            || !entry.paths_match(index)
        {
            return Err(inconsistent());
        }
        if entry.retires_path {
            let prune = prunes.next().ok_or_else(inconsistent)?;
            let disposition = if entry.after_digest.is_some() {
                PruneDisposition::Restored
            } else {
                PruneDisposition::Removed
            };
            if prune.relative_path != entry.relative_path
                || prune.disposition != disposition
                || entry.before_digest.is_none()
                || entry.staged_relative_path.is_some() != entry.after_digest.is_some()
                || (entry.discard_original && entry.after_digest.is_some())
            {
                return Err(inconsistent());
            }
        } else {
            let file = files.next().ok_or_else(inconsistent)?;
            if file.relative_path != entry.relative_path
                || file.owner != entry.owner
                || file.before_digest != entry.before_digest
                || Some(&file.installed_digest) != entry.after_digest.as_ref()
                || file.backup_relative_path != entry.backup_relative_path
                || file.discard_original != entry.discard_original
                || (file.discard_original && file.backup_relative_path.is_none())
                || file.original_mode != entry.original_mode
                || file.created_parent_dirs != entry.created_parent_dirs
                || (file.requested_mode.is_some() && file.requested_mode != entry.install_mode)
            {
                return Err(inconsistent());
            }
        }
    }
    if files.next().is_some() || prunes.next().is_some() {
        return Err(inconsistent());
    }
    Ok(receipt)
}

#[derive(Default)]
struct History {
    active: HashMap<String, Segment>,
    retired: Vec<Segment>,
}

struct Backup {
    relative: PathBuf,
    expected: Snapshot,
}

struct Segment {
    relative: PathBuf,
    current: Snapshot,
    original: Option<Backup>,
    intermediate: Vec<Backup>,
    trusted: bool,
    restored: bool,
}

fn expected(digest: Option<String>, mode: Option<u32>) -> Snapshot {
    match digest {
        Some(digest) => Snapshot::File { digest, mode },
        None => Snapshot::Missing,
    }
}

impl History {
    fn install(
        &mut self,
        journal: &FileTransactionJournal,
        receipt: InstallReceipt,
        selected: bool,
    ) -> Result<(), FileTransactionError> {
        let area = Path::new(TARGET_TRANSACTION_DIR).join(&journal.transaction_id);
        for file in receipt.files {
            let relative = checked_relative_path(&file.relative_path)?;
            let key = path_identity_key(&relative);
            let before = expected(file.before_digest, file.original_mode);
            let after = Snapshot::File {
                digest: file.installed_digest,
                mode: file.installed_mode,
            };
            if let Some(segment) = self.active.get_mut(&key) {
                segment.trusted &= segment.relative == relative && before == segment.current;
                if let Some(backup) = file.backup_relative_path.filter(|_| selected) {
                    segment.intermediate.push(Backup {
                        relative: area.join(backup),
                        expected: before,
                    });
                }
                segment.current = after;
            } else {
                if file.backup_relative_path.is_some() != (before != Snapshot::Missing) {
                    return Err(inconsistent());
                }
                let mut original = file.backup_relative_path.map(|p| Backup {
                    relative: area.join(p),
                    expected: before,
                });
                let mut intermediate = Vec::new();
                if file.discard_original {
                    // Until the commit decision, this backup is still needed for rollback.
                    intermediate.extend(original.take().filter(|_| selected));
                }
                self.active.insert(
                    key,
                    Segment {
                        relative,
                        current: after,
                        trusted: true,
                        restored: false,
                        intermediate,
                        original,
                    },
                );
            }
        }
        for preserved in &journal.preserved_prunes {
            let mut segment = self.take(&preserved.relative_path)?;
            segment.trusted = false;
            if selected {
                self.retired.push(segment);
            }
        }
        for entry in journal.entries.iter().filter(|entry| entry.retires_path) {
            let segment = self.take(&entry.relative_path)?;
            if selected {
                let backup = entry
                    .backup_relative_path
                    .as_ref()
                    .ok_or_else(inconsistent)?;
                self.retired.push(segment.retire(
                    area.join(backup),
                    expected(entry.before_digest.clone(), entry.original_mode),
                    expected(entry.after_digest.clone(), entry.install_mode),
                    entry.discard_original,
                ));
            }
        }
        Ok(())
    }

    fn take(&mut self, path: &str) -> Result<Segment, FileTransactionError> {
        let relative = checked_relative_path(path)?;
        self.active
            .remove(&path_identity_key(&relative))
            .filter(|s| s.relative == relative)
            .ok_or_else(inconsistent)
    }

    fn uninstall(
        &mut self,
        journal: UninstallJournal,
        selected: bool,
    ) -> Result<(), FileTransactionError> {
        let area = Path::new(TARGET_TRANSACTION_DIR).join(journal.transaction_id);
        for (index, entry) in journal.entries.into_iter().enumerate() {
            if entry.phase != Phase::Verified
                || entry.saved_relative_path != format!("saved/{index:08}")
                || entry.staged_relative_path != format!("staged/{index:08}")
            {
                return Err(inconsistent());
            }
            let mut segment = self.take(&entry.relative_path)?;
            if !selected {
                continue;
            }
            if entry.mutate {
                segment = segment.retire(
                    area.join(entry.saved_relative_path),
                    entry.before,
                    entry.desired,
                    entry.discard_original,
                );
            } else {
                segment.trusted = false;
            }
            self.retired.push(segment);
        }
        if !self.active.is_empty() {
            return Err(inconsistent());
        }
        Ok(())
    }
}

impl Segment {
    fn retire(mut self, path: PathBuf, before: Snapshot, desired: Snapshot, discard_original: bool) -> Self {
        if discard_original && desired == Snapshot::Missing {
            // A pre-fix receipt may have kept an approved takeover backup as an original.
            self.intermediate.extend(self.original.take());
        }
        self.trusted &= before == self.current
            && match &self.original {
                Some(original) => desired == original.expected,
                None => desired == Snapshot::Missing,
            };
        self.intermediate.push(Backup {
            relative: path,
            expected: before,
        });
        self.current = desired;
        self.restored = true;
        self
    }

    fn inspect(
        self,
        root: &Path,
        remove: bool,
        report: &mut TransactionCleanup,
    ) -> Result<(), FileTransactionError> {
        // Most historical paths no longer have any bytes to release; do not
        // hash the game or its original unless an actual candidate exists.
        let mut trusted = None;
        // The original is considered last, only after an independently verified restoration.
        let count = self.intermediate.len();
        for (index, backup) in self.intermediate.iter().chain(&self.original).enumerate() {
            let metadata = match regular_file(root, &backup.relative) {
                Ok(Some(metadata)) => metadata,
                Ok(None) | Err(FileTransactionError::TargetMismatch { .. }) => continue,
                Err(error) => return Err(error),
            };
            let eligible = (index < count || self.restored)
                && *trusted.get_or_insert_with(|| {
                    self.trusted
                        && matches_snapshot(root, &self.relative, &self.current)
                        && (self.restored
                            || self.original.as_ref().map_or(true, |original| {
                                matches_snapshot(root, &original.relative, &original.expected)
                            }))
                })
                && matches_snapshot(root, &backup.relative, &backup.expected);
            let path = root.join(&backup.relative);
            if eligible && (!remove || fs::remove_file(&path).is_ok()) {
                if remove {
                    let _ = sync_parent(&path);
                }
                report.files += 1;
                report.bytes += metadata.len();
            } else {
                report.retained_bytes += metadata.len();
            }
        }
        Ok(())
    }
}

fn matches_snapshot(root: &Path, relative: &Path, expected: &Snapshot) -> bool {
    match (regular_file(root, relative), expected) {
        (Ok(None), Snapshot::Missing) => true,
        (
            Ok(Some(metadata)),
            Snapshot::File {
                digest,
                mode: permissions,
            },
        ) if mode(&metadata) == *permissions => {
            hash_file(&root.join(relative)).is_ok_and(|actual| actual == *digest)
        }
        _ => false,
    }
}

fn regular_file(
    root: &Path,
    relative: &Path,
) -> Result<Option<fs::Metadata>, FileTransactionError> {
    validate_existing_ancestors(root, relative)?;
    let path = root.join(relative);
    let Some(metadata) = target_metadata(&path)? else {
        return Ok(None);
    };
    if !mintcat_runtime_kernel::is_private_file(&path, &metadata)
        .map_err(|source| io_error(&path, source))?
    {
        return Err(FileTransactionError::TargetMismatch {
            path: relative.display().to_string(),
            reason: "not a private regular file".to_owned(),
        });
    }
    ensure_same_filesystem(root, &path)?;
    Ok(Some(metadata))
}
