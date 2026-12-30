use super::{unique_url, version_file, Identity, Pin};
use anyhow::Result;
use rusqlite::{params, Connection};

// Do not round-trip a live library through the backup model. Old databases can
// contain orphan rows, settings, extra columns, or even malformed tag JSON.
pub(crate) fn upgrade_sources(db: &Connection, had_pins: bool) -> Result<()> {
    let mut ids = db.prepare("SELECT mod_id FROM mods ORDER BY mod_id")?;
    let ids = ids.query_map([], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut details = db.prepare(
        "SELECT g.name, m.source_type, CAST(m.platform_id AS TEXT), m.name_id, m.url,
                COALESCE(d.download_url,''), COALESCE(v.current_version,'-'),
                COALESCE(d.cache_path,''), COALESCE(d.file_size,0)
         FROM mods m JOIN games g ON g.id=m.game_id LEFT JOIN mod_downloads d USING(mod_id)
         LEFT JOIN mod_versions v USING(mod_id) WHERE m.mod_id=?1",
    )?;
    for id in ids {
        let mut rows = details.query([id])?;
        let Some(row) = rows.next()? else { continue };
        let text = |i: usize| -> Result<&str> { Ok(row.get_ref(i)?.as_str()?) };
        let (game, source, remote, name, url, download) = (text(0)?, text(1)?, text(2)?, text(3)?, text(4)?, text(5)?);
        let origin = Identity::resolve(game, source, remote, name, url, download);
        if origin.source != source || origin.game != game || origin.name != name || origin.url != url
            || origin.platform != remote.parse::<i64>().unwrap_or_default()
        {
            let public = unique_url(db, &origin.url, id)?;
            // 0.6 hard-coded game_id=1 on creation, including for Rogue Core.
            db.execute(
                "UPDATE mods SET source_type=?2, platform_id=?3, name_id=?4, url=?5,
                 game_id=COALESCE((SELECT id FROM games WHERE name=?6),game_id) WHERE mod_id=?1",
                params![id, origin.source, origin.platform, origin.name, public, origin.game],
            )?;
        }
        if origin.online() {
            db.execute("UPDATE mod_status SET is_local_not_found=0 WHERE mod_id=? AND is_local_not_found<>0", [id])?;
        }
        if origin.source != "nexusmods" {
            continue;
        }
        let current = text(6)?;
        let path = text(7)?;
        if path.contains("://") {
            // A stale Local classification used to make the callback itself the cache path.
            db.execute("UPDATE mod_downloads SET cache_path='', download_status='pending', download_progress=0 WHERE mod_id=?", [id])?;
        }
        let current_cache = origin.cached_file(path, current);
        let public = origin.download(origin.file.or_else(|| version_file(current)).or(current_cache)).unwrap_or_default();
        if public != download {
            db.execute(
                "INSERT INTO mod_downloads(mod_id,download_url,download_status,download_progress) VALUES(?1,?2,'pending',0)
                 ON CONFLICT(mod_id) DO UPDATE SET download_url=excluded.download_url",
                params![id, public],
            )?;
        }
        let mut members = db.prepare_cached(
            "SELECT pm.id, pm.used_version, f.file_id FROM profile_mods pm
             LEFT JOIN profile_mod_files f ON f.profile_mod_id=pm.id WHERE pm.mod_id=?1",
        )?;
        let selected = members.query_map([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (membership, used, existing) in selected {
            if let Some(existing) = existing {
                if let Some(file) = version_file(&existing) {
                    db.execute("UPDATE profile_mod_files SET file_id=?1 WHERE profile_mod_id=?2", params![file.to_string(), membership])?;
                }
                continue;
            }
            let cached = if used == current || matches!(used.as_str(), "" | "-") {
                current_cache
            } else {
                origin.cached_file(path, &used)
            };
            let (version, file) = origin.legacy_selection(&used, current, !had_pins, cached);
            let Some(file) = file else { continue };
            if version != used {
                db.execute("UPDATE profile_mods SET used_version=?1 WHERE id=?2", params![version, membership])?;
            }
            Pin {
                file_id: file.to_string(),
                cache_path: if cached == Some(file) { path.to_owned() } else { String::new() },
                file_size: row.get(8)?,
            }.save(db, membership, &version)?;
        }
    }
    Ok(())
}
