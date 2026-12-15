use std::{collections::{BTreeSet, HashSet}, fs::File, path::Path, sync::{Arc, Mutex}, time::Duration};
use mintcat_runtime_artifacts::ArtifactGrant;
use mintcat_runtime_kernel::RuntimeLayout;
use mintcat_sdk::*;
use serde_json::Value;
use crate::*;

/// Daemon-owned single writer over the existing Library database and recovery fence.
#[derive(Clone, Debug)]
pub struct LibraryStore {
    owner: OwnerStore,
    writer: Arc<Mutex<()>>,
    artifacts_dir: std::path::PathBuf,
    cache_dir: std::path::PathBuf,
}
impl LibraryStore {
    pub fn open(layout: &RuntimeLayout) -> Result<Self, LibraryError> {
        Ok(Self {
            owner: OwnerStore::open(layout)?,
            writer: Arc::new(Mutex::new(())),
            artifacts_dir: layout.artifacts_dir.clone(),
            cache_dir: layout.cache_dir.clone(),
        })
    }
    pub fn open_for_recovery(layout: &RuntimeLayout) -> Result<Self, LibraryError> {
        let path = layout.config_dir.join("library.sqlite");
        if !path.exists() { return Self::open(layout); }
        Self::open_existing_read_only(layout)
    }
    /// Open an existing owner without initializing or migrating the database.
    pub fn open_existing_read_only(layout: &RuntimeLayout) -> Result<Self, LibraryError> {
        if !layout.initialized { return Err(LibraryError::UninitializedLayout); }
        let path = layout.config_dir.join("library.sqlite");
        Ok(Self {
            owner: OwnerStore::open_read_only(&path)?,
            writer: Arc::new(Mutex::new(())),
            artifacts_dir: layout.artifacts_dir.clone(),
            cache_dir: layout.cache_dir.clone(),
        })
    }
    pub fn resume_after_recovery(&self) -> Result<(), LibraryError> { self.owner.resume_after_recovery() }
    pub fn database_path(&self) -> &Path { self.owner.database_path() }
    pub fn write_epoch(&self) -> Result<u64, LibraryError> { crate::import_outcome::epoch(self.database_path()) }
    fn advance_epoch(&self) -> Result<(), LibraryError> {
        self.owner.ensure_writable()?;
        crate::import_outcome::advance(self.database_path())
    }
    pub fn import_legacy(&self, source: &Path, vault: &dyn CredentialVault) -> Result<crate::LegacyImportReport, LibraryError> {
        let _writer = self.writer.lock().map_err(|_| LibraryError::Poisoned)?;
        self.owner.ensure_writable()?;
        self.owner.import_legacy(source, vault)
    }
    pub fn import_legacy_checked(&self, source: &Path, expected_source_digest: &str, vault: Option<&dyn CredentialVault>) -> Result<crate::LegacyImportReport, LibraryError> {
        let _writer = self.writer.lock().map_err(|_| LibraryError::Poisoned)?;
        self.owner.ensure_writable()?;
        self.owner.import_legacy_checked(source, expected_source_digest, vault)
    }
    /// Replace the Library from a frozen SQLite source under the daemon's exclusive maintenance gate.
    /// Use the same operation ID for retries of one approval and a new ID for each new approval.
    pub fn replace_legacy_checked(
        &self, source: &Path, expected_source_digest: &str, expected_write_epoch: u64,
        operation_id: &str, vault: Option<&dyn CredentialVault>,
    ) -> Result<crate::LegacyImportReport, LibraryError> {
        let _writer = self.writer.lock().map_err(|_| LibraryError::Poisoned)?;
        self.owner.ensure_writable()?;
        self.owner.replace_legacy_checked(source, expected_source_digest, expected_write_epoch, operation_id, vault)
    }
    pub fn legacy_credential_refs(&self) -> Result<Vec<(String, String)>, LibraryError> {
        self.owner.legacy_credential_refs()
    }
    pub fn legacy_cache_candidates(
        &self,
        authorization: &LibraryAuthorization,
        profile_id: &str,
        expected_content_revision: u64,
    ) -> Result<Vec<LegacyCacheCandidate>, LibraryError> {
        self.owner.legacy_cache_candidates(authorization, profile_id, expected_content_revision, true)
    }

    pub fn restore_legacy_cache(
        &self,
        authorization: &LibraryAuthorization,
        profile_id: &str,
        expected_content_revision: u64,
        inputs: &[(LegacyCacheCandidate, ArtifactGrant)],
    ) -> Result<u64, LibraryError> {
        let _writer = self.writer.lock().map_err(|_| LibraryError::Poisoned)?;
        self.owner.restore_legacy_cache(
            authorization, profile_id, expected_content_revision, inputs,
            (&self.artifacts_dir, &self.cache_dir), None,
        ).map(|result| result.content_revision)
    }
    pub fn legacy_cache_hints(&self, authorization: &LibraryAuthorization, profile_id: &str) -> Result<Vec<String>, LibraryError> {
        self.owner.legacy_cache_hints(authorization, profile_id)
    }
    pub fn available_legacy_cache_candidates(
        &self, authorization: &LibraryAuthorization, profile_id: &str, revision: u64,
    ) -> Result<Vec<LegacyCacheCandidate>, LibraryError> {
        self.owner.legacy_cache_candidates(authorization, profile_id, revision, false)
    }
    pub fn previous_legacy_cache_restore(
        &self, authorization: &LibraryAuthorization, profile_id: &str, revision: u64, key: &str,
    ) -> Result<Option<crate::ApplyOperationResult>, LibraryError> {
        self.owner.previous_legacy_cache_restore(authorization, profile_id, revision, key)
    }
    pub fn restore_available_legacy_cache(
        &self, authorization: &LibraryAuthorization, profile_id: &str, revision: u64, key: &str,
        inputs: &[(LegacyCacheCandidate, ArtifactGrant)],
    ) -> Result<crate::ApplyOperationResult, LibraryError> {
        let _writer = self.writer.lock().map_err(|_| LibraryError::Poisoned)?;
        self.owner.restore_legacy_cache(authorization, profile_id, revision, inputs, (&self.artifacts_dir, &self.cache_dir), Some(key))
    }
    /// Freeze an approved legacy source (SQLite with committed WAL, or legacy v0.2/v0.3/v0.4 JSON/dir/ZIP) without writing the source.
    pub fn snapshot_legacy_source(source: &Path, target: &Path) -> Result<(), LibraryError> {
        if target.exists() { return Err(LibraryError::BackupExists(target.into())); }
        if crate::legacy_archive::is_sqlite_file(source) {
            return Self::snapshot_sqlite_database(source, target);
        }
        let dump = crate::legacy_archive::read_non_sqlite_legacy_dump(source)?;
        let encoded = crate::legacy_archive::serialize_frozen_envelope(&dump)?;
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(target)?;
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; file.set_permissions(std::fs::Permissions::from_mode(0o600))?; }
        std::io::Write::write_all(&mut file, &encoded)?;
        file.sync_all()?;
        Ok(())
    }
    /// Freeze committed SQLite pages (including WAL) without writing the source.
    pub fn snapshot_legacy_database(source: &Path, target: &Path) -> Result<(), LibraryError> {
        if target.exists() { return Err(LibraryError::BackupExists(target.into())); }
        if !crate::legacy_archive::is_sqlite_file(source) {
            return Err(LibraryError::UnsupportedBackup("replacement requires a legacy SQLite database".into()));
        }
        Self::snapshot_sqlite_database(source, target)
    }
    fn snapshot_sqlite_database(source: &Path, target: &Path) -> Result<(), LibraryError> {
        let reserve = std::fs::OpenOptions::new().write(true).create_new(true).open(target)?;
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; reserve.set_permissions(std::fs::Permissions::from_mode(0o600))?; }
        drop(reserve);
        let result = (|| -> Result<(), LibraryError> {
            let direct = Self::backup_sqlite_file(
                source,
                target,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            );
            match direct {
                Ok(()) => {}
                Err(LibraryError::Sqlite(error))
                    if crate::legacy::is_readonly_wal_open_error(&error)
                        && crate::legacy::is_wal_sqlite_file(source) =>
                {
                    std::fs::OpenOptions::new().write(true).truncate(true).open(target)?;
                    let (_temp, staged) = crate::legacy::stage_sqlite_copy(source, target.parent())?;
                    Self::backup_sqlite_file(
                        &staged,
                        target,
                        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
                    )?;
                }
                Err(error) => return Err(error),
            }
            // Convert the frozen copy back to DELETE journal mode so subsequent
            // read-only inspections never require WAL shared-memory (-shm) creation.
            let output = rusqlite::Connection::open(target)?;
            output.execute_batch("PRAGMA journal_mode = DELETE;")?;
            drop(output);
            std::fs::OpenOptions::new().write(true).open(target)?.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(target);
        }
        result
    }
    fn backup_sqlite_file(source: &Path, target: &Path, flags: rusqlite::OpenFlags) -> Result<(), LibraryError> {
        let input = rusqlite::Connection::open_with_flags(source, flags)?;
        let mut output = rusqlite::Connection::open(target)?;
        let backup = rusqlite::backup::Backup::new(&input, &mut output)?;
        backup.run_to_completion(128, Duration::from_millis(10), None)?;
        drop(backup);
        drop(output);
        Ok(())
    }
    pub fn legacy_source_digest(source: &Path) -> Result<String, LibraryError> {
        crate::legacy::legacy_source_digest(source)
    }
    /// Read a frozen legacy source once for its approval digest and display-only configuration summary.
    pub fn inspect_legacy_source(source: &Path) -> Result<(String, Vec<crate::ImportProfileSummary>), LibraryError> {
        crate::legacy::inspect_legacy_source(source)
    }
    pub fn snapshot_digest(snapshot: &LibrarySnapshot) -> Result<String, LibraryError> {
        crate::digest::serialized_digest(snapshot)
    }
    pub fn snapshot_file_digest(source: &Path) -> Result<String, LibraryError> {
        let mut writer=crate::digest::DigestWriter::new(std::io::sink());
        std::io::copy(&mut File::open(source)?, &mut writer)?;
        Ok(writer.finish().1)
    }
    pub fn export_to(&self,target:&Path)->Result<LibraryBackup,LibraryError> {
        if target.exists() { return Err(LibraryError::BackupExists(target.into())); }
        let backup=LibraryBackup { format:LIBRARY_BACKUP_FORMAT.into(),exported_at_ms:std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as i64,snapshot:self.snapshot()? };
        let parent=target.parent().ok_or_else(|| LibraryError::InvalidRecord("backup path has no parent".into()))?;
        std::fs::create_dir_all(parent)?;
        let temporary=parent.join(format!(".library-backup-{}",uuid::Uuid::new_v4()));
        let result=(|| -> Result<(),LibraryError> {
            let mut options=std::fs::OpenOptions::new();options.write(true).create_new(true);
            #[cfg(unix)] {use std::os::unix::fs::OpenOptionsExt;options.mode(0o600);}
            let mut file=options.open(&temporary)?;
            serde_json::to_writer(&mut file,&backup)?;file.sync_all()?;drop(file);
            match std::fs::hard_link(&temporary,target) {
                Ok(())=>{},
                Err(error) if error.kind()==std::io::ErrorKind::AlreadyExists=>return Err(LibraryError::BackupExists(target.into())),
                Err(error)=>return Err(error.into()),
            }
            File::open(parent)?.sync_all()?;Ok(())
        })();
        let _=std::fs::remove_file(&temporary);result?;Ok(backup)
    }
    pub fn restore_from(&self,source:&Path)->Result<LibrarySnapshot,LibraryError> {
        let backup:LibraryBackup=serde_json::from_reader(File::open(source)?)?;
        if backup.format!=LIBRARY_BACKUP_FORMAT { return Err(LibraryError::UnsupportedBackup(backup.format)); }
        self.import_empty_snapshot(&backup.snapshot)?;Ok(backup.snapshot)
    }
}
include!("client_methods.rs");
