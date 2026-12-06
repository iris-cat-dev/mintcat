mod data;

use std::{
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use mintcat_sdk::{ModuleInventory, SystemStatusResult};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Manager;
use zip::{write::SimpleFileOptions, ZipWriter};

use self::data::{ProfileMods, DATABASE_ENTRIES};

const DAEMON_TAIL_BYTES: u64 = 64 * 1024;
const WORKER_TAIL_BYTES: u64 = 16 * 1024;
const MAX_WORKER_LOGS: usize = 6;
const MAX_LINE_BYTES: usize = 4096;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DiagnosticIncident {
    command: Option<String>,
    job_id: Option<String>,
    profile_id: Option<String>,
    state: Option<String>,
    created_at_ms: Option<u64>,
    diagnostics: Vec<String>,
    reason: Option<String>,
}

impl DiagnosticIncident {
    fn redact(&mut self, redactor: &Redactor) {
        for field in [
            &mut self.command,
            &mut self.job_id,
            &mut self.profile_id,
            &mut self.state,
        ] {
            if field.as_deref().is_some_and(|value| {
                value.len() > 200
                    || !value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_./:-".contains(&b))
            }) {
                *field = None;
            }
        }
        self.diagnostics.truncate(12);
        for line in self.diagnostics.iter_mut().chain(self.reason.iter_mut()) {
            *line = redactor.text(line);
            line.truncate(utf8_prefix(line, MAX_LINE_BYTES).len());
            if line.ends_with('\n') {
                line.pop();
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn export_diagnostics(
    window: tauri::WebviewWindow,
    title: String,
    incident: Option<DiagnosticIncident>,
    include_databases: bool,
) -> Result<Option<String>, String> {
    if window.label() != "main" {
        return Err("Only the main window can export diagnostics".into());
    }
    let data_dir = super::resolve_desktop_data_dir(window.app_handle())?;
    let app_version = window.package_info().version.to_string();
    let created_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis() as u64;
    let Some(path) = super::pick_save_path(
        window,
        Some(title),
        Some(format!("mintcat-diagnostics-{created_at_ms}.zip")),
        Some(vec!["zip".to_owned()]),
    )
    .await?
    else {
        return Ok(None);
    };
    let destination = zip_destination(PathBuf::from(path))?;
    let profile_id = incident
        .as_ref()
        .and_then(|incident| incident.profile_id.as_deref());
    let (status, modules, profile_mods) = tokio::join!(
        daemon_result::<SystemStatusResult>(&data_dir, "system.status"),
        daemon_result::<ModuleInventory>(&data_dir, "modules.list"),
        async {
            match profile_id {
                Some(profile_id) => data::profile_mods(&data_dir, profile_id).await,
                None => None,
            }
        },
    );
    let daemon = status.map(|status| {
        json!({
            "version": status.daemon_version,
            "hostApi": status.host_api,
            "generationId": status.generation_id,
            "ready": status.ready,
        })
    });
    let modules = modules.map(|inventory| {
        json!({
            "generationId": inventory.generation_id,
            "modules": inventory.modules.into_iter().map(|module| json!({
                "moduleId": module.module_id,
                "digest": module.digest,
                "enabled": module.enabled,
                "gameId": module.game.map(|game| game.game_id),
            })).collect::<Vec<_>>(),
        })
    });
    tauri::async_runtime::spawn_blocking(move || {
        let report = json!({
            "schemaVersion": 1,
            "createdAtMs": created_at_ms,
            "desktopVersion": app_version,
            "platform": std::env::consts::OS,
            "architecture": std::env::consts::ARCH,
            "environment": super::desktop_runtime_environment(),
            "daemon": daemon,
            "moduleInventory": modules,
        });
        write_archive(
            &destination,
            &data_dir,
            report,
            incident,
            profile_mods,
            include_databases,
        )
        .map_err(|error| format!("Could not save diagnostic ZIP: {error}"))?;
        Ok(Some(destination.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|error| error.to_string())?
}

async fn daemon_result<T: serde::de::DeserializeOwned>(data_dir: &Path, method: &str) -> Option<T> {
    let response = tokio::time::timeout(
        Duration::from_secs(2),
        super::request_running_daemon(data_dir, method),
    )
    .await
    .ok()?
    .ok()?;
    serde_json::from_value(response.result?).ok()
}

fn zip_destination(mut path: PathBuf) -> Result<PathBuf, String> {
    if !path.is_absolute() || path.file_name().is_none() {
        return Err("Diagnostic ZIP requires an absolute file path".into());
    }
    match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("zip") => {}
        None if path.extension().is_none() => {
            path.set_extension("zip");
        }
        _ => return Err("Diagnostic file must use the .zip extension".into()),
    }
    Ok(path)
}

fn write_archive(
    destination: &Path,
    data_dir: &Path,
    mut report: Value,
    mut incident: Option<DiagnosticIncident>,
    profile_mods: Option<ProfileMods>,
    include_databases: bool,
) -> io::Result<()> {
    let redactor = Redactor::new(data_dir);
    if let Some(incident) = &mut incident {
        incident.redact(&redactor);
    }
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "Missing destination directory")
        })?;
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    let mut zip = ZipWriter::new(staged.as_file_mut());
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let runtime = data_dir.join("runtime");
    let mut logs = Vec::new();
    if real_directory(&runtime) {
        let daemon_log = runtime.join("daemon.log");
        let workers = worker_logs(&runtime.join("module-logs"));
        let sources =
            std::iter::once((daemon_log, "logs/daemon.log".to_owned(), DAEMON_TAIL_BYTES)).chain(
                workers.into_iter().map(|(path, name)| {
                    (path, format!("logs/module-logs/{name}"), WORKER_TAIL_BYTES)
                }),
            );
        for (path, entry, limit) in sources {
            // Logs are optional: the daemon can be stopped or rotating a file during export.
            if let Ok((text, truncated)) = tail(&path, limit) {
                zip.start_file(&entry, options)?;
                zip.write_all(redactor.text(&text).as_bytes())?;
                logs.push(json!({"entry": entry, "tailTruncated": truncated}));
            }
        }
    }
    report["profileMods"] = if let Some(mut mods) = profile_mods {
        mods.redact(&redactor);
        zip.start_file("profile-mods.json", options)?;
        serde_json::to_writer_pretty(&mut zip, &mods)?;
        json!({ "status": "captured", "entry": "profile-mods.json", "source": "current-profile" })
    } else if incident
        .as_ref()
        .is_some_and(|incident| incident.profile_id.is_some())
    {
        json!({ "status": "unavailable" })
    } else {
        json!({ "status": "not-requested" })
    };
    if include_databases {
        data::append_databases(&mut zip, data_dir, options)?;
        report["databaseSnapshots"] = json!(DATABASE_ENTRIES);
    } else {
        report["databaseSnapshots"] = json!([]);
    }
    report["incident"] = json!(incident);
    report["logs"] = json!(logs);
    zip.start_file("diagnostics.json", options)?;
    serde_json::to_writer_pretty(&mut zip, &report)?;
    zip.finish()?.sync_all()?;
    staged.persist(destination).map_err(|error| error.error)?;
    Ok(())
}

fn real_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink())
}

fn worker_logs(dir: &Path) -> Vec<(PathBuf, String)> {
    if !real_directory(dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut latest = Vec::with_capacity(MAX_WORKER_LOGS + 1);
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !name
            .strip_suffix(".stderr.log")
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
        {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() == 0 {
            continue;
        }
        latest.push((meta.modified().unwrap_or(UNIX_EPOCH), name, entry.path()));
        latest.sort_unstable();
        if latest.len() > MAX_WORKER_LOGS {
            latest.remove(0);
        }
    }
    latest
        .into_iter()
        .rev()
        .map(|(_, name, path)| (path, name))
        .collect()
}

fn tail(path: &Path, limit: u64) -> io::Result<(String, bool)> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Not a regular log file",
        ));
    }
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    let start = size.saturating_sub(limit);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::with_capacity(size.min(limit) as usize);
    file.take(limit).read_to_end(&mut bytes)?;
    // Do not export a partial leading line: a credential label could be outside the tail.
    let bytes = if start > 0 {
        bytes
            .iter()
            .position(|&b| b == b'\n')
            .map_or(&[][..], |index| &bytes[index + 1..])
    } else {
        &bytes[..]
    };
    Ok((String::from_utf8_lossy(bytes).into_owned(), start > 0))
}

struct Redactor {
    private_paths: Option<Regex>,
}

impl Redactor {
    fn new(data_dir: &Path) -> Self {
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
        let paths: Vec<_> = std::iter::once(data_dir.as_os_str().to_owned())
            .chain(home)
            .filter_map(|path| path.into_string().ok())
            .filter(|path| path.len() > 3)
            .flat_map(|path| {
                [
                    path.clone(),
                    path.replace('\\', "/"),
                    path.replace('\\', "\\\\"),
                ]
            })
            .map(|path| regex::escape(&path))
            .collect();
        let private_paths = (!paths.is_empty()).then(|| {
            Regex::new(&format!(
                "{}(?:{})",
                if cfg!(windows) { "(?i)" } else { "" },
                paths.join("|")
            ))
            .expect("escaped private paths form a regex")
        });
        Self { private_paths }
    }

    fn text(&self, text: &str) -> String {
        static SENSITIVE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
            r"(?i)\b(?:authorization|bearer|cookies?|set-cookie|passwords?|passwd|secrets?|credentials?|api[ _-]?keys?|(?:access|refresh|id)[ _-]?tokens?|private[ _-]?key|tokens?)\b",
        ).expect("sensitive log pattern")
        });
        static URL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"(?i)[a-z][a-z0-9+.-]*://[^\s<>'"]+"#).expect("URL pattern")
        });
        let mut safe = String::with_capacity(text.len().min(DAEMON_TAIL_BYTES as usize));
        let mut in_key = false;
        for line in text.lines() {
            if line.contains("-----BEGIN ") && line.contains("PRIVATE KEY-----") {
                in_key = true;
            }
            let trimmed = line.trim();
            let opaque = trimmed.len() >= 40
                && trimmed
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+/=_-".contains(&b));
            if in_key || opaque || SENSITIVE.is_match(line) {
                safe.push_str("[sensitive line omitted]\n");
                if line.contains("-----END ") && line.contains("PRIVATE KEY-----") {
                    in_key = false;
                }
                continue;
            }
            let scrubbed = URL.replace_all(line, "[URL omitted]");
            let scrubbed = self.private_paths.as_ref().map_or_else(
                || std::borrow::Cow::Borrowed(scrubbed.as_ref()),
                |regex| regex.replace_all(&scrubbed, "[local path]"),
            );
            safe.push_str(utf8_prefix(&scrubbed, MAX_LINE_BYTES));
            safe.push('\n');
        }
        safe
    }
}

fn utf8_prefix(text: &str, limit: usize) -> &str {
    let mut end = text.len().min(limit);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_contains_only_recent_log_excerpts_and_redacted_failure_context() {
        let data = tempfile::tempdir().unwrap();
        let runtime = data.path().join("runtime");
        let worker_dir = runtime.join("module-logs");
        fs::create_dir_all(&worker_dir).unwrap();
        fs::write(
            data.path().join("kernel.sqlite3"),
            "private database contents",
        )
        .unwrap();
        fs::write(
            runtime.join("runtime.json"),
            "private runtime configuration",
        )
        .unwrap();
        let mut daemon = File::create(runtime.join("daemon.log")).unwrap();
        writeln!(
            daemon,
            "{}",
            "old log data ".repeat(DAEMON_TAIL_BYTES as usize)
        )
        .unwrap();
        writeln!(daemon, "build failed in {}", data.path().display()).unwrap();
        writeln!(daemon, "authorization: Bearer do-not-share").unwrap();
        writeln!(
            daemon,
            "remote https://user:hidden@example.test/?q=unlisted"
        )
        .unwrap();
        drop(daemon);
        for index in 0..=MAX_WORKER_LOGS {
            let path = worker_dir.join(format!(
                "{}.stderr.log",
                uuid::Uuid::from_u128(index as u128)
            ));
            let mut log = File::create(path).unwrap();
            writeln!(log, "worker error {index}").unwrap();
            log.set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000 + index as u64))
                .unwrap();
        }
        fs::write(worker_dir.join("private.stderr.log"), "out-of-scope file").unwrap();
        let destination = data.path().join("diagnostics.zip");
        let incident = serde_json::from_value(json!({
            "command": "install.plan",
            "jobId": "sample-job",
            "diagnostics": ["duplicate Unreal PAK output path: FSD/Content/MI_SpawnMods.uasset",
                            "refresh_token=never-include"],
            "reason": format!("{}: actual failure in FSD/Content/MI_SpawnMods.uasset\npassword=never-include", "build context ".repeat(80)),
        }))
        .unwrap();
        write_archive(
            &destination,
            data.path(),
            json!({"desktopVersion":"test"}),
            Some(incident),
            None,
            false,
        )
        .unwrap();

        let mut zip = zip::ZipArchive::new(File::open(destination).unwrap()).unwrap();
        let entries: Vec<_> = zip.file_names().map(str::to_owned).collect();
        assert!(entries.contains(&"diagnostics.json".to_owned()));
        assert!(entries.contains(&"logs/daemon.log".to_owned()));
        let worker_entries: Vec<_> = entries
            .iter()
            .filter(|name| name.starts_with("logs/module-logs/"))
            .collect();
        assert_eq!(worker_entries.len(), MAX_WORKER_LOGS);
        for name in &worker_entries {
            assert!(
                !name.contains("private.stderr") && !name.contains(&uuid::Uuid::nil().to_string())
            );
        }
        assert!(entries
            .iter()
            .all(|name| name == "diagnostics.json" || name.starts_with("logs/")));
        let report: Value =
            serde_json::from_reader(zip.by_name("diagnostics.json").unwrap()).unwrap();
        assert_eq!(report["incident"]["jobId"], "sample-job");
        assert!(report["incident"]["diagnostics"][0]
            .as_str()
            .unwrap()
            .contains("MI_SpawnMods.uasset"));
        assert!(report["incident"]["reason"]
            .as_str()
            .unwrap()
            .contains("actual failure"));
        assert!(!report.to_string().contains("never-include"));
        assert_eq!(report["logs"][0]["tailTruncated"], true);
        let mut output = String::new();
        zip.by_name("logs/daemon.log")
            .unwrap()
            .read_to_string(&mut output)
            .unwrap();
        assert!(output.contains("build failed in [local path]"));
        for removed in ["old log data", "do-not-share", "example.test"] {
            assert!(!output.contains(removed), "{removed} was exported");
        }
    }
}

#[cfg(test)]
#[test]
fn database_export_includes_committed_wal_pages_and_excludes_live_sidecars() {
    use rusqlite::{Connection, OpenFlags};

    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("state/mintcat.library")).unwrap();
    let writers: Vec<_> = DATABASE_ENTRIES
        .iter()
        .map(|entry| {
            let path = dir.path().join(entry);
            let db = Connection::open(&path).unwrap();
            db.execute_batch(
                "PRAGMA journal_mode=WAL;
                 PRAGMA wal_autocheckpoint=0;
                 CREATE TABLE evidence(value TEXT);",
            )
            .unwrap();
            let base_before_insert = fs::read(&path).unwrap();
            db.execute("INSERT INTO evidence VALUES (?1)", [entry])
                .unwrap();
            assert_eq!(fs::read(&path).unwrap(), base_before_insert);
            db.execute_batch("BEGIN IMMEDIATE; INSERT INTO evidence VALUES ('uncommitted');")
                .unwrap();
            db
        })
        .collect();

    let archive = dir.path().join("full.zip");
    write_archive(&archive, dir.path(), json!({}), None, None, true).unwrap();
    let mut zip = zip::ZipArchive::new(File::open(archive).unwrap()).unwrap();
    assert!(!zip
        .file_names()
        .any(|entry| entry.ends_with("-wal") || entry.ends_with("-shm")));
    for entry in DATABASE_ENTRIES {
        let extracted = dir.path().join("extracted.sqlite");
        io::copy(
            &mut zip.by_name(entry).unwrap(),
            &mut File::create(&extracted).unwrap(),
        )
        .unwrap();
        let snapshot =
            Connection::open_with_flags(&extracted, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let evidence: String = snapshot
            .query_row("SELECT group_concat(value, ',') FROM evidence", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(evidence, entry);
        drop(snapshot);
        fs::remove_file(extracted).unwrap();
    }
    drop(writers);
}
