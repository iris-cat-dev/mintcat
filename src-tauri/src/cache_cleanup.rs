use anyhow::{ensure, Result};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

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

pub(super) fn record(
    db: &Connection,
    path: &Path,
    source: &str,
    name: &str,
    version: &str,
) -> Result<()> {
    let source = source.to_ascii_lowercase();
    if !matches!(source.as_str(), "modio" | "mod.io" | "modcat" | "nexusmods")
        || name.is_empty()
        || version.is_empty()
    {
        return Ok(());
    }
    let Some(file) = path.file_name().and_then(|s| s.to_str()) else {
        return Ok(());
    };
    let suffix =
        format!("-{version}.zip").replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "");
    let Some(stem) = file.strip_suffix(&suffix) else {
        return Ok(());
    };
    let valid = if source == "modcat" {
        stem.strip_prefix(&format!("modcat-{name}-"))
            .is_some_and(|id| !id.is_empty())
    } else if source == "nexusmods" {
        let mut parts = stem.split('-');
        parts.next() == Some("nexusmods")
            && matches!(parts.next(), Some("deeprockgalactic" | "deeprockgalacticroguecore"))
            && parts.next() == Some(name)
            && parts.next().is_some_and(|id| id.parse::<u64>().is_ok())
            && parts.next() == Some(name)
            && parts.next().is_none()
    } else {
        stem == name || stem.strip_prefix(&format!("modio-{name}-"))
            .is_some_and(|id| id.parse::<u64>().is_ok())
    };
    if valid && path.is_absolute() {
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
    let root = PathBuf::from(tx.query_row(
        "SELECT value FROM settings WHERE name='cachePath'",
        [],
        |r| r.get::<_, String>(0),
    )?);
    ensure!(root.is_absolute() && plain_dir(&root), "unsafe_cache");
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
        record(&db, &replaced, "Modio", "hud", "2")?;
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
            record(&db, &path, "Modio", "hud", version)?;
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
