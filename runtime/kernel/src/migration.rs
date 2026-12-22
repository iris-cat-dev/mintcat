use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use fs2::FileExt;
use serde::{Deserialize, Serialize};

use crate::{RuntimeMarker, RuntimePathError, LAYOUT_VERSION, MARKER_FILE, PRODUCT_ID};

const MIGRATION_LOCK_FILE: &str = ".mintcat-layout-migration.lock";
const CACHE_CONFIG_FILE: &str = "cache-directories.json";

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CacheDirectoriesConfig {
    current: Option<PathBuf>,
    previous: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    automatic: bool,
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn io_err(path: &Path, source: io::Error) -> RuntimePathError {
    RuntimePathError::Io {
        path: path.to_path_buf(),
        source,
    }
}

fn symlink_meta_optional(path: &Path) -> Result<Option<fs::Metadata>, RuntimePathError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io_err(path, error)),
    }
}

fn ensure_real_dir_if_exists(path: &Path) -> Result<bool, RuntimePathError> {
    match symlink_meta_optional(path)? {
        None => Ok(false),
        Some(meta) if meta.is_dir() && !is_link(&meta) => Ok(true),
        Some(_) => Err(RuntimePathError::InvalidMigrationPath {
            path: path.to_path_buf(),
            message: "expected a real directory, found a link or non-directory".to_owned(),
        }),
    }
}

fn is_dir_empty(path: &Path) -> Result<bool, RuntimePathError> {
    let mut entries = fs::read_dir(path).map_err(|error| io_err(path, error))?;
    match entries.next() {
        None => Ok(true),
        Some(Ok(_)) => Ok(false),
        Some(Err(error)) => Err(io_err(path, error)),
    }
}

fn acquire_migration_lock(lock_path: &Path) -> Result<File, RuntimePathError> {
    if let Some(meta) = symlink_meta_optional(lock_path)? {
        if !meta.is_file() || is_link(&meta) {
            return Err(RuntimePathError::InvalidMigrationPath {
                path: lock_path.to_path_buf(),
                message: "migration lock path is not a regular file".to_owned(),
            });
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)
        .map_err(|error| io_err(lock_path, error))?;
    for attempt in 0..20 {
        match FileExt::try_lock_exclusive(&file) {
            Ok(()) => return Ok(file),
            Err(_) if attempt < 19 => thread::sleep(Duration::from_millis(50)),
            Err(_) => return Err(RuntimePathError::MigrationBusy(lock_path.to_path_buf())),
        }
    }
    Err(RuntimePathError::MigrationBusy(lock_path.to_path_buf()))
}

fn verify_lock_free(lock_path: &Path) -> Result<(), RuntimePathError> {
    let Some(meta) = symlink_meta_optional(lock_path)? else {
        return Ok(());
    };
    if !meta.is_file() || is_link(&meta) {
        return Err(RuntimePathError::InvalidMigrationPath {
            path: lock_path.to_path_buf(),
            message: "lock path is not a regular file".to_owned(),
        });
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(lock_path)
        .map_err(|error| io_err(lock_path, error))?;
    for attempt in 0..10 {
        match FileExt::try_lock_exclusive(&file) {
            Ok(()) => {
                let _ = FileExt::unlock(&file);
                return Ok(());
            }
            Err(_) if attempt < 9 => thread::sleep(Duration::from_millis(50)),
            Err(_) => return Err(RuntimePathError::MigrationBusy(lock_path.to_path_buf())),
        }
    }
    Err(RuntimePathError::MigrationBusy(lock_path.to_path_buf()))
}

fn verify_data_dir_idle(root: &Path) -> Result<(), RuntimePathError> {
    for relative in [
        "runtime/launch.lock",
        "runtime/daemon.lock",
        "state/maintenance.lock",
        "state/mintcat.library/writer.lock",
        "config/writer.lock",
    ] {
        verify_lock_free(&root.join(relative))?;
    }
    Ok(())
}

fn read_validated_marker(root: &Path) -> Result<Option<RuntimeMarker>, RuntimePathError> {
    let marker_path = root.join(MARKER_FILE);
    let Some(meta) = symlink_meta_optional(&marker_path)? else {
        return Ok(None);
    };
    if !meta.is_file() || is_link(&meta) {
        return Err(RuntimePathError::InvalidMigrationPath {
            path: marker_path,
            message: "runtime marker must be a regular file".to_owned(),
        });
    }
    let bytes = fs::read(&marker_path).map_err(|error| io_err(&marker_path, error))?;
    let marker: RuntimeMarker =
        serde_json::from_slice(&bytes).map_err(|error| RuntimePathError::InvalidMarker {
            path: marker_path,
            message: error.to_string(),
        })?;
    if marker.product_id != PRODUCT_ID {
        return Err(RuntimePathError::WrongProduct {
            actual: marker.product_id,
        });
    }
    if marker.layout_version != LAYOUT_VERSION {
        return Err(RuntimePathError::IncompatibleLayout {
            actual: marker.layout_version,
        });
    }
    Ok(Some(marker))
}

fn is_transient_lock_name(name: &std::ffi::OsStr) -> bool {
    matches!(
        name.to_str(),
        Some("launch.lock" | "daemon.lock" | "maintenance.lock" | "writer.lock" | MIGRATION_LOCK_FILE)
    )
}

fn is_ignorable_os_metadata(name: &std::ffi::OsStr) -> bool {
    name.to_str().is_some_and(|s| {
        s.eq_ignore_ascii_case(".DS_Store")
            || s.eq_ignore_ascii_case("Thumbs.db")
            || s.eq_ignore_ascii_case("desktop.ini")
    })
}

fn simplify_windows_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(stripped) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
            let bytes = stripped.as_bytes();
            let is_drive = bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && bytes[2] == b'\\';
            if is_drive && stripped.len() < 260 {
                return PathBuf::from(stripped);
            }
        }
    }
    path
}

fn remove_regular_file(path: &Path) -> Result<(), RuntimePathError> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                perms.set_mode(perms.mode() | 0o200);
            }
            #[cfg(not(unix))]
            {
                perms.set_readonly(false);
            }
            let _ = fs::set_permissions(path, perms);
        }
    }
    fs::remove_file(path).map_err(|error| io_err(path, error))
}

fn files_identical(a: &Path, b: &Path) -> Result<bool, RuntimePathError> {
    let meta_a = fs::symlink_metadata(a).map_err(|error| io_err(a, error))?;
    let meta_b = fs::symlink_metadata(b).map_err(|error| io_err(b, error))?;
    if meta_a.len() != meta_b.len() {
        return Ok(false);
    }
    let mut file_a = File::open(a).map_err(|error| io_err(a, error))?;
    let mut file_b = File::open(b).map_err(|error| io_err(b, error))?;
    let mut buf_a = [0u8; 64 * 1024];
    let mut buf_b = [0u8; 64 * 1024];
    loop {
        let read_a = file_a.read(&mut buf_a).map_err(|error| io_err(a, error))?;
        let read_b = file_b.read(&mut buf_b).map_err(|error| io_err(b, error))?;
        if read_a != read_b || buf_a[..read_a] != buf_b[..read_b] {
            return Ok(false);
        }
        if read_a == 0 {
            return Ok(true);
        }
    }
}

fn merge_directory_contents(
    src_dir: &Path,
    dst_dir: &Path,
    allow_identical_file_dedup: bool,
) -> Result<(), RuntimePathError> {
    let entries = fs::read_dir(src_dir).map_err(|error| io_err(src_dir, error))?;
    for entry in entries {
        let entry = entry.map_err(|error| io_err(src_dir, error))?;
        let name = entry.file_name();
        let src = entry.path();
        let src_meta = fs::symlink_metadata(&src).map_err(|error| io_err(&src, error))?;
        if is_link(&src_meta) {
            return Err(RuntimePathError::InvalidMigrationPath {
                path: src,
                message: "refusing to migrate symlink or reparse point".to_owned(),
            });
        }
        let dst = dst_dir.join(&name);
        match symlink_meta_optional(&dst)? {
            None => {
                fs::rename(&src, &dst).map_err(|error| io_err(&dst, error))?;
            }
            Some(dst_meta) => {
                if is_link(&dst_meta) {
                    return Err(RuntimePathError::InvalidMigrationPath {
                        path: dst,
                        message: "destination contains a symlink or reparse point".to_owned(),
                    });
                }
                if src_meta.is_dir() && dst_meta.is_dir() {
                    merge_directory_contents(&src, &dst, allow_identical_file_dedup)?;
                    fs::remove_dir(&src).map_err(|error| io_err(&src, error))?;
                } else if src_meta.is_file() && dst_meta.is_file() {
                    if is_transient_lock_name(&name)
                        || is_ignorable_os_metadata(&name)
                        || (allow_identical_file_dedup && files_identical(&src, &dst)?)
                    {
                        remove_regular_file(&src)?;
                    } else {
                        return Err(RuntimePathError::InvalidMigrationPath {
                            path: dst,
                            message: "destination file already exists with different content"
                                .to_owned(),
                        });
                    }
                } else {
                    return Err(RuntimePathError::InvalidMigrationPath {
                        path: dst,
                        message: "destination entry type conflicts with source".to_owned(),
                    });
                }
            }
        }
    }
    Ok(())
}

fn canonical_variants(path: &Path) -> Vec<PathBuf> {
    let mut variants = Vec::new();
    let mut push = |candidate: PathBuf| {
        #[cfg(windows)]
        if let Some(stripped) = candidate.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
            let plain = PathBuf::from(stripped);
            if !variants.contains(&plain) {
                variants.push(plain);
            }
        }
        if !variants.contains(&candidate) {
            variants.push(candidate);
        }
    };
    push(path.to_path_buf());
    if let Ok(canon) = fs::canonicalize(path) {
        push(canon);
    } else if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(canon_parent) = fs::canonicalize(parent) {
            push(canon_parent.join(name));
        }
    }
    variants
}

fn canonical_with_suffix(root: &Path, suffix: &Path) -> Vec<PathBuf> {
    let mut variants = vec![root.join(suffix)];
    for base in canonical_variants(root) {
        let joined = base.join(suffix);
        if !variants.contains(&joined) {
            variants.push(joined);
        }
    }
    variants
}

fn rewrite_cache_directories_config(
    artifacts_dir: &Path,
    obsolete_default_paths: &[PathBuf],
    old_root_variants: &[(PathBuf, PathBuf)],
) -> Result<(), RuntimePathError> {
    let config_path = artifacts_dir.join(CACHE_CONFIG_FILE);
    let Some(meta) = symlink_meta_optional(&config_path)? else {
        return Ok(());
    };
    if !meta.is_file() || is_link(&meta) {
        return Err(RuntimePathError::InvalidMigrationPath {
            path: config_path,
            message: "cache-directories.json must be a regular file".to_owned(),
        });
    }
    let bytes = fs::read(&config_path).map_err(|error| io_err(&config_path, error))?;
    let mut config: CacheDirectoriesConfig = match serde_json::from_slice(&bytes) {
        Ok(parsed) => parsed,
        Err(_) => return Ok(()),
    };

    let matches_obsolete = |candidate: &Path| -> bool {
        let candidate_variants = canonical_variants(candidate);
        obsolete_default_paths.iter().any(|obsolete| {
            candidate == obsolete || candidate_variants.iter().any(|v| v == obsolete)
        })
    };

    let rewrite_prefix = |candidate: &Path| -> Option<PathBuf> {
        for (old_base, new_base) in old_root_variants {
            if let Ok(rest) = candidate.strip_prefix(old_base) {
                return Some(new_base.join(rest));
            }
        }
        None
    };

    let mut changed = false;
    if let Some(current) = config.current.clone() {
        if matches_obsolete(&current) {
            config.current = None;
            config.automatic = false;
            changed = true;
        } else if let Some(rewritten) = rewrite_prefix(&current) {
            config.current = Some(rewritten);
            changed = true;
        }
    }

    let mut next_previous = Vec::with_capacity(config.previous.len());
    for entry in &config.previous {
        if matches_obsolete(entry) {
            changed = true;
            continue;
        }
        let rewritten = match rewrite_prefix(entry) {
            Some(updated) => {
                changed = true;
                updated
            }
            None => entry.clone(),
        };
        if config.current.as_ref() == Some(&rewritten) || next_previous.contains(&rewritten) {
            changed = true;
            continue;
        }
        next_previous.push(rewritten);
    }
    config.previous = next_previous;

    if !changed {
        return Ok(());
    }

    let encoded = serde_json::to_vec(&config).expect("cache directories config is serializable");
    let pid = std::process::id();
    let mut temp_path = None;
    for attempt in 0..32u32 {
        let candidate = artifacts_dir.join(format!(".cache-directories-migrate-{pid}-{attempt}.tmp"));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(mut file) => {
                let write_res = file
                    .write_all(&encoded)
                    .and_then(|_| file.sync_all())
                    .map_err(|error| io_err(&candidate, error));
                drop(file);
                if let Err(error) = write_res {
                    let _ = fs::remove_file(&candidate);
                    return Err(error);
                }
                temp_path = Some(candidate);
                break;
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(io_err(&candidate, error)),
        }
    }
    let temp_path = temp_path.ok_or_else(|| {
        io_err(
            &config_path,
            io::Error::new(io::ErrorKind::AlreadyExists, "failed to allocate temp file"),
        )
    })?;
    if let Err(error) = fs::rename(&temp_path, &config_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(io_err(&config_path, error));
    }
    #[cfg(unix)]
    if let Ok(dir) = File::open(artifacts_dir) {
        let _ = dir.sync_all();
    }
    Ok(())
}

fn rewrite_transfer_part_paths(
    data_dir: &Path,
    rewrites: &[(Vec<PathBuf>, PathBuf)],
) -> Result<(), RuntimePathError> {
    if rewrites.is_empty() {
        return Ok(());
    }
    let db_path = data_dir.join("kernel.sqlite3");
    let Some(meta) = symlink_meta_optional(&db_path)? else {
        return Ok(());
    };
    if !meta.is_file() || is_link(&meta) || meta.len() < 16 {
        return Ok(());
    }
    let mut header = [0u8; 16];
    {
        let mut file = File::open(&db_path).map_err(|error| io_err(&db_path, error))?;
        if file.read_exact(&mut header).is_err() || &header != b"SQLite format 3\0" {
            return Ok(());
        }
    }

    let flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(mut connection) = rusqlite::Connection::open_with_flags(&db_path, flags) else {
        return Ok(());
    };
    let has_table: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transfer_attempts')",
            [],
            |row| row.get(0),
        )
        .unwrap_or(false);
    if !has_table {
        return Ok(());
    }

    let pending: Vec<(String, String)> = {
        let Ok(mut statement) = connection
            .prepare("SELECT attempt_id, part_path FROM transfer_attempts WHERE part_path IS NOT NULL")
        else {
            return Ok(());
        };
        let Ok(rows) = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }) else {
            return Ok(());
        };
        let mut updates = Vec::new();
        for row in rows.flatten() {
            let (attempt_id, part_path) = row;
            let path = Path::new(&part_path);
            let (Some(parent), Some(file_name)) = (path.parent(), path.file_name()) else {
                continue;
            };
            let parent_variants = canonical_variants(parent);
            if let Some((_, target_dir)) = rewrites.iter().find(|(old_variants, _)| {
                old_variants
                    .iter()
                    .any(|old| parent == old || parent_variants.iter().any(|v| v == old))
            }) {
                let updated = target_dir.join(file_name).to_string_lossy().into_owned();
                if updated != part_path {
                    updates.push((attempt_id, updated));
                }
            }
        }
        updates
    };

    if pending.is_empty() {
        return Ok(());
    }

    if let Ok(tx) = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate) {
        for (attempt_id, updated) in pending {
            let conflict: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM transfer_attempts WHERE part_path = ?1 AND attempt_id != ?2)",
                    rusqlite::params![&updated, &attempt_id],
                    |row| row.get(0),
                )
                .unwrap_or(true);
            if !conflict {
                let _ = tx.execute(
                    "UPDATE transfer_attempts SET part_path = ?1 WHERE attempt_id = ?2",
                    rusqlite::params![&updated, &attempt_id],
                );
            }
        }
        let _ = tx.commit();
    }
    Ok(())
}

fn migrate_internal_layout_locked(
    data_dir: &Path,
    extra_obsolete_cache_paths: &[PathBuf],
    extra_part_rewrites: &[(Vec<PathBuf>, PathBuf)],
) -> Result<(), RuntimePathError> {
    let old_config = data_dir.join("state").join("mintcat.library");
    let new_config = data_dir.join("config");
    let old_cache = data_dir.join("artifacts").join("blobs").join("sha256");
    let new_cache = data_dir.join("cache");
    let artifacts_dir = data_dir.join("artifacts");

    let needs_config = symlink_meta_optional(&old_config)?.is_some()
        && symlink_meta_optional(&new_config.join("library.sqlite"))?.is_none();
    if needs_config && ensure_real_dir_if_exists(&old_config)? {
        let target_exists = ensure_real_dir_if_exists(&new_config)?;
        if !target_exists {
            fs::rename(&old_config, &new_config).map_err(|error| io_err(&new_config, error))?;
        } else if is_dir_empty(&new_config)? {
            fs::remove_dir(&new_config).map_err(|error| io_err(&new_config, error))?;
            fs::rename(&old_config, &new_config).map_err(|error| io_err(&new_config, error))?;
        } else {
            merge_directory_contents(&old_config, &new_config, false)?;
            fs::remove_dir(&old_config).map_err(|error| io_err(&old_config, error))?;
        }
    }

    let mut part_rewrites = extra_part_rewrites.to_vec();
    if ensure_real_dir_if_exists(&old_cache)? {
        let old_cache_variants = canonical_with_suffix(data_dir, Path::new("artifacts/blobs/sha256"));
        let mut obsolete_defaults = old_cache_variants.clone();
        obsolete_defaults.extend(canonical_with_suffix(data_dir, Path::new("cache")));
        obsolete_defaults.extend(extra_obsolete_cache_paths.iter().cloned());

        let target_exists = ensure_real_dir_if_exists(&new_cache)?;
        if !target_exists {
            fs::rename(&old_cache, &new_cache).map_err(|error| io_err(&new_cache, error))?;
        } else if is_dir_empty(&new_cache)? {
            fs::remove_dir(&new_cache).map_err(|error| io_err(&new_cache, error))?;
            fs::rename(&old_cache, &new_cache).map_err(|error| io_err(&new_cache, error))?;
        } else {
            merge_directory_contents(&old_cache, &new_cache, true)?;
            fs::remove_dir(&old_cache).map_err(|error| io_err(&old_cache, error))?;
        }
        let _ = fs::remove_dir(artifacts_dir.join("blobs"));
        rewrite_cache_directories_config(&artifacts_dir, &obsolete_defaults, &[])?;
        part_rewrites.push((old_cache_variants, new_cache));
    }

    rewrite_transfer_part_paths(data_dir, &part_rewrites)?;
    Ok(())
}

/// Migrate legacy internal subdirectories (`state/mintcat.library` -> `config`,
/// `artifacts/blobs/sha256` -> `cache`) inside an already-resolved data directory.
/// Safe to call repeatedly: becomes a fast no-op once migrated (or when `config/library.sqlite`
/// is already populated and no legacy cache remains).
pub fn migrate_internal_layout(data_dir: &Path) -> Result<(), RuntimePathError> {
    let old_config = data_dir.join("state").join("mintcat.library");
    let new_config = data_dir.join("config");
    let old_cache = data_dir.join("artifacts").join("blobs").join("sha256");

    let needs_config = symlink_meta_optional(&old_config)?.is_some()
        && symlink_meta_optional(&new_config.join("library.sqlite"))?.is_none();
    let needs_cache = symlink_meta_optional(&old_cache)?.is_some();
    if !needs_config && !needs_cache {
        return Ok(());
    }

    let runtime_dir = data_dir.join("runtime");
    fs::create_dir_all(&runtime_dir).map_err(|error| io_err(&runtime_dir, error))?;
    let lock_path = runtime_dir.join(MIGRATION_LOCK_FILE);
    let _migration_lock = acquire_migration_lock(&lock_path)?;

    // Re-check inside the migration lock so concurrent callers never probe live daemon locks
    // once another caller finished migrating.
    let needs_config = symlink_meta_optional(&old_config)?.is_some()
        && symlink_meta_optional(&new_config.join("library.sqlite"))?.is_none();
    let needs_cache = symlink_meta_optional(&old_cache)?.is_some();
    if !needs_config && !needs_cache {
        drop(_migration_lock);
        let _ = fs::remove_file(&lock_path);
        return Ok(());
    }

    verify_data_dir_idle(data_dir)?;
    migrate_internal_layout_locked(data_dir, &[], &[])?;

    drop(_migration_lock);
    let _ = fs::remove_file(&lock_path);
    Ok(())
}

/// Migrate a legacy outer vNext data directory (for example `<base>/vnext` -> `<base>`
/// or `<base>/isolated-vnext-development` -> `<base>/dev`) and its internal layout.
///
/// Returns `Ok(true)` if an outer migration occurred, or `Ok(false)` if not needed.
/// Moving `.mintcat-vnext.json` last ensures an interrupted migration resumes cleanly.
pub fn migrate_data_directory(
    legacy_root: &Path,
    target_root: &Path,
) -> Result<bool, RuntimePathError> {
    if legacy_root == target_root {
        return Ok(false);
    }

    // Fast path when target is already initialized or legacy directory does not exist.
    if symlink_meta_optional(&target_root.join(MARKER_FILE))?.is_some() {
        migrate_internal_layout(target_root)?;
        return Ok(false);
    }
    if symlink_meta_optional(legacy_root)?.is_none() {
        return Ok(false);
    }

    let lock_parent = legacy_root
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(target_root);
    let lock_path = lock_parent.join(MIGRATION_LOCK_FILE);
    let _migration_lock = acquire_migration_lock(&lock_path)?;

    // Re-check inside lock.
    if symlink_meta_optional(&target_root.join(MARKER_FILE))?.is_some() {
        drop(_migration_lock);
        let _ = fs::remove_file(&lock_path);
        migrate_internal_layout(target_root)?;
        return Ok(false);
    }
    if !ensure_real_dir_if_exists(legacy_root)? {
        drop(_migration_lock);
        let _ = fs::remove_file(&lock_path);
        return Ok(false);
    }
    if read_validated_marker(legacy_root)?.is_none() {
        drop(_migration_lock);
        let _ = fs::remove_file(&lock_path);
        return Ok(false);
    }

    let target_exists = ensure_real_dir_if_exists(target_root)?;
    if target_exists && symlink_meta_optional(&target_root.join("mintcat.sqlite"))?.is_some() {
        return Err(RuntimePathError::LegacyDatabase(target_root.to_path_buf()));
    }

    verify_data_dir_idle(legacy_root)?;
    if target_exists {
        verify_data_dir_idle(target_root)?;
    }

    // Capture legacy canonical paths before moving so cache-directories.json and transfer
    // checkpoints can be updated accurately.
    let legacy_variants = canonical_variants(legacy_root);
    let legacy_cache_variants: Vec<PathBuf> =
        canonical_with_suffix(legacy_root, Path::new("artifacts/blobs/sha256"))
            .into_iter()
            .chain(canonical_with_suffix(legacy_root, Path::new("cache")))
            .collect();
    let legacy_transfers_variants = canonical_with_suffix(legacy_root, Path::new("runtime/transfers"));

    // Remove stale Unix sockets if present (daemon.lock was already verified free).
    for root in [legacy_root, target_root] {
        let stale_sock = root.join("runtime").join("mintcat.sock");
        if let Some(meta) = symlink_meta_optional(&stale_sock)? {
            if !meta.is_dir() && !is_link(&meta) {
                let _ = fs::remove_file(&stale_sock);
            }
        }
    }

    let moved_marker_already = if !target_exists {
        fs::rename(legacy_root, target_root).map_err(|error| io_err(target_root, error))?;
        true
    } else {
        // Move all entries except `.mintcat-vnext.json` first, finish internal migration and
        // config rewrites, then move the marker last so an interrupted migration always resumes.
        let mut non_marker = Vec::new();
        for entry in fs::read_dir(legacy_root).map_err(|error| io_err(legacy_root, error))? {
            let entry = entry.map_err(|error| io_err(legacy_root, error))?;
            let name = entry.file_name();
            if name == MARKER_FILE || name == MIGRATION_LOCK_FILE {
                continue;
            }
            let src = entry.path();
            let meta = fs::symlink_metadata(&src).map_err(|error| io_err(&src, error))?;
            if is_link(&meta) {
                return Err(RuntimePathError::InvalidMigrationPath {
                    path: src,
                    message: "refusing to migrate symlink or reparse point".to_owned(),
                });
            }
            non_marker.push((name, src, meta));
        }

        for (name, src, src_meta) in non_marker {
            let dst = target_root.join(&name);
            match symlink_meta_optional(&dst)? {
                None => {
                    fs::rename(&src, &dst).map_err(|error| io_err(&dst, error))?;
                }
                Some(dst_meta) => {
                    if is_link(&dst_meta) {
                        return Err(RuntimePathError::InvalidMigrationPath {
                            path: dst,
                            message: "destination contains a symlink or reparse point".to_owned(),
                        });
                    }
                    if src_meta.is_dir() && dst_meta.is_dir() {
                        merge_directory_contents(&src, &dst, false)?;
                        fs::remove_dir(&src).map_err(|error| io_err(&src, error))?;
                    } else if src_meta.is_file()
                        && dst_meta.is_file()
                        && (is_transient_lock_name(&name) || is_ignorable_os_metadata(&name))
                    {
                        remove_regular_file(&src)?;
                    } else {
                        return Err(RuntimePathError::InvalidMigrationPath {
                            path: dst,
                            message: "destination file already exists before migration".to_owned(),
                        });
                    }
                }
            }
        }
        false
    };

    let target_canonical = simplify_windows_verbatim(
        fs::canonicalize(target_root).unwrap_or_else(|_| target_root.to_path_buf()),
    );
    let prefix_rewrites: Vec<(PathBuf, PathBuf)> = legacy_variants
        .into_iter()
        .map(|old| (old, target_canonical.clone()))
        .collect();
    let mut all_obsolete = legacy_cache_variants.clone();
    all_obsolete.extend(canonical_with_suffix(target_root, Path::new("artifacts/blobs/sha256")));
    all_obsolete.extend(canonical_with_suffix(target_root, Path::new("cache")));
    rewrite_cache_directories_config(
        &target_root.join("artifacts"),
        &all_obsolete,
        &prefix_rewrites,
    )?;

    let target_transfers = fs::canonicalize(target_root.join("runtime/transfers"))
        .unwrap_or_else(|_| target_root.join("runtime/transfers"));
    let extra_part_rewrites = vec![
        (legacy_cache_variants, target_root.join("cache")),
        (legacy_transfers_variants, target_transfers),
    ];

    let inner_runtime = target_root.join("runtime");
    fs::create_dir_all(&inner_runtime).map_err(|error| io_err(&inner_runtime, error))?;
    let inner_lock_path = inner_runtime.join(MIGRATION_LOCK_FILE);
    let inner_lock = acquire_migration_lock(&inner_lock_path)?;
    migrate_internal_layout_locked(target_root, &all_obsolete, &extra_part_rewrites)?;
    drop(inner_lock);
    let _ = fs::remove_file(&inner_lock_path);

    if !moved_marker_already {
        let src_marker = legacy_root.join(MARKER_FILE);
        let dst_marker = target_root.join(MARKER_FILE);
        fs::rename(&src_marker, &dst_marker).map_err(|error| io_err(&dst_marker, error))?;
        let _ = fs::remove_dir(legacy_root);
    }

    drop(_migration_lock);
    let _ = fs::remove_file(&lock_path);
    Ok(true)
}
