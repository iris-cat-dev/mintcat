use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::Manager;

// Local download receipts, not portable library data. Keep the identity when a mod is
// removed or a library is replaced; a new library may reuse the same numeric mod_id.
pub(super) const CREATE_HISTORY: &str = "CREATE TABLE cached_archives (
    path TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, name_id TEXT NOT NULL,
    version TEXT NOT NULL, stamp TEXT NOT NULL
)";

#[derive(Default, Serialize)]
pub(crate) struct Total {
    count: usize,
    bytes: u64,
}

impl Total {
    fn add(&mut self, bytes: u64) {
        self.count += 1;
        self.bytes += bytes;
    }
}

#[derive(Default, Serialize)]
pub(crate) struct Report {
    directory: PathBuf,
    fingerprint: String,
    images: Total,
    temporary: Total,
    online: Total,
    deleted: Total,
    skipped: usize,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Image,
    Temporary,
    Online,
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

fn plain_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !linked(&m))
}

// Do not count hard links as reclaimable space. A replaced file with the same length
// and timestamp must not inherit the old file's receipt.
fn stamp(path: &Path) -> Option<(u64, String)> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || linked(&meta) {
        return None;
    }
    #[cfg(unix)]
    let id = {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return None;
        }
        (meta.dev(), meta.ino())
    };
    #[cfg(windows)]
    let id = {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{
                GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
                FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
            },
        };
        let file = fs::File::options()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(path)
            .ok()?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns the handle for the call, info is writable.
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }.ok()?;
        if info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return None;
        }
        (
            info.dwVolumeSerialNumber as u64,
            (info.nFileIndexHigh as u64) << 32 | info.nFileIndexLow as u64,
        )
    };
    let modified = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some((
        meta.len(),
        format!("{}:{}:{}:{modified}", id.0, id.1, meta.len()),
    ))
}

const ILLEGAL: [char; 9] = ['\\', '/', ':', '*', '?', '"', '<', '>', '|'];

fn archive_stem<'a>(
    source: &str,
    name: &'a str,
    file_id: Option<&str>,
    domain: Option<&str>,
) -> Option<std::borrow::Cow<'a, str>> {
    if name.is_empty() {
        return None;
    }
    let prefix = match source {
        "modio" | "mod.io" if file_id.is_none() => return Some(name.into()),
        "modio" | "mod.io" => "modio",
        "modcat" => "modcat",
        "nexusmods" => "nexusmods",
        _ => return None,
    };
    let id = file_id?;
    if id.is_empty() || (prefix != "modcat" && !id.bytes().all(|c| c.is_ascii_digit())) {
        return None;
    }
    if prefix == "nexusmods" {
        let domain = domain?;
        if !matches!(domain, "deeprockgalactic" | "deeprockgalacticroguecore")
            || !name.bytes().all(|c| c.is_ascii_digit())
        {
            return None;
        }
        return Some(format!("nexusmods-{domain}-{name}-{id}-{name}").into());
    }
    Some(format!("{prefix}-{name}-{id}").into())
}

// Mirrors CacheApi.archiveName. Never infer ownership from a fingerprint-shaped
// suffix alone: calculate it from the source, exact file selection and version.
fn archive_name(stem: &str, file_id: Option<&str>, version: &str) -> String {
    let raw = format!("{stem}-{version}");
    let mut readable = String::with_capacity(raw.len().min(240) + 15);
    let mut space = false;
    for mut c in raw.chars() {
        if c < ' ' || ILLEGAL.contains(&c) {
            c = '_';
        } else if (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}' {
            space = !readable.is_empty();
            continue;
        }
        if space {
            readable.push(' ');
            space = false;
        }
        readable.push(c);
    }
    readable.truncate(readable.trim_end_matches([' ', '.']).len());
    if readable.is_empty() {
        readable.push_str("mod");
    }
    if let Some((base, _)) = readable.split_once('.') {
        if base.len() <= 4 && matches!(
            base.to_ascii_lowercase().as_bytes(),
            b"con" | b"prn" | b"aux" | b"nul"
                | [b'c', b'o', b'm', b'1'..=b'9'] | [b'l', b'p', b't', b'1'..=b'9']
        ) {
            readable.insert(0, '_');
        }
    }
    let mut units = 0;
    let mut bytes = 0;
    for c in readable.chars() {
        units += c.len_utf16();
        if units > 120 || bytes + c.len_utf8() > 240 {
            break;
        }
        bytes += c.len_utf8();
    }
    readable.truncate(bytes);
    use std::fmt::Write;
    // A slug can contain dashes or look exactly like another source's pinned
    // stem. Frame the fields before hashing instead of hashing the display name.
    let mut hash = md5::Context::new();
    serde_json::to_writer(&mut hash, &(stem, file_id, version)).expect("string tuple into digest");
    let digest = hash.compute();
    readable.push('-');
    for byte in &digest.0[..5] {
        write!(&mut readable, "{byte:02x}").unwrap();
    }
    readable.push_str(".zip");
    readable
}

pub(super) fn record(
    db: &Connection,
    path: &Path,
    source: &str,
    name: &str,
    version: &str,
    file_id: Option<&str>,
    domain: Option<&str>,
) -> Result<()> {
    let source = source.to_ascii_lowercase();
    let Some(stem) = archive_stem(&source, name, file_id, domain) else {
        return Ok(());
    };
    let Some(file) = path.file_name().and_then(|s| s.to_str()) else {
        return Ok(());
    };
    if !version.is_empty() && path.is_absolute()
        && (file == archive_name(&stem, file_id, version)
            || file == format!("{stem}-{version}.zip").replace(ILLEGAL, ""))
    {
        if let Some((_, identity)) = stamp(path) {
            db.execute(
                "INSERT OR REPLACE INTO cached_archives(path,source,name_id,version,stamp)
                        VALUES (?1,?2,?3,?4,?5)",
                params![path.to_str(), source, name, version, identity],
            )?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CacheRequest {
    source: String,
    name_id: String,
    file_id: Option<String>,
    domain: Option<String>,
    destination: PathBuf,
    version: String,
    file_size: u64,
    #[serde(default)]
    approximate_size: bool,
}

impl CacheRequest {
    fn size_matches(&self, bytes: u64) -> bool {
        bytes == self.file_size
            || (self.source == "nexusmods" && self.approximate_size
                && (self.file_size == 0 || bytes.abs_diff(self.file_size) < 1024))
    }

    fn receipt(&self, db: &Connection, path: &Path, identity: &str) -> Result<Option<bool>> {
        Ok(db.query_row(
            "SELECT replace(source,'.','')=?2 AND name_id=?3 AND version=?4 AND stamp=?5
             FROM cached_archives WHERE path=?1",
            params![path.to_str(), self.source, self.name_id, self.version, identity],
            |r| r.get(0),
        ).optional()?)
    }

    fn check(&self, db: &Connection, default_root: &Path) -> Result<bool> {
        let Some(stem) = archive_stem(
            &self.source, &self.name_id, self.file_id.as_deref(), self.domain.as_deref(),
        ) else {
            return Ok(false);
        };
        let root = cache_root(db)?;
        ensure!(
            !self.version.is_empty()
                && self.destination == root.join(archive_name(&stem, self.file_id.as_deref(), &self.version)),
            "invalid_cache_target"
        );
        if let Some((bytes, identity)) = stamp(&self.destination) {
            ensure!(self.receipt(db, &self.destination, &identity)? != Some(false), "stale_cache");
            return Ok(self.size_matches(bytes)
                && self.destination.to_str().is_some_and(mintcat_game_core::common::zip::is_valid_zip_file));
        }
        ensure!(
            fs::symlink_metadata(&self.destination).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound),
            "unsafe_cache"
        );

        // Receipts store the raw version, but not the file ID. Never infer an ID
        // from a stem that may have silently lost characters in older clients.
        if stem.contains(ILLEGAL) || stem.chars().chain(self.version.chars()).any(|c| c < ' ') {
            return Ok(false);
        }
        let mut file = format!("{stem}-{}.zip", self.version);
        file.retain(|c| !ILLEGAL.contains(&c));
        let legacy = root.join(file);
        let Some((bytes, identity)) = stamp(&legacy) else {
            return Ok(false);
        };
        if !self.size_matches(bytes) {
            return Ok(false);
        }
        match self.receipt(db, &legacy, &identity)? {
            Some(false) => return Ok(false),
            Some(true) => {}
            None => {
                // Before receipts, use only the application's private cache and
                // an exact, lossless path still bound to this online record.
                let looks_hashed = self.version.rsplit('-').next().is_some_and(|suffix| {
                    suffix.len() == 10 && suffix.bytes().all(|b| b.is_ascii_hexdigit())
                });
                if looks_hashed || self.version.contains(ILLEGAL) || root != default_root
                    || (self.file_id.is_some() && self.source == "modio")
                    || !db.prepare(
                        "SELECT 1 FROM mod_downloads d JOIN mods m USING(mod_id)
                         JOIN mod_versions v USING(mod_id)
                         WHERE d.cache_path=?1 AND replace(lower(m.source_type),'.','')=?2
                           AND m.name_id=?3 AND v.current_version=?4 AND d.download_progress=100",
                    )?.exists(params![legacy.to_str(), self.source, self.name_id, self.version])?
                {
                    return Ok(false);
                }
            }
        }

        // Keep the old path alive for current profiles. Never overwrite a racing
        // download or expose a partially copied archive as a valid cache entry.
        let mut copy = tempfile::NamedTempFile::new_in(&root)?;
        if std::io::copy(&mut fs::File::open(&legacy)?, &mut copy)? != bytes
            || stamp(&legacy) != Some((bytes, identity))
            || !copy.path().to_str().is_some_and(mintcat_game_core::common::zip::is_valid_zip_file)
        {
            return Ok(false);
        }
        copy.persist_noclobber(&self.destination)?;
        record(db, &self.destination, &self.source, &self.name_id, &self.version,
               self.file_id.as_deref(), self.domain.as_deref())?;
        Ok(true)
    }
}

#[tauri::command]
pub(crate) async fn migrate_mod_cache(
    window: tauri::WebviewWindow,
    request: CacheRequest,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("Invalid cache request".into());
    }
    let path = crate::library_db::path(window.app_handle()).map_err(|e| e.to_string())?;
    let default_root = window.path().app_cache_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = crate::library_db::open_existing(&path)?;
        request.check(&db, &default_root)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

fn cache_root(db: &Connection) -> Result<PathBuf> {
    let root = PathBuf::from(db.query_row(
        "SELECT value FROM settings WHERE name='cachePath'",
        [],
        |r| r.get::<_, String>(0),
    )?);
    ensure!(root.is_absolute() && plain_dir(&root), "unsafe_cache");
    Ok(root)
}

fn protected_paths(db: &Connection) -> Result<HashSet<PathBuf>> {
    let mut paths = HashSet::new();
    let mut stmt = db.prepare(
        "SELECT cache_path FROM mod_downloads WHERE cache_path<>''
        UNION ALL SELECT cache_path FROM profile_mod_files
        UNION ALL SELECT url FROM mods WHERE lower(source_type) NOT IN ('modio','mod.io','modcat','nexusmods')",
    )?;
    for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
        let path = PathBuf::from(row?);
        if path.is_absolute() {
            if let Ok(resolved) = path.canonicalize() {
                paths.insert(resolved);
            }
            paths.insert(path);
        }
    }
    Ok(paths)
}

fn previews(
    root: &Path,
    private: bool,
    files: &mut Vec<(PathBuf, Kind, Option<String>)>,
) -> Result<()> {
    for folder in ["mintcat-images", "mintcat-avatars"]
        .into_iter()
        .chain(["images", "avatars"].into_iter().filter(|_| private))
    {
        let dir = root.join(folder);
        if !plain_dir(&dir) {
            continue;
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(stem) = name.to_str().and_then(|s| s.strip_suffix(".png")) else {
                continue;
            };
            let valid = if folder.ends_with("avatars") {
                stem.strip_prefix("avatar_")
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            } else {
                stem.len() == 32 && stem.bytes().all(|b| b.is_ascii_hexdigit())
            };
            if valid {
                files.push((entry.path(), Kind::Image, None));
            }
        }
    }
    // Only internal assets with required checksums restart from zero. Never sweep
    // *.part in a shared download directory, or discard resumable mod downloads.
    if private {
        for name in ["UE4SSL.part", "DRG.part", "RC.part"] {
            files.push((root.join(name), Kind::Temporary, None));
        }
    }
    Ok(())
}

pub(crate) fn run(
    db: &mut Connection,
    default_root: &Path,
    confirm: Option<&str>,
    include_online: bool,
) -> Result<Report> {
    let tx = db.transaction_with_behavior(if confirm.is_some() {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    })?;
    let root = cache_root(&tx)?;
    let protected = protected_paths(&tx)?;
    let mut files = Vec::new();
    let resolved_root = root.canonicalize()?;
    let private = default_root
        .canonicalize()
        .is_ok_and(|path| path == resolved_root);
    previews(&root, private, &mut files)?;
    // A disabled mod in another profile is still a reference. Also protect the
    // currently selected version while the metadata and file are out of sync.
    let mut stmt = tx.prepare("SELECT a.path, a.stamp FROM cached_archives a WHERE NOT EXISTS (
        SELECT 1 FROM mods m LEFT JOIN mod_versions v USING(mod_id) LEFT JOIN profile_mods p USING(mod_id)
        WHERE m.name_id=a.name_id AND replace(lower(m.source_type),'.','')=replace(a.source,'.','')
          AND (v.current_version=a.version OR p.used_version=a.version))")?;
    for row in stmt.query_map([], |r| {
        Ok((
            PathBuf::from(r.get::<_, String>(0)?),
            r.get::<_, String>(1)?,
        ))
    })? {
        let (path, recorded) = row?;
        if path.parent() == Some(root.as_path()) && path.extension().is_some_and(|s| s == "zip") {
            files.push((path, Kind::Online, Some(recorded)));
        }
    }
    drop(stmt);
    files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let mut digest = Sha256::new();
    digest.update(root.as_os_str().as_encoded_bytes());
    let mut report = Report {
        directory: root.clone(),
        ..Report::default()
    };
    let mut candidates = Vec::new();
    for (path, kind, recorded) in files {
        let Some((bytes, identity)) = stamp(&path) else {
            continue;
        };
        if recorded.is_some_and(|id| id != identity) {
            continue;
        }
        let resolved = path.canonicalize()?;
        if !resolved.starts_with(&resolved_root)
            || path
                .ancestors()
                .chain(resolved.ancestors())
                .any(|p| protected.contains(p))
        {
            continue;
        }
        match kind {
            Kind::Image => report.images.add(bytes),
            Kind::Temporary => report.temporary.add(bytes),
            Kind::Online => report.online.add(bytes),
        }
        digest.update([0, kind as u8]);
        digest.update(path.as_os_str().as_encoded_bytes());
        digest.update([0]);
        digest.update(&identity);
        if confirm.is_some() && (kind != Kind::Online || include_online) {
            candidates.push((path, kind, identity));
        }
    }
    report.fingerprint = format!("{:x}", digest.finalize());
    if let Some(expected) = confirm {
        ensure!(expected == report.fingerprint, "stale_cache");
        for (path, kind, identity) in candidates {
            let valid = plain_dir(&root) && path.parent().is_some_and(plain_dir);
            if let Some((bytes, _)) =
                stamp(&path).filter(|(_, current)| valid && current == &identity)
            {
                if fs::remove_file(&path).is_ok() {
                    report.deleted.add(bytes);
                    if kind == Kind::Online {
                        tx.execute("DELETE FROM cached_archives WHERE path=?1", [path.to_str()])?;
                    }
                    continue;
                }
            }
            report.skipped += 1;
        }
    }
    tx.commit()?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn library(dir: &Path) -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(&crate::library_db::schema())?;
        db.execute_batch(CREATE_HISTORY)?;
        db.execute_batch(crate::download_receipt::CREATE_PINS)?;
        db.execute(
            "INSERT INTO settings(name,value) VALUES('cachePath',?1)",
            [dir.to_str()],
        )?;
        Ok(db)
    }

    #[test]
    fn migrate_only_the_receipted_file_and_raw_version_in_a_shared_cache() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let private = root.join("private");
        let mut db = library(root)?;
        let name = "27";
        let domain = Some("deeprockgalactic");
        let stem = "nexusmods-deeprockgalactic-27-15-27";
        let legacy = root.join(format!("{stem}-12.zip"));
        zip::ZipWriter::new(fs::File::create(&legacy)?).finish()?;
        let request = CacheRequest {
            source: "nexusmods".into(),
            name_id: name.into(),
            file_id: Some("15".into()),
            domain: domain.map(str::to_owned),
            destination: root.join(archive_name(stem, Some("15"), "1/2")),
            version: "1/2".into(),
            file_size: fs::metadata(&legacy)?.len(),
            approximate_size: false,
        };
        assert_ne!(request.destination, root.join(archive_name(stem, Some("15"), "1:2")));
        assert!(!request.check(&db, &private)?);
        record(&db, &legacy, "nexusmods", name, "1:2", Some("15"), domain)?;
        assert!(!request.check(&db, &private)?);
        assert!(!request.destination.exists());
        record(&db, &legacy, "nexusmods", name, "1/2", Some("15"), domain)?;
        assert!(request.check(&db, &private)?);
        assert_eq!(fs::read(&legacy)?, fs::read(&request.destination)?);
        assert!(request.check(&db, &private)?);

        // A plausible name with another file ID or a made-up fingerprint
        // cannot turn a user's ZIP into a managed cleanup candidate.
        for file in [
            archive_name("nexusmods-deeprockgalactic-27-16-27", Some("16"), "1/2"),
            archive_name("nexusmods-deeprockgalacticroguecore-27-15-27", Some("15"), "1/2"),
            format!("{stem}-1_2-0000000000.zip"),
        ] {
            let path = root.join(file);
            fs::write(&path, b"mine")?;
            record(&db, &path, "nexusmods", name, "1/2", Some("15"), domain)?;
        }
        assert_eq!(run(&mut db, &private, None, true)?.online.count, 2);
        Ok(())
    }

    #[test]
    fn global_and_pinned_modio_archives_are_not_interchangeable() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let mut db = library(root)?;
        let global = root.join(archive_name("hud", None, "v1"));
        let pinned = root.join(archive_name("modio-hud-17", Some("17"), "v1"));
        assert_ne!(pinned, root.join(archive_name("modio-hud-17", None, "v1")));
        assert_ne!(archive_name("a-b", None, "c"), archive_name("a", None, "b-c"));
        fs::write(&global, b"global")?;
        fs::write(&pinned, b"pin")?;
        record(&db, &global, "Modio", "hud", "v1", Some("17"), None)?;
        record(&db, &pinned, "Modio", "hud", "v1", None, None)?;
        assert_eq!(run(&mut db, root, None, true)?.online.count, 0);
        record(&db, &pinned, "Modio", "hud", "v1", Some("17"), None)?;
        assert_eq!(run(&mut db, root, None, true)?.online.bytes, 3);
        Ok(())
    }

    #[test]
    fn shared_directory_preserves_local_files_replacements_and_links() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let private = root.join("private");
        let mut db = library(root)?;
        fs::create_dir(root.join("avatars"))?;
        fs::create_dir(root.join("mintcat-avatars"))?;
        let keep = [
            "DRG.part",
            "download.part",
            "DRG.zip",
            "hud-1.zip",
            "mine.pak",
            "avatars/avatar_1.png",
            "avatars/0123456789abcdef0123456789abcdef.png",
            "mintcat-avatars/family.png",
            "mintcat-avatars/avatar_2.png",
        ];
        for file in keep {
            fs::write(root.join(file), b"mine")?;
        }
        fs::hard_link(
            root.join("mine.pak"),
            root.join("mintcat-avatars/avatar_3.png"),
        )?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("avatars"), root.join("mintcat-images"))?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("mine.pak"), root.join("mintcat-avatars/avatar_4.png"))?;
        let replaced = root.join("hud-2.zip");
        fs::write(&replaced, b"cached")?;
        record(&db, &replaced, "Modio", "hud", "2", None, None)?;
        fs::write(&replaced, b"locally replaced")?;
        let preview = run(&mut db, &private, None, false)?;
        assert_eq!(
            (
                preview.images.count,
                preview.temporary.count,
                preview.online.count
            ),
            (1, 0, 0)
        );
        fs::write(root.join("mintcat-avatars/avatar_2.png"), b"changed")?;
        assert!(run(&mut db, &private, Some(&preview.fingerprint), true).is_err());
        for file in keep {
            assert!(root.join(file).exists());
        }
        let preview = run(&mut db, &private, None, false)?;
        let result = run(&mut db, &private, Some(&preview.fingerprint), true)?;
        assert_eq!((result.deleted.count, result.deleted.bytes), (1, 7));
        assert!(replaced.exists());
        assert!(root.join("mintcat-avatars/avatar_3.png").exists());
        assert!(root.join("avatars/0123456789abcdef0123456789abcdef.png").exists());
        assert!(!root.join("mintcat-avatars/avatar_2.png").exists());
        Ok(())
    }

    #[test]
    fn old_downloads_require_opt_in_and_recheck_every_profile_before_deletion() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let mut db = library(root)?;
        db.execute_batch(
            "INSERT INTO games(id,name,display_name) VALUES(1,'drg','DRG');
             INSERT INTO users(id,username) VALUES(1,'player');
             INSERT INTO profiles(id,name,display_name,game_id,user_id) VALUES(1,'other','Other',1,1);
             INSERT INTO mods(mod_id,game_id,name_id,display_name,source_type) VALUES(1,1,'hud','HUD','Modio');
             INSERT INTO mod_versions(mod_id,current_version) VALUES(1,'current');
             INSERT INTO profile_mods(profile_id,mod_id,is_enabled,used_version) VALUES(1,1,0,'pinned');",
        )?;
        for version in ["current", "pinned", "previous", "local", "old"] {
            let path = root.join(format!("hud-{version}.zip"));
            fs::write(&path, version)?;
            record(&db, &path, "Modio", "hud", version, None, None)?;
        }
        db.execute(
            "INSERT INTO mod_downloads(mod_id,cache_path) VALUES(1,?1)",
            [root.join("hud-previous.zip").to_str()],
        )?;
        db.execute(
            "INSERT INTO mods(game_id,url,display_name,source_type) VALUES(1,?1,'mine','Local')",
            [root.join("hud-local.zip").to_str()],
        )?;
        fs::write(root.join("DRG.part"), b"tmp")?;
        fs::write(root.join("hud-next.part"), b"resume")?;
        let preview = run(&mut db, root, None, false)?;
        assert_eq!((preview.online.count, preview.online.bytes), (1, 3));
        assert!(root.join("DRG.part").exists());
        let result = run(&mut db, root, Some(&preview.fingerprint), false)?;
        assert_eq!(result.deleted.bytes, 3);
        assert!(!root.join("DRG.part").exists());
        assert!(root.join("hud-old.zip").exists());
        let preview = run(&mut db, root, None, false)?;
        db.execute("UPDATE profile_mods SET used_version='old'", [])?;
        assert!(run(&mut db, root, Some(&preview.fingerprint), true).is_err());
        assert!(root.join("hud-old.zip").exists());
        let new = run(&mut db, root, None, false)?;
        let result = run(&mut db, root, Some(&new.fingerprint), true)?;
        assert_eq!((result.deleted.count, result.deleted.bytes), (1, 6));
        assert!(!root.join("hud-pinned.zip").exists());
        for file in [
            "hud-next.part",
            "hud-current.zip",
            "hud-previous.zip",
            "hud-old.zip",
            "hud-local.zip",
        ] {
            assert!(root.join(file).exists());
        }
        Ok(())
    }
}
