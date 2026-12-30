use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Deserialize;
use std::collections::HashSet;

#[cfg(test)]
mod tests;

// A mod and a folder may have the same numeric ID. A mod key is never the
// profile_mods row ID: the UI addresses each mod once within a profile.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq)]
#[serde(try_from = "String")]
pub(crate) enum Key {
    Folder(i64),
    Mod(i64),
}

impl TryFrom<String> for Key {
    type Error = anyhow::Error;

    fn try_from(value: String) -> Result<Self> {
        let (kind, id) = value.split_once('-').context("Invalid tree key")?;
        let id = id.parse::<i64>()?;
        ensure!(id > 0, "Invalid node ID");
        match kind {
            "folder" => Ok(Self::Folder(id)),
            "mod" => Ok(Self::Mod(id)),
            _ => bail!("Invalid tree node type"),
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Position {
    Before,
    After,
    Inside,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GroupOrder {
    parent_folder_id: Option<i64>,
    before: Vec<Key>,
    after: Vec<Key>,
}

pub(crate) fn change<T>(
    db: &mut Connection,
    profile: i64,
    edit: impl FnOnce(&Tree<'_>) -> Result<T>,
) -> Result<T> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let active: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM profiles p JOIN games g ON p.game_id=g.id
         WHERE p.id=? AND p.user_id=1 AND p.is_active=1 AND g.is_active=1)",
        [profile],
        |row| row.get(0),
    )?;
    ensure!(active, "Profile changed");
    let result = edit(&Tree { tx: &tx, profile })?;
    tx.commit()?;
    Ok(result)
}

pub(crate) struct Tree<'a> {
    tx: &'a Transaction<'a>,
    profile: i64,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum ImportItem {
    Cached { existing: i64, source: String, name: String },
    New(ImportMod),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportMod {
    source: String,
    name_id: String,
    platform_id: i64,
    url: String,
    display_name: String,
    tags: Vec<String>,
    approval: String,
    version: String,
    versions: Vec<String>,
    download_url: String,
    file_size: i64,
    updated: i64,
    pin: Option<ImportPin>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportPin {
    file_id: i64,
    version: String,
    size: i64,
}

impl Tree<'_> {
    // One transaction per input: a rejected association must leave no half-created library item.
    pub(crate) fn append(&self, folder: i64, input: ImportItem) -> Result<bool> {
        self.parent(Key::Folder(folder))?;
        let item = match input {
            ImportItem::Cached { existing, source, name } => {
                ensure!(source != "nexusmods", "Nexus imports require a game-specific URL");
                ensure!(self.tx.prepare(
                    "SELECT 1 FROM mods WHERE mod_id=?1 AND source_type=?2 AND name_id=?3"
                )?.exists(params![existing, source, name])?, "Mod changed");
                return self.associate(folder, existing, source == "Local");
            }
            ImportItem::New(item) => item,
        };
        let local = item.source == "Local";
        let nexus = item.source == "nexusmods";
        ensure!(local || nexus || matches!(item.source.as_str(), "Modio" | "modcat"), "Unknown source");
        ensure!(item.pin.is_none() || nexus, "Unexpected file selection");
        if nexus {
            let game: String = self.tx.query_row(
                "SELECT g.name FROM profiles p JOIN games g ON p.game_id=g.id WHERE p.id=?1",
                [self.profile], |row| row.get(0),
            )?;
            let url = crate::library_import::nexus_url(&game, item.platform_id, None);
            ensure!(url.as_ref() == Some(&item.url) && item.name_id == item.platform_id.to_string(),
                    "Nexus mod does not belong to this game");
            // The only durable download locator is a public file page, never a signed URL.
            let latest = item.download_url.strip_prefix(&item.url)
                .and_then(|s| s.strip_prefix("?tab=files&file_id="))
                .and_then(|s| s.parse::<i64>().ok());
            ensure!(latest.is_some_and(|id| id > 0), "Invalid Nexus file URL");
        }
        ensure!(!item.url.is_empty(), "Missing mod URL or path");
        // The URL is globally unique; only online items have a platform-specific identity.
        let existing: Option<i64> = self.tx.query_row(
            "SELECT mod_id FROM mods WHERE source_type=?1 AND (url=?2 OR
             (?1='Modio' AND ?3>0 AND platform_id=?3) OR (?1='modcat' AND name_id=?4)) LIMIT 1",
            params![item.source, item.url, item.platform_id, item.name_id], |row| row.get(0),
        ).optional()?;
        let id = if let Some(id) = existing {
            id
        } else {
            let id: i64 = self.tx.query_row(
                "INSERT INTO mods(game_id,platform_id,name_id,url,source_type,display_name,original_name,tags,approval_status)
                 SELECT game_id,?2,?3,?4,?5,?6,?6,?7,?8 FROM profiles WHERE id=?1 RETURNING mod_id",
                params![self.profile, item.platform_id, item.name_id, item.url, item.source,
                        item.display_name, serde_json::to_string(&item.tags)?, item.approval], |row| row.get(0),
            )?;
            self.tx.execute(
                "INSERT INTO mod_versions(mod_id,current_version,available_versions) VALUES(?1,?2,?3)",
                params![id, item.version, serde_json::to_string(&item.versions)?],
            )?;
            self.tx.execute(
                "INSERT INTO mod_downloads(mod_id,download_url,cache_path,file_size,download_progress,download_status)
                 VALUES(?1,?2,?3,?4,?5,?6)",
                params![id, item.download_url, if local { &item.url } else { "" }, item.file_size,
                        if local { 100 } else { 0 }, if local { "completed" } else { "pending" }],
            )?;
            self.tx.execute(
                "INSERT INTO mod_status(mod_id,last_update_date,online_update_date,is_online_available) VALUES(?1,?2,?3,?4)",
                params![id, if local { item.updated } else { 0 }, if local { 0 } else { item.updated }, !local],
            )?;
            id
        };
        let added = self.associate(folder, id, local)?;
        if let (true, Some(pin)) = (added, item.pin) {
            ensure!(pin.file_id > 0 && !pin.version.is_empty() && pin.version != "-" && pin.size >= 0,
                    "Invalid Nexus file selection");
            let member: i64 = self.tx.query_row(
                "UPDATE profile_mods SET used_version=?3 WHERE profile_id=?1 AND mod_id=?2 RETURNING id",
                params![self.profile, id, pin.version], |row| row.get(0),
            )?;
            self.tx.execute(
                "INSERT INTO profile_mod_files(profile_mod_id,version,file_id,cache_path,file_size)
                 VALUES(?1,?2,?3,'',?4)",
                params![member, pin.version, pin.file_id.to_string(), pin.size],
            )?;
        }
        Ok(added)
    }

    fn associate(&self, folder: i64, id: i64, local: bool) -> Result<bool> {
        let added = self.tx.execute(
            "INSERT INTO profile_mods(profile_id,parent_folder_id,mod_id,used_version,sort_order)
             VALUES(?1,?2,?3,?4,1+max(
                 coalesce((SELECT max(sort_order) FROM profile_mods WHERE profile_id=?1 AND parent_folder_id=?2),-1),
                 coalesce((SELECT max(sort_order) FROM profile_folders WHERE profile_id=?1 AND parent_folder_id=?2),-1)))
             ON CONFLICT(profile_id,mod_id) DO NOTHING",
            params![self.profile, folder, id, if local { "-" } else { "" }],
        )?;
        Ok(added == 1)
    }

    fn parent(&self, key: Key) -> Result<Option<i64>> {
        let (sql, id) = match key {
            Key::Folder(id) => (
                "SELECT parent_folder_id FROM profile_folders WHERE profile_id=? AND id=?",
                id,
            ),
            Key::Mod(id) => (
                "SELECT parent_folder_id FROM profile_mods WHERE profile_id=? AND mod_id=?",
                id,
            ),
        };
        self.tx
            .query_row(sql, [self.profile, id], |row| row.get(0))
            .context("Tree node no longer exists")
    }

    fn children(&self, parent: Option<i64>) -> Result<Vec<Key>> {
        let mut stmt = self.tx.prepare_cached(
            "SELECT 0 AS kind, id AS node_id, sort_order, id AS row_id FROM profile_folders
             WHERE profile_id=?1 AND parent_folder_id IS ?2
             UNION ALL
             SELECT 1, mod_id, sort_order, id FROM profile_mods
             WHERE profile_id=?1 AND parent_folder_id IS ?2
             ORDER BY sort_order, kind, row_id",
        )?;
        let rows = stmt.query_map(params![self.profile, parent], |r| {
            Ok(if r.get::<_, bool>(0)? {
                Key::Mod(r.get(1)?)
            } else {
                Key::Folder(r.get(1)?)
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    // Write only structural fields. A checkbox, version selection or room flag
    // edited since the gesture started must not be replaced by UI snapshot data.
    fn order(&self, parent: Option<i64>, keys: impl IntoIterator<Item = Key>) -> Result<()> {
        let mut folder = self.tx.prepare_cached(
            "UPDATE profile_folders SET parent_folder_id=?1, sort_order=?2, updated_at=unixepoch()
             WHERE profile_id=?3 AND id=?4 AND (parent_folder_id IS NOT ?1 OR sort_order<>?2)",
        )?;
        let mut member = self.tx.prepare_cached(
            "UPDATE profile_mods SET parent_folder_id=?1, sort_order=?2, updated_at=unixepoch()
             WHERE profile_id=?3 AND mod_id=?4 AND (parent_folder_id IS NOT ?1 OR sort_order<>?2)",
        )?;
        for (index, key) in keys.into_iter().enumerate() {
            let (stmt, id) = match key {
                Key::Folder(id) => (&mut folder, id),
                Key::Mod(id) => (&mut member, id),
            };
            stmt.execute(params![parent, index as i64, self.profile, id])?;
        }
        Ok(())
    }

    pub(crate) fn move_node(&self, source: Key, target: Key, position: Position) -> Result<()> {
        ensure!(source != target, "Cannot drop a node on itself");
        let old = self.parent(source)?;
        let parent = match (position, target) {
            (Position::Inside, Key::Folder(id)) => Some(id),
            (Position::Inside, _) => bail!("Only folders accept children"),
            _ => self.parent(target)?,
        };
        let mut ancestor = parent;
        let mut seen = HashSet::new();
        while let Some(id) = ancestor {
            ensure!(
                source != Key::Folder(id) && seen.insert(id),
                "Cyclic folder move"
            );
            ancestor = self.parent(Key::Folder(id))?;
        }
        let mut keys = self.children(old)?;
        let from = keys
            .iter()
            .position(|&k| k == source)
            .context("Missing drag source")?;
        keys.remove(from);
        if old != parent {
            self.order(old, keys)?;
            keys = self.children(parent)?;
        }
        let index = match position {
            Position::Inside => 0,
            _ => {
                keys.iter()
                    .position(|&k| k == target)
                    .context("Missing drop target")?
                    + usize::from(matches!(position, Position::After))
            }
        };
        keys.insert(index, source);
        self.order(parent, keys)
    }

    // Membership changes carry association IDs, never positions from a filtered view.
    // Only incoming members move; existing siblings keep their full relative order.
    pub(crate) fn move_mods(&self, ids: &[i64], parent: Option<i64>) -> Result<()> {
        ensure!(!ids.is_empty(), "Empty mod selection");
        if let Some(id) = parent {
            self.parent(Key::Folder(id))?;
        }
        let mut unique = HashSet::with_capacity(ids.len());
        let mut sources = HashSet::new();
        let mut moving = Vec::with_capacity(ids.len());
        let mut membership = self.tx.prepare_cached(
            "SELECT mod_id, parent_folder_id FROM profile_mods WHERE profile_id=? AND id=?",
        )?;
        for &id in ids {
            ensure!(unique.insert(id), "Duplicate profile mod");
            let (key, source) = membership
                .query_row([self.profile, id], |r| {
                    Ok((Key::Mod(r.get(0)?), r.get::<_, Option<i64>>(1)?))
                })
                .context("Profile mod no longer exists")?;
            if source != parent {
                sources.insert(source);
                moving.push(key);
            }
        }
        if moving.is_empty() {
            return Ok(());
        }
        self.order(parent, moving.into_iter().chain(self.children(parent)?))?;
        for source in sources {
            self.order(source, self.children(source)?)?;
        }
        Ok(())
    }

    pub(crate) fn sort(&self, groups: &[GroupOrder]) -> Result<()> {
        let mut parents = HashSet::new();
        for group in groups {
            let parent = group.parent_folder_id;
            ensure!(parents.insert(parent), "Duplicate sort group");
            if let Some(id) = parent {
                self.parent(Key::Folder(id))?;
            }
            let actual = self.children(parent)?;
            ensure!(actual == group.before, "Tree order changed");
            let mut remaining: HashSet<_> = actual.into_iter().collect();
            ensure!(
                group.after.iter().all(|k| remaining.remove(k)) && remaining.is_empty(),
                "Sorting must preserve every sibling exactly once"
            );
            self.order(parent, group.after.iter().copied())?;
        }
        Ok(())
    }

    // Deletion is a separate, explicit user action. Never call it to reorder.
    pub(crate) fn delete_group(&self, id: i64) -> Result<()> {
        self.parent(Key::Folder(id))?;
        let args = [id, self.profile];
        self.tx.execute(
            "WITH RECURSIVE subtree(id) AS (SELECT ?1 UNION SELECT f.id FROM profile_folders f
               JOIN subtree s ON f.parent_folder_id=s.id WHERE f.profile_id=?2)
             DELETE FROM profile_mods WHERE profile_id=?2 AND parent_folder_id IN subtree",
            args,
        )?;
        self.tx.execute(
            "WITH RECURSIVE subtree(id) AS (SELECT ?1 UNION SELECT f.id FROM profile_folders f
               JOIN subtree s ON f.parent_folder_id=s.id WHERE f.profile_id=?2)
             DELETE FROM profile_folders WHERE profile_id=?2 AND id IN subtree",
            args,
        )?;
        let has_group: bool = self.tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM profile_folders WHERE profile_id=?)",
            [self.profile],
            |r| r.get(0),
        )?;
        ensure!(has_group, "Cannot delete the last group");
        Ok(())
    }
}

// Copy from one snapshot. Old IDs may run in either direction after a folder
// move, so build the ID map before linking any children.
pub(crate) fn copy_profile(db: &mut Connection, source: i64, name: &str) -> Result<()> {
    ensure!(!name.trim().is_empty(), "Missing profile name");
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let target: i64 = tx.query_row(
        "INSERT INTO profiles(name, display_name, game_id, user_id, description)
         SELECT ?1,?1,p.game_id,p.user_id,p.description FROM profiles p JOIN games g ON g.id=p.game_id
         WHERE p.id=?2 AND user_id=1 AND g.is_active=1 RETURNING id",
        params![name,source], |r| r.get(0))?;
    tx.execute_batch(
        "CREATE TEMP TABLE copied_folders(old_id INTEGER PRIMARY KEY, new_id INTEGER NOT NULL)",
    )?;
    {
        let mut ids =
            tx.prepare("SELECT id FROM profile_folders WHERE profile_id=? ORDER BY id")?;
        let mut insert = tx.prepare(
            "INSERT INTO profile_folders(profile_id,name,folder_type,sort_order,is_expanded)
             SELECT ?1,name,folder_type,sort_order,is_expanded FROM profile_folders WHERE id=?2 RETURNING id")?;
        let mut link = tx.prepare("INSERT INTO copied_folders VALUES (?,?)")?;
        for old in ids.query_map([source], |r| r.get::<_, i64>(0))? {
            let old = old?;
            let new: i64 = insert.query_row([target, old], |r| r.get(0))?;
            link.execute([old, new])?;
        }
    }
    tx.execute(
        "UPDATE profile_folders AS child SET parent_folder_id=parent.new_id
         FROM copied_folders mapping JOIN profile_folders original ON original.id=mapping.old_id
         JOIN copied_folders parent ON parent.old_id=original.parent_folder_id
         WHERE child.profile_id=? AND child.id=mapping.new_id",
        [target],
    )?;
    tx.execute(
        "INSERT INTO profile_mods(profile_id,mod_id,parent_folder_id,sort_order,is_enabled,sync_to_room,used_version)
         SELECT ?1,mod_id,new_id,sort_order,is_enabled,sync_to_room,used_version FROM profile_mods
         LEFT JOIN copied_folders ON old_id=parent_folder_id WHERE profile_id=?2 ORDER BY id",
        [target,source])?;
    tx.execute(
        "INSERT INTO profile_mod_files(profile_mod_id,version,file_id,cache_path,file_size)
         SELECT dst.id,f.version,f.file_id,f.cache_path,f.file_size FROM profile_mod_files f
         JOIN profile_mods src ON src.id=f.profile_mod_id AND src.used_version=f.version
         JOIN profile_mods dst ON dst.profile_id=?1 AND dst.mod_id=src.mod_id WHERE src.profile_id=?2",
        [target, source],
    )?;
    tx.execute_batch("DROP TABLE copied_folders")?;
    tx.commit()?;
    Ok(())
}
