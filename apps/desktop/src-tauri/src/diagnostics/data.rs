use std::{
    fs::{self, File},
    io::{self, Seek, Write},
    path::Path,
    time::Duration,
};

use mintcat_runtime_ipc::IpcClient;
use mintcat_runtime_kernel::RuntimePaths;
use mintcat_sdk::{ModRef, ModSummary, ModsListResult, VersionSelection};
use rusqlite::{
    backup::{Backup, StepResult},
    Connection, OpenFlags,
};
use serde::Serialize;
use serde_json::json;
use zip::{write::SimpleFileOptions, ZipWriter};

use super::{real_directory, utf8_prefix, Redactor};

const PROFILE_PAGE_SIZE: u64 = 100;
const MAX_PROFILE_PAGES: usize = 100;
pub(super) const DATABASE_ENTRIES: [&str; 2] =
    ["kernel.sqlite3", "state/mintcat.library/library.sqlite"];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProfileMods {
    profile_id: String,
    content_revision: u64,
    total: u64,
    truncated: bool,
    mods: Vec<ReproductionMod>,
}

impl ProfileMods {
    pub(super) fn redact(&mut self, redactor: &Redactor) {
        for item in &mut self.mods {
            redact_label(&mut item.display_name, redactor);
            for label in item
                .applied_display_version
                .iter_mut()
                .chain(item.current_display_version.iter_mut())
            {
                redact_label(label, redactor);
            }
        }
    }
}

fn redact_label(label: &mut String, redactor: &Redactor) {
    let safe = redactor.text(label);
    *label = utf8_prefix(safe.trim_end(), 512).to_owned();
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReproductionMod {
    profile_mod_id: String,
    mod_id: String,
    display_name: String,
    enabled: bool,
    sort_order: u64,
    source: ModRef,
    version_selection: VersionSelection,
    current_version_id: Option<String>,
    current_display_version: Option<String>,
    applied_version_id: Option<String>,
    applied_display_version: Option<String>,
    applied_artifact_digest: Option<String>,
}

impl From<ModSummary> for ReproductionMod {
    fn from(item: ModSummary) -> Self {
        Self {
            profile_mod_id: item.profile_mod_id,
            mod_id: item.mod_id,
            display_name: item.display_name,
            enabled: item.enabled,
            sort_order: item.sort_order,
            source: item.r#mod,
            version_selection: item.version_selection,
            current_version_id: item.current_version_id,
            current_display_version: item.current_display_version,
            applied_version_id: item.applied_version_id,
            applied_display_version: item.applied_display_version,
            applied_artifact_digest: item.applied_artifact_digest,
        }
    }
}

pub(super) async fn profile_mods(data_dir: &Path, profile_id: &str) -> Option<ProfileMods> {
    tokio::time::timeout(
        Duration::from_secs(5),
        read_profile_mods(data_dir, profile_id),
    )
    .await
    .ok()
    .flatten()
}

async fn read_profile_mods(data_dir: &Path, profile_id: &str) -> Option<ProfileMods> {
    let paths = RuntimePaths::new(data_dir).ok()?;
    let mut client = IpcClient::connect(&paths).await.ok()?;
    let mut cursor: Option<String> = None;
    let mut revision_and_count = None;
    let mut mods = Vec::new();
    for _ in 0..MAX_PROFILE_PAGES {
        let mut params = json!({ "profileId": profile_id, "pageSize": PROFILE_PAGE_SIZE });
        if let Some(cursor) = &cursor {
            params["cursor"] = json!(cursor);
        }
        let response = crate::request(&mut client, "mods.list", params, None)
            .await
            .ok()?;
        let page: ModsListResult = serde_json::from_value(response.result?).ok()?;
        let identity = (page.content_revision, page.total);
        if page.profile_id != profile_id || *revision_and_count.get_or_insert(identity) != identity
        {
            return None;
        }
        mods.extend(page.items.into_iter().map(ReproductionMod::from));
        if cursor.is_some() && page.next_cursor == cursor {
            return None;
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    let (content_revision, total) = revision_and_count?;
    let truncated = cursor.is_some();
    if mods.len() as u64 > total || (!truncated && mods.len() as u64 != total) {
        return None;
    }
    Some(ProfileMods {
        profile_id: profile_id.to_owned(),
        content_revision,
        total,
        truncated,
        mods,
    })
}

pub(super) fn append_databases<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    data_dir: &Path,
    options: SimpleFileOptions,
) -> io::Result<()> {
    for entry in DATABASE_ENTRIES {
        let source = data_dir.join(entry);
        archive_database(zip, data_dir, &source, entry, options)
            .map_err(|error| io::Error::other(format!("Could not include {entry}: {error}")))?;
    }
    Ok(())
}

fn archive_database<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    data_dir: &Path,
    source: &Path,
    entry: &str,
    options: SimpleFileOptions,
) -> io::Result<()> {
    for directory in source
        .ancestors()
        .skip(1)
        .take_while(|path| *path != data_dir)
    {
        if !real_directory(directory) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Database parent must be a real directory",
            ));
        }
    }
    let metadata = fs::symlink_metadata(source)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Database must be a regular file",
        ));
    }
    let snapshot = tempfile::NamedTempFile::new()?;
    {
        let input = Connection::open_with_flags(
            source,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(io::Error::other)?;
        input
            .busy_timeout(Duration::from_secs(2))
            .map_err(io::Error::other)?;
        let mut output = Connection::open(snapshot.path()).map_err(io::Error::other)?;
        let backup = Backup::new(&input, &mut output).map_err(io::Error::other)?;
        // A single SQLite read snapshot includes committed WAL pages, without copying live sidecars.
        if !matches!(backup.step(-1).map_err(io::Error::other)?, StepResult::Done) {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Database is busy; retry after the current write",
            ));
        }
    }
    zip.start_file(entry, options.large_file(true))?;
    io::copy(&mut File::open(snapshot.path())?, zip)?;
    Ok(())
}
