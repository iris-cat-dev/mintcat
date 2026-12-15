mod database;
mod migration;
mod packaging;
mod storage;

pub use database::{KernelDatabase, KernelDatabaseError};
pub use migration::{migrate_data_directory, migrate_internal_layout};
pub use packaging::{packaged_resource_directory, DESKTOP_PRODUCT_NAME};
pub use storage::{filesystem_details, is_private_file, is_system_volume, physical_volume, volume_for_path};

use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const PRODUCT_ID: &str = "mintcat-vnext";
pub const LAYOUT_VERSION: u32 = 1;
pub const DATA_DIR_ENV: &str = "MINTCAT_DATA_DIR";
pub(crate) const MARKER_FILE: &str = ".mintcat-vnext.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RuntimeEnvironment {
    Development,
    Test,
    Production,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLayout {
    pub product_id: &'static str,
    pub layout_version: u32,
    pub data_dir: PathBuf,
    pub marker: PathBuf,
    pub kernel_database: PathBuf,
    pub config_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub state_dir: PathBuf,
    pub runtime_dir: PathBuf,
    pub endpoint: PathBuf,
    pub artifacts_dir: PathBuf,
    pub initialized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimePaths {
    data_dir: PathBuf,
}

#[derive(Debug, Error)]
pub enum RuntimePathError {
    #[error("the vNext data directory must be explicit and non-empty")]
    MissingDataDir,
    #[error("refusing to initialize unmarked directory containing legacy database: {0}")]
    LegacyDatabase(PathBuf),
    #[error("runtime marker at {path} is invalid: {message}")]
    InvalidMarker { path: PathBuf, message: String },
    #[error("runtime marker belongs to {actual}, expected {PRODUCT_ID}")]
    WrongProduct { actual: String },
    #[error("runtime layout version {actual} is incompatible with {LAYOUT_VERSION}")]
    IncompatibleLayout { actual: u32 },
    #[error("cannot migrate runtime directory while lock {0} is held by another process")]
    MigrationBusy(PathBuf),
    #[error("refusing to migrate unsafe path {path}: {message}")]
    InvalidMigrationPath { path: PathBuf, message: String },
    #[error("runtime path I/O failed for {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RuntimeMarker {
    pub(crate) product_id: String,
    pub(crate) layout_version: u32,
    pub(crate) environment: RuntimeEnvironment,
}

impl RuntimePaths {
    pub fn new(data_dir: impl Into<PathBuf>) -> Result<Self, RuntimePathError> {
        let data_dir = data_dir.into();
        if data_dir.as_os_str().is_empty() {
            return Err(RuntimePathError::MissingDataDir);
        }
        Ok(Self { data_dir })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn layout(&self) -> RuntimeLayout {
        let runtime_dir = self.data_dir.join("runtime");
        RuntimeLayout {
            product_id: PRODUCT_ID,
            layout_version: LAYOUT_VERSION,
            data_dir: self.data_dir.clone(),
            marker: self.data_dir.join(MARKER_FILE),
            kernel_database: self.data_dir.join("kernel.sqlite3"),
            config_dir: self.data_dir.join("config"),
            cache_dir: self.data_dir.join("cache"),
            state_dir: self.data_dir.join("state"),
            endpoint: runtime_dir.join("mintcat.sock"),
            runtime_dir,
            artifacts_dir: self.data_dir.join("artifacts"),
            initialized: self.marker_is_compatible().unwrap_or(false),
        }
    }

    pub fn initialize(
        &self,
        environment: RuntimeEnvironment,
    ) -> Result<RuntimeLayout, RuntimePathError> {
        let marker_path = self.data_dir.join(MARKER_FILE);
        if marker_path.exists() {
            self.read_marker()?;
        } else if self.data_dir.join("mintcat.sqlite").exists() {
            return Err(RuntimePathError::LegacyDatabase(self.data_dir.clone()));
        }

        create_dir(&self.data_dir)?;
        create_dir(&self.data_dir.join("runtime"))?;
        create_dir(&self.data_dir.join("artifacts"))?;
        create_dir(&self.data_dir.join("state"))?;
        migration::migrate_internal_layout(&self.data_dir)?;
        create_dir(&self.data_dir.join("config"))?;
        create_dir(&self.data_dir.join("cache"))?;

        if !marker_path.exists() {
            let marker = RuntimeMarker {
                product_id: PRODUCT_ID.to_owned(),
                layout_version: LAYOUT_VERSION,
                environment,
            };
            let bytes = serde_json::to_vec_pretty(&marker).expect("runtime marker is serializable");
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&marker_path)
                .map_err(|source| RuntimePathError::Io {
                    path: marker_path.clone(),
                    source,
                })?;
            file.write_all(&bytes)
                .and_then(|_| file.write_all(b"\n"))
                .and_then(|_| file.sync_all())
                .map_err(|source| RuntimePathError::Io {
                    path: marker_path.clone(),
                    source,
                })?;
        }

        let mut layout = self.layout();
        layout.initialized = true;
        Ok(layout)
    }

    fn marker_is_compatible(&self) -> Result<bool, RuntimePathError> {
        let marker_path = self.data_dir.join(MARKER_FILE);
        if !marker_path.exists() {
            return Ok(false);
        }
        self.read_marker()?;
        Ok(true)
    }

    fn read_marker(&self) -> Result<RuntimeMarker, RuntimePathError> {
        let marker_path = self.data_dir.join(MARKER_FILE);
        let bytes = fs::read(&marker_path).map_err(|source| RuntimePathError::Io {
            path: marker_path.clone(),
            source,
        })?;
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
        Ok(marker)
    }
}

fn create_dir(path: &Path) -> Result<(), RuntimePathError> {
    fs::create_dir_all(path).map_err(|source| RuntimePathError::Io {
        path: path.to_path_buf(),
        source,
    })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use super::{RuntimeEnvironment, RuntimePathError, RuntimePaths, PRODUCT_ID};

    #[test]
    fn initializes_only_the_explicit_vnext_directory() {
        let sandbox = tempdir().unwrap();
        let legacy = sandbox.path().join("legacy");
        let isolated = sandbox.path().join("vnext");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("mintcat.sqlite"), b"legacy-sentinel").unwrap();

        let layout = RuntimePaths::new(&isolated)
            .unwrap()
            .initialize(RuntimeEnvironment::Test)
            .unwrap();

        assert!(layout.initialized);
        assert_eq!(layout.product_id, PRODUCT_ID);
        assert!(layout.marker.is_file());
        assert!(layout.config_dir.is_dir());
        assert!(layout.cache_dir.is_dir());
        assert!(layout.state_dir.is_dir());
        assert!(layout.runtime_dir.is_dir());
        assert!(layout.artifacts_dir.is_dir());
        assert_eq!(layout.config_dir, isolated.join("config"));
        assert_eq!(layout.cache_dir, isolated.join("cache"));
        assert_eq!(
            fs::read(legacy.join("mintcat.sqlite")).unwrap(),
            b"legacy-sentinel"
        );
        assert!(!legacy.join(".mintcat-vnext.json").exists());
    }

    #[test]
    fn refuses_an_unmarked_legacy_database_directory() {
        let sandbox = tempdir().unwrap();
        fs::write(sandbox.path().join("mintcat.sqlite"), b"legacy").unwrap();

        let error = RuntimePaths::new(sandbox.path())
            .unwrap()
            .initialize(RuntimeEnvironment::Test)
            .unwrap_err();

        assert!(matches!(error, RuntimePathError::LegacyDatabase(_)));
        assert_eq!(
            fs::read(sandbox.path().join("mintcat.sqlite")).unwrap(),
            b"legacy"
        );
        assert!(!sandbox.path().join(".mintcat-vnext.json").exists());
    }

    #[test]
    fn rejects_a_marker_from_another_product() {
        let sandbox = tempdir().unwrap();
        fs::write(
            sandbox.path().join(".mintcat-vnext.json"),
            r#"{"productId":"other","layoutVersion":1,"environment":"test"}"#,
        )
        .unwrap();

        let error = RuntimePaths::new(sandbox.path())
            .unwrap()
            .initialize(RuntimeEnvironment::Test)
            .unwrap_err();

        assert!(matches!(error, RuntimePathError::WrongProduct { .. }));
    }

    #[test]
    fn migrates_legacy_internal_subdirectories_with_wal_and_cache_config() {
        let sandbox = tempdir().unwrap();
        let data = sandbox.path().join("data");
        let old_config = data.join("state/mintcat.library");
        let old_cache = data.join("artifacts/blobs/sha256");
        let custom_cache = sandbox.path().join("MintCat-cache-external");
        fs::create_dir_all(&old_config).unwrap();
        fs::create_dir_all(&old_cache).unwrap();
        fs::create_dir_all(&custom_cache).unwrap();
        fs::create_dir_all(data.join("runtime")).unwrap();
        fs::write(
            data.join(".mintcat-vnext.json"),
            r#"{"productId":"mintcat-vnext","layoutVersion":1,"environment":"test"}"#,
        )
        .unwrap();
        fs::write(old_config.join("library.sqlite"), b"db-bytes").unwrap();
        fs::write(old_config.join("library.sqlite-wal"), b"wal-bytes").unwrap();
        fs::write(old_config.join("library.sqlite-shm"), b"shm-bytes").unwrap();
        fs::write(old_config.join("write-epoch"), b"7").unwrap();
        let blob_hex = "a".repeat(64);
        fs::write(old_cache.join(&blob_hex), b"mod-payload").unwrap();
        fs::write(
            data.join("artifacts/cache-directories.json"),
            serde_json::to_vec(&serde_json::json!({
                "current": custom_cache,
                "previous": [old_cache],
                "automatic": false
            }))
            .unwrap(),
        )
        .unwrap();

        let layout = RuntimePaths::new(&data)
            .unwrap()
            .initialize(RuntimeEnvironment::Test)
            .unwrap();

        assert!(!old_config.exists());
        assert!(!old_cache.exists());
        assert!(!data.join("artifacts/blobs").exists());
        assert_eq!(fs::read(layout.config_dir.join("library.sqlite")).unwrap(), b"db-bytes");
        assert_eq!(fs::read(layout.config_dir.join("library.sqlite-wal")).unwrap(), b"wal-bytes");
        assert_eq!(fs::read(layout.config_dir.join("library.sqlite-shm")).unwrap(), b"shm-bytes");
        assert_eq!(fs::read(layout.config_dir.join("write-epoch")).unwrap(), b"7");
        assert_eq!(fs::read(layout.cache_dir.join(&blob_hex)).unwrap(), b"mod-payload");

        let config: serde_json::Value =
            serde_json::from_slice(&fs::read(data.join("artifacts/cache-directories.json")).unwrap())
                .unwrap();
        assert_eq!(config["current"], custom_cache.to_str().unwrap());
        assert_eq!(config["previous"], serde_json::json!([]));
    }

    #[test]
    fn migrates_outer_vnext_directory_into_parent_and_resumes_partial_migration() {
        let sandbox = tempdir().unwrap();
        let base = sandbox.path().join("work.mintcat.vnext");
        let legacy = base.join("vnext");
        fs::create_dir_all(legacy.join("state/mintcat.library")).unwrap();
        fs::create_dir_all(legacy.join("artifacts/blobs/sha256")).unwrap();
        fs::create_dir_all(legacy.join("runtime")).unwrap();
        // Simulate an existing unrelated desktop file (like macOS window placement) in base.
        fs::write(base.join("mintcat-window-placement.json"), b"{\"width\":1500}").unwrap();
        // Simulate a partial previous crash that already created `state/` in base.
        fs::create_dir_all(base.join("state")).unwrap();
        fs::write(base.join("state/already-moved"), b"ok").unwrap();
        fs::write(legacy.join("state/mintcat.library/library.sqlite"), b"lib").unwrap();
        fs::write(legacy.join("state/installation-id"), b"uuid").unwrap();
        fs::write(legacy.join("artifacts/blobs/sha256/deadbeef"), b"blob").unwrap();
        fs::write(legacy.join("kernel.sqlite3"), b"kernel").unwrap();
        fs::write(
            legacy.join(".mintcat-vnext.json"),
            r#"{"productId":"mintcat-vnext","layoutVersion":1,"environment":"production"}"#,
        )
        .unwrap();

        assert!(super::migrate_data_directory(&legacy, &base).unwrap());
        assert!(!legacy.exists());
        assert!(base.join(".mintcat-vnext.json").is_file());
        assert_eq!(fs::read(base.join("mintcat-window-placement.json")).unwrap(), b"{\"width\":1500}");
        assert_eq!(fs::read(base.join("state/already-moved")).unwrap(), b"ok");
        assert_eq!(fs::read(base.join("state/installation-id")).unwrap(), b"uuid");
        assert_eq!(fs::read(base.join("config/library.sqlite")).unwrap(), b"lib");
        assert_eq!(fs::read(base.join("cache/deadbeef")).unwrap(), b"blob");
        assert_eq!(fs::read(base.join("kernel.sqlite3")).unwrap(), b"kernel");

        // Second call is an idempotent no-op.
        assert!(!super::migrate_data_directory(&legacy, &base).unwrap());
    }

    #[test]
    fn migration_protects_non_empty_target_and_rejects_held_daemon_lock() {
        use fs2::FileExt;

        let sandbox = tempdir().unwrap();
        let base = sandbox.path().join("app");
        let legacy = base.join("vnext");
        fs::create_dir_all(legacy.join("runtime")).unwrap();
        fs::write(
            legacy.join(".mintcat-vnext.json"),
            r#"{"productId":"mintcat-vnext","layoutVersion":1,"environment":"production"}"#,
        )
        .unwrap();
        fs::write(legacy.join("kernel.sqlite3"), b"old-kernel").unwrap();

        // Held daemon.lock blocks migration.
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(legacy.join("runtime/daemon.lock"))
            .unwrap();
        lock.try_lock_exclusive().unwrap();
        assert!(matches!(
            super::migrate_data_directory(&legacy, &base),
            Err(RuntimePathError::MigrationBusy(_))
        ));
        drop(lock);

        // Existing initialized target is never overwritten by a stale legacy directory.
        fs::write(
            base.join(".mintcat-vnext.json"),
            r#"{"productId":"mintcat-vnext","layoutVersion":1,"environment":"production"}"#,
        )
        .unwrap();
        fs::write(base.join("kernel.sqlite3"), b"new-kernel").unwrap();
        assert!(!super::migrate_data_directory(&legacy, &base).unwrap());
        assert_eq!(fs::read(base.join("kernel.sqlite3")).unwrap(), b"new-kernel");
        assert!(legacy.exists());
    }

    #[cfg(unix)]
    #[test]
    fn migration_rejects_symlinks() {
        let sandbox = tempdir().unwrap();
        let outside = sandbox.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret"), b"do-not-move").unwrap();

        let base = sandbox.path().join("app");
        fs::create_dir_all(&base).unwrap();
        let legacy_link = base.join("vnext");
        std::os::unix::fs::symlink(&outside, &legacy_link).unwrap();
        assert!(matches!(
            super::migrate_data_directory(&legacy_link, &base),
            Err(RuntimePathError::InvalidMigrationPath { .. })
        ));
        assert_eq!(fs::read(outside.join("secret")).unwrap(), b"do-not-move");

        // Internal symlinked legacy config directory is also rejected.
        let data = sandbox.path().join("data");
        fs::create_dir_all(data.join("state")).unwrap();
        std::os::unix::fs::symlink(&outside, data.join("state/mintcat.library")).unwrap();
        assert!(matches!(
            super::migrate_internal_layout(&data),
            Err(RuntimePathError::InvalidMigrationPath { .. })
        ));
        assert_eq!(fs::read(outside.join("secret")).unwrap(), b"do-not-move");
    }

    #[test]
    fn migration_ignores_os_metadata_and_rewrites_transfer_part_paths() {
        let sandbox = tempdir().unwrap();
        let base = sandbox.path().join("work.mintcat.vnext");
        let legacy = base.join("vnext");
        let old_cache = legacy.join("artifacts/blobs/sha256");
        fs::create_dir_all(legacy.join("state/mintcat.library")).unwrap();
        fs::create_dir_all(&old_cache).unwrap();
        fs::create_dir_all(legacy.join("runtime")).unwrap();
        fs::write(
            legacy.join(".mintcat-vnext.json"),
            r#"{"productId":"mintcat-vnext","layoutVersion":1,"environment":"production"}"#,
        )
        .unwrap();
        // Finder/Explorer metadata in both source and destination must never abort migration.
        fs::write(base.join(".DS_Store"), b"parent-finder-meta").unwrap();
        fs::write(legacy.join(".DS_Store"), b"child-finder-meta").unwrap();
        fs::write(base.join("desktop.ini"), b"parent-win").unwrap();
        fs::write(legacy.join("desktop.ini"), b"child-win").unwrap();

        let part_name = "11111111-2222-3333-4444-555555555555.part";
        let old_part = old_cache.join(part_name);
        fs::write(&old_part, b"partial-download").unwrap();

        let db = rusqlite::Connection::open(legacy.join("kernel.sqlite3")).unwrap();
        db.execute_batch(
            "CREATE TABLE transfer_attempts (
               attempt_id TEXT PRIMARY KEY,
               part_path TEXT UNIQUE
             );",
        )
        .unwrap();
        db.execute(
            "INSERT INTO transfer_attempts(attempt_id, part_path) VALUES (?1, ?2)",
            rusqlite::params!["att-1", old_part.to_string_lossy().as_ref()],
        )
        .unwrap();
        drop(db);

        assert!(super::migrate_data_directory(&legacy, &base).unwrap());
        assert!(!legacy.exists());
        assert_eq!(fs::read(base.join("cache").join(part_name)).unwrap(), b"partial-download");

        let db = rusqlite::Connection::open(base.join("kernel.sqlite3")).unwrap();
        let rewritten: String = db
            .query_row(
                "SELECT part_path FROM transfer_attempts WHERE attempt_id = 'att-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(rewritten, base.join("cache").join(part_name).to_string_lossy());
    }

    #[test]
    fn internal_migration_is_nonblocking_when_config_already_populated() {
        use fs2::FileExt;

        let sandbox = tempdir().unwrap();
        let data = sandbox.path().join("data");
        fs::create_dir_all(data.join("state/mintcat.library")).unwrap();
        fs::create_dir_all(data.join("config")).unwrap();
        fs::create_dir_all(data.join("runtime")).unwrap();
        fs::write(data.join("state/mintcat.library/library.sqlite"), b"stale-old-db").unwrap();
        fs::write(data.join("config/library.sqlite"), b"active-new-db").unwrap();

        let daemon_lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data.join("runtime/daemon.lock"))
            .unwrap();
        daemon_lock.try_lock_exclusive().unwrap();
        let writer_lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data.join("config/writer.lock"))
            .unwrap();
        writer_lock.try_lock_exclusive().unwrap();

        // Must succeed immediately without probing live daemon locks or overwriting active DB.
        super::migrate_internal_layout(&data).unwrap();
        assert_eq!(fs::read(data.join("config/library.sqlite")).unwrap(), b"active-new-db");
        assert_eq!(
            fs::read(data.join("state/mintcat.library/library.sqlite")).unwrap(),
            b"stale-old-db"
        );
    }
}
