use super::*;
use std::collections::{hash_map::Entry, HashSet};

pub(super) struct TrackedFile<'a> {
    pub relative: PathBuf,
    pub newest: &'a ReceiptFile,
    pub oldest: &'a ReceiptFile,
    pub source: &'a InstallReceipt,
    pub discard_original: bool,
}

// A retire record ends the ownership history of one path, not of its whole receipt.
// A later installation of that path starts a new history with a new original.
pub(super) fn tracked_files<'a>(
    receipts: &'a [InstallReceipt],
    prior_discards: &PriorOriginalDiscards,
) -> Result<Vec<TrackedFile<'a>>, FileTransactionError> {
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
                            discard_original: false,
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
    for file in &mut files {
        file.discard_original = file.oldest.discard_original
            || prior_discards.get(&file.source.receipt_id)
                .is_some_and(|paths| paths.contains(&file.oldest.relative_path));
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

enum Source<'a> {
    Artifact(&'a ArtifactGrant),
    Original { file: &'a TrackedFile<'a>, backup: PathBuf, size: u64 },
}

#[derive(Default)]
pub(super) struct Staging<'a> {
    copies: Vec<(usize, Source<'a>)>,
}

impl<'a> Staging<'a> {
    pub fn artifact(&mut self, index: usize, grant: &'a ArtifactGrant) {
        self.copies.push((index, Source::Artifact(grant)));
    }

    pub fn original(
        &mut self,
        root: &Path,
        index: usize,
        file: &'a TrackedFile<'a>,
    ) -> Result<Option<(String, u64)>, FileTransactionError> {
        if file.discard_original {
            return Ok(None);
        }
        let Some(digest) = &file.oldest.before_digest else {
            return Ok(None);
        };
        let relative = Path::new(TARGET_TRANSACTION_DIR)
            .join(checked_relative_path(&file.source.transaction_id)?)
            .join(checked_relative_path(file.oldest.backup_relative_path.as_deref()
                .ok_or_else(|| invalid_original(file))?)?);
        validate_existing_ancestors(root, &relative)?;
        let backup = root.join(relative);
        let metadata = target_metadata(&backup)?
            .filter(|metadata| metadata.is_file() && mode(metadata) == file.oldest.original_mode)
            .ok_or_else(|| invalid_original(file))?;
        let size = metadata.len();
        self.copies.push((index, Source::Original { file, backup, size }));
        Ok(Some((digest.clone(), size)))
    }

    // All copies coexist before the first mutation. Backups and saved files
    // are same-volume renames, not additional copies.
    fn required_bytes(&self) -> Result<u64, FileTransactionError> {
        self.copies.iter().try_fold(0_u64, |total, (_, source)| {
            let size = match source {
                Source::Artifact(grant) => grant.descriptor.size,
                Source::Original { size, .. } => *size,
            };
            total.checked_add(size).ok_or_else(|| {
                FileTransactionError::InvalidRequest("required byte count overflow".to_owned())
            })
        })
    }

    pub fn execute(self, root: &Path, area: &Path) -> Result<(), FileTransactionError> {
        let required = self.required_bytes()?;
        let available = fs2::available_space(root).map_err(|source| io_error(root, source))?;
        if available < required {
            return Err(FileTransactionError::InsufficientSpace {
                path: root.to_owned(), required, available,
            });
        }
        for (index, source) in self.copies {
            let destination = area.join(format!("staged/{index:08}"));
            match source {
                Source::Artifact(grant) => {
                    let (digest, size) = copy_and_hash(&mut grant.open_read()?, &destination)?;
                    if digest != grant.descriptor.digest || size != grant.descriptor.size {
                        return Err(FileTransactionError::TargetMismatch {
                            path: grant.descriptor.path.clone(),
                            reason: "artifact grant bytes changed".to_owned(),
                        });
                    }
                }
                Source::Original { file, backup, size } => {
                    validate_existing_ancestors(root, backup.strip_prefix(root)
                        .map_err(|_| invalid_original(file))?)?;
                    if !matches!(target_metadata(&backup)?, Some(metadata) if metadata.is_file() && metadata.len() == size) {
                        return Err(invalid_original(file));
                    }
                    let mut input = File::open(&backup).map_err(|source| io_error(&backup, source))?;
                    let (actual, copied) = copy_and_hash(&mut input, &destination)?;
                    if Some(&actual) != file.oldest.before_digest.as_ref() || copied != size {
                        return Err(invalid_original(file));
                    }
                    set_mode(&destination, file.oldest.original_mode)?;
                    sync_file(&destination)?;
                }
            }
        }
        Ok(())
    }
}

fn invalid_original(file: &TrackedFile<'_>) -> FileTransactionError {
    FileTransactionError::RecoveryRequired {
        transaction_id: file.source.transaction_id.clone(),
        reason: format!("owned backup for {} is missing or changed", file.oldest.relative_path),
        source: None,
    }
}

pub(super) fn plan_prune<'a>(
    root: &Path,
    receipts: &[InstallReceipt],
    tracked: &'a [TrackedFile<'a>],
    desired: &HashMap<String, PathBuf>,
    entries: &mut Vec<JournalEntry>,
    staging: &mut Staging<'a>,
) -> Result<(Vec<PrunedFile>, Vec<String>), FileTransactionError> {
    let mut preserved = Vec::new();
    let mut directories = BTreeSet::new();
    let owned_dirs: HashSet<&str> = receipts
        .iter()
        .flat_map(|receipt| &receipt.files)
        .flat_map(|file| file.created_parent_dirs.iter().map(String::as_str))
        .collect();
    for file in tracked {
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
                    && mode(&metadata) == file.newest.installed_mode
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
            match staging.original(root, index, file)? {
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
            discard_original: file.discard_original,
            backup_relative_path: Some(format!("backups/{index:08}")),
            original_mode,
            install_mode: if file.discard_original { None } else { file.oldest.original_mode },
            created_parent_dirs: Vec::new(),
            state: EntryState::Prepared,
        });
    }
    Ok((preserved, directories.into_iter().collect()))
}
