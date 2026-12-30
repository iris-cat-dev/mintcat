mod identity;
mod source;
mod upgrade;

#[cfg(test)]
mod tests;

use anyhow::{bail, ensure, Context, Result};
pub(crate) use identity::nexus_url;
pub(crate) use upgrade::upgrade_sources;
use identity::{decimal, unique_url, version_file, Identity};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Serialize;
use sha2::{Digest, Sha256};
use source::{Library, Member, Pin, Version};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    path::Path,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    profiles: Vec<ProfileCounts>,
    mods: usize,
    missing: usize,
    existing: usize,
    replace: bool,
    pub(crate) fingerprint: String,
}

#[derive(Serialize)]
struct ProfileCounts {
    game: &'static str,
    name: String,
    enabled: usize,
    total: usize,
}

fn game(id: &str) -> Result<&'static str> {
    match id {
        "drg" | "game:drg" => Ok("drg"),
        "rc" | "game:rogue-core" | "game:rc" => Ok("rc"),
        _ => bail!("Unsupported game: {id}"),
    }
}

fn label<'a>(display: &'a str, name: &'a str) -> &'a str {
    if display.trim().is_empty() {
        name
    } else {
        display
    }
}

impl Library {
    fn summaries(&self, files: &FileIndex<'_>) -> Result<Vec<ProfileCounts>> {
        ensure!(
            !self.profiles.is_empty() || !self.mods.is_empty(),
            "Empty library"
        );
        let mut profiles = Vec::with_capacity(self.profiles.len());
        let mut indices = HashMap::new();
        let mut mods = HashMap::new();
        for p in &self.profiles {
            ensure!(
                indices.insert(&p.profile_id, profiles.len()).is_none(),
                "Duplicate profile"
            );
            profiles.push(ProfileCounts {
                game: game(&p.game_id)?,
                name: label(&p.display_name, &p.name).to_owned(),
                enabled: 0,
                total: 0,
            });
        }
        for m in &self.mods {
            ensure!(
                mods.insert(&m.mod_id, files.origins[m.mod_id.as_str()].game).is_none(),
                "Duplicate mod"
            );
        }
        let groups: HashMap<_, _> = self.groups.iter().map(|g| (&g.group_id, g)).collect();
        ensure!(groups.len() == self.groups.len(), "Duplicate group");
        for g in &self.groups {
            ensure!(indices.contains_key(&g.profile_id), "Missing group profile");
            let mut parent = &g.parent_group_id;
            let mut depth = 0;
            while let Some(id) = parent {
                let ancestor = groups.get(id).context("Missing parent group")?;
                depth += 1;
                ensure!(
                    ancestor.profile_id == g.profile_id && depth <= 128,
                    "Invalid group tree"
                );
                parent = &ancestor.parent_group_id;
            }
        }
        for row in &self.profile_mods {
            let p = &mut profiles[*indices.get(&row.profile_id).context("Missing profile")?];
            ensure!(
                mods.get(&row.mod_id) == Some(&p.game),
                "Unknown mod or wrong game"
            );
            if let Some(id) = &row.group_id {
                ensure!(
                    groups
                        .get(id)
                        .is_some_and(|g| g.profile_id == row.profile_id),
                    "Invalid mod group"
                );
            }
            p.total += 1;
            p.enabled += usize::from(row.enabled);
        }
        Ok(profiles)
    }

    fn files(&self) -> Result<FileIndex<'_>> {
        let mut index = FileIndex::default();
        for v in &self.versions {
            index.versions.insert((v.mod_id.as_str(), v.version_id.as_str()), v);
            if v.current {
                index.current.insert(&v.mod_id, v);
                if let Some(path) = &v.legacy_location {
                    index.paths.insert(&v.mod_id, path);
                }
            }
        }
        for m in &self.mods {
            let download = index.current.get(m.mod_id.as_str()).and_then(|v| v.source_url.as_deref());
            let identity = Identity::resolve(game(&m.game_id)?, &m.source_id, &m.remote_mod_id,
                &m.name_id, &m.url, download.unwrap_or_default());
            index.origins.insert(m.mod_id.as_str(), identity);
        }
        for member in &self.profile_mods {
            if let Some(path) = &member.local_path {
                index.paths.insert(&member.mod_id, path);
            }
        }
        Ok(index)
    }
}

#[derive(Default)]
struct FileIndex<'a> {
    current: HashMap<&'a str, &'a Version>,
    origins: HashMap<&'a str, Identity<'a>>,
    versions: HashMap<(&'a str, &'a str), &'a Version>,
    paths: HashMap<&'a str, &'a str>,
}

impl Version {
    fn file_id(&self) -> Option<i64> {
        self.remote_file_id.as_deref().and_then(|id| decimal(id).or_else(|| version_file(id)))
            .or_else(|| version_file(&self.version_id))
    }
}

impl Pin {
    fn save(&self, db: &Connection, membership: i64, version: &str) -> Result<()> {
        let path = if Path::new(&self.cache_path).is_file() { &self.cache_path } else { "" };
        db.execute(
            "INSERT INTO profile_mod_files(profile_mod_id,version,file_id,cache_path,file_size)
             VALUES(?1,?2,?3,?4,?5)",
            params![membership, version, self.file_id, path, if path.is_empty() { 0 } else { self.file_size }],
        )?;
        Ok(())
    }
}

impl<'a> FileIndex<'a> {
    fn selection(&self, row: &'a Member) -> (Cow<'a, str>, Option<Pin>) {
        let id = row.mod_id.as_str();
        let origin = &self.origins[id];
        let kind = row.version_selection_kind.as_deref();
        // In 1.0 an auto-updating membership can also carry the last resolved
        // selected_version_id. It is not a user's request to lock that file.
        if origin.source == "nexusmods" && kind == Some("auto") {
            return ("".into(), None);
        }
        let selected = row.selected_version_id.as_deref().filter(|s| !s.is_empty())
            .or(row.used_version.as_deref()).filter(|id| *id != "-").unwrap_or_default();
        let record = self.versions.get(&(id, selected)).copied();
        let version = record.map_or(selected, |v| label(&v.display_version, &v.version_id));
        if let Some(pin) = &row.pin {
            let file_id = if origin.source == "nexusmods" {
                decimal(&pin.file_id).or_else(|| version_file(&pin.file_id)).map(|n| n.to_string())
            } else {
                Some(pin.file_id.clone())
            };
            return (version.into(), file_id.map(|file_id| Pin {
                file_id, cache_path: pin.cache_path.clone(), file_size: pin.file_size,
            }));
        }
        if origin.source != "nexusmods" {
            return (version.into(), None);
        }
        let current = self.current.get(id).copied();
        let cached = record.or(current);
        let path = cached.and_then(|v| v.legacy_location.as_deref()).unwrap_or_default();
        let current_id = current.map_or("", |v| v.version_id.as_str());
        let cached_id = origin.cached_file(path, label(version, current_id));
        let (version, legacy_file) = origin.legacy_selection(version, current_id, kind == Some("legacy"), cached_id);
        let explicit = record.and_then(|v| v.file_id().or_else(|| origin.file_from_link(v.source_url.as_deref()?)))
            .or_else(|| version_file(selected))
            .or_else(|| row.selected_version_id.as_deref().and_then(decimal));
        let file = explicit.or(legacy_file);
        let pin = file.map(|file| {
            Pin {
                file_id: file.to_string(),
                cache_path: if record.is_some_and(|v| v.file_id() == Some(file)) || cached_id == Some(file) {
                    path.to_owned()
                } else {
                    String::new()
                },
                file_size: cached.map_or(0, |v| v.file_size),
            }
        });
        (version, pin)
    }
}

pub(crate) fn validate_source(path: &Path) -> Result<()> {
    let library = source::read(path)?;
    library.summaries(&library.files()?)?;
    Ok(())
}

// Read the same records at preview and confirmation, including committed WAL
// pages. A change on either side invalidates consent before the first DELETE.
pub(crate) fn import(
    path: &Path,
    target: &Path,
    confirmation: Option<(&str, bool)>,
) -> Result<Preview> {
    ensure!(
        path.canonicalize()? != target.canonicalize()?,
        "Current library"
    );
    let library = source::read(path)?;
    let files = library.files()?;
    let profiles = library.summaries(&files)?;
    let missing = library
        .mods
        .iter()
        .filter(|m| {
            !files.origins[m.mod_id.as_str()].online()
                && !files
                    .paths
                    .get(m.mod_id.as_str())
                    .is_some_and(|path| Path::new(path).exists())
        })
        .count();
    let mut db = crate::library_db::open_existing(target)?;
    let tx = db.transaction_with_behavior(if confirmation.is_some() {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    })?;
    let current = source::from_db(&tx)?;
    let mut digest = Sha256::new();
    serde_json::to_writer(&mut digest, &(&library, &current))?;
    let preview = Preview {
        profiles,
        mods: library.mods.len(),
        missing,
        existing: current.mods.len(),
        replace: !current.mods.is_empty()
            || !current.profiles.is_empty()
            || !current.groups.is_empty(),
        fingerprint: format!("{:x}", digest.finalize()),
    };
    if let Some((fingerprint, replace)) = confirmation {
        ensure!(
            preview.fingerprint == fingerprint && preview.replace == replace,
            "Library changed"
        );
        save(&tx, &library, files)?;
        tx.commit()?;
    }
    Ok(preview)
}

fn save(db: &Connection, library: &Library, files: FileIndex<'_>) -> Result<()> {
    let mut profiles = HashMap::new();
    let mut groups = HashMap::new();
    let mut mods = HashMap::new();
    let mut active = HashSet::new();
    let selected_games: HashSet<_> = library
        .profiles
        .iter()
        .filter(|p| p.active)
        .map(|p| p.game_id.as_str())
        .collect();
    let mut games = HashMap::new();
    for key in ["drg", "rc"] {
        let id: i64 = db.query_row("SELECT id FROM games WHERE name=?1", [key], |r| r.get(0))?;
        games.insert(key, id);
    }
    db.execute_batch("DELETE FROM profile_mods; DELETE FROM profile_folders; DELETE FROM profiles;
                      DELETE FROM mod_versions; DELETE FROM mod_downloads; DELETE FROM mod_status; DELETE FROM mods;")?;
    for p in &library.profiles {
        let key = game(&p.game_id)?;
        let selected =
            (p.active || !selected_games.contains(p.game_id.as_str())) && active.insert(key);
        db.execute("INSERT INTO profiles(name,display_name,game_id,user_id,is_active,description) VALUES(?,?,?,1,?,?)",
            params![p.name, label(&p.display_name, &p.name), games[key], selected, p.description])?;
        profiles.insert(&p.profile_id, db.last_insert_rowid());
    }
    for g in &library.groups {
        db.execute("INSERT INTO profile_folders(profile_id,name,folder_type,sort_order,is_expanded) VALUES(?,?,?,?,?)",
            params![profiles[&g.profile_id],g.name,g.group_type,g.sort_order,g.expanded])?;
        groups.insert(&g.group_id, db.last_insert_rowid());
    }
    for g in &library.groups {
        if let Some(parent) = &g.parent_group_id {
            db.execute(
                "UPDATE profile_folders SET parent_folder_id=? WHERE id=?",
                [groups[parent], groups[&g.group_id]],
            )?;
        }
    }
    // The 0.5.5 add dialog requires a destination, even for a new, empty profile.
    db.execute(
        "INSERT INTO profile_folders(profile_id,name)
                SELECT id,'默认分组' FROM profiles p WHERE NOT EXISTS
                (SELECT 1 FROM profile_folders f WHERE f.profile_id=p.id)",
        [],
    )?;
    for m in &library.mods {
        let identity = &files.origins[m.mod_id.as_str()];
        let key = identity.game;
        let source = identity.source;
        let path = files
            .paths
            .get(m.mod_id.as_str())
            .copied()
            .unwrap_or_default();
        let name = identity.name.as_ref();
        let fallback;
        let url: &str = if source == "Local" && !path.is_empty() {
            path
        } else if !identity.url.is_empty() {
            identity.url.as_ref()
        } else {
            fallback = format!("{source}://{key}/{}", m.mod_id);
            &fallback
        };
        let url = unique_url(db, url, 0)?;
        let display = label(&m.display_name, label(&m.original_name, label(name, &url)));
        db.execute("INSERT INTO mods(game_id,platform_id,name_id,display_name,original_name,url,source_type,tags,approval_status)
                    VALUES(?,?,?,?,?,?,?,?,?)", params![games[key],identity.platform,name,display,
                    m.original_name,url,source,serde_json::to_string(&m.tags)?,m.approval_status])?;
        let id = db.last_insert_rowid();
        mods.insert(&m.mod_id, id);
        let version = files.current.get(m.mod_id.as_str());
        let current = version.map_or("-", |v| label(&v.display_version, &v.version_id));
        let available = version.map_or(Ok("[]".into()), |v| serde_json::to_string(&v.available))?;
        db.execute(
            "INSERT INTO mod_versions(mod_id,current_version,available_versions) VALUES(?,?,?)",
            params![id, current, available],
        )?;
        let missing = path.is_empty() || !Path::new(path).exists();
        let path = if missing && source == "nexusmods" { "" } else { path };
        let download = if source == "nexusmods" {
            let file_id = version.and_then(|v| v.file_id()).or(identity.file)
                .or_else(|| identity.cached_file(path, current));
            identity.download(file_id).unwrap_or_default()
        } else {
            String::new()
        };
        db.execute("INSERT INTO mod_downloads(mod_id,cache_path,file_size,download_status,download_progress,download_url) VALUES(?,?,?,?,?,?)",
            params![id,path,version.map_or(0, |v| v.file_size),if missing {"pending"} else {"completed"},if missing {0} else {100},download])?;
        db.execute("INSERT INTO mod_status(mod_id,last_update_date,online_update_date,is_online_available,is_local_not_found) VALUES(?,?,?,?,?)",
            params![id,m.last_update_at_ms,m.online_update_at_ms,m.online_available,missing && !identity.online()])?;
    }
    for m in &library.mods {
        if let Some(parent) = m.dependency_mod_id.as_ref().and_then(|key| mods.get(key)) {
            db.execute(
                "UPDATE mods SET depend_mod_id=? WHERE mod_id=?",
                [*parent, mods[&m.mod_id]],
            )?;
        }
    }
    for row in &library.profile_mods {
        let (version, pin) = files.selection(row);
        db.execute("INSERT INTO profile_mods(profile_id,mod_id,parent_folder_id,sort_order,is_enabled,used_version,sync_to_room) VALUES(?,?,?,?,?,?,?)",
            params![profiles[&row.profile_id],mods[&row.mod_id],row.group_id.as_ref().map(|id|groups[id]),row.sort_order,row.enabled,version,row.sync_to_room])?;
        if let Some(pin) = pin.filter(|_| !version.is_empty()) {
            pin.save(db, db.last_insert_rowid(), &version)?;
        }
    }
    Ok(())
}
