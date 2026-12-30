use anyhow::{ensure, Context, Result};
use rusqlite::{Connection, OpenFlags, Row};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::Path};

// Only read library data. A snapshot is not authority to change accounts, settings,
// game installations, or the files managed by another version of MintCat.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Library {
    pub profiles: Vec<Profile>,
    pub groups: Vec<Group>,
    pub mods: Vec<Mod>,
    pub versions: Vec<Version>,
    pub profile_mods: Vec<Member>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Profile {
    pub profile_id: String,
    pub game_id: String,
    pub name: String,
    pub display_name: String,
    pub active: bool,
    pub description: String,
    pub deleted_at_ms: Option<i64>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Group {
    pub group_id: String,
    pub profile_id: String,
    pub parent_group_id: Option<String>,
    pub name: String,
    pub group_type: String,
    pub sort_order: i64,
    pub expanded: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Mod {
    pub mod_id: String,
    pub game_id: String,
    pub source_id: String,
    pub remote_mod_id: String,
    pub name_id: String,
    pub display_name: String,
    pub original_name: String,
    pub url: String,
    pub tags: Vec<String>,
    pub approval_status: String,
    pub dependency_mod_id: Option<String>,
    pub last_update_at_ms: i64,
    pub online_update_at_ms: i64,
    pub online_available: bool,
    #[serde(default)]
    pub local_missing: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Version {
    pub mod_id: String,
    pub version_id: String,
    #[serde(default)]
    pub display_version: String,
    pub current: bool,
    pub file_size: i64,
    pub legacy_location: Option<String>,
    pub remote_file_id: Option<String>,
    pub source_url: Option<String>,
    #[serde(default)]
    pub available: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Member {
    pub profile_id: String,
    pub mod_id: String,
    pub group_id: Option<String>,
    pub sort_order: i64,
    pub enabled: bool,
    pub used_version: Option<String>,
    pub selected_version_id: Option<String>,
    pub version_selection_kind: Option<String>,
    #[serde(default)]
    pub sync_to_room: bool,
    #[serde(skip_deserializing)]
    pub local_path: Option<String>,
    #[serde(skip_deserializing)]
    pub pin: Option<Pin>,
}

#[derive(Serialize)]
pub(super) struct Pin {
    pub file_id: String,
    pub cache_path: String,
    pub file_size: i64,
}

pub(super) fn read(path: &Path) -> Result<Library> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    let mut header = [0; 16];
    file.read_exact(&mut header)?;
    if &header == b"SQLite format 3\0" {
        let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
        let tx = db.transaction()?;
        ensure!(
            tx.query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0))? == "ok",
            "Damaged database"
        );
        return from_db(&tx);
    }
    ensure!(size <= 128 * 1024 * 1024, "Backup exceeds 128 MiB");
    #[derive(Deserialize)]
    struct Archive {
        manifest: serde_json::Value,
        content: String,
    }
    #[derive(Deserialize)]
    struct Snapshot {
        library: Library,
    }
    let mut bytes = Vec::from(header);
    file.take(size - 16).read_to_end(&mut bytes)?;
    let Archive {
        manifest: m,
        content,
    } = serde_json::from_slice(&bytes).context("Not a MintCat backup")?;
    ensure!(
        m["ownerId"] == "mintcat.backup.portable"
            && m["formatVersion"] == 2
            && m["ownerSchemaVersion"] == 2
            && m["credentialPolicy"] == "references-only-reauthenticate-on-import"
            && matches!(
                m["moduleVersions"]["mintcat.library"]["schemaVersion"].as_u64(),
                Some(4..=10)
            ),
        "Unsupported backup format"
    );
    ensure!(
        m["contentSize"] == content.len()
            && m["contentDigest"] == format!("sha256:{:x}", Sha256::digest(content.as_bytes())),
        "Backup checksum mismatch"
    );
    let mut library = serde_json::from_str::<Snapshot>(&content)?.library;
    // Portable backups contain references only, not the original machine's file grants.
    for v in &mut library.versions {
        v.legacy_location = None;
    }
    library.exclude_deleted();
    Ok(library)
}

impl Library {
    fn exclude_deleted(&mut self) {
        let deleted: std::collections::HashSet<_> = self
            .profiles
            .iter()
            .filter(|p| p.deleted_at_ms.is_some())
            .map(|p| p.profile_id.as_str())
            .collect();
        self.groups
            .retain(|g| !deleted.contains(g.profile_id.as_str()));
        self.profile_mods
            .retain(|m| !deleted.contains(m.profile_id.as_str()));
        self.profiles.retain(|p| p.deleted_at_ms.is_none());
    }
}

fn rows<T>(
    db: &Connection,
    sql: &str,
    parse: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>> {
    let mut stmt = db.prepare(sql)?;
    let result = stmt
        .query_map([], parse)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(result)
}

fn strings(row: &Row<'_>, index: usize) -> rusqlite::Result<Vec<String>> {
    serde_json::from_str(&row.get::<_, String>(index)?).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(e))
    })
}

// Read both schemas into the same logical records as a portable snapshot. The
// source is never attached to the writable database, including for WAL sources.
pub(super) fn from_db(db: &Connection) -> Result<Library> {
    let modern = db.table_exists(None, "library_profiles")?;
    let profiles = rows(
        db,
        if modern {
            "SELECT profile_id, game_id, name, display_name, active, description, deleted_at_ms FROM library_profiles ORDER BY profile_id"
        } else {
            "SELECT CAST(p.id AS TEXT), g.name, p.name, p.display_name, p.is_active, p.description, NULL
         FROM profiles p LEFT JOIN games g ON g.id=p.game_id ORDER BY p.id"
        },
        |r| {
            Ok(Profile {
                profile_id: r.get(0)?,
                game_id: r.get(1)?,
                name: r.get(2)?,
                display_name: r.get(3)?,
                active: r.get(4)?,
                description: r.get(5)?,
                deleted_at_ms: r.get(6)?,
            })
        },
    )?;
    let groups = rows(
        db,
        if modern {
            "SELECT group_id, profile_id, parent_group_id, name, group_type, sort_order, expanded FROM library_groups ORDER BY group_id"
        } else {
            "SELECT CAST(id AS TEXT), CAST(profile_id AS TEXT), CAST(parent_folder_id AS TEXT), name, folder_type, sort_order, is_expanded FROM profile_folders ORDER BY id"
        },
        |r| {
            Ok(Group {
                group_id: r.get(0)?,
                profile_id: r.get(1)?,
                parent_group_id: r.get(2)?,
                name: r.get(3)?,
                group_type: r.get(4)?,
                sort_order: r.get(5)?,
                expanded: r.get(6)?,
            })
        },
    )?;
    let mods = rows(
        db,
        if modern {
            "SELECT mod_id, game_id, source_id, remote_mod_id, name_id, display_name, original_name, url, tags_json,
         approval_status, dependency_mod_id, last_update_at_ms, online_update_at_ms, online_available, local_missing FROM library_mods ORDER BY mod_id"
        } else {
            "SELECT CAST(m.mod_id AS TEXT), g.name, m.source_type, CAST(m.platform_id AS TEXT), m.name_id, m.display_name,
         m.original_name, m.url, m.tags, m.approval_status, CAST(NULLIF(m.depend_mod_id,0) AS TEXT),
         COALESCE(s.last_update_date,0), COALESCE(s.online_update_date,0), COALESCE(s.is_online_available,1), COALESCE(s.is_local_not_found,0)
         FROM mods m LEFT JOIN games g ON g.id=m.game_id LEFT JOIN mod_status s USING(mod_id) ORDER BY m.mod_id"
        },
        |r| {
            Ok(Mod {
                mod_id: r.get(0)?,
                game_id: r.get(1)?,
                source_id: r.get(2)?,
                remote_mod_id: r.get(3)?,
                name_id: r.get(4)?,
                display_name: r.get(5)?,
                original_name: r.get(6)?,
                url: r.get(7)?,
                tags: strings(r, 8)?,
                approval_status: r.get(9)?,
                dependency_mod_id: r.get(10)?,
                last_update_at_ms: r.get(11)?,
                online_update_at_ms: r.get(12)?,
                online_available: r.get(13)?,
                local_missing: r.get(14)?,
            })
        },
    )?;
    let versions_sql = if modern {
        let column = |name: &'static str, fallback: &'static str| -> rusqlite::Result<_> {
            Ok(if db.column_exists(None, "library_mod_versions", name)? { name } else { fallback })
        };
        format!("SELECT mod_id, version_id, {}, current, file_size, legacy_location, '[]', {}, {}
                 FROM library_mod_versions ORDER BY mod_id,version_id",
            column("display_version", "''")?, column("remote_file_id", "NULL")?, column("source_url", "NULL")?)
    } else {
        "SELECT CAST(m.mod_id AS TEXT), COALESCE(v.current_version,'-'), '', 1, COALESCE(d.file_size,0), d.cache_path,
                COALESCE(v.available_versions,'[]'), NULL, d.download_url
         FROM mods m LEFT JOIN mod_versions v USING(mod_id) LEFT JOIN mod_downloads d USING(mod_id) ORDER BY m.mod_id".into()
    };
    let versions = rows(
        db,
        &versions_sql,
        |r| {
            Ok(Version {
                mod_id: r.get(0)?,
                version_id: r.get(1)?,
                display_version: r.get(2)?,
                current: r.get(3)?,
                file_size: r.get(4)?,
                legacy_location: r.get(5)?,
                available: strings(r, 6)?,
                remote_file_id: r.get(7)?,
                source_url: r.get(8)?,
            })
        },
    )?;
    let table = if modern {
        "library_profile_mods"
    } else {
        "profile_mods"
    };
    let sync = if db.column_exists(None, table, "sync_to_room")? {
        "pm.sync_to_room"
    } else {
        "0"
    };
    let sql = if modern {
        let (path, join) = if db.table_exists(None, "library_local_sources")? {
            (
                "l.path",
                "LEFT JOIN library_local_sources l USING(profile_mod_id)",
            )
        } else {
            ("NULL", "")
        };
        let selection = if db.column_exists(None, table, "version_selection_kind")? {
            "pm.version_selection_kind"
        } else {
            "NULL"
        };
        format!("SELECT pm.profile_id, pm.mod_id, pm.group_id, pm.sort_order, pm.enabled, pm.used_version,
                 pm.selected_version_id, {sync}, {path}, {selection}, NULL, NULL, NULL
                 FROM library_profile_mods pm {join} ORDER BY pm.profile_mod_id")
    } else {
        let (pin, join) = if db.table_exists(None, "profile_mod_files")? {
            ("NULL, f.file_id, f.cache_path, f.file_size",
             "LEFT JOIN profile_mod_files f ON f.profile_mod_id=pm.id AND f.version=pm.used_version")
        } else {
            ("'legacy', NULL, NULL, NULL", "")
        };
        format!("SELECT CAST(profile_id AS TEXT), CAST(mod_id AS TEXT), CAST(parent_folder_id AS TEXT), sort_order,
                 is_enabled, used_version, NULL, {sync}, NULL, {pin} FROM profile_mods pm {join} ORDER BY pm.id")
    };
    let profile_mods = rows(db, &sql, |r| {
        Ok(Member {
            profile_id: r.get(0)?,
            mod_id: r.get(1)?,
            group_id: r.get(2)?,
            sort_order: r.get(3)?,
            enabled: r.get(4)?,
            used_version: r.get(5)?,
            selected_version_id: r.get(6)?,
            sync_to_room: r.get(7)?,
            local_path: r.get(8)?,
            version_selection_kind: r.get(9)?,
            pin: match r.get(10)? {
                Some(file_id) => Some(Pin { file_id, cache_path: r.get(11)?, file_size: r.get(12)? }),
                None => None,
            },
        })
    })?;
    let mut library = Library {
        profiles,
        groups,
        mods,
        versions,
        profile_mods,
    };
    if modern {
        library.exclude_deleted();
    }
    Ok(library)
}
