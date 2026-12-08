use super::*;
use std::collections::{hash_map::Entry, BTreeSet, HashSet};

pub(super) struct TrackedFile<'a> {
    pub relative: PathBuf,
    pub newest: &'a ReceiptFile,
    pub oldest: &'a ReceiptFile,
    pub source: &'a InstallReceipt,
}

// A retire record ends the ownership history of one path, not of its whole receipt.
// A later installation of that path starts a new history with a new original.
pub(super) fn tracked_files(
    receipts: &[InstallReceipt],
) -> Result<Vec<TrackedFile<'_>>, FileTransactionError> {
    let mut files: Vec<TrackedFile<'_>> = Vec::new();
    let mut by_path = HashMap::<String, (usize, Option<usize>)>::new();
    for (receipt_index, receipt) in receipts.iter().enumerate() {
        let changes = receipt
            .files
            .iter()
            .map(|file| (&file.relative_path, Some(file)))
            .chain(
                receipt
                    .pruned_files
                    .iter()
                    .map(|file| (&file.relative_path, None)),
            );
        for (path, file) in changes {
            let relative = checked_relative_path(path)?;
            match by_path.entry(path_identity_key(&relative)) {
                Entry::Vacant(slot) => {
                    let index = file.map(|file| {
                        let index = files.len();
                        files.push(TrackedFile {
                            relative,
                            newest: file,
                            oldest: file,
                            source: receipt,
                        });
                        index
                    });
                    slot.insert((receipt_index, index));
                }
                Entry::Occupied(mut slot) => {
                    let (last_receipt, tracked) = slot.get_mut();
                    if *last_receipt == receipt_index {
                        return Err(FileTransactionError::DuplicateTarget(path.clone()));
                    }
                    *last_receipt = receipt_index;
                    if let Some(file) = file {
                        if let Some(index) = *tracked {
                            let target = &mut files[index];
                            if target.relative != relative {
                                return Err(FileTransactionError::DuplicateTarget(path.clone()));
                            }
                            target.oldest = file;
                            target.source = receipt;
                        }
                    } else {
                        *tracked = None;
                    }
                }
            }
        }
    }
    Ok(files)
}

impl FileTransactionManager {
    pub(super) fn validate_receipt_scope(
        &self,
        installation_id: &str,
        owner_scope: &str,
        root: &Path,
        root_identity: &str,
        receipts: &[InstallReceipt],
    ) -> Result<(), FileTransactionError> {
        for receipt in receipts {
            if receipt.installation_id != installation_id
                || receipt.owner_scope != owner_scope
                || receipt.root_identity != root_identity
                || (Path::new(&receipt.root_path) != root
                    && physical_root_identity(Path::new(&receipt.root_path))? != root_identity)
            {
                return Err(FileTransactionError::InvalidRequest(
                    "receipt chain ownership or physical root differs".to_owned(),
                ));
            }
        }
        let foreign_owner: bool = self.database.connection()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM install_receipts WHERE root_identity = ?1 AND state = 'active' AND installation_id != ?2)",
            params![root_identity, installation_id], |row| row.get(0),
        )?;
        if foreign_owner {
            return Err(FileTransactionError::InvalidRequest(
                "root has active receipts from another installation".to_owned(),
            ));
        }
        Ok(())
    }
}

pub(super) fn stage_original(
    root: &Path,
    file: &TrackedFile<'_>,
    staged: &Path,
) -> Result<Option<(String, u64)>, FileTransactionError> {
    let Some(digest) = &file.oldest.before_digest else {
        return Ok(None);
    };
    let backup_relative = file.oldest.backup_relative_path.as_deref().ok_or_else(|| {
        FileTransactionError::InvalidRequest("original digest has no owned backup".to_owned())
    })?;
    let relative = Path::new(TARGET_TRANSACTION_DIR)
        .join(checked_relative_path(&file.source.transaction_id)?)
        .join(checked_relative_path(backup_relative)?);
    validate_existing_ancestors(root, &relative)?;
    let backup = root.join(relative);
    let invalid = || FileTransactionError::RecoveryRequired {
        transaction_id: file.source.transaction_id.clone(),
        reason: format!(
            "owned backup for {} is missing or changed",
            file.oldest.relative_path
        ),
    };
    let Some(metadata) = target_metadata(&backup)?.filter(|metadata| metadata.is_file()) else {
        return Err(invalid());
    };
    let required = metadata.len();
    let available = fs2::available_space(root).map_err(|source| io_error(root, source))?;
    if available < required {
        return Err(FileTransactionError::InsufficientSpace {
            required,
            available,
        });
    }
    let mut input = File::open(&backup).map_err(|source| io_error(&backup, source))?;
    let (actual, size) = copy_and_hash(&mut input, staged)?;
    if actual != *digest {
        return Err(invalid());
    }
    set_mode(staged, file.oldest.original_mode)?;
    sync_file(staged)?;
    Ok(Some((actual, size)))
}

pub(super) fn stage_prune(
    root: &Path,
    area: &Path,
    receipts: &[InstallReceipt],
    desired: &HashMap<String, PathBuf>,
    entries: &mut Vec<JournalEntry>,
) -> Result<(Vec<PrunedFile>, Vec<String>), FileTransactionError> {
    let mut preserved = Vec::new();
    let mut directories = BTreeSet::new();
    let owned_dirs: HashSet<&str> = receipts
        .iter()
        .flat_map(|receipt| &receipt.files)
        .flat_map(|file| file.created_parent_dirs.iter().map(String::as_str))
        .collect();
    for file in tracked_files(receipts)? {
        if let Some(target) = desired.get(&path_identity_key(&file.relative)) {
            if *target != file.relative {
                return Err(FileTransactionError::DuplicateTarget(
                    file.newest.relative_path.clone(),
                ));
            }
            continue;
        }
        let preserved_file = |disposition| PrunedFile {
            relative_path: file.newest.relative_path.clone(),
            disposition,
        };
        match validate_existing_ancestors(root, &file.relative) {
            Ok(()) => {}
            Err(FileTransactionError::TargetMismatch { .. }) => {
                preserved.push(preserved_file(PruneDisposition::PreservedModified));
                continue;
            }
            Err(error) => return Err(error),
        }
        let target = root.join(&file.relative);
        let current_mode = match fs::symlink_metadata(&target) {
            Ok(metadata)
                if metadata.is_file()
                    && !is_link_or_reparse(&metadata)
                    && hash_file(&target)? == file.newest.installed_digest =>
            {
                Some(mode(&metadata))
            }
            Ok(_) => {
                preserved.push(preserved_file(PruneDisposition::PreservedModified));
                continue;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                preserved.push(preserved_file(PruneDisposition::Missing));
                None
            }
            Err(source) => return Err(io_error(&target, source)),
        };
        for parent in file
            .relative
            .ancestors()
            .skip(1)
            .filter(|p| !p.as_os_str().is_empty())
        {
            let relative = relative_path_string(parent);
            if owned_dirs.contains(relative.as_str()) {
                directories.insert(relative);
            }
        }
        let Some(original_mode) = current_mode else {
            continue;
        };
        let index = entries.len();
        let staged = format!("staged/{index:08}");
        let (after_digest, after_size, staged_relative_path) =
            match stage_original(root, &file, &area.join(&staged))? {
                Some((digest, size)) => (Some(digest), size, Some(staged)),
                None => (None, 0, None),
            };
        entries.push(JournalEntry {
            relative_path: file.newest.relative_path.clone(),
            owner: file.newest.owner.clone(),
            before_digest: Some(file.newest.installed_digest.clone()),
            after_digest,
            after_size,
            staged_relative_path,
            retires_path: true,
            backup_relative_path: Some(format!("backups/{index:08}")),
            original_mode,
            install_mode: file.oldest.original_mode,
            created_parent_dirs: Vec::new(),
            state: EntryState::Prepared,
        });
    }
    Ok((preserved, directories.into_iter().collect()))
}

// Only after the commit decision: directories may be needed for rollback, and
// the quarantined bytes are rollback material, not originals in the new receipt.
pub(super) fn finish_prune(journal: &FileTransactionJournal, root: &Path) {
    for entry in journal.entries.iter().filter(|entry| entry.retires_path) {
        let Some(backup) = entry
            .backup_relative_path
            .as_deref()
            .and_then(|path| checked_relative_path(path).ok())
        else {
            continue;
        };
        let relative = Path::new(TARGET_TRANSACTION_DIR)
            .join(&journal.transaction_id)
            .join(backup);
        if validate_existing_ancestors(root, &relative).is_ok() {
            let path = root.join(relative);
            if fs::remove_file(&path).is_ok() {
                let _ = sync_parent(&path);
            }
        }
    }
    remove_empty_dirs(root, &journal.pruned_parent_dirs);
}
