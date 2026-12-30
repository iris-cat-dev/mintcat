use anyhow::{ensure, Context, Result};
use rusqlite::{Connection, OpenFlags, TransactionBehavior, MAIN_DB};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::Manager;

const TIMEOUT: Duration = Duration::from_secs(5);
const MIGRATION: &str = "library_storage_v2";

pub(crate) fn path(app: &tauri::AppHandle) -> Result<PathBuf> {
    Ok(app
        .path()
        .config_dir()?
        .join("com.mint.cat")
        .join("mintcat.sqlite"))
}

fn configure(db: &Connection) -> Result<()> {
    db.busy_timeout(TIMEOUT)?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
    Ok(())
}

fn enable_wal(db: &Connection) -> Result<()> {
    let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    ensure!(mode == "wal", "无法启用 WAL，当前日志模式为 {mode}");
    Ok(())
}

pub(crate) fn open_existing(path: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    configure(&db)?;
    enable_wal(&db)?;
    Ok(db)
}

pub(crate) fn schema() -> String {
    // Use the same generated Drizzle SQL as the 0.5.5 client, never SQL supplied over IPC.
    include_str!("../../src/storage/db/SQL.ts")
        .split_once('`')
        .unwrap()
        .1
        .rsplit_once('`')
        .unwrap()
        .0
        .replace("\\`", "`")
}

fn create(path: &Path) -> Result<()> {
    for suffix in ["sqlite-wal", "sqlite-shm", "sqlite-journal"] {
        ensure!(
            !path.with_extension(suffix).try_exists()?,
            "数据库主文件缺失但日志仍在，已停止新建"
        );
    }
    // Publish only a complete file, with no changes left in a temporary WAL.
    let file = tempfile::NamedTempFile::new_in(path.parent().unwrap())?.into_temp_path();
    let mut db = Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    configure(&db)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(&schema())?;
    tx.execute_batch(crate::cache_cleanup::CREATE_HISTORY)?;
    tx.execute_batch(crate::download_receipt::CREATE_PINS)?;
    tx.execute_batch(
        "INSERT INTO games(name, display_name, icon, install_path, is_active) VALUES
         ('drg', 'Deep Rock Galactic', 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/548430/header.jpg', '', 1),
         ('rc', 'Deep Rock Galactic: Rogue Core', 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/2605790/c0a291000146bffd3c7934ac69e2dbdea86aef4f/header.jpg', '', 0);
         INSERT INTO users(username) VALUES ('default_user');",
    )?;
    tx.execute(
        "INSERT INTO settings(name,value) VALUES (?1,'done')",
        [MIGRATION],
    )?;
    tx.commit()?;
    enable_wal(&db)?;
    db.close().map_err(|(_, e)| e)?;
    file.persist_noclobber(path)?;
    Ok(())
}

fn check(path: &Path) -> Result<()> {
    // SQLITE_OPEN_READ_ONLY skips CHECK constraints during integrity_check.
    // Require an existing file, forbid SQL writes and check before enabling WAL.
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(TIMEOUT)?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")?;
    let result: String = db.query_row("PRAGMA integrity_check(1)", [], |r| r.get(0))?;
    ensure!(result == "ok", "SQLite 完整性检查失败：{result}");
    for table in [
        "games",
        "users",
        "profiles",
        "profile_folders",
        "profile_mods",
        "mods",
        "mod_versions",
        "mod_status",
        "mod_downloads",
        "oauths",
        "settings",
    ] {
        ensure!(
            db.table_exists(None, table)?,
            "数据库结构不完整，缺少表 {table}"
        );
    }
    // Dangling references in legacy trees are not physical corruption. Keep those rows readable.
    if db.prepare("PRAGMA foreign_key_check")?.exists([])? {
        log::warn!("旧数据库中存在孤立记录，已原样保留：{}", path.display());
    }
    Ok(())
}

fn snapshot(path: &Path) -> Result<()> {
    // BEGIN IMMEDIATE on the writer pins the pre-migration state. SQLite's backup API
    // needs a separate reader and includes committed pages still in the source WAL.
    let reader = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let file = tempfile::Builder::new()
        .prefix("mintcat.pre-migration-")
        .suffix(".sqlite")
        .tempfile_in(path.parent().unwrap())?
        .into_temp_path();
    reader.backup(MAIN_DB, &file, None)?;
    let saved = file.keep()?;
    log::info!("已保存升级前的数据库快照：{}", saved.display());
    Ok(())
}

fn prepare(path: &Path) -> Result<()> {
    // Both windows can start simultaneously, even before there is a file to lock.
    static PREPARE: Mutex<()> = Mutex::new(());
    let _guard = PREPARE
        .lock()
        .map_err(|_| anyhow::anyhow!("数据库初始化被中断"))?;
    if !path.try_exists()? {
        fs::create_dir_all(path.parent().context("数据库目录无效")?)?;
        return create(path);
    }

    check(path)?;
    let mut db = open_existing(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let has_sync = tx.column_exists(None, "profile_mods", "sync_to_room")?;
    let has_history = tx.table_exists(None, "cached_archives")?;
    let has_pins = tx.table_exists(None, "profile_mod_files")?;
    let migrated: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM settings WHERE name=?1 AND value='done')",
        [MIGRATION],
        |r| r.get(0),
    )?;
    if !migrated || !has_sync || !has_history || !has_pins {
        snapshot(path).context("无法保存升级前的数据库快照，已停止升级")?;
        if !has_sync {
            tx.execute_batch(
                "ALTER TABLE profile_mods ADD COLUMN sync_to_room INTEGER NOT NULL DEFAULT 0",
            )?;
        }
        if !has_history {
            tx.execute_batch(crate::cache_cleanup::CREATE_HISTORY)?;
        }
        if !has_pins {
            tx.execute_batch(crate::download_receipt::CREATE_PINS)?;
        }
        crate::library_import::upgrade_sources(&tx, has_pins)?;
        tx.execute(
            "INSERT INTO settings(name,value) VALUES (?1,'done') ON CONFLICT(name) DO UPDATE SET value='done'",
            [MIGRATION],
        )?;
    }
    tx.commit()?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn prepare_library(app: tauri::AppHandle) -> Result<PathBuf, String> {
    let path = path(&app).map_err(|e| format!("无法定位数据库目录：{e:#}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        prepare(&path).map_err(|e| format!(
            "无法安全打开数据库 {}。请先退出 MintCat，备份该文件及同目录的 -wal、-shm 和 -journal 文件，再检查或恢复备份。原因：{e:#}",
            path.display(),
        ))?;
        Ok(path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshots(dir: &Path) -> Result<Vec<PathBuf>> {
        let mut files = vec![];
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("mintcat.pre-migration-")
                && path.extension().is_some_and(|ext| ext == "sqlite")
            {
                files.push(path);
            }
        }
        Ok(files)
    }

    #[test]
    fn windows_share_one_initialization_and_durable_connections() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("mintcat.sqlite");
        assert!(open_existing(&path).is_err());
        assert!(!path.exists());
        std::thread::scope(|scope| -> Result<()> {
            let first = scope.spawn(|| prepare(&path));
            let second = scope.spawn(|| prepare(&path));
            first.join().unwrap()?;
            second.join().unwrap()?;
            Ok(())
        })?;
        let db = Connection::open(&path)?;
        assert_eq!(
            db.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))?,
            "wal"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM games", [], |r| r.get::<_, i64>(0))?,
            2
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM users", [], |r| r.get::<_, i64>(0))?,
            1
        );
        assert!(snapshots(dir.path())?.is_empty());
        let db = open_existing(&path)?;
        assert!(db.prepare(
            "SELECT 1 FROM pragma_journal_mode, pragma_synchronous, pragma_foreign_keys, pragma_busy_timeout
             WHERE journal_mode='wal' AND synchronous=2 AND foreign_keys=1 AND timeout>=5000"
        )?.exists([])?);
        assert!(db
            .execute(
                "INSERT INTO profile_mods(profile_id,mod_id) VALUES (99,7)",
                []
            )
            .is_err());
        Ok(())
    }

    #[test]
    fn upgrade_snapshots_committed_wal_once_and_preserves_orphans() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("mintcat.sqlite");
        let db = Connection::open(&path)?;
        db.execute_batch(&schema())?;
        db.execute_batch(
            "ALTER TABLE profile_mods DROP COLUMN sync_to_room;
             PRAGMA user_version=42;
             PRAGMA foreign_keys=OFF;
             PRAGMA journal_mode=WAL;
             PRAGMA wal_autocheckpoint=0;
             INSERT INTO profile_mods(profile_id,mod_id,parent_folder_id,used_version) VALUES (1,7,99,'locked');",
        )?;
        prepare(&path)?;
        assert!(db.prepare(
            "SELECT 1 FROM profile_mods WHERE mod_id=7 AND parent_folder_id=99 AND used_version='locked' AND sync_to_room=0"
        )?.exists([])?);
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?,
            42
        );
        db.execute("UPDATE profile_mods SET sync_to_room=1", [])?;
        prepare(&path)?;
        assert!(db
            .prepare("SELECT 1 FROM profile_mods WHERE sync_to_room=1")?
            .exists([])?);
        let files = snapshots(dir.path())?;
        assert_eq!(files.len(), 1);
        let backup = Connection::open(&files[0])?;
        assert!(!backup.column_exists(None, "profile_mods", "sync_to_room")?);
        assert!(backup
            .prepare("SELECT 1 FROM profile_mods WHERE used_version='locked'")?
            .exists([])?);
        Ok(())
    }

    #[test]
    fn source_upgrade_recovers_legacy_nxm_and_keeps_profiles_and_collisions() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("mintcat.sqlite");
        let cache = dir.path().join("nexusmods-deeprockgalacticroguecore-41-88-41-1.2.zip");
        fs::write(&cache, b"old")?;
        let db = Connection::open(&path)?;
        db.execute_batch(&schema())?;
        db.execute_batch(
            "INSERT INTO games(id,name,display_name) VALUES(1,'drg','DRG'),(2,'rc','RC');
             INSERT INTO users(username) VALUES('player');
             INSERT INTO settings(name,value) VALUES('preference','unchanged'),('library_storage_v1','done');
             INSERT INTO profiles(id,game_id,user_id,name,display_name) VALUES(1,2,1,'p','P');
             INSERT INTO profile_folders(id,profile_id,name,is_expanded) VALUES(1,1,'Closed',0);
             INSERT INTO mods(mod_id,game_id,source_type,display_name,name_id,url,platform_id) VALUES
               (1,1,' NEXUS Mods ','A','old-slug','https://nexusmods.com/games/deeprockgalacticroguecore/mods/41',0),
               (2,2,'nexus','B','41','https://www.nexusmods.com/deeprockgalacticroguecore/mods/41',41),
               (3,1,'mod.IO','C','123','https://mod.io/g/drg/m/slug?old=1',123),
               (4,1,'MintCat','D','','https://modcat.top/#/modDetail?ModId=ABC-4',0),
               (5,1,'FutureProvider','E','keep','future://item',45);
             INSERT INTO mod_status(mod_id,is_local_not_found) VALUES(1,1);
             INSERT INTO mod_versions(mod_id,current_version) VALUES(1,'1.2');
             INSERT INTO profile_mods(id,profile_id,mod_id,parent_folder_id,used_version) VALUES
               (7,1,1,1,''),(8,1,2,1,'file:99');",
        )?;
        db.execute("INSERT INTO mod_downloads(mod_id,download_url,cache_path,file_size)
                    VALUES(1,'nxm://deeprockgalacticroguecore/mods/41/files/88?key=secret&expires=1',?1,3)",
            [cache.to_str().unwrap()])?;
        prepare(&path)?;
        prepare(&path)?;
        assert_eq!(snapshots(dir.path())?.len(), 1);
        assert!(db.prepare(
            "SELECT 1 FROM mods m JOIN profile_mods p USING(mod_id)
             JOIN profile_folders g ON g.id=p.parent_folder_id JOIN profile_mod_files f ON f.profile_mod_id=p.id
             JOIN mod_status USING(mod_id) JOIN mod_downloads d USING(mod_id)
             WHERE p.id=7 AND m.game_id=2 AND m.source_type='nexusmods' AND m.name_id='41' AND m.platform_id=41
               AND m.url LIKE 'https://www.nexusmods.com/deeprockgalacticroguecore/mods/41#mintcat-%'
               AND d.download_url='https://www.nexusmods.com/deeprockgalacticroguecore/mods/41?tab=files&file_id=88'
               AND p.used_version='1.2' AND f.version=p.used_version AND f.file_id='88'
               AND f.cache_path=d.cache_path AND f.file_size=3 AND NOT g.is_expanded AND NOT is_local_not_found",
        )?.exists([])?);
        for sql in [
            "SELECT 1 FROM profile_mod_files WHERE profile_mod_id=8 AND file_id='99' AND cache_path=''",
            "SELECT 1 FROM mods WHERE mod_id=3 AND source_type='Modio' AND name_id='slug'",
            "SELECT 1 FROM mods WHERE mod_id=4 AND source_type='modcat' AND name_id='ABC-4'",
            "SELECT 1 FROM mods WHERE mod_id=5 AND source_type='FutureProvider' AND url='future://item'",
            "SELECT 1 FROM settings WHERE name='preference' AND value='unchanged'",
        ] {
            assert!(db.prepare(sql)?.exists([])?, "{sql}");
        }
        Ok(())
    }

    #[test]
    fn failed_upgrade_rolls_back_the_column_and_preserves_data() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("mintcat.sqlite");
        let db = Connection::open(&path)?;
        db.execute_batch(&schema())?;
        db.execute_batch(
            "ALTER TABLE profile_mods DROP COLUMN sync_to_room;
             INSERT INTO users(username) VALUES ('player');
             CREATE TRIGGER fail BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT,'stop'); END;",
        )?;
        drop(db);
        assert!(prepare(&path).is_err());
        let db = Connection::open(&path)?;
        assert!(!db.column_exists(None, "profile_mods", "sync_to_room")?);
        assert!(db
            .prepare("SELECT 1 FROM users WHERE username='player'")?
            .exists([])?);
        assert_eq!(snapshots(dir.path())?.len(), 1);
        Ok(())
    }

    #[test]
    fn damaged_or_incomplete_database_is_never_recreated() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("mintcat.sqlite");
        for data in ["", "not a database"] {
            fs::write(&path, data)?;
            assert!(prepare(&path).is_err());
            assert_eq!(fs::read(&path)?, data.as_bytes());
        }
        fs::remove_file(&path)?;
        let db = Connection::open(&path)?;
        db.execute_batch(&schema())?;
        db.execute_batch(
            "CREATE TABLE damaged(i INTEGER CHECK (i>0));
             PRAGMA ignore_check_constraints=ON; INSERT INTO damaged VALUES (0);",
        )?;
        drop(db);
        let before = fs::read(&path)?;
        assert!(prepare(&path).is_err());
        assert_eq!(fs::read(&path)?, before);
        assert!(snapshots(dir.path())?.is_empty());
        fs::remove_file(&path)?;
        fs::write(path.with_extension("sqlite-wal"), b"orphaned WAL")?;
        assert!(prepare(&path).is_err());
        assert!(!path.exists());
        Ok(())
    }
}
