use anyhow::{anyhow, Result};
use rusqlite::Connection;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle, Manager, State, Url,
};
use tauri_plugin_dialog::DialogExt;
use tempfile::NamedTempFile;

use crate::{library_import::{nexus_url, validate_source}, network};

// Select only library fields into a fresh database. Copying the live database and
// deleting secrets afterwards can leak deleted rows, free pages and extra tables.
fn export_library(source: &Path, destination: &Path) -> Result<()> {
    let mut uri = Url::from_file_path(source).map_err(|_| anyhow!("invalid database path"))?;
    uri.set_query(Some("mode=ro"));
    let mut db = Connection::open(destination)?;
    db.execute("ATTACH DATABASE ?1 AS library", [uri.as_str()])?;
    let tx = db.transaction()?;
    tx.execute_batch(
        "CREATE TABLE games AS
            SELECT id, name, display_name, '' AS icon, '' AS install_path, is_active,
                   created_at, updated_at FROM library.games;
         CREATE TABLE users AS
            SELECT DISTINCT user_id AS id, 'local-' || user_id AS username,
                   '' AS email, '' AS avatar_url, 0 AS created_at, 0 AS updated_at
            FROM library.profiles;
         CREATE TABLE oauths (id INTEGER, uid INTEGER, oauth TEXT, platform TEXT,
                              created_at INTEGER, updated_at INTEGER);
         CREATE TABLE settings (id INTEGER, name TEXT, value TEXT, created_at INTEGER, updated_at INTEGER);
         CREATE TABLE profiles AS
            SELECT id, name, display_name, game_id, user_id, is_active, description,
                   last_used_at, created_at, updated_at FROM library.profiles;
         CREATE TABLE profile_folders AS
            SELECT id, profile_id, parent_folder_id, name, folder_type, sort_order,
                   is_expanded, created_at, updated_at FROM library.profile_folders;
         CREATE TABLE profile_mods AS
            SELECT id, profile_id, mod_id, parent_folder_id, sort_order, is_enabled,
                   sync_to_room, used_version, created_at, updated_at FROM library.profile_mods;
         CREATE TABLE mods AS
            SELECT mod_id, platform_id, game_id, name_id, display_name, original_name,
                   CASE
                     WHEN lower(source_type) IN ('modio', 'mod.io') AND url LIKE 'https://mod.io/g/%/m/%'
                       THEN substr(url, 1, min(instr(url || '?', '?'), instr(url || '#', '#')) - 1)
                     WHEN lower(source_type) IN ('modio', 'mod.io') THEN 'modio://' || mod_id || '/' || name_id
                     WHEN lower(source_type) = 'modcat' THEN 'https://modcat.top/#/modDetail?ModId=' || name_id
                     WHEN lower(source_type) = 'nexusmods' THEN ''
                     ELSE 'local://' || mod_id || '/' || original_name
                   END AS url,
                   source_type, tags, approval_status, depend_mod_id, created_at, updated_at
            FROM library.mods;
         CREATE TABLE mod_versions AS
            SELECT mod_id, current_version, '[]' AS available_versions, created_at, updated_at
            FROM library.mod_versions;
         CREATE TABLE mod_downloads AS
            SELECT mod_id, '' AS download_url, '' AS cache_path, 0 AS file_size,
                   0 AS download_progress, 'pending' AS download_status, created_at, updated_at
            FROM library.mod_downloads;
         CREATE TABLE mod_status AS
            SELECT mod_id, last_update_date, online_update_date, is_online_available,
                   1 AS is_local_not_found, created_at, updated_at FROM library.mod_status;",
    )?;
    // Rebuild Nexus links from public IDs. Never copy the original URL and
    // scrub it later: SQLite can retain the old bytes in free pages.
    {
        let mut nexus = tx.prepare(
            "SELECT m.mod_id, g.name, m.platform_id, d.download_url
             FROM library.mods m JOIN library.games g ON g.id=m.game_id
             LEFT JOIN library.mod_downloads d USING(mod_id) WHERE m.source_type='nexusmods'",
        )?;
        let mut rows = nexus.query([])?;
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            let game = row.get_ref(1)?.as_str()?;
            let platform = row.get(2)?;
            if let Some(url) = nexus_url(game, platform, None) {
                tx.execute("UPDATE mods SET url=?1 WHERE mod_id=?2", rusqlite::params![url, id])?;
            }
            let download: Option<String> = row.get(3)?;
            let file = download.as_deref().and_then(|s| s.rsplit_once("&file_id="))
                .and_then(|(_, id)| id.parse().ok());
            if let Some(url) = file.and_then(|id| nexus_url(game, platform, Some(id))) {
                tx.execute("UPDATE mod_downloads SET download_url=?1 WHERE mod_id=?2", rusqlite::params![url, id])?;
            }
        }
    }
    if tx.prepare("SELECT 1 FROM library.sqlite_master WHERE type='table' AND name='profile_mod_files'")?.exists([])? {
        tx.execute_batch(
            "CREATE TABLE profile_mod_files AS
             SELECT f.profile_mod_id, f.version, f.file_id, '' AS cache_path, 0 AS file_size
             FROM library.profile_mod_files f JOIN library.profile_mods p ON p.id=f.profile_mod_id
             JOIN library.mods m ON m.mod_id=p.mod_id
             WHERE p.used_version=f.version AND f.file_id<>'' AND
               (m.source_type<>'nexusmods' OR f.file_id NOT GLOB '*[^0-9]*')",
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn private_file(app: &AppHandle) -> Result<NamedTempFile> {
    let cache = app.path().app_cache_dir()?;
    fs::create_dir_all(&cache)?;
    Ok(tempfile::Builder::new()
        .prefix("mintcat-cloud-")
        .tempfile_in(cache)?)
}

#[tauri::command(async)]
pub fn export_cloud_snapshot(app: AppHandle) -> Result<Response, String> {
    fn snapshot(app: &AppHandle) -> Result<Response> {
        let source = crate::library_db::path(app)?;
        let file = private_file(app)?;
        export_library(&source, file.path())?;
        validate_source(file.path())?;
        Ok(Response::new(fs::read(file.path())?))
    }
    snapshot(&app).map_err(|_| "snapshot_failed".to_owned())
}

fn trusted_download(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "api.v1st.net"
                    | "api.mintcat.work"
                    | "yuri-oss-hz.oss-cn-hangzhou.aliyuncs.com"
                    | "yuri-oss-sg.oss-ap-southeast-1.aliyuncs.com"
            )
        )
}

// A signed URL is itself a credential. Fetch it without the WebView URL
// logger, cookies, a MintCat Authorization header, redirects or raw error URLs.
#[tauri::command]
pub async fn fetch_signed_cloud_snapshot(
    state: State<'_, network::NetworkService>,
    url: String,
    size: usize,
) -> Result<Response, String> {
    let url = Url::parse(&url).map_err(|_| "invalid_endpoint")?;
    if !trusted_download(&url) {
        return Err("invalid_endpoint".into());
    }
    let transfer = state.signed_backup(&url).map_err(|_| "signed_download")?;
    let bytes = transfer
        .run(|request, _| async move {
            let mut response = network::successful(request.send().await?)?;
            let mut bytes = Vec::with_capacity(size.min(1024 * 1024));
            while let Some(chunk) = response.chunk().await? {
                if chunk.len() > size - bytes.len() {
                    return Err(network::NetworkError::Integrity);
                }
                bytes.extend_from_slice(&chunk);
            }
            if bytes.len() != size {
                return Err(network::NetworkError::Integrity);
            }
            Ok(bytes)
        })
        .await
        .map_err(|error| match error {
            network::NetworkError::Integrity => "integrity",
            _ => "signed_download",
        })?;
    Ok(Response::new(bytes))
}

fn write_validated(mut file: NamedTempFile, bytes: &[u8]) -> Result<NamedTempFile, String> {
    file.write_all(bytes)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| "write_failed".to_owned())?;
    validate_source(file.path()).map_err(|_| "invalid_snapshot".to_owned())?;
    Ok(file)
}

#[tauri::command(async)]
pub fn stage_cloud_snapshot(app: AppHandle, request: Request<'_>) -> Result<PathBuf, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("invalid_snapshot".into());
    };
    let file = private_file(&app).map_err(|_| "write_failed".to_owned())?;
    // The importer reads this single private file; the caller removes it in finally.
    write_validated(file, bytes)?
        .into_temp_path()
        .keep()
        .map_err(|_| "write_failed".into())
}

#[tauri::command(async)]
pub fn save_cloud_snapshot(app: AppHandle, request: Request<'_>) -> Result<bool, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("invalid_snapshot".into());
    };
    let ext = if bytes.starts_with(b"SQLite format 3\0") {
        "sqlite"
    } else {
        "json"
    };
    let Some(selected) = app
        .dialog()
        .file()
        .set_file_name(format!("mintcat-backup.{ext}"))
        .add_filter("MintCat", &[ext])
        .blocking_save_file()
    else {
        return Ok(false);
    };
    let target = selected
        .into_path()
        .map_err(|_| "write_failed".to_owned())?;
    if target.extension().and_then(|s| s.to_str()) != Some(ext) {
        return Err("invalid_extension".into());
    }
    let parent = target.parent().ok_or("write_failed")?;
    let file = NamedTempFile::new_in(parent).map_err(|_| "write_failed".to_owned())?;
    write_validated(file, bytes)?
        .persist_noclobber(target)
        .map_err(|error| {
            if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                "target_exists".to_owned()
            } else {
                "write_failed".to_owned()
            }
        })?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_urls_require_trusted_https_without_credentials() {
        assert!(trusted_download(
            &Url::parse("https://yuri-oss-hz.oss-cn-hangzhou.aliyuncs.com/a?signature=x").unwrap()
        ));
        for url in [
            "http://api.v1st.net/a",
            "https://api.mintcat.work:8443/a",
            "https://user:password@api.mintcat.work/a",
            "https://api.mintcat.work.example.org/a",
        ] {
            assert!(!trusted_download(&Url::parse(url).unwrap()));
        }
    }

    fn create_database(path: &Path) -> Result<Connection> {
        let db = Connection::open(path)?;
        db.execute_batch(&crate::library_db::schema())?;
        Ok(db)
    }

    #[test]
    fn snapshot_restores_public_nexus_file_selection_without_private_data() -> Result<()> {
        use crate::library_import::import;
        let dir = tempfile::tempdir()?;
        let live = dir.path().join("live.sqlite");
        let snapshot = dir.path().join("cloud.sqlite");
        let db = create_database(&live)?;
        db.execute_batch(crate::download_receipt::CREATE_PINS)?;
        db.execute_batch(
            "INSERT INTO games(id,name,display_name) VALUES(1,'drg','DRG'),(2,'rc','RC');
             INSERT INTO users(username) VALUES('player');
             INSERT INTO profiles(id,game_id,user_id,name,display_name) VALUES(1,2,1,'p','P');
             INSERT INTO mods(mod_id,game_id,source_type,display_name,name_id,url,platform_id)
                VALUES(4,2,'nexusmods','Mod','9','nxm://deeprockgalacticroguecore/mods/9/files/30?key=private',9);
             INSERT INTO mod_downloads(mod_id,download_url)
                VALUES(4,'https://www.nexusmods.com/deeprockgalacticroguecore/mods/9?tab=files&file_id=31');
             INSERT INTO profile_mods(id,mod_id,profile_id,used_version) VALUES(6,4,1,'1.0');
             INSERT INTO profile_mod_files VALUES(6,'1.0','30','/private/mod.zip',901);",
        )?;
        export_library(&live, &snapshot)?;
        assert!(!fs::read(&snapshot)?.windows(7).any(|s| s == b"private"));
        let preview = import(&snapshot, &live, None)?;
        import(&snapshot, &live, Some((&preview.fingerprint, true)))?;
        assert!(db.prepare(
            "SELECT 1 FROM profile_mods p JOIN profile_mod_files f ON f.profile_mod_id=p.id
             JOIN mods m ON m.mod_id=p.mod_id JOIN mod_downloads d ON d.mod_id=m.mod_id
             WHERE p.used_version=f.version AND f.file_id='30' AND f.cache_path='' AND f.file_size=0
               AND m.url='https://www.nexusmods.com/deeprockgalacticroguecore/mods/9'
               AND d.download_url=m.url||'?tab=files&file_id=31'",
        )?.exists([])?);
        Ok(())
    }

    #[test]
    fn snapshot_reads_committed_wal_without_account_paths_or_tokens() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source = dir.path().join("live.sqlite");
        let destination = dir.path().join("backup.sqlite");
        let db = create_database(&source)?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             INSERT INTO games (id,name,display_name,install_path) VALUES (1,'drg','DRG','private/install');
             INSERT INTO users (id,username,email) VALUES (1,'private-user','private@example.com');
             INSERT INTO oauths (uid,oauth,platform) VALUES (1,'private-token','mintcat');
             INSERT INTO settings (name,value) VALUES ('account','private-settings');
             CREATE TABLE extra_secret (value TEXT);
             INSERT INTO extra_secret VALUES ('private-data');
             INSERT INTO profiles (id,name,display_name,game_id,user_id) VALUES (1,'p','Test',1,1);
             INSERT INTO mods (mod_id,game_id,display_name,original_name,url,source_type)
                VALUES (1,1,'Local mod','mod.pak','/private/mod.pak','Local');
             INSERT INTO mod_downloads (mod_id,cache_path,download_url)
                VALUES (1,'/private/mod.pak','https://example.com?token=private');
             INSERT INTO profile_mods (profile_id,mod_id,sync_to_room,used_version)
                VALUES (1,1,1,'v2');",
        )?;
        export_library(&source, &destination)?;
        validate_source(&destination)?;
        assert!(!fs::read(&destination)?.windows(7).any(|s| s == b"private"));
        let snapshot = Connection::open(&destination)?;
        let matched: i64 = snapshot.query_row(
            "SELECT COUNT(*) FROM profile_mods JOIN mods USING(mod_id)
             WHERE sync_to_room=1 AND used_version='v2' AND url='local://1/mod.pak'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(matched, 1);
        assert_eq!(
            db.query_row("SELECT oauth FROM oauths", [], |row| row
                .get::<_, String>(0))?,
            "private-token"
        );
        Ok(())
    }

    #[test]
    fn restore_requires_current_consent_and_rolls_back_a_failed_write() -> Result<()> {
        use crate::library_import::import;
        let dir = tempfile::tempdir()?;
        let live = dir.path().join("live.sqlite");
        let snapshot = dir.path().join("snapshot.sqlite");
        let db = create_database(&live)?;
        db.execute_batch(
            "INSERT INTO games (id,name,display_name) VALUES (1,'drg','DRG'),(2,'rc','RC');
             INSERT INTO users (id,username,email) VALUES (1,'user','user@example.org');
             INSERT INTO oauths (uid,oauth,platform) VALUES (1,'keep-me','mintcat');
             INSERT INTO profiles (id,name,display_name,game_id,user_id) VALUES (1,'profile','Saved',1,1);
             INSERT INTO mods (mod_id,game_id,display_name,original_name,url,source_type)
                VALUES (1,1,'Local','local.pak','/private/local.pak','Local');
             INSERT INTO profile_mods (profile_id,mod_id,sync_to_room,used_version)
                VALUES (1,1,1,'v2');"
        )?;
        export_library(&live, &snapshot)?;
        let consent = || import(&snapshot, &live, None).map(|preview| preview.fingerprint);
        let stale = consent()?;
        db.execute("UPDATE profiles SET display_name='Newer'", [])?;
        assert!(import(&snapshot, &live, Some((&stale, true))).is_err());
        let confirmed = consent()?;
        db.execute_batch(
            "CREATE TRIGGER fail_last_write BEFORE INSERT ON profile_mods
                          BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        )?;
        assert!(import(&snapshot, &live, Some((&confirmed, true))).is_err());
        let state = || {
            db.query_row(
                "SELECT display_name, sync_to_room, used_version, oauth FROM profiles
             JOIN profile_mods ON profile_id=profiles.id CROSS JOIN oauths",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, bool>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
        };
        assert_eq!(
            state()?,
            ("Newer".into(), true, "v2".into(), "keep-me".into())
        );
        db.execute_batch("DROP TRIGGER fail_last_write;")?;
        import(&snapshot, &live, Some((&confirmed, true)))?;
        assert_eq!(
            state()?,
            ("Saved".into(), true, "v2".into(), "keep-me".into())
        );
        Ok(())
    }

    #[test]
    fn invalid_download_never_leaves_a_file() -> Result<()> {
        let file = NamedTempFile::new()?;
        let path = file.path().to_owned();
        assert!(write_validated(file, b"not a MintCat snapshot").is_err());
        assert!(!path.exists());
        Ok(())
    }
}
