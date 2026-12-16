use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::Path,
    time::Duration,
};

use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

use crate::{
    model::{
        CredentialRecord, CredentialVault, GameDefinition, GameInstallation, GroupRecord,
        ImportRunRecord, LegacyCredential, LegacyIdMapping, LegacyImportReport, LegacyInstallHint,
        LibraryMod, LibrarySnapshot, ModContentVersion, ProfileModRecord, ProfileRecord,
        SettingRecord, GLOBAL_SETTING_SCOPE,
    },
    store::{insert_snapshot, read_legacy_replacement_base, read_snapshot, validate_snapshot, OwnerStore},
    LibraryError,
};

pub(crate) const OWNER_SCOPE: &str = "local-user";
const REQUIRED_TABLES: &[&str] = &[
    "games",
    "users",
    "oauths",
    "mods",
    "mod_versions",
    "mod_downloads",
    "mod_status",
    "profiles",
    "profile_folders",
    "profile_mods",
    "settings",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LegacyDump {
    pub(crate) games: Vec<LegacyGame>,
    pub(crate) users: Vec<LegacyUser>,
    pub(crate) oauths: Vec<LegacyOauth>,
    pub(crate) profiles: Vec<LegacyProfile>,
    pub(crate) folders: Vec<LegacyFolder>,
    pub(crate) mods: Vec<LegacyMod>,
    pub(crate) profile_mods: Vec<LegacyProfileMod>,
    pub(crate) settings: Vec<LegacySetting>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LegacyGame {
    pub(crate) id: i64,
    pub(crate) name: String,
    pub(crate) display_name: String,
    pub(crate) icon: String,
    pub(crate) install_path: String,
    pub(crate) active: bool,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LegacyUser {
    pub(crate) id: i64,
    pub(crate) username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LegacyOauth {
    pub(crate) id: i64,
    pub(crate) user_id: i64,
    pub(crate) token: String,
    pub(crate) platform: String,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LegacyProfile {
    pub(crate) id: i64,
    pub(crate) game_id: i64,
    pub(crate) user_id: i64,
    pub(crate) name: String,
    pub(crate) display_name: String,
    pub(crate) active: bool,
    pub(crate) description: String,
    pub(crate) last_used_at: i64,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LegacyFolder {
    pub(crate) id: i64,
    pub(crate) profile_id: i64,
    pub(crate) parent_id: Option<i64>,
    pub(crate) name: String,
    pub(crate) folder_type: String,
    pub(crate) sort_order: u64,
    pub(crate) expanded: bool,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LegacyMod {
    pub(crate) id: i64,
    pub(crate) platform_id: i64,
    pub(crate) game_id: i64,
    pub(crate) name_id: String,
    pub(crate) display_name: String,
    pub(crate) original_name: String,
    pub(crate) url: String,
    pub(crate) source_type: String,
    pub(crate) tags: Vec<String>,
    pub(crate) approval_status: String,
    pub(crate) dependency_id: i64,
    pub(crate) current_version: String,
    pub(crate) available_versions: Vec<String>,
    pub(crate) download_url: String,
    pub(crate) cache_path: String,
    pub(crate) file_size: u64,
    pub(crate) download_status: String,
    pub(crate) last_update_at: i64,
    pub(crate) online_update_at: i64,
    pub(crate) online_available: bool,
    pub(crate) local_missing: bool,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LegacyProfileMod {
    pub(crate) id: i64,
    pub(crate) profile_id: i64,
    pub(crate) mod_id: i64,
    pub(crate) folder_id: Option<i64>,
    pub(crate) sort_order: u64,
    pub(crate) enabled: bool,
    pub(crate) used_version: String,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LegacySetting {
    pub(crate) name: String,
    pub(crate) value: String,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}
#[derive(Debug)]
struct StagedCredential {
    legacy_ids: Vec<i64>,
    provider: String,
    credential_ref: Option<String>,
    created_at_ms: i64,
    updated_at_ms: i64,
}

struct Replacement<'a> {
    expected_write_epoch: u64,
    operation_id: &'a str,
}

impl OwnerStore {
pub(crate) fn legacy_credential_refs(&self) -> Result<Vec<(String, String)>, LibraryError> {
    let connection = self.connection()?;
    let mut statement = connection.prepare(
        "SELECT provider, credential_ref FROM library_credentials
         WHERE owner_scope = ?1 AND credential_ref IS NOT NULL
           AND credential_id LIKE 'credential:legacy:%' ORDER BY provider",
    )?;
    let rows = statement.query_map([OWNER_SCOPE], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}
pub fn import_legacy(&self, source: &Path, vault: &dyn CredentialVault) -> Result<LegacyImportReport, LibraryError> {
    self.import_legacy_bound(source, None, Some(vault), None)
}
pub fn import_legacy_checked(&self, source: &Path, expected_source_digest: &str, vault: Option<&dyn CredentialVault>) -> Result<LegacyImportReport, LibraryError> {
    self.import_legacy_bound(source, Some(expected_source_digest), vault, None)
}
pub(crate) fn replace_legacy_checked(
    &self, source: &Path, expected_source_digest: &str, expected_write_epoch: u64,
    operation_id: &str, vault: Option<&dyn CredentialVault>,
) -> Result<LegacyImportReport, LibraryError> {
    if operation_id.trim().is_empty() {
        return Err(LibraryError::InvalidRecord("replacement operation id must not be empty".into()));
    }
    self.import_legacy_bound(source, Some(expected_source_digest), vault, Some(Replacement {
        expected_write_epoch,
        operation_id,
    }))
}
fn import_legacy_bound(
    &self, source: &Path, expected_source_digest: Option<&str>, vault: Option<&dyn CredentialVault>,
    replacement: Option<Replacement<'_>>,
) -> Result<LegacyImportReport, LibraryError> {
    let dump = if replacement.is_some() {
        if !crate::legacy_archive::is_sqlite_file(source) {
            return Err(LibraryError::UnsupportedBackup("replacement requires a legacy SQLite database".into()));
        }
        read_legacy_database(source)?
    } else {
        read_legacy_dump(source)?
    };
    let legacy_users: HashSet<i64> = dump.users.iter().map(|user| user.id).collect();
    for oauth in &dump.oauths {
        if !legacy_users.contains(&oauth.user_id) {
            return Err(missing("user", oauth.user_id));
        }
    }
    let source_digest = legacy_dump_digest(&dump)?;
    if expected_source_digest.is_some_and(|expected| expected != source_digest) {
        return Err(LibraryError::StaleOperation);
    }

    if replacement.is_none() {
        let connection = self.connection()?;
        let existing: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM library_import_runs WHERE source_digest = ?1)",
            [&source_digest],
            |row| row.get(0),
        )?;
        if existing {
            let mut outcome = self.legacy_import_outcome(&source_digest)?.ok_or(LibraryError::StaleOperation)?;
            outcome.result.already_imported = true;
            return Ok(outcome.result);
        }
    }

    let staged_credentials = match vault {
        Some(vault) => stage_credentials(&dump.oauths, vault)?,
        None => Vec::new(),
    };
    let imported_credentials = staged_credentials
        .iter()
        .filter(|credential| credential.credential_ref.is_some())
        .count() as u64;
    let stored_refs: Vec<String> = staged_credentials
        .iter()
        .filter_map(|credential| credential.credential_ref.clone())
        .collect();
    let identity_scope = replacement.as_ref()
        .map(|replacement| format!("{:x}", Sha256::digest(replacement.operation_id.as_bytes())));
    let (mut snapshot, mut warnings) =
        match build_snapshot(&dump, &source_digest, identity_scope.as_deref(), staged_credentials) {
            Ok(result) => result,
            Err(error) => {
                if let Some(vault) = vault { cleanup_credentials(vault, &stored_refs)?; }
                return Err(error);
            }
        };
    if vault.is_none() && !dump.oauths.is_empty() {
        warnings.push("legacy OAuth credentials were not imported".to_owned());
    } else if imported_credentials == 0 {
        warnings.push("legacy OAuth rows contained no credential secret".to_owned());
    }
    let result = (|| -> Result<LegacyImportReport, LibraryError> {
        let mut connection = self.connection()?;
        let transaction =
            connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(replacement) = &replacement {
            crate::backup_boundary::ensure_quiescent(&transaction)?;
            if crate::import_outcome::epoch(self.database_path())? != replacement.expected_write_epoch {
                return Err(LibraryError::StaleOperation);
            }
        }
        let current = if replacement.is_some() {
            read_legacy_replacement_base(&transaction)?
        } else {
            let current = read_snapshot(&transaction)?;
            // Content guards aren't part of the snapshot. Refuse even an orphaned guard.
            let has_content_guards: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM library_profile_content_guards)",
                [],
                |row| row.get(0),
            )?;
            if !current.can_import_legacy() || has_content_guards {
                return Err(LibraryError::LibraryNotEmpty);
            }
            current
        };
        retain_enrollments(&mut snapshot, current, replacement.is_some(), &mut warnings);
        let counts = snapshot.counts();
        snapshot.import_runs.push(ImportRunRecord {
            source_digest: source_digest.clone(),
            source_label: source.display().to_string(),
            imported_at_ms: current_time_ms(),
            counts: counts.clone(),
        });
        let report = LegacyImportReport { source_digest, already_imported: false, counts, imported_credentials, warnings };
        if let Some(replacement) = &replacement {
            validate_snapshot(&snapshot)?;
            clear_for_replacement(&transaction)?;
            insert_snapshot(&transaction, &snapshot)?;
            // Check deferred relationships before invalidating the external write fence.
            let mut check = transaction.prepare("PRAGMA foreign_key_check")?;
            if check.exists([])? {
                return Err(LibraryError::InvalidRecord("replacement has invalid foreign key references".into()));
            }
            let next_epoch = replacement.expected_write_epoch.checked_add(1)
                .ok_or_else(|| LibraryError::InvalidRecord("write fence exhausted".into()))?;
            crate::import_outcome::record_at_epoch(&transaction, &report, next_epoch)?;
            crate::import_outcome::advance(self.database_path())?;
        } else {
            crate::import_outcome::advance(self.database_path())?;
            insert_snapshot(&transaction, &snapshot)?;
            crate::import_outcome::record(&transaction, self.database_path(), &report)?;
        }
        transaction.commit()?;
        Ok(report)
    })();
    if result.is_err() {
        if let Some(vault) = vault { cleanup_credentials(vault, &stored_refs)?; }
    }
    result
} }

fn clear_for_replacement(transaction: &rusqlite::Transaction<'_>) -> Result<(), LibraryError> {
    // The quiescence check holds under this same IMMEDIATE transaction. Keep
    // library_schema and sqlite_sequence: old outbox cursors must not be reused.
    transaction.execute_batch(
        "DELETE FROM library_profile_content_guards;
         DELETE FROM library_profile_content_bindings;
         DELETE FROM library_outbox;
         DELETE FROM library_operation_leases;
         DELETE FROM library_download_operation_items;
         DELETE FROM library_download_operations;
         DELETE FROM library_content_refs;
         DELETE FROM library_mutation_results;
         DELETE FROM library_profile_mods;
         DELETE FROM library_groups;
         DELETE FROM library_profiles;
         DELETE FROM library_mod_versions;
         DELETE FROM library_mods;
         DELETE FROM library_settings;
         DELETE FROM library_credentials;
         DELETE FROM library_legacy_install_hints;
         DELETE FROM library_legacy_mappings;
         DELETE FROM library_import_runs;
         DELETE FROM library_installations;
         DELETE FROM library_games;",
    )?;
    Ok(())
}

fn retain_enrollments(
    imported: &mut LibrarySnapshot,
    mut current: LibrarySnapshot,
    replace: bool,
    warnings: &mut Vec<String>,
) {
    let validated: Vec<_> = current.installations.into_iter().filter_map(|record| {
        let root = record.root_path.as_deref()?;
        if record.state != "configured" {
            return None;
        }
        let setting = current.settings.iter().find(|setting| {
            setting.name == "validated"
                && setting.scope_id.strip_prefix("enrollment:installation:")
                    == Some(record.installation_id.as_str())
        })?;
        let metadata: mintcat_game_api::ValidatedGameInstallation = serde_json::from_str(&setting.value).ok()?;
        (metadata.game_id == record.game_id && metadata.root_path == root).then_some((record, metadata))
    }).collect();
    if replace {
        current.games.retain(|game| {
            validated.iter().any(|(installation, _)| installation.game_id == game.game_id)
                || current.settings.iter().any(|setting| {
                    setting.name == "definition"
                        && setting.scope_id.strip_prefix("enrollment:game:") == Some(game.game_id.as_str())
                })
        });
    }
    imported.games.retain(|incoming| !current.games.iter().any(|game| game.game_id == incoming.game_id));
    let mut replacements = HashMap::new();
    imported.installations.retain(|legacy| {
        let mut candidates = validated.iter().filter(|(record, _)| record.game_id == legacy.game_id).peekable();
        let Some(first) = candidates.next() else { return true };
        let replacement = if candidates.peek().is_some() {
            legacy.root_path.as_deref().and_then(|root| {
                let path = Path::new(root);
                std::iter::once(first).chain(candidates).filter_map(|(record, metadata)| {
                    let registered_root = Path::new(&metadata.root_path);
                    let main_pak = registered_root.join(&metadata.main_pak_relative_path);
                    let rank = if path == registered_root {
                        0
                    } else if path == main_pak
                        || crate::library_api::same_physical_file(path, registered_root)
                        || crate::library_api::same_physical_file(path, &main_pak)
                    {
                        1
                    } else {
                        return None;
                    };
                    Some((rank, record.installation_id.as_str()))
                }).min().map(|(_, id)| id)
            })
        } else {
            Some(first.0.installation_id.as_str())
        };
        if replacement.is_none() {
            warnings.push(format!(
                "legacy installation for {} was not mapped because multiple registered installations exist",
                legacy.game_id
            ));
        }
        replacements.insert(legacy.installation_id.clone(), replacement);
        false
    });
    imported.legacy_mappings.retain_mut(|mapping| {
        if mapping.entity_kind == "installation" {
            match replacements.get(&mapping.new_id) {
                Some(Some(id)) => mapping.new_id = (*id).to_owned(),
                Some(None) => return false,
                None => {}
            }
        }
        true
    });
    if replace {
        imported.settings.extend(current.settings.into_iter().filter(|setting| {
            match setting.name.as_str() {
                "definition" => setting.scope_id.strip_prefix("enrollment:game:")
                    .is_some_and(|id| current.games.iter().any(|game| game.game_id == id)),
                "validated" => setting.scope_id.strip_prefix("enrollment:installation:")
                    .is_some_and(|id| validated.iter().any(|(installation, _)| installation.installation_id == id)),
                _ => false,
            }
        }));
        imported.games.extend(current.games);
        imported.installations.extend(validated.into_iter().map(|(installation, _)| installation));
        retain_credentials(imported, current.credentials);
    }
}

fn retain_credentials(imported: &mut LibrarySnapshot, previous: Vec<CredentialRecord>) {
    for credential in previous {
        if let Some(index) = imported.credentials.iter().position(|incoming| {
            incoming.owner_scope == credential.owner_scope && incoming.provider == credential.provider
        }) {
            if imported.credentials[index].credential_ref.is_some() {
                continue;
            }
            let empty = imported.credentials.swap_remove(index);
            for mapping in &mut imported.legacy_mappings {
                if mapping.entity_kind == "credential" && mapping.new_id == empty.credential_id {
                    mapping.new_id.clone_from(&credential.credential_id);
                }
            }
        }
        imported.credentials.push(credential);
    }
}

pub(crate) fn legacy_source_digest(source: &Path) -> Result<String, LibraryError> {
    legacy_dump_digest(&read_legacy_dump(source)?)
}

pub(crate) fn inspect_legacy_source(source: &Path) -> Result<(String, Vec<crate::ImportProfileSummary>), LibraryError> {
    let dump = read_legacy_dump(source)?;
    let digest = legacy_dump_digest(&dump)?;
    let profiles = crate::model::summarize_import_profiles(
        dump.games.iter().map(|game| (game.id, game.display_name.as_str())),
        legacy_profile_labels(&dump.profiles).map(|(profile, label)| (profile.id, profile.game_id, label)),
        dump.profile_mods.iter().map(|membership| (membership.profile_id, membership.enabled)),
    );
    Ok((digest, profiles))
}

fn legacy_dump_digest(dump: &LegacyDump) -> Result<String, LibraryError> {
    Ok(format!("sha256:{:x}", Sha256::digest(serde_json::to_vec(dump)?)))
}

pub(crate) fn read_legacy_dump(path: &Path) -> Result<LegacyDump, LibraryError> {
    if !crate::legacy_archive::is_sqlite_file(path) {
        return crate::legacy_archive::read_non_sqlite_legacy_dump(path);
    }
    read_legacy_database(path)
}

pub(crate) fn is_wal_sqlite_file(path: &Path) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut header = [0u8; 20];
    std::io::Read::read_exact(&mut file, &mut header).is_ok()
        && &header[..16] == b"SQLite format 3\0"
        && (header[18] == 2 || header[19] == 2)
}

pub(crate) fn is_readonly_wal_open_error(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::ReadOnly | rusqlite::ErrorCode::CannotOpen)
    )
}

pub(crate) fn stage_sqlite_copy(
    source: &Path,
    parent: Option<&Path>,
) -> Result<(tempfile::TempDir, std::path::PathBuf), LibraryError> {
    let temp = match parent {
        Some(dir) => tempfile::Builder::new().prefix(".legacy-stage-").tempdir_in(dir)?,
        None => tempfile::Builder::new().prefix("mintcat-legacy-stage-").tempdir()?,
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o700))?;
    }
    let staged = temp.path().join("source.sqlite");
    std::fs::copy(source, &staged)?;
    make_writable(&staged)?;
    let mut wal_name = source.as_os_str().to_os_string();
    wal_name.push("-wal");
    let source_wal = Path::new(&wal_name);
    if let Ok(meta) = std::fs::symlink_metadata(source_wal) {
        if meta.is_file() && !meta.file_type().is_symlink() {
            let mut staged_wal = staged.as_os_str().to_os_string();
            staged_wal.push("-wal");
            let staged_wal_path = Path::new(&staged_wal);
            std::fs::copy(source_wal, staged_wal_path)?;
            make_writable(staged_wal_path)?;
        }
    }
    Ok((temp, staged))
}

fn make_writable(path: &Path) -> Result<(), LibraryError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let mut perms = std::fs::metadata(path)?.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            std::fs::set_permissions(path, perms)?;
        }
    }
    Ok(())
}

fn read_legacy_database(path: &Path) -> Result<LegacyDump, LibraryError> {
    match read_legacy_database_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(dump) => Ok(dump),
        Err(LibraryError::Sqlite(error))
            if is_readonly_wal_open_error(&error) && is_wal_sqlite_file(path) =>
        {
            let (_temp, staged) = stage_sqlite_copy(path, None)?;
            read_legacy_database_with_flags(
                &staged,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
        }
        Err(error) => Err(error),
    }
}

fn read_legacy_database_with_flags(
    path: &Path,
    flags: OpenFlags,
) -> Result<LegacyDump, LibraryError> {
    let mut connection = Connection::open_with_flags(path, flags)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.execute_batch("PRAGMA query_only = ON; PRAGMA foreign_keys = ON;")?;
    for table in REQUIRED_TABLES {
        let exists: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            [table],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(LibraryError::MissingLegacyTable((*table).to_owned()));
        }
    }
    let integrity: String = connection.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(LibraryError::LegacyIntegrity(integrity));
    }

    let transaction = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
    let dump = LegacyDump {
        games: read_games(&transaction)?,
        users: read_users(&transaction)?,
        oauths: read_oauths(&transaction)?,
        profiles: read_profiles(&transaction)?,
        folders: read_folders(&transaction)?,
        mods: read_mods(&transaction)?,
        profile_mods: read_profile_mods(&transaction)?,
        settings: read_settings(&transaction)?,
    };
    transaction.commit()?;
    Ok(dump)
}

fn read_games(connection: &Connection) -> Result<Vec<LegacyGame>, LibraryError> {
    let mut statement = connection.prepare(
        "SELECT id, name, display_name, icon, install_path, is_active, created_at, updated_at
         FROM games ORDER BY id",
    )?;
    {
        let rows = statement.query_map([], |row| {
            Ok(LegacyGame {
                id: row.get(0)?,
                name: row.get(1)?,
                display_name: row.get(2)?,
                icon: row.get(3)?,
                install_path: row.get(4)?,
                active: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

fn read_users(connection: &Connection) -> Result<Vec<LegacyUser>, LibraryError> {
    let mut statement = connection.prepare("SELECT id, username FROM users ORDER BY id")?;
    {
        let rows = statement.query_map([], |row| {
            Ok(LegacyUser {
                id: row.get(0)?,
                username: row.get(1)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

fn read_oauths(connection: &Connection) -> Result<Vec<LegacyOauth>, LibraryError> {
    let mut statement = connection.prepare(
        "SELECT id, uid, oauth, platform, created_at, updated_at FROM oauths ORDER BY id",
    )?;
    {
        let rows = statement.query_map([], |row| {
            Ok(LegacyOauth {
                id: row.get(0)?,
                user_id: row.get(1)?,
                token: row.get(2)?,
                platform: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

fn read_profiles(connection: &Connection) -> Result<Vec<LegacyProfile>, LibraryError> {
    let mut statement = connection.prepare(
        "SELECT id, game_id, user_id, name, display_name, is_active, description,
                last_used_at, created_at, updated_at FROM profiles ORDER BY id",
    )?;
    {
        let rows = statement.query_map([], |row| {
            Ok(LegacyProfile {
                id: row.get(0)?,
                game_id: row.get(1)?,
                user_id: row.get(2)?,
                name: row.get(3)?,
                display_name: row.get(4)?,
                active: row.get(5)?,
                description: row.get(6)?,
                last_used_at: row.get(7)?,
                created_at: row.get(8)?,
                updated_at: row.get(9)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

fn read_folders(connection: &Connection) -> Result<Vec<LegacyFolder>, LibraryError> {
    let mut statement = connection.prepare(
        "SELECT id, profile_id, parent_folder_id, name, folder_type, sort_order, is_expanded,
                created_at, updated_at FROM profile_folders ORDER BY id",
    )?;
    {
        let rows = statement.query_map([], |row| {
            Ok(LegacyFolder {
                id: row.get(0)?,
                profile_id: row.get(1)?,
                parent_id: row.get(2)?,
                name: row.get(3)?,
                folder_type: row.get(4)?,
                sort_order: row.get(5)?,
                expanded: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

fn read_mods(connection: &Connection) -> Result<Vec<LegacyMod>, LibraryError> {
    let mut statement = connection.prepare(
        "SELECT m.mod_id, m.platform_id, m.game_id, m.name_id, m.display_name,
                m.original_name, m.url, m.source_type, m.tags, m.approval_status,
                m.depend_mod_id, COALESCE(v.current_version, '-'),
                COALESCE(v.available_versions, '[]'), COALESCE(d.download_url, ''),
                COALESCE(d.cache_path, ''), COALESCE(d.file_size, 0),
                COALESCE(d.download_status, ''), COALESCE(s.last_update_date, 0),
                COALESCE(s.online_update_date, 0), COALESCE(s.is_online_available, 1),
                COALESCE(s.is_local_not_found, 0), m.created_at, m.updated_at
         FROM mods m
         LEFT JOIN mod_versions v ON v.mod_id = m.mod_id
         LEFT JOIN mod_downloads d ON d.mod_id = m.mod_id
         LEFT JOIN mod_status s ON s.mod_id = m.mod_id
         ORDER BY m.mod_id",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
            row.get::<_, String>(8)?,
            row.get::<_, String>(9)?,
            row.get::<_, i64>(10)?,
            row.get::<_, String>(11)?,
            row.get::<_, String>(12)?,
            row.get::<_, String>(13)?,
            row.get::<_, String>(14)?,
            row.get::<_, u64>(15)?,
            row.get::<_, String>(16)?,
            row.get::<_, i64>(17)?,
            row.get::<_, i64>(18)?,
            row.get::<_, bool>(19)?,
            row.get::<_, bool>(20)?,
            row.get::<_, i64>(21)?,
            row.get::<_, i64>(22)?,
        ))
    })?;
    let mut result = Vec::new();
    for row in rows {
        let (
            id,
            platform_id,
            game_id,
            name_id,
            display_name,
            original_name,
            url,
            source_type,
            tags_json,
            approval_status,
            dependency_id,
            current_version,
            available_versions_json,
            download_url,
            cache_path,
            file_size,
            download_status,
            last_update_at,
            online_update_at,
            online_available,
            local_missing,
            created_at,
            updated_at,
        ) = row?;
        result.push(LegacyMod {
            id,
            platform_id,
            game_id,
            name_id,
            display_name,
            original_name,
            url,
            source_type,
            tags: serde_json::from_str(&tags_json)?,
            approval_status,
            dependency_id,
            current_version,
            available_versions: serde_json::from_str(&available_versions_json)?,
            download_url,
            cache_path,
            file_size,
            download_status,
            last_update_at,
            online_update_at,
            online_available,
            local_missing,
            created_at,
            updated_at,
        });
    }
    Ok(result)
}

fn read_profile_mods(connection: &Connection) -> Result<Vec<LegacyProfileMod>, LibraryError> {
    let mut statement = connection.prepare(
        "SELECT id, profile_id, mod_id, parent_folder_id, sort_order, is_enabled, used_version,
                created_at, updated_at FROM profile_mods ORDER BY profile_id, sort_order, id",
    )?;
    {
        let rows = statement.query_map([], |row| {
            Ok(LegacyProfileMod {
                id: row.get(0)?,
                profile_id: row.get(1)?,
                mod_id: row.get(2)?,
                folder_id: row.get(3)?,
                sort_order: row.get(4)?,
                enabled: row.get(5)?,
                used_version: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

fn read_settings(connection: &Connection) -> Result<Vec<LegacySetting>, LibraryError> {
    let mut statement = connection
        .prepare("SELECT name, value, created_at, updated_at FROM settings ORDER BY name")?;
    {
        let rows = statement.query_map([], |row| {
            Ok(LegacySetting {
                name: row.get(0)?,
                value: row.get(1)?,
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

fn stage_credentials(
    oauths: &[LegacyOauth],
    vault: &dyn CredentialVault,
) -> Result<Vec<StagedCredential>, LibraryError> {
    let mut grouped: BTreeMap<String, Vec<&LegacyOauth>> = BTreeMap::new();
    for oauth in oauths {
        grouped
            .entry(normalize_provider(&oauth.platform))
            .or_default()
            .push(oauth);
    }
    let mut staged: Vec<StagedCredential> = Vec::new();
    for (provider, rows) in grouped {
        let user_ids: HashSet<i64> = rows.iter().map(|row| row.user_id).collect();
        if user_ids.len() != 1 {
            cleanup_staged(vault, &staged)?;
            return Err(LibraryError::InvalidRecord(format!(
                "legacy provider {provider} belongs to multiple users"
            )));
        }
        let selected = rows
            .iter()
            .rev()
            .find(|row| !row.token.trim().is_empty())
            .copied()
            .unwrap_or(rows[rows.len() - 1]);
        let credential_ref = if selected.token.trim().is_empty() {
            None
        } else {
            match vault.store(LegacyCredential {
                owner_scope: OWNER_SCOPE,
                provider: &provider,
                secret: &selected.token,
            }) {
                Ok(reference) if !reference.trim().is_empty() => Some(reference),
                Ok(_) => {
                    cleanup_staged(vault, &staged)?;
                    return Err(LibraryError::CredentialVault {
                        provider,
                        message: "vault returned an empty reference".to_owned(),
                    });
                }
                Err(_) => {
                    cleanup_staged(vault, &staged)?;
                    return Err(LibraryError::CredentialVault { provider, message: "credential vault rejected import".into() });
                }
            }
        };
        staged.push(StagedCredential {
            legacy_ids: rows.iter().map(|row| row.id).collect(),
            provider,
            credential_ref,
            created_at_ms: legacy_ms(selected.created_at),
            updated_at_ms: legacy_ms(selected.updated_at),
        });
    }
    Ok(staged)
}

fn cleanup_staged(
    vault: &dyn CredentialVault,
    staged: &[StagedCredential],
) -> Result<(), LibraryError> {
    let references = staged
        .iter()
        .filter_map(|credential| credential.credential_ref.clone())
        .collect::<Vec<_>>();
    cleanup_credentials(vault, &references)
}

fn cleanup_credentials(
    vault: &dyn CredentialVault,
    references: &[String],
) -> Result<(), LibraryError> {
    for credential_ref in references.iter().rev() {
        vault
            .delete(credential_ref)
            .map_err(|_| LibraryError::CredentialCleanup {
                credential_ref: credential_ref.clone(),
                message: "credential vault rejected cleanup".into(),
            })?;
    }
    Ok(())
}

fn legacy_profile_labels(profiles: &[LegacyProfile]) -> impl Iterator<Item = (&LegacyProfile, &str)> {
    let mut labels = HashSet::new();
    let mut duplicates = HashSet::new();
    for profile in profiles {
        let label = (profile.game_id, profile.display_name.trim());
        if !labels.insert(label) {
            duplicates.insert(label);
        }
    }
    profiles.iter().map(move |profile| {
        let label = profile.display_name.trim();
        let name = if label.is_empty() || duplicates.contains(&(profile.game_id, label)) {
            profile.name.as_str()
        } else {
            profile.display_name.as_str()
        };
        (profile, name)
    })
}

fn build_snapshot(
    dump: &LegacyDump,
    source_digest: &str,
    identity_scope: Option<&str>,
    staged_credentials: Vec<StagedCredential>,
) -> Result<(LibrarySnapshot, Vec<String>), LibraryError> {
    let mut snapshot = LibrarySnapshot::default();
    let mut warnings = Vec::new();
    let mut game_ids = HashMap::new();
    let mut profile_ids = HashMap::new();
    let mut folder_ids = HashMap::new();
    let mut mod_ids = HashMap::new();

    let entity_id = |kind: &str, id: i64| match identity_scope {
        Some(scope) => format!("{kind}:legacy:{scope}:{id}"),
        None => format!("{kind}:legacy:{id}"),
    };

    for user in &dump.users {
        add_mapping(
            &mut snapshot,
            source_digest,
            "user",
            user.id,
            OWNER_SCOPE.to_owned(),
        );
    }

    for game in &dump.games {
        let game_key = if game.name.trim().eq_ignore_ascii_case("rc") { "rogue-core" } else { game.name.as_str() };
        let segment = stable_segment(game_key, game.id);
        let game_id = format!("game:{segment}");
        let installation_id = entity_id("installation", game.id);
        game_ids.insert(game.id, game_id.clone());
        snapshot.games.push(GameDefinition {
            game_id: game_id.clone(),
            game_key: game_key.to_owned(),
            display_name: if game.display_name.trim().is_empty() {
                game_key.to_owned()
            } else {
                truncate_chars(&game.display_name, MAX_SUMMARY_DISPLAY_NAME_CHARS)
            },
            icon: game.icon.clone(),
            active: game.active,
            created_at_ms: legacy_ms(game.created_at),
            updated_at_ms: legacy_ms(game.updated_at),
        });
        snapshot.installations.push(GameInstallation {
            installation_id: installation_id.clone(),
            game_id: game_id.clone(),
            root_path: nonempty(&game.install_path),
            state: if game.install_path.trim().is_empty() {
                warnings.push(format!(
                    "game {} has no configured installation path",
                    game.name
                ));
                "unresolved".to_owned()
            } else {
                "configured".to_owned()
            },
            incarnation_id: format!("incarnation:{installation_id}"),
            created_at_ms: legacy_ms(game.created_at),
            updated_at_ms: legacy_ms(game.updated_at),
        });
        add_mapping(&mut snapshot, source_digest, "game", game.id, game_id);
        add_mapping(
            &mut snapshot,
            source_digest,
            "installation",
            game.id,
            installation_id,
        );
    }

    let user_ids: HashSet<i64> = dump.users.iter().map(|user| user.id).collect();
    for (profile, label) in legacy_profile_labels(&dump.profiles) {
        if !user_ids.contains(&profile.user_id) {
            return Err(missing("user", profile.user_id));
        }
        let game_id = mapped(&game_ids, "game", profile.game_id)?;
        let profile_id = entity_id("profile", profile.id);
        profile_ids.insert(profile.id, profile_id.clone());
        snapshot.profiles.push(ProfileRecord {
            profile_id: profile_id.clone(),
            game_id,
            owner_scope: OWNER_SCOPE.to_owned(),
            name: if profile.name.trim().is_empty() {
                format!("profile-{}", profile.id)
            } else {
                truncate_chars(&profile.name, MAX_SUMMARY_DISPLAY_NAME_CHARS)
            },
            display_name: if label.trim().is_empty() {
                format!("profile-{}", profile.id)
            } else {
                truncate_chars(label, MAX_SUMMARY_DISPLAY_NAME_CHARS)
            },
            active: profile.active,
            description: profile.description.clone(),
            revision: 1,
            content_revision: 1,
            lease_epoch: 0,
            incarnation_id: format!("incarnation:{profile_id}"),
            last_used_at_ms: legacy_ms(profile.last_used_at),
            created_at_ms: legacy_ms(profile.created_at),
            updated_at_ms: legacy_ms(profile.updated_at),
            deleted_at_ms: None,
        });
        add_mapping(
            &mut snapshot,
            source_digest,
            "profile",
            profile.id,
            profile_id,
        );
    }

    for folder in &dump.folders {
        let profile_id = mapped(&profile_ids, "profile", folder.profile_id)?;
        let group_id = entity_id("group", folder.id);
        folder_ids.insert(folder.id, group_id.clone());
        snapshot.groups.push(GroupRecord {
            group_id: group_id.clone(),
            profile_id,
            parent_group_id: None,
            name: if folder.name.trim().is_empty() {
                format!("group-{}", folder.id)
            } else {
                truncate_chars(&folder.name, MAX_SUMMARY_DISPLAY_NAME_CHARS)
            },
            group_type: if folder.folder_type.trim().is_empty() {
                "custom".to_owned()
            } else {
                truncate_chars(&folder.folder_type, 100)
            },
            sort_order: folder.sort_order,
            expanded: folder.expanded,
            created_at_ms: legacy_ms(folder.created_at),
            updated_at_ms: legacy_ms(folder.updated_at),
        });
        add_mapping(&mut snapshot, source_digest, "group", folder.id, group_id);
    }
    for (record, legacy) in snapshot.groups.iter_mut().zip(&dump.folders) {
        record.parent_group_id = legacy
            .parent_id
            .map(|id| mapped(&folder_ids, "group", id))
            .transpose()?;
    }

    for legacy_mod in &dump.mods {
        let game_id = mapped(&game_ids, "game", legacy_mod.game_id)?;
        let game_key = dump
            .games
            .iter()
            .find(|game| game.id == legacy_mod.game_id)
            .map(|game| game.name.clone())
            .ok_or_else(|| missing("game", legacy_mod.game_id))?;
        let mod_id = entity_id("mod", legacy_mod.id);
        mod_ids.insert(legacy_mod.id, mod_id.clone());
        snapshot.mods.push(LibraryMod {
            mod_id: mod_id.clone(),
            game_id,
            source_id: normalize_provider(&legacy_mod.source_type),
            remote_game_key: game_key,
            remote_mod_id: if legacy_mod.platform_id > 0 {
                legacy_mod.platform_id.to_string()
            } else if normalize_provider(&legacy_mod.source_type) == "modio"
                && !legacy_mod.name_id.trim().is_empty()
            {
                legacy_mod.name_id.trim().to_owned()
            } else {
                format!("legacy-local:{}", legacy_mod.id)
            },
            revision: 1,
            incarnation_id: format!("incarnation:{mod_id}"),
            name_id: legacy_mod.name_id.clone(),
            display_name: normalize_mod_display_name(
                &legacy_mod.display_name,
                &legacy_mod.original_name,
                &legacy_mod.name_id,
                &legacy_mod.url,
                &legacy_mod.cache_path,
                &format!("mod-{}", legacy_mod.id),
            ),
            original_name: legacy_mod.original_name.clone(),
            url: legacy_mod.url.clone(),
            logo_url: None,
            tags: legacy_mod.tags.clone(),
            approval_status: legacy_mod.approval_status.clone(),
            dependency_mod_id: None,
            last_update_at_ms: legacy_ms(legacy_mod.last_update_at),
            online_update_at_ms: legacy_ms(legacy_mod.online_update_at),
            online_available: legacy_mod.online_available,
            local_missing: legacy_mod.local_missing,
            created_at_ms: legacy_ms(legacy_mod.created_at),
            updated_at_ms: legacy_ms(legacy_mod.updated_at),
        });
        add_mapping(&mut snapshot, source_digest, "mod", legacy_mod.id, mod_id);
    }
    for (record, legacy) in snapshot.mods.iter_mut().zip(&dump.mods) {
        if legacy.dependency_id > 0 {
            record.dependency_mod_id = Some(mapped(&mod_ids, "mod", legacy.dependency_id)?);
        }
    }

    let mut used_versions: HashMap<i64, Vec<String>> = HashMap::new();
    for membership in &dump.profile_mods {
        if let Some(version) = legacy_version(&membership.used_version) {
            used_versions
                .entry(membership.mod_id)
                .or_default()
                .push(version);
        }
    }
    for legacy_mod in &dump.mods {
        let mod_id = mapped(&mod_ids, "mod", legacy_mod.id)?;
        let mut versions = Vec::new();
        if !legacy_mod.current_version.trim().is_empty() && legacy_mod.current_version != "-" {
            versions.push(legacy_mod.current_version.clone());
        }
        versions.extend(legacy_mod.available_versions.iter().cloned());
        versions.extend(used_versions.remove(&legacy_mod.id).unwrap_or_default());
        if versions.is_empty() && !legacy_mod.cache_path.trim().is_empty() {
            versions.push("legacy-unversioned".to_owned());
        }
        let mut seen = HashSet::new();
        for version in versions {
            if version.trim().is_empty() || version.trim() == "-" || !seen.insert(version.clone()) {
                continue;
            }
            let current = version == legacy_mod.current_version
                || (legacy_mod.current_version == "-" && version == "legacy-unversioned");
            let has_location = current && !legacy_mod.cache_path.trim().is_empty();
            snapshot.versions.push(ModContentVersion {
                mod_id: mod_id.clone(),
                version_id: version,
                remote_file_id: None,
                artifact_digest: None,
                legacy_location: has_location.then(|| legacy_mod.cache_path.clone()),
                source_url: current
                    .then(|| legacy_mod.download_url.clone())
                    .filter(|url| !url.is_empty()),
                file_size: if current { legacy_mod.file_size } else { 0 },
                legacy_download_status: current
                    .then(|| legacy_mod.download_status.clone())
                    .filter(|status| !status.is_empty()),
                availability: if has_location {
                    "legacy-unverified".to_owned()
                } else if !legacy_mod.download_url.trim().is_empty() {
                    "remote".to_owned()
                } else {
                    "metadata-only".to_owned()
                },
                current,
                created_at_ms: legacy_ms(legacy_mod.created_at),
                updated_at_ms: legacy_ms(legacy_mod.updated_at),
                display_version: String::new(),
            });
        }
        if !legacy_mod.cache_path.trim().is_empty() {
            warnings.push(format!(
                "legacy cache path for mod {} is unverified and is not an artifact or receipt",
                legacy_mod.id
            ));
        }
    }

    for membership in &dump.profile_mods {
        let profile_id = mapped(&profile_ids, "profile", membership.profile_id)?;
        let mod_id = mapped(&mod_ids, "mod", membership.mod_id)?;
        let profile_mod_id = entity_id("profile-mod", membership.id);
        let pinned_version = legacy_version(&membership.used_version);
        snapshot.profile_mods.push(ProfileModRecord {
            profile_mod_id: profile_mod_id.clone(),
            profile_id,
            mod_id,
            group_id: membership
                .folder_id
                .map(|id| mapped(&folder_ids, "group", id))
                .transpose()?,
            incarnation_id: format!("incarnation:{profile_mod_id}"),
            sort_order: membership.sort_order,
            enabled: membership.enabled,
            sync_to_room: false,
            used_version: pinned_version.clone(),
            version_selection_kind: if pinned_version.is_none() {
                "auto".to_owned()
            } else {
                "pinned".to_owned()
            },
            selected_version_id: pinned_version,
            created_at_ms: legacy_ms(membership.created_at),
            updated_at_ms: legacy_ms(membership.updated_at),
        });
        add_mapping(
            &mut snapshot,
            source_digest,
            "profile-mod",
            membership.id,
            profile_mod_id,
        );
    }

    for setting in &dump.settings {
        if let Some((legacy_game_id, setting_name)) = parse_game_setting(&setting.name) {
            let game_id = mapped(&game_ids, "game", legacy_game_id)?;
            if matches!(setting_name, "installHash" | "installedHash") {
                if let Some(existing) = snapshot
                    .legacy_install_hints
                    .iter_mut()
                    .find(|hint| hint.game_id == game_id)
                {
                    existing.installed_hash = setting.value.clone();
                } else {
                    snapshot.legacy_install_hints.push(LegacyInstallHint {
                        game_id,
                        installed_hash: setting.value.clone(),
                        claim_status: "unverified".to_owned(),
                    });
                    warnings.push(format!(
                        "legacy installedHash for game {legacy_game_id} was retained only as an unverified hint"
                    ));
                }
            } else {
                snapshot.settings.push(SettingRecord {
                    scope_id: game_id,
                    name: setting_name.to_owned(),
                    value: setting.value.clone(),
                    created_at_ms: legacy_ms(setting.created_at),
                    updated_at_ms: legacy_ms(setting.updated_at),
                });
            }
        } else {
            snapshot.settings.push(SettingRecord {
                scope_id: GLOBAL_SETTING_SCOPE.to_owned(),
                name: setting.name.clone(),
                value: setting.value.clone(),
                created_at_ms: legacy_ms(setting.created_at),
                updated_at_ms: legacy_ms(setting.updated_at),
            });
        }
    }

    for credential in staged_credentials {
        let credential_id = format!(
            "credential:legacy:{}",
            stable_segment(&credential.provider, 0)
        );
        for legacy_id in credential.legacy_ids {
            add_mapping(
                &mut snapshot,
                source_digest,
                "credential",
                legacy_id,
                credential_id.clone(),
            );
        }
        snapshot.credentials.push(CredentialRecord {
            credential_id,
            owner_scope: OWNER_SCOPE.to_owned(),
            provider: credential.provider,
            credential_ref: credential.credential_ref,
            created_at_ms: credential.created_at_ms,
            updated_at_ms: credential.updated_at_ms,
        });
    }

    Ok((snapshot, warnings))
}

fn add_mapping(
    snapshot: &mut LibrarySnapshot,
    source_digest: &str,
    entity_kind: &str,
    legacy_id: i64,
    new_id: String,
) {
    snapshot.legacy_mappings.push(LegacyIdMapping {
        source_digest: source_digest.to_owned(),
        entity_kind: entity_kind.to_owned(),
        legacy_id: legacy_id.to_string(),
        new_id,
    });
}

fn mapped(
    mappings: &HashMap<i64, String>,
    entity: &'static str,
    legacy_id: i64,
) -> Result<String, LibraryError> {
    mappings
        .get(&legacy_id)
        .cloned()
        .ok_or_else(|| missing(entity, legacy_id))
}

fn missing(entity: &'static str, legacy_id: i64) -> LibraryError {
    LibraryError::MissingLegacyReference { entity, legacy_id }
}

fn normalize_provider(value: &str) -> String {
    match value.trim().to_ascii_lowercase().as_str() {
        "mod.io" | "modio" => "modio".to_owned(),
        "nexus" | "nexusmods" | "nexus mods" => "nexusmods".to_owned(),
        "modcat" | "mintcat" => value.trim().to_ascii_lowercase(),
        "local" => "local".to_owned(),
        "" | "unknown" => "legacy-unknown".to_owned(),
        other => stable_segment(other, 0),
    }
}

fn stable_segment(value: &str, fallback: i64) -> String {
    let mut normalized = String::with_capacity(value.len());
    let mut previous_dash = false;
    for character in value.trim().chars() {
        let character = character.to_ascii_lowercase();
        if character.is_ascii_alphanumeric() {
            normalized.push(character);
            previous_dash = false;
        } else if !previous_dash && !normalized.is_empty() {
            normalized.push('-');
            previous_dash = true;
        }
    }
    while normalized.ends_with('-') {
        normalized.pop();
    }
    if normalized.is_empty() {
        format!("legacy-{fallback}")
    } else {
        normalized
    }
}

fn parse_game_setting(name: &str) -> Option<(i64, &str)> {
    let remainder = name.strip_prefix("game_")?;
    let (id, setting) = remainder.split_once('_')?;
    Some((id.parse().ok()?, setting))
}

fn nonempty(value: &str) -> Option<String> {
    (!value.trim().is_empty()).then(|| value.to_owned())
}

const MAX_SUMMARY_DISPLAY_NAME_CHARS: usize = 200;

fn truncate_chars(value: &str, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        value.to_owned()
    } else {
        value.chars().take(max_chars).collect()
    }
}

fn fallback_name_from_location(location: &str) -> Option<String> {
    let trimmed = location.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(slug) = crate::legacy_archive::parse_modio_slug(trimmed) {
        let label = crate::legacy_archive::slug_to_display_name(&slug);
        if !label.trim().is_empty() {
            return Some(label);
        }
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        let (_, display) = crate::legacy_archive::parse_local_file_display(trimmed);
        if !display.trim().is_empty() {
            return Some(display);
        }
    }
    None
}

pub(crate) fn normalize_mod_display_name(
    display_name: &str,
    original_name: &str,
    name_id: &str,
    url: &str,
    cache_path: &str,
    fallback_id: &str,
) -> String {
    let candidate = if !display_name.trim().is_empty() {
        display_name.to_owned()
    } else if !original_name.trim().is_empty() {
        original_name.trim().to_owned()
    } else if !name_id.trim().is_empty() {
        name_id.trim().to_owned()
    } else if let Some(from_url) = fallback_name_from_location(url) {
        from_url
    } else if let Some(from_cache) = fallback_name_from_location(cache_path) {
        from_cache
    } else {
        fallback_id.to_owned()
    };
    truncate_chars(&candidate, MAX_SUMMARY_DISPLAY_NAME_CHARS)
}

fn legacy_version(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty() && trimmed != "-").then(|| value.to_owned())
}

fn legacy_ms(timestamp: i64) -> i64 {
    if timestamp > 10_000_000_000 {
        timestamp
    } else {
        timestamp.saturating_mul(1000)
    }
}

fn current_time_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(i64::MAX)
}
