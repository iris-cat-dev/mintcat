use anyhow::Result;
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Deserialize;

// Local files belong to a profile membership, not the global latest-version catalog.
// A portable library carries used_version, never a machine-specific path.
pub(super) const CREATE_PINS: &str = "CREATE TABLE profile_mod_files (
    profile_mod_id INTEGER PRIMARY KEY NOT NULL REFERENCES profile_mods(id) ON DELETE CASCADE,
    version TEXT NOT NULL, file_id TEXT NOT NULL, cache_path TEXT NOT NULL, file_size INTEGER NOT NULL
)";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    profile_mod_id: i64,
    expected: String,
    expected_file_id: Option<String>,
    file_id: String,
    pinned: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    mod_id: i64,
    game_id: i64,
    source: String,
    name_id: String,
    expected_version: String,
    expected_url: String,
    online_date: i64,
    version: String,
    url: String,
    size: i64,
    cache_path: String,
    downloaded: bool,
    selection: Option<Selection>,
}

impl Receipt {
    // Never hold a write lock across a transfer. A refresh, version switch or
    // library replacement may have changed the target while the file was in flight.
    pub(crate) fn commit(self, db: &mut Connection) -> Result<bool> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = tx.prepare(
            "SELECT 1 FROM mods m LEFT JOIN mod_versions v USING(mod_id)
             LEFT JOIN mod_status s USING(mod_id) LEFT JOIN mod_downloads d USING(mod_id)
             WHERE m.mod_id=?1 AND m.game_id=?2 AND m.source_type=?3 AND m.name_id=?4
               AND COALESCE(v.current_version,'-')=?5 AND COALESCE(d.download_url,'')=?6
               AND COALESCE(s.online_update_date,0)=?7",
        )?.exists(params![
            self.mod_id, self.game_id, self.source, self.name_id,
            self.expected_version, self.expected_url, self.online_date,
        ])?;
        if !current {
            return Ok(false);
        }
        if let Some(selection) = &self.selection {
            let version = if selection.pinned { self.version.as_str() } else { "" };
            if tx.execute(
                "UPDATE profile_mods SET used_version=?1,updated_at=unixepoch()
                 WHERE id=?2 AND mod_id=?3 AND used_version=?4
                 AND (SELECT file_id FROM profile_mod_files WHERE profile_mod_id=?2 AND version=?4) IS ?5",
                params![version, selection.profile_mod_id, self.mod_id, selection.expected, selection.expected_file_id],
            )? != 1 {
                return Ok(false);
            }
            if selection.pinned {
                tx.execute(
                    "INSERT OR REPLACE INTO profile_mod_files
                     (profile_mod_id,version,file_id,cache_path,file_size) VALUES(?1,?2,?3,?4,?5)",
                    params![selection.profile_mod_id, version, selection.file_id, self.cache_path, self.size],
                )?;
            } else {
                tx.execute("DELETE FROM profile_mod_files WHERE profile_mod_id=?1", [selection.profile_mod_id])?;
            }
        }
        if self.downloaded {
            // The global mod.io cache uses the slug. File-specific caches use the
            // selection, or the canonical file ID already present in the catalog.
            let param = match self.source.as_str() {
                "modcat" => Some("FileId"),
                "nexusmods" => Some("file_id"),
                _ => None,
            };
            let locator = param.and_then(|_| tauri::Url::parse(&self.url).ok());
            let domain = locator.as_ref().and_then(|url| url.path_segments()?.next());
            let catalog_id = param.and_then(|key| {
                locator.as_ref()?.query_pairs().find(|(name, _)| name == key)
                    .map(|(_, value)| value.into_owned())
            });
            let file_id = self.selection.as_ref().filter(|s| s.pinned)
                .map(|s| s.file_id.as_str()).or(catalog_id.as_deref());
            crate::cache_cleanup::record(
                &tx, self.cache_path.as_ref(), &self.source, &self.name_id, &self.version,
                file_id, domain,
            )?;
        }
        if self.selection.is_some_and(|s| s.pinned) {
            tx.commit()?;
            return Ok(true);
        }
        tx.execute(
            "INSERT INTO mod_downloads(mod_id,cache_path,download_url,file_size,download_progress,download_status)
             VALUES(?1,?2,?3,?4,100,'completed') ON CONFLICT(mod_id) DO UPDATE SET
               cache_path=excluded.cache_path, download_url=excluded.download_url, file_size=excluded.file_size,
               download_progress=100, download_status='completed', updated_at=unixepoch()",
            params![self.mod_id, self.cache_path, self.url, self.size],
        )?;
        tx.execute(
            "INSERT INTO mod_versions(mod_id,current_version) VALUES(?1,?2)
             ON CONFLICT(mod_id) DO UPDATE SET current_version=excluded.current_version, updated_at=unixepoch()",
            params![self.mod_id, self.version],
        )?;
        tx.execute(
            "INSERT INTO mod_status(mod_id,last_update_date) VALUES(?1,COALESCE(NULLIF(?2,0),unixepoch()*1000))
             ON CONFLICT(mod_id) DO UPDATE SET last_update_date=excluded.last_update_date, updated_at=unixepoch()",
            params![self.mod_id, self.online_date],
        )?;
        tx.commit()?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pin_is_atomic_and_does_not_replace_another_profiles_file() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        db.execute_batch(&crate::library_db::schema())?;
        db.execute_batch(CREATE_PINS)?;
        db.execute_batch(
            "INSERT INTO games(id,name,display_name) VALUES(1,'drg','DRG');
             INSERT INTO users(id,username) VALUES(1,'tester');
             INSERT INTO profiles(id,user_id,game_id,name,display_name) VALUES(1,1,1,'a','a'),(2,1,1,'b','b');
             INSERT INTO mods(mod_id,game_id,name_id,display_name,source_type) VALUES(1,1,'hud','HUD','Modio');
             INSERT INTO mod_versions(mod_id,current_version) VALUES(1,'2.7');
             INSERT INTO mod_downloads(mod_id,cache_path) VALUES(1,'latest.zip');
             INSERT INTO profile_mods(id,profile_id,mod_id) VALUES(1,1,1),(2,2,1);",
        )?;
        let pin = || Receipt {
            mod_id: 1, game_id: 1, source: "Modio".into(), name_id: "hud".into(),
            expected_version: "2.7".into(), expected_url: String::new(), online_date: 0,
            version: "1.4".into(), url: String::new(), size: 100, cache_path: "old.zip".into(),
            downloaded: false, selection: Some(Selection {
                profile_mod_id: 1, expected: String::new(), expected_file_id: None, file_id: "17".into(), pinned: true,
            }),
        };
        db.execute_batch("CREATE TRIGGER full BEFORE INSERT ON profile_mod_files BEGIN SELECT RAISE(ABORT,'full'); END;")?;
        assert!(pin().commit(&mut db).is_err());
        db.execute_batch("DROP TRIGGER full")?;
        assert!(pin().commit(&mut db)?);
        assert!(!pin().commit(&mut db)?);
        // Two uploads can share the same version label. A late result must not
        // undo a newer file choice even if the label itself hasn't changed.
        let mut stale = pin();
        let choice = stale.selection.as_mut().unwrap();
        choice.expected = "1.4".into();
        choice.expected_file_id = Some("15".into());
        choice.file_id = "16".into();
        assert!(!stale.commit(&mut db)?);
        assert!(db.prepare("SELECT 1 FROM profile_mod_files f JOIN profile_mods p ON p.id=f.profile_mod_id
            WHERE p.id=1 AND p.used_version='1.4' AND f.cache_path='old.zip'")?.exists([])?);
        assert!(db.prepare("SELECT 1 FROM profile_mods JOIN mod_downloads USING(mod_id) JOIN mod_versions USING(mod_id)
            WHERE id=2 AND used_version='' AND cache_path='latest.zip' AND current_version='2.7'")?.exists([])?);
        Ok(())
    }

    #[test]
    fn stale_download_and_failed_status_write_preserve_previous_file() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        db.execute_batch(&crate::library_db::schema())?;
        db.execute_batch(
            "INSERT INTO games(id,name,display_name) VALUES(1,'drg','DRG');
             INSERT INTO mods(mod_id,game_id,name_id,display_name,source_type) VALUES(1,1,'hud','HUD','Modio');
             INSERT INTO mod_versions(mod_id,current_version) VALUES(1,'A');
             INSERT INTO mod_downloads(mod_id,cache_path) VALUES(1,'a.zip');
             INSERT INTO mod_status(mod_id,online_update_date) VALUES(1,20);",
        )?;
        let receipt = |online_date| Receipt {
            mod_id: 1, game_id: 1, source: "Modio".into(), name_id: "hud".into(),
            expected_version: "A".into(), expected_url: String::new(), online_date,
            version: "B".into(), url: "file-b".into(), size: 200, cache_path: "b.zip".into(),
            downloaded: false,
            selection: None,
        };
        assert!(!receipt(10).commit(&mut db)?);
        db.execute_batch("CREATE TRIGGER full BEFORE UPDATE ON mod_status BEGIN SELECT RAISE(ABORT,'full'); END;")?;
        assert!(receipt(20).commit(&mut db).is_err());
        let state = |db: &Connection| -> rusqlite::Result<(String, String, i64)> {
            db.query_row(
                "SELECT cache_path,current_version,last_update_date FROM mod_downloads
                 JOIN mod_versions USING(mod_id) JOIN mod_status USING(mod_id)",
                [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
        };
        assert_eq!(state(&db)?, ("a.zip".into(), "A".into(), 0));
        db.execute_batch("DROP TRIGGER full")?;
        assert!(receipt(20).commit(&mut db)?);
        assert_eq!(state(&db)?, ("b.zip".into(), "B".into(), 20));
        assert!(!receipt(20).commit(&mut db)?);
        Ok(())
    }
}
