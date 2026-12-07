use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::File,
    io::Read,
    path::{Component, Path},
};

use serde::{Deserialize, Serialize};

use crate::{
    legacy::{
        LegacyDump, LegacyFolder, LegacyGame, LegacyMod, LegacyOauth, LegacyProfile,
        LegacyProfileMod, LegacySetting, LegacyUser,
    },
    LibraryError,
};

const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";
const ZIP_MAGIC: &[u8; 4] = b"PK\x03\x04";
pub(crate) const FROZEN_ARCHIVE_FORMAT: &str = "mintcat.legacy-dump.v1";

const MAX_ARCHIVE_FILES: usize = 256;
const MAX_SINGLE_JSON_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Serialize, Deserialize)]
struct FrozenLegacyEnvelope {
    format: String,
    dump: LegacyDump,
}

#[derive(Debug)]
struct ArchiveFile {
    /// Decoded relative file name (lowercase-comparable basename when UTF-8, or lossy fallback).
    basename: String,
    utf8_valid: bool,
    bytes: Vec<u8>,
}

pub(crate) fn is_sqlite_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut header = [0u8; 16];
    file.read_exact(&mut header).is_ok() && &header == SQLITE_HEADER
}

fn is_zip_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic).is_ok() && &magic == ZIP_MAGIC
}

pub(crate) fn try_read_frozen_envelope(path: &Path) -> Result<Option<LegacyDump>, LibraryError> {
    if !path.is_file() {
        return Ok(None);
    }
    let meta = std::fs::metadata(path)?;
    if meta.len() > MAX_TOTAL_BYTES {
        return Ok(None);
    }
    let bytes = std::fs::read(path)?;
    let trimmed = strip_utf8_bom(&bytes);
    if !trimmed.starts_with(b"{") {
        return Ok(None);
    }
    let Ok(envelope) = serde_json::from_slice::<FrozenLegacyEnvelope>(trimmed) else {
        return Ok(None);
    };
    if envelope.format != FROZEN_ARCHIVE_FORMAT {
        return Ok(None);
    }
    Ok(Some(envelope.dump))
}

pub(crate) fn serialize_frozen_envelope(dump: &LegacyDump) -> Result<Vec<u8>, LibraryError> {
    Ok(serde_json::to_vec(&FrozenLegacyEnvelope {
        format: FROZEN_ARCHIVE_FORMAT.to_owned(),
        dump: dump.clone(),
    })?)
}

/// Reads Mint v0.2/v0.3 (`config.json` + `mod_data.json`) or MintCat v0.4
/// (`settings.json` + `mods.json` + `profile.json` + `profile_*.json`)
/// from a directory, a `.zip` archive, or any individual `.json` file inside such a directory.
pub(crate) fn read_non_sqlite_legacy_dump(source: &Path) -> Result<LegacyDump, LibraryError> {
    if let Some(frozen) = try_read_frozen_envelope(source)? {
        return Ok(frozen);
    }
    let files = collect_archive_files(source)?;
    if files.is_empty() {
        return Err(LibraryError::UnsupportedBackup(format!(
            "no legacy MintCat JSON configuration files found at {}",
            source.display()
        )));
    }
    let has_v04 = files.iter().any(|f| {
        let lower = f.basename.to_ascii_lowercase();
        lower == "mods.json"
            || lower == "profile.json"
            || lower == "settings.json"
            || (lower.starts_with("profile_") && lower.ends_with(".json"))
    });
    let has_v02 = files.iter().any(|f| {
        let lower = f.basename.to_ascii_lowercase();
        lower == "mod_data.json" || lower == "config.json"
    });

    if has_v04 {
        parse_v04_archive(&files)
    } else if has_v02 {
        parse_v02_archive(&files)
    } else {
        Err(LibraryError::UnsupportedBackup(format!(
            "unrecognized legacy configuration archive at {}",
            source.display()
        )))
    }
}

fn collect_archive_files(source: &Path) -> Result<Vec<ArchiveFile>, LibraryError> {
    if source.is_dir() {
        return collect_from_directory(source, true);
    }
    if is_zip_file(source) {
        return collect_from_zip(source);
    }
    if source.is_file() {
        let name = source
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let is_known_legacy_json = name == "mod_data.json"
            || name == "config.json"
            || name == "mods.json"
            || name == "profile.json"
            || name == "settings.json"
            || (name.starts_with("profile_") && name.ends_with(".json"));
        if is_known_legacy_json {
            if let Some(parent) = source.parent() {
                if parent.is_dir() {
                    return collect_from_directory(parent, false);
                }
            }
        }
        if name.ends_with(".json") {
            let bytes = read_bounded_file(source, MAX_SINGLE_JSON_BYTES)?;
            return Ok(vec![ArchiveFile {
                basename: source
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "archive.json".to_owned()),
                utf8_valid: true,
                bytes,
            }]);
        }
    }
    Err(LibraryError::UnsupportedBackup(format!(
        "unsupported legacy source {}",
        source.display()
    )))
}

fn collect_from_directory(dir: &Path, allow_single_child_dir: bool) -> Result<Vec<ArchiveFile>, LibraryError> {
    let mut files = Vec::new();
    let mut child_dirs = Vec::new();
    let mut total_bytes = 0u64;
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy().into_owned();
        if name.starts_with('.') || name == "__MACOSX" {
            continue;
        }
        let meta = entry.metadata()?;
        if meta.is_dir() {
            child_dirs.push(path);
            continue;
        }
        if !meta.is_file() || !name.to_ascii_lowercase().ends_with(".json") {
            continue;
        }
        if files.len() >= MAX_ARCHIVE_FILES {
            return Err(LibraryError::InvalidRecord(
                "legacy archive exceeds maximum file count".into(),
            ));
        }
        let bytes = read_bounded_file(&path, MAX_SINGLE_JSON_BYTES)?;
        total_bytes = total_bytes.saturating_add(bytes.len() as u64);
        if total_bytes > MAX_TOTAL_BYTES {
            return Err(LibraryError::InvalidRecord(
                "legacy archive exceeds maximum total size".into(),
            ));
        }
        files.push(ArchiveFile {
            basename: name,
            utf8_valid: file_name.to_str().is_some(),
            bytes,
        });
    }
    if files.is_empty() && allow_single_child_dir && child_dirs.len() == 1 {
        return collect_from_directory(&child_dirs[0], false);
    }
    files.sort_by(|a, b| a.basename.cmp(&b.basename));
    Ok(files)
}

fn collect_from_zip(zip_path: &Path) -> Result<Vec<ArchiveFile>, LibraryError> {
    let file = File::open(zip_path)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|err| LibraryError::InvalidRecord(format!("invalid legacy zip archive: {err}")))?;

    // Inspect entries: collect all `.json` files ignoring `__MACOSX/` and hidden files.
    let mut raw_entries: Vec<(Vec<Vec<u8>>, bool, Vec<u8>)> = Vec::new();
    let mut total_bytes = 0u64;

    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|err| {
            LibraryError::InvalidRecord(format!("failed reading zip entry {index}: {err}"))
        })?;
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry.name_raw().to_vec();
        // Reject path traversal segments in raw bytes.
        let segments: Vec<Vec<u8>> = raw_name
            .split(|&b| b == b'/' || b == b'\\')
            .filter(|seg| !seg.is_empty())
            .map(|seg| seg.to_vec())
            .collect();
        if segments.is_empty()
            || segments.iter().any(|s| s.as_slice() == b".." || s.as_slice() == b".")
            || segments[0].as_slice() == b"__MACOSX"
        {
            continue;
        }
        let Some(last) = segments.last() else {
            continue;
        };
        if last.starts_with(b".") {
            continue;
        }
        // Only care about `.json` files (case-insensitive ASCII suffix).
        if last.len() < 5 || !last[last.len() - 5..].eq_ignore_ascii_case(b".json") {
            continue;
        }
        if raw_entries.len() >= MAX_ARCHIVE_FILES {
            return Err(LibraryError::InvalidRecord(
                "legacy zip archive exceeds maximum JSON file count".into(),
            ));
        }
        if entry.size() > MAX_SINGLE_JSON_BYTES {
            return Err(LibraryError::InvalidRecord(
                "legacy zip JSON file exceeds maximum size".into(),
            ));
        }
        let mut bytes = Vec::with_capacity(entry.size().min(1024 * 1024) as usize);
        entry
            .by_ref()
            .take(MAX_SINGLE_JSON_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_SINGLE_JSON_BYTES {
            return Err(LibraryError::InvalidRecord(
                "legacy zip JSON file exceeds maximum size".into(),
            ));
        }
        total_bytes = total_bytes.saturating_add(bytes.len() as u64);
        if total_bytes > MAX_TOTAL_BYTES {
            return Err(LibraryError::InvalidRecord(
                "legacy zip archive exceeds maximum total size".into(),
            ));
        }
        let utf8_valid = std::str::from_utf8(last).is_ok();
        raw_entries.push((segments, utf8_valid, bytes));
    }

    // Check that files sit either at root depth (1) or inside a single top-level wrapper folder (2).
    let mut files = Vec::new();
    let all_nested_under_one_dir = !raw_entries.is_empty()
        && raw_entries.iter().all(|(segs, _, _)| segs.len() == 2)
        && raw_entries
            .iter()
            .all(|(segs, _, _)| segs[0] == raw_entries[0].0[0]);

    for (segs, utf8_valid, bytes) in raw_entries {
        if segs.len() == 1 || (all_nested_under_one_dir && segs.len() == 2) {
            let last = segs.last().expect("non-empty segments");
            let basename = String::from_utf8_lossy(last).into_owned();
            files.push(ArchiveFile {
                basename,
                utf8_valid,
                bytes,
            });
        }
    }
    files.sort_by(|a, b| a.basename.cmp(&b.basename));
    Ok(files)
}

fn read_bounded_file(path: &Path, limit: u64) -> Result<Vec<u8>, LibraryError> {
    let meta = std::fs::metadata(path)?;
    if meta.len() > limit {
        return Err(LibraryError::InvalidRecord(format!(
            "legacy JSON file {} exceeds maximum allowed size",
            path.display()
        )));
    }
    Ok(std::fs::read(path)?)
}

fn strip_utf8_bom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes)
}


fn find_file<'a>(files: &'a [ArchiveFile], exact_lower: &str) -> Option<&'a ArchiveFile> {
    files
        .iter()
        .find(|f| f.basename.to_ascii_lowercase() == exact_lower)
}

// ---------------------------------------------------------------------------
// Mint v0.2 / v0.3 parser (`config.json` + `mod_data.json`)
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
struct V2Config {
    #[serde(default)]
    provider_parameters: Option<V2ProviderParams>,
    #[serde(default)]
    drg_pak_path: Option<String>,
    #[serde(default)]
    gui_theme: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct V2ProviderParams {
    #[serde(default)]
    modio: Option<V2ModioParams>,
}

#[derive(Debug, Default, Deserialize)]
struct V2ModioParams {
    #[serde(default)]
    oauth: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct V2ModData {
    #[serde(default)]
    active_profile: String,
    #[serde(default)]
    profiles: BTreeMap<String, V2Profile>,
}

#[derive(Debug, Default, Deserialize)]
struct V2Profile {
    #[serde(default)]
    mods: Vec<V2ModSpec>,
}

#[derive(Debug, Default, Deserialize)]
struct V2ModSpec {
    #[serde(default)]
    spec: V2SpecUrl,
    #[serde(default = "default_true")]
    enabled: bool,
}

#[derive(Debug, Default, Deserialize)]
struct V2SpecUrl {
    #[serde(default)]
    url: String,
}

fn default_true() -> bool {
    true
}

fn parse_v02_archive(files: &[ArchiveFile]) -> Result<LegacyDump, LibraryError> {
    let config: V2Config = match find_file(files, "config.json") {
        Some(file) => serde_json::from_slice(strip_utf8_bom(&file.bytes))?,
        None => V2Config::default(),
    };
    let mod_data: V2ModData = match find_file(files, "mod_data.json") {
        Some(file) => serde_json::from_slice(strip_utf8_bom(&file.bytes))?,
        None => V2ModData::default(),
    };

    let mut oauths = Vec::new();
    if let Some(token) = config
        .provider_parameters
        .and_then(|p| p.modio)
        .and_then(|m| m.oauth)
        .filter(|t| !t.trim().is_empty())
    {
        oauths.push(LegacyOauth {
            id: 1,
            user_id: 1,
            token: token.trim().to_owned(),
            platform: "mod.io".to_owned(),
            created_at: 0,
            updated_at: 0,
        });
    }

    let mut settings = Vec::new();
    if let Some(theme) = config.gui_theme.filter(|t| !t.trim().is_empty()) {
        settings.push(LegacySetting {
            name: "guiTheme".to_owned(),
            value: theme,
            created_at: 0,
            updated_at: 0,
        });
    }

    let install_path = config
        .drg_pak_path
        .as_deref()
        .map(normalize_drg_install_path)
        .unwrap_or_default();

    let games = vec![LegacyGame {
        id: 1,
        name: "drg".to_owned(),
        display_name: "Deep Rock Galactic".to_owned(),
        icon: String::new(),
        install_path,
        active: true,
        created_at: 0,
        updated_at: 0,
    }];
    let users = vec![LegacyUser {
        id: 1,
        username: "default_user".to_owned(),
    }];

    // Deduplicate mods across all profiles by canonical source key so `library_mods` UNIQUE holds.
    let mut mods: Vec<LegacyMod> = Vec::new();
    let mut modio_by_slug: HashMap<String, i64> = HashMap::new();
    let mut local_by_url: HashMap<String, i64> = HashMap::new();
    let mut next_mod_id: i64 = 1;

    let mut profiles: Vec<LegacyProfile> = Vec::new();
    let mut profile_mods: Vec<LegacyProfileMod> = Vec::new();
    let mut used_profile_names: HashSet<String> = HashSet::new();
    let mut next_profile_id: i64 = 1;
    let mut next_pm_id: i64 = 1;

    let active_name = mod_data.active_profile.trim().to_owned();
    let has_matching_active = !active_name.is_empty() && mod_data.profiles.contains_key(&active_name);

    for (idx, (display_name, v2_profile)) in mod_data.profiles.into_iter().enumerate() {
        let profile_id = next_profile_id;
        next_profile_id += 1;
        let normalized_name = unique_profile_slug(&display_name, profile_id, &mut used_profile_names);
        let is_active = if has_matching_active {
            display_name == active_name
        } else {
            idx == 0
        };
        profiles.push(LegacyProfile {
            id: profile_id,
            game_id: 1,
            user_id: 1,
            name: normalized_name,
            display_name,
            active: is_active,
            description: String::new(),
            last_used_at: 0,
            created_at: 0,
            updated_at: 0,
        });

        let mut seen_in_profile: HashSet<i64> = HashSet::new();
        let mut sort_order: u64 = 0;

        for entry in v2_profile.mods {
            let url = entry.spec.url.trim();
            if url.is_empty() {
                continue;
            }
            let mod_id = if let Some(slug) = parse_modio_slug(url) {
                let key = slug.to_ascii_lowercase();
                if let Some(&existing_id) = modio_by_slug.get(&key) {
                    existing_id
                } else {
                    let id = next_mod_id;
                    next_mod_id += 1;
                    let title = slug_to_display_name(&slug);
                    mods.push(LegacyMod {
                        id,
                        platform_id: 0,
                        game_id: 1,
                        name_id: slug,
                        display_name: title.clone(),
                        original_name: title,
                        url: url.to_owned(),
                        source_type: "Modio".to_owned(),
                        tags: Vec::new(),
                        approval_status: String::new(),
                        dependency_id: 0,
                        current_version: "-".to_owned(),
                        available_versions: Vec::new(),
                        download_url: String::new(),
                        cache_path: String::new(),
                        file_size: 0,
                        download_status: String::new(),
                        last_update_at: 0,
                        online_update_at: 0,
                        online_available: true,
                        local_missing: false,
                        created_at: 0,
                        updated_at: 0,
                    });
                    modio_by_slug.insert(key, id);
                    id
                }
            } else {
                let key = url.to_owned();
                if let Some(&existing_id) = local_by_url.get(&key) {
                    existing_id
                } else {
                    let id = next_mod_id;
                    next_mod_id += 1;
                    let (file_name, title) = parse_local_file_display(url);
                    mods.push(LegacyMod {
                        id,
                        platform_id: 0,
                        game_id: 1,
                        name_id: file_name,
                        display_name: title.clone(),
                        original_name: title,
                        url: url.to_owned(),
                        source_type: "Local".to_owned(),
                        tags: Vec::new(),
                        approval_status: String::new(),
                        dependency_id: 0,
                        current_version: "-".to_owned(),
                        available_versions: Vec::new(),
                        download_url: String::new(),
                        cache_path: url.to_owned(),
                        file_size: 0,
                        download_status: String::new(),
                        last_update_at: 0,
                        online_update_at: 0,
                        online_available: false,
                        local_missing: !Path::new(url).exists(),
                        created_at: 0,
                        updated_at: 0,
                    });
                    local_by_url.insert(key, id);
                    id
                }
            };

            if !seen_in_profile.insert(mod_id) {
                continue;
            }
            profile_mods.push(LegacyProfileMod {
                id: next_pm_id,
                profile_id,
                mod_id,
                folder_id: None,
                sort_order,
                enabled: entry.enabled,
                used_version: String::new(),
                created_at: 0,
                updated_at: 0,
            });
            next_pm_id += 1;
            sort_order += 1;
        }
    }

    Ok(LegacyDump {
        games,
        users,
        oauths,
        profiles,
        folders: Vec::new(),
        mods,
        profile_mods,
        settings,
    })
}

// ---------------------------------------------------------------------------
// MintCat v0.4 parser (`settings.json`, `mods.json`, `profile.json`, `profile_*.json`)
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
struct V4Settings {
    #[serde(default)]
    modio_oauth: Option<String>,
    #[serde(default)]
    drg_pak_path: Option<String>,
    #[serde(default, alias = "guiTheme")]
    gui_theme: Option<String>,
    #[serde(default)]
    language: Option<String>,
    #[serde(default, alias = "cachePath")]
    cache_path: Option<String>,
    #[serde(default, alias = "configPath")]
    config_path: Option<String>,
    #[serde(default)]
    ue4ss: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct V4ProfileIndex {
    #[serde(default)]
    active_profile: String,
    #[serde(default)]
    profiles: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
struct V4ProfileFile {
    #[serde(default)]
    name: String,
    #[serde(default)]
    edit_time: i64,
    #[serde(default)]
    root: Option<V4TreeNode>,
}

#[derive(Debug, Default, Deserialize)]
struct V4TreeNode {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    name: String,
    #[serde(rename = "type", default)]
    node_type: String,
    #[serde(default)]
    children: Vec<V4TreeNode>,
}

#[derive(Debug, Default, Deserialize)]
struct V4ModsFile {
    #[serde(default)]
    mods: Vec<V4ModItem>,
}

#[derive(Debug, Default, Deserialize)]
struct V4ModItem {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    mod_id: i64,
    #[serde(default)]
    url: String,
    #[serde(default)]
    name_id: String,
    #[serde(default)]
    display_name: String,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    file_version: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    versions: Vec<String>,
    #[serde(default)]
    approval: String,
    #[serde(default)]
    is_local: Option<bool>,
    #[serde(default)]
    source_type: Option<String>,
    #[serde(default)]
    download_url: String,
    #[serde(default)]
    cache_path: String,
    #[serde(default)]
    file_size: u64,
    #[serde(default)]
    last_update_date: i64,
    #[serde(default)]
    online_update_date: i64,
    #[serde(default)]
    online_available: Option<bool>,
    #[serde(default)]
    local_no_found: Option<bool>,
}

fn parse_v04_archive(files: &[ArchiveFile]) -> Result<LegacyDump, LibraryError> {
    let settings_json: V4Settings = match find_file(files, "settings.json") {
        Some(file) => serde_json::from_slice(strip_utf8_bom(&file.bytes))?,
        None => V4Settings::default(),
    };
    let mods_json: V4ModsFile = match find_file(files, "mods.json") {
        Some(file) => serde_json::from_slice(strip_utf8_bom(&file.bytes))?,
        None => V4ModsFile::default(),
    };
    let profile_index: Option<V4ProfileIndex> = match find_file(files, "profile.json") {
        Some(file) => Some(serde_json::from_slice(strip_utf8_bom(&file.bytes))?),
        None => None,
    };

    // Parse all `profile_*.json` files up front.
    struct ParsedProfileFile {
        stem: String,
        utf8_valid: bool,
        data: V4ProfileFile,
    }
    let mut profile_files: Vec<ParsedProfileFile> = Vec::new();
    for file in files {
        let lower = file.basename.to_ascii_lowercase();
        if lower.starts_with("profile_") && lower.ends_with(".json") {
            let stem = file.basename[8..file.basename.len() - 5].to_owned();
            // Validate JSON gracefully; ignore malformed non-profile JSON if any.
            let data: V4ProfileFile = serde_json::from_slice(strip_utf8_bom(&file.bytes))?;
            profile_files.push(ParsedProfileFile {
                stem,
                utf8_valid: file.utf8_valid,
                data,
            });
        }
    }

    let mut oauths = Vec::new();
    if let Some(token) = settings_json
        .modio_oauth
        .filter(|t| !t.trim().is_empty())
    {
        oauths.push(LegacyOauth {
            id: 1,
            user_id: 1,
            token: token.trim().to_owned(),
            platform: "mod.io".to_owned(),
            created_at: 0,
            updated_at: 0,
        });
    }

    let mut settings = Vec::new();
    for (name, value) in [
        ("guiTheme", settings_json.gui_theme),
        ("language", settings_json.language),
        ("cachePath", settings_json.cache_path),
        ("configPath", settings_json.config_path),
        ("ue4ssVersion", settings_json.ue4ss),
    ] {
        if let Some(val) = value.filter(|v| !v.trim().is_empty()) {
            settings.push(LegacySetting {
                name: name.to_owned(),
                value: val,
                created_at: 0,
                updated_at: 0,
            });
        }
    }

    let install_path = settings_json
        .drg_pak_path
        .as_deref()
        .map(normalize_drg_install_path)
        .unwrap_or_default();

    let games = vec![LegacyGame {
        id: 1,
        name: "drg".to_owned(),
        display_name: "Deep Rock Galactic".to_owned(),
        icon: String::new(),
        install_path,
        active: true,
        created_at: 0,
        updated_at: 0,
    }];
    let users = vec![LegacyUser {
        id: 1,
        username: "default_user".to_owned(),
    }];

    // Convert mods with deduplication & accurate mod.io vs local classification.
    let mut mods: Vec<LegacyMod> = Vec::new();
    let mut raw_id_to_mod_id: HashMap<i64, i64> = HashMap::new();
    let mut raw_id_enabled: HashMap<i64, bool> = HashMap::new();
    let mut modio_by_platform: HashMap<i64, usize> = HashMap::new();
    let mut modio_by_slug: HashMap<String, usize> = HashMap::new();
    let mut local_by_url: HashMap<String, usize> = HashMap::new();
    let mut next_mod_id: i64 = 1;

    for raw in mods_json.mods {
        raw_id_enabled.insert(raw.id, raw.enabled);
        let url = raw.url.trim().to_owned();
        let modio_slug = parse_modio_slug(&url);

        // Determine canonical source type: a real mod.io URL ALWAYS takes precedence over stale
        // `is_local: true` / `mod_id: 999999` placeholders written before metadata refresh!
        let (source_type, platform_id, name_id, display_name) = if let Some(slug) = modio_slug {
            let pid = if raw.mod_id > 0 && raw.mod_id != 999_999 {
                raw.mod_id
            } else {
                0
            };
            let nid = if !raw.name_id.trim().is_empty() {
                raw.name_id.trim().to_owned()
            } else {
                slug.clone()
            };
            let dname = if !raw.display_name.trim().is_empty() {
                raw.display_name.trim().to_owned()
            } else {
                slug_to_display_name(&nid)
            };
            ("Modio".to_owned(), pid, nid, dname)
        } else {
            let explicit_source = raw
                .source_type
                .as_deref()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            let is_local = raw.is_local == Some(true)
                || raw.mod_id == 999_999
                || explicit_source.is_some_and(|s| s.eq_ignore_ascii_case("local"))
                || (!url.starts_with("http://") && !url.starts_with("https://"));

            if is_local {
                let path_hint = if !url.is_empty() {
                    url.as_str()
                } else {
                    raw.cache_path.as_str()
                };
                let (file_name, fallback_display) = if !path_hint.is_empty() {
                    parse_local_file_display(path_hint)
                } else {
                    (format!("local-mod-{}", raw.id), format!("Local Mod {}", raw.id))
                };
                let nid = if !raw.name_id.trim().is_empty() {
                    raw.name_id.trim().to_owned()
                } else {
                    file_name
                };
                let dname = if !raw.display_name.trim().is_empty() {
                    raw.display_name.trim().to_owned()
                } else {
                    fallback_display
                };
                ("Local".to_owned(), 0, nid, dname)
            } else {
                let st = explicit_source.unwrap_or("Modio").to_owned();
                let pid = if raw.mod_id > 0 && raw.mod_id != 999_999 {
                    raw.mod_id
                } else {
                    0
                };
                let nid = if !raw.name_id.trim().is_empty() {
                    raw.name_id.trim().to_owned()
                } else if !raw.display_name.trim().is_empty() {
                    raw.display_name.trim().to_owned()
                } else {
                    format!("mod-{}", raw.id)
                };
                let dname = if !raw.display_name.trim().is_empty() {
                    raw.display_name.trim().to_owned()
                } else {
                    nid.clone()
                };
                (st, pid, nid, dname)
            }
        };

        let existing_idx = if source_type.eq_ignore_ascii_case("modio") {
            let slug_key = name_id.to_ascii_lowercase();
            (platform_id > 0)
                .then(|| modio_by_platform.get(&platform_id).copied())
                .flatten()
                .or_else(|| {
                    (!slug_key.is_empty())
                        .then(|| modio_by_slug.get(&slug_key).copied())
                        .flatten()
                })
        } else if source_type.eq_ignore_ascii_case("local") && !url.is_empty() {
            local_by_url.get(&url).copied()
        } else {
            None
        };

        if let Some(idx) = existing_idx {
            let assigned = mods[idx].id;
            // Upgrade unresolved placeholder if the duplicate carries real metadata.
            if mods[idx].platform_id == 0 && platform_id > 0 {
                mods[idx].platform_id = platform_id;
                modio_by_platform.insert(platform_id, idx);
            }
            if mods[idx].cache_path.is_empty() && !raw.cache_path.trim().is_empty() {
                mods[idx].cache_path = raw.cache_path.trim().to_owned();
            }
            raw_id_to_mod_id.insert(raw.id, assigned);
            continue;
        }

        let assigned_id = next_mod_id;
        next_mod_id += 1;
        let last_update_at = normalize_legacy_seconds(raw.last_update_date);
        let online_update_at = normalize_legacy_seconds(raw.online_update_date);
        let is_local_flag = source_type.eq_ignore_ascii_case("local");
        let cache_path = raw.cache_path.trim().to_owned();
        let current_version = if raw.file_version.trim().is_empty() {
            "-".to_owned()
        } else {
            raw.file_version.trim().to_owned()
        };

        let idx = mods.len();
        mods.push(LegacyMod {
            id: assigned_id,
            platform_id,
            game_id: 1,
            name_id: name_id.clone(),
            display_name: display_name.clone(),
            original_name: display_name,
            url: url.clone(),
            source_type: source_type.clone(),
            tags: raw.tags,
            approval_status: raw.approval.trim().to_owned(),
            dependency_id: 0,
            current_version,
            available_versions: raw.versions,
            download_url: raw.download_url.trim().to_owned(),
            cache_path,
            file_size: raw.file_size,
            download_status: if raw.file_size > 0 {
                "completed".to_owned()
            } else {
                String::new()
            },
            last_update_at,
            online_update_at,
            online_available: raw.online_available.unwrap_or(!is_local_flag),
            local_missing: raw.local_no_found.unwrap_or(false),
            created_at: 0,
            updated_at: last_update_at,
        });
        raw_id_to_mod_id.insert(raw.id, assigned_id);
        if source_type.eq_ignore_ascii_case("modio") {
            if platform_id > 0 {
                modio_by_platform.insert(platform_id, idx);
            }
            if !name_id.is_empty() {
                modio_by_slug.insert(name_id.to_ascii_lowercase(), idx);
            }
        } else if is_local_flag && !url.is_empty() {
            local_by_url.insert(url, idx);
        }
    }

    // Build ordered profile list.
    let (ordered_names, active_profile_name): (Vec<String>, String) = match profile_index {
        Some(index) if !index.profiles.is_empty() => (index.profiles, index.active_profile),
        Some(index) => {
            let names: Vec<String> = profile_files
                .iter()
                .map(|pf| {
                    if !pf.data.name.trim().is_empty() {
                        pf.data.name.trim().to_owned()
                    } else {
                        pf.stem.clone()
                    }
                })
                .collect();
            (names, index.active_profile)
        }
        None => {
            let names: Vec<String> = profile_files
                .iter()
                .map(|pf| {
                    if !pf.data.name.trim().is_empty() {
                        pf.data.name.trim().to_owned()
                    } else {
                        pf.stem.clone()
                    }
                })
                .collect();
            let first = names.first().cloned().unwrap_or_default();
            (names, first)
        }
    };

    let mut profiles: Vec<LegacyProfile> = Vec::new();
    let mut folders: Vec<LegacyFolder> = Vec::new();
    let mut profile_mods: Vec<LegacyProfileMod> = Vec::new();
    let mut used_profile_names: HashSet<String> = HashSet::new();
    let mut matched_file_indices: HashSet<usize> = HashSet::new();
    let mut next_profile_id: i64 = 1;
    let mut next_folder_id: i64 = 1;
    let mut next_pm_id: i64 = 1;

    let has_matching_active = !active_profile_name.trim().is_empty()
        && ordered_names.iter().any(|n| n == active_profile_name.trim());

    for (idx, raw_profile_name) in ordered_names.iter().enumerate() {
        let profile_id = next_profile_id;
        next_profile_id += 1;
        let normalized_name =
            unique_profile_slug(raw_profile_name, profile_id, &mut used_profile_names);
        let is_active = if has_matching_active {
            raw_profile_name == active_profile_name.trim()
        } else {
            idx == 0
        };

        let matched_idx = find_matching_profile_file(
            raw_profile_name,
            &normalized_name,
            &profile_files
                .iter()
                .map(|pf| (pf.stem.as_str(), pf.data.name.as_str(), pf.utf8_valid))
                .collect::<Vec<_>>(),
            &matched_file_indices,
        );
        if let Some(fi) = matched_idx {
            matched_file_indices.insert(fi);
        }

        let edit_time = matched_idx
            .map(|fi| normalize_legacy_seconds(profile_files[fi].data.edit_time))
            .unwrap_or(0);

        profiles.push(LegacyProfile {
            id: profile_id,
            game_id: 1,
            user_id: 1,
            name: normalized_name,
            display_name: raw_profile_name.clone(),
            active: is_active,
            description: String::new(),
            last_used_at: edit_time,
            created_at: 0,
            updated_at: edit_time,
        });

        if let Some(fi) = matched_idx {
            if let Some(root) = &profile_files[fi].data.root {
                let mut seen_mods: HashSet<i64> = HashSet::new();
                let mut sort_order: u64 = 0;
                walk_v4_tree(
                    &root.children,
                    profile_id,
                    None,
                    &raw_id_to_mod_id,
                    &raw_id_enabled,
                    &mut seen_mods,
                    &mut sort_order,
                    &mut next_folder_id,
                    &mut next_pm_id,
                    &mut folders,
                    &mut profile_mods,
                );
            }
        }
    }

    // If archive had `mods.json` but no profiles at all, create one default profile holding all mods.
    if profiles.is_empty() && !mods.is_empty() {
        profiles.push(LegacyProfile {
            id: 1,
            game_id: 1,
            user_id: 1,
            name: "default".to_owned(),
            display_name: "default".to_owned(),
            active: true,
            description: String::new(),
            last_used_at: 0,
            created_at: 0,
            updated_at: 0,
        });
        for (idx, m) in mods.iter().enumerate() {
            profile_mods.push(LegacyProfileMod {
                id: (idx as i64) + 1,
                profile_id: 1,
                mod_id: m.id,
                folder_id: None,
                sort_order: idx as u64,
                enabled: true,
                used_version: String::new(),
                created_at: 0,
                updated_at: 0,
            });
        }
    }

    Ok(LegacyDump {
        games,
        users,
        oauths,
        profiles,
        folders,
        mods,
        profile_mods,
        settings,
    })
}

fn find_matching_profile_file(
    raw_name: &str,
    normalized_name: &str,
    candidates: &[(&str, &str, bool)],
    used: &HashSet<usize>,
) -> Option<usize> {
    // 1. Exact stem match (e.g. `profile_default - Copy.json` or `profile_全部乱加.json`)
    if let Some((i, _)) = candidates
        .iter()
        .enumerate()
        .find(|(i, (stem, _, _))| !used.contains(i) && *stem == raw_name)
    {
        return Some(i);
    }
    // 2. Case-insensitive / normalized stem match
    let norm_raw = raw_name.to_ascii_lowercase().replace(' ', "_");
    if let Some((i, _)) = candidates.iter().enumerate().find(|(i, (stem, _, _))| {
        !used.contains(i)
            && (stem.eq_ignore_ascii_case(raw_name)
                || stem.eq_ignore_ascii_case(normalized_name)
                || stem.to_ascii_lowercase().replace(' ', "_") == norm_raw)
    }) {
        return Some(i);
    }
    // 3. Internal JSON `"name"` match (handles non-UTF-8 GBK filenames inside old Windows ZIPs!)
    if let Some((i, _)) = candidates
        .iter()
        .enumerate()
        .find(|(i, (_, inner_name, _))| !used.contains(i) && *inner_name == raw_name)
    {
        return Some(i);
    }
    // 4. Last-resort fallback: if raw_name has non-ASCII characters and there is a single unmatched
    // non-UTF-8 ZIP profile file (GBK-encoded Chinese filename whose internal `name` was left as `default`).
    if !raw_name.is_ascii() {
        let non_utf8_unmatched: Vec<usize> = candidates
            .iter()
            .enumerate()
            .filter(|(i, (_, _, utf8_valid))| !used.contains(i) && !utf8_valid)
            .map(|(i, _)| i)
            .collect();
        if non_utf8_unmatched.len() == 1 {
            return Some(non_utf8_unmatched[0]);
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn walk_v4_tree(
    children: &[V4TreeNode],
    profile_id: i64,
    parent_folder_id: Option<i64>,
    raw_id_to_mod_id: &HashMap<i64, i64>,
    raw_id_enabled: &HashMap<i64, bool>,
    seen_mods: &mut HashSet<i64>,
    sort_order: &mut u64,
    next_folder_id: &mut i64,
    next_pm_id: &mut i64,
    folders: &mut Vec<LegacyFolder>,
    profile_mods: &mut Vec<LegacyProfileMod>,
) {
    for node in children {
        match node.node_type.as_str() {
            "folder" => {
                let folder_id = *next_folder_id;
                *next_folder_id += 1;
                let order = *sort_order;
                *sort_order += 1;
                folders.push(LegacyFolder {
                    id: folder_id,
                    profile_id,
                    parent_id: parent_folder_id,
                    name: if node.name.trim().is_empty() {
                        "Folder".to_owned()
                    } else {
                        node.name.trim().to_owned()
                    },
                    folder_type: "custom".to_owned(),
                    sort_order: order,
                    expanded: true,
                    created_at: 0,
                    updated_at: 0,
                });
                walk_v4_tree(
                    &node.children,
                    profile_id,
                    Some(folder_id),
                    raw_id_to_mod_id,
                    raw_id_enabled,
                    seen_mods,
                    sort_order,
                    next_folder_id,
                    next_pm_id,
                    folders,
                    profile_mods,
                );
            }
            "item" => {
                let Some(&mod_id) = raw_id_to_mod_id.get(&node.id) else {
                    continue;
                };
                if !seen_mods.insert(mod_id) {
                    continue;
                }
                let pm_id = *next_pm_id;
                *next_pm_id += 1;
                let order = *sort_order;
                *sort_order += 1;
                let enabled = raw_id_enabled.get(&node.id).copied().unwrap_or(true);
                profile_mods.push(LegacyProfileMod {
                    id: pm_id,
                    profile_id,
                    mod_id,
                    folder_id: parent_folder_id,
                    sort_order: order,
                    enabled,
                    used_version: String::new(),
                    created_at: 0,
                    updated_at: 0,
                });
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

pub(crate) fn parse_modio_slug(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("https://mod.io/g/")
        .or_else(|| trimmed.strip_prefix("http://mod.io/g/"))
        .or_else(|| trimmed.strip_prefix("https://www.mod.io/g/"))
        .or_else(|| trimmed.strip_prefix("http://www.mod.io/g/"))?;
    let (_, after_game) = rest.split_once("/m/")?;
    let slug = after_game
        .split(['#', '?', '/'])
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(slug.to_owned())
}

pub(crate) fn slug_to_display_name(slug: &str) -> String {
    let words: Vec<String> = slug
        .split('-')
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => {
                    let mut out = first.to_uppercase().to_string();
                    out.push_str(&chars.as_str().to_ascii_lowercase());
                    out
                }
                None => String::new(),
            }
        })
        .collect();
    if words.is_empty() {
        slug.to_owned()
    } else {
        words.join(" ")
    }
}

pub(crate) fn parse_local_file_display(raw_path: &str) -> (String, String) {
    let file_name = raw_path
        .rsplit(['\\', '/'])
        .find(|s| !s.is_empty())
        .unwrap_or(raw_path)
        .to_owned();
    let lower = file_name.to_ascii_lowercase();
    let display = if lower.ends_with("_p.pak") && file_name.len() > 6 {
        file_name[..file_name.len() - 6].to_owned()
    } else if (lower.ends_with(".pak") || lower.ends_with(".zip")) && file_name.len() > 4 {
        file_name[..file_name.len() - 4].to_owned()
    } else {
        file_name.clone()
    };
    (file_name, display)
}

fn normalize_drg_install_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase().replace('\\', "/");
    let suffix = "/fsd/content/paks/fsd-windowsnoeditor.pak";
    if lower.ends_with(suffix) && trimmed.len() > suffix.len() {
        return trimmed[..trimmed.len() - suffix.len()].to_owned();
    }
    let suffix2 = "/fsd/content/paks";
    if lower.ends_with(suffix2) && trimmed.len() > suffix2.len() {
        return trimmed[..trimmed.len() - suffix2.len()].to_owned();
    }
    // Preserve original string if it does not end in a known pak subpath, avoiding empty paths.
    let _ = Component::Normal(std::ffi::OsStr::new(""));
    trimmed.to_owned()
}

fn unique_profile_slug(raw_name: &str, fallback_id: i64, used: &mut HashSet<String>) -> String {
    let base = raw_name
        .trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("_");
    let base = if base.is_empty() {
        format!("profile_{fallback_id}")
    } else {
        base
    };
    if used.insert(base.clone()) {
        return base;
    }
    let mut n = 2usize;
    loop {
        let candidate = format!("{base}_{n}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        n += 1;
    }
}

fn normalize_legacy_seconds(raw: i64) -> i64 {
    if raw <= 0 {
        0
    } else if raw > 10_000_000_000 {
        raw / 1000
    } else {
        raw
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, io::Write};

    use mintcat_runtime_kernel::{RuntimeEnvironment, RuntimePaths};
    use tempfile::TempDir;

    use crate::{
        model::{CredentialVault, LegacyCredential},
        LibraryError, LibraryStore,
    };

    fn open_test_store(root: &std::path::Path) -> LibraryStore {
        let layout = RuntimePaths::new(root.join("runtime"))
            .unwrap()
            .initialize(RuntimeEnvironment::Test)
            .unwrap();
        LibraryStore::open(&layout).unwrap()
    }

    #[derive(Default)]
    struct NoopVault;
    impl CredentialVault for NoopVault {
        fn store(&self, _credential: LegacyCredential<'_>) -> Result<String, String> {
            Ok("cred:test".to_owned())
        }
        fn delete(&self, _reference: &str) -> Result<(), String> {
            Ok(())
        }
    }

    fn write_zip(path: &std::path::Path, entries: &[(&str, &str)]) {
        let file = std::fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, body) in entries {
            zip.start_file(*name, opts).unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn imports_v02_zip_with_modio_slugs_local_paths_and_oauth_gate() {
        let sandbox = TempDir::new().unwrap();
        let zip_path = sandbox.path().join("config.zip");
        write_zip(
            &zip_path,
            &[
                (
                    "config.json",
                    r#"{"version":"0.0.0","provider_parameters":{"modio":{"oauth":"secret-token"}},"drg_pak_path":"D:\\Steam\\Deep Rock Galactic\\FSD\\Content\\Paks\\FSD-WindowsNoEditor.pak","gui_theme":"Dark"}"#,
                ),
                (
                    "mod_data.json",
                    r#"{"version":"0.1.0","active_profile":"normal","profiles":{"normal":{"mods":[{"spec":{"url":"https://mod.io/g/drg/m/brighter-objects#12345"},"required":false,"enabled":true},{"spec":{"url":"https://mod.io/g/drg/m/brighter-objects#12345"},"required":false,"enabled":true},{"spec":{"url":"C:\\Mods\\Custom_P.pak"},"required":false,"enabled":false}]},"alt":{"mods":[{"spec":{"url":"https://mod.io/g/drg/m/brighter-objects#99999"},"required":false,"enabled":true}]}}}"#,
                ),
            ],
        );

        let frozen = sandbox.path().join("frozen.input");
        LibraryStore::snapshot_legacy_source(&zip_path, &frozen).unwrap();
        let digest = LibraryStore::legacy_source_digest(&frozen).unwrap();

        let store = open_test_store(sandbox.path());
        let report = store.import_legacy_checked(&frozen, &digest, None).unwrap();
        assert_eq!(report.counts.profiles, 2);
        assert_eq!(report.counts.mods, 2);
        assert_eq!(report.counts.profile_mods, 3);
        assert_eq!(report.imported_credentials, 0);
        assert!(report.warnings.iter().any(|w| w.contains("legacy OAuth credentials were not imported")));

        let snap = store.snapshot().unwrap();
        let modio = snap.mods.iter().find(|m| m.source_id == "modio").unwrap();
        assert_eq!(modio.remote_mod_id, "brighter-objects");
        assert_eq!(modio.display_name, "Brighter Objects");
        let local = snap.mods.iter().find(|m| m.source_id == "local").unwrap();
        assert_eq!(local.display_name, "Custom");
        assert!(snap.installations[0].root_path.as_deref() == Some(r"D:\Steam\Deep Rock Galactic"));

        // Non-empty library refuses a second distinct source, while same digest is idempotent.
        let replay = store.import_legacy_checked(&frozen, &digest, None).unwrap();
        assert!(replay.already_imported);

        let other_dir = sandbox.path().join("other");
        std::fs::create_dir_all(&other_dir).unwrap();
        std::fs::write(other_dir.join("mod_data.json"), r#"{"version":"0.1.0","active_profile":"p","profiles":{"p":{"mods":[]}}}"#).unwrap();
        assert!(matches!(store.import_legacy(&other_dir, &NoopVault), Err(LibraryError::LibraryNotEmpty)));
    }

    #[test]
    fn imports_v04_nested_zip_recovering_unresolved_modio_deduping_and_skipping_dangling_refs() {
        let sandbox = TempDir::new().unwrap();
        let zip_path = sandbox.path().join("wrapped.zip");
        write_zip(
            &zip_path,
            &[
                ("com.mint.cat/settings.json", r#"{"version":"0.2.0","modio_oauth":"tok","gui_theme":"Pink","language":"zh"}"#),
                ("com.mint.cat/profile.json", r#"{"version":"0.2.0","active_profile":"中文配置","profiles":["空配置","中文配置"]}"#),
                (
                    "com.mint.cat/profile_中文配置.json",
                    r#"{"version":"0.2.0","name":"default","edit_time":1744807159,"root":{"id":0,"type":"folder","name":"root","children":[{"id":90000,"type":"folder","name":"mod.io","children":[{"id":101,"type":"item","name":"","children":[]},{"id":101,"type":"item","name":"","children":[]},{"id":202,"type":"item","name":"","children":[]},{"id":99999,"type":"item","name":"","children":[]}]}]}}"#,
                ),
                (
                    "com.mint.cat/mods.json",
                    r#"{"version":"0.2.0","mods":[{"id":101,"mod_id":999999,"is_local":true,"name_id":"","display_name":"","url":"https://mod.io/g/drg/m/flare-boost#4189","enabled":true,"last_update_date":1744807232928},{"id":202,"mod_id":1942754,"url":"https://mod.io/g/drg/m/pickup-sfx#1942754","name_id":"pickup-sfx","display_name":"Pickup SFX","enabled":false,"approval":"Verified","tags":["Audio"],"file_version":"2.0.0"}]}"#,
                ),
            ],
        );

        let frozen = sandbox.path().join("frozen-v04.input");
        LibraryStore::snapshot_legacy_source(&zip_path, &frozen).unwrap();
        let digest = LibraryStore::legacy_source_digest(&frozen).unwrap();

        let store = open_test_store(sandbox.path());
        let report = store.import_legacy_checked(&frozen, &digest, Some(&NoopVault)).unwrap();
        assert_eq!(report.counts.profiles, 2);
        assert_eq!(report.counts.mods, 2);
        assert_eq!(report.counts.profile_mods, 2);
        assert_eq!(report.counts.groups, 1);
        assert_eq!(report.imported_credentials, 1);

        let snap = store.snapshot().unwrap();
        let by_remote: BTreeMap<_, _> = snap.mods.iter().map(|m| (m.remote_mod_id.as_str(), m)).collect();
        assert_eq!(by_remote["flare-boost"].source_id, "modio");
        assert_eq!(by_remote["flare-boost"].display_name, "Flare Boost");
        assert_eq!(by_remote["1942754"].display_name, "Pickup SFX");
        let active_prof = snap.profiles.iter().find(|p| p.active).unwrap();
        assert_eq!(active_prof.display_name, "中文配置");
    }
}
