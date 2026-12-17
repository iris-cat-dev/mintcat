mod diagnostics;
mod store_game;
mod supporter_link;
mod window_placement;
mod window_surface;

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

use mintcat_runtime_artifacts::ArtifactStore;
use mintcat_runtime_ipc::{connect_or_start_desktop, IpcClient};
use mintcat_runtime_kernel::{
    migrate_data_directory, migrate_internal_layout, RuntimeEnvironment, RuntimePaths,
};
use mintcat_sdk::{JsonRpcId, JsonRpcRequest, JsonRpcResponse};
use serde_json::{json, Value};
use tauri::Manager;
use uuid::Uuid;
use window_placement::MainWindowPlacement;

// Allow the same bounded cold-start budget exercised by the standalone CLI.
const APPLICATION_REQUEST_DEADLINE_MS: u64 = 120_000;
// These synchronous commands can verify or copy many GiB. A request is sent
// once: a transport timeout cannot establish whether a mutation completed.
const STORAGE_REQUEST_DEADLINE_MS: u64 = 3_600_000;

pub async fn request_running_daemon(
    data_dir: impl Into<PathBuf>,
    method: &str,
) -> Result<JsonRpcResponse, String> {
    let paths = RuntimePaths::new(data_dir).map_err(|error| error.to_string())?;
    let mut client = IpcClient::connect(&paths)
        .await
        .map_err(|error| error.to_string())?;
    request(&mut client, method, json!({}), None).await
}


pub async fn request_daemon_on_demand(
    data_dir: impl Into<PathBuf>,
    daemon_bin: &Path,
    method: &str,
) -> Result<JsonRpcResponse, String> {
    let paths = RuntimePaths::new(data_dir).map_err(|error| error.to_string())?;
    let mut client = connect_or_start_desktop(&paths, daemon_bin, desktop_runtime_environment())
        .await
        .map_err(|error| error.to_string())?;
    request(&mut client, method, json!({}), None).await
}

pub fn sibling_daemon_executable() -> Result<PathBuf, String> {
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let name = if cfg!(windows) {
        "mintcatd.exe"
    } else {
        "mintcatd"
    };
    executable
        .parent()
        .map(|parent| parent.join(name))
        .ok_or_else(|| "desktop executable has no parent directory".to_owned())
}

async fn request(
    client: &mut IpcClient,
    method: &str,
    params: Value,
    idempotency_key: Option<String>,
) -> Result<JsonRpcResponse, String> {
    client
        .request(&JsonRpcRequest {
            jsonrpc: "2.0".to_owned(),
            id: JsonRpcId::String(Uuid::new_v4().to_string()),
            method: method.to_owned(),
            contract_version: 1,
            session_generation: client.generation_id.clone(),
            deadline_ms: match method {
                "system.storagePreview" | "system.storageCleanup" | "system.migrateCache" => STORAGE_REQUEST_DEADLINE_MS,
                _ => APPLICATION_REQUEST_DEADLINE_MS,
            },
            idempotency_key,
            params,
        })
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn daemon_status(data_dir: String) -> Result<JsonRpcResponse, String> {
    request_running_daemon(data_dir, "system.status").await
}

#[tauri::command]
async fn daemon_doctor(data_dir: String) -> Result<JsonRpcResponse, String> {
    let daemon_bin = sibling_daemon_executable()?;
    request_daemon_on_demand(data_dir, &daemon_bin, "system.doctor").await
}

#[tauri::command]
async fn daemon_call(
    data_dir: String,
    method: String,
    params: Value,
    idempotency_key: Option<String>,
) -> Result<JsonRpcResponse, String> {
    let daemon_bin = sibling_daemon_executable()?;
    let paths = RuntimePaths::new(data_dir).map_err(|error| error.to_string())?;
    let mut client = connect_or_start_desktop(&paths, &daemon_bin, desktop_runtime_environment())
        .await
        .map_err(|error| error.to_string())?;
    request(&mut client, &method, params, idempotency_key).await
}

fn desktop_runtime_environment() -> RuntimeEnvironment {
    if cfg!(debug_assertions) {
        RuntimeEnvironment::Development
    } else {
        RuntimeEnvironment::Production
    }
}

struct PackagedRuntime {
    portable_data_dir: Option<PathBuf>,
}

fn configure_packaged_runtime(app: &tauri::AppHandle) -> Result<PackagedRuntime, String> {
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let sibling = executable
        .parent()
        .ok_or("desktop executable has no parent")?;
    let resources = app
        .path()
        .resource_dir()
        .map_err(|error| error.to_string())?;
    let base = if sibling.join("runtime.json").is_file() {
        sibling.to_path_buf()
    } else {
        resources
    };
    let configuration = base.join("runtime.json");
    if std::env::var_os("MINTCAT_RUNTIME_CONFIG").is_none() && configuration.is_file() {
        std::env::set_var("MINTCAT_RUNTIME_CONFIG", &configuration);
    }
    let manifest = base.join("release-manifest.json");
    if !manifest.is_file() {
        if cfg!(debug_assertions) {
            return Ok(PackagedRuntime {
                portable_data_dir: None,
            });
        }
        return Err("Packaged immutable release manifest is missing".into());
    }
    let manifest: Value =
        mintcat_runtime_release::read_json(&manifest).map_err(|error| error.to_string())?;
    if manifest["schemaVersion"] != 2 || manifest["target"].as_str() != Some(env!("MINTCAT_TARGET"))
    {
        return Err(
            "Packaged runtime manifest differs from this desktop's exact compiled target".into(),
        );
    }
    let variant = manifest["variant"]
        .as_str()
        .ok_or("Packaged release variant is missing")?;
    if !["standard", "portable", "fixed-webview2"].contains(&variant) {
        return Err("Invalid packaged desktop release variant".into());
    }
    if variant == "fixed-webview2" {
        if !cfg!(windows) {
            return Err("Fixed WebView2 is a Windows-only release".into());
        }
        let runtime = base.join("webview2");
        if !runtime.join("msedgewebview2.exe").is_file() {
            return Err("Authenticated fixed WebView2 runtime is missing; system runtime fallback is forbidden".into());
        }
        // This executes before any configured window is created.
        std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", runtime);
    }
    let portable_data_dir = if variant == "portable" {
        if !cfg!(windows) || manifest["dataDirectory"]["mode"] != "portable" {
            return Err("Invalid portable data directory declaration".into());
        }
        let path = PathBuf::from(
            manifest["dataDirectory"]["path"]
                .as_str()
                .ok_or("Portable release lacks its declared data directory")?,
        );
        if path.as_os_str().is_empty()
            || path
                .components()
                .any(|part| !matches!(part, std::path::Component::Normal(_)))
        {
            return Err(
                "Portable data directory must be a relative child without traversal".into(),
            );
        }
        Some(sibling.join(path))
    } else {
        None
    };
    Ok(PackagedRuntime { portable_data_dir })
}

fn explicit_data_directory() -> Result<Option<PathBuf>, String> {
    let mut arguments = std::env::args_os().skip(1);
    let mut explicit = None;
    while let Some(argument) = arguments.next() {
        if argument == "--data-dir" {
            explicit = Some(PathBuf::from(
                arguments.next().ok_or("--data-dir requires a directory")?,
            ));
        } else if let Some(path) = argument
            .to_str()
            .and_then(|argument| argument.strip_prefix("--data-dir="))
        {
            explicit = Some(PathBuf::from(path));
        }
    }
    let directory = explicit
        .or_else(|| std::env::var_os(mintcat_runtime_kernel::DATA_DIR_ENV).map(PathBuf::from));
    if directory
        .as_ref()
        .is_some_and(|path| path.as_os_str().is_empty())
    {
        return Err("Explicit data directory must not be empty".into());
    }
    Ok(directory)
}

static LAYOUT_MIGRATION_GUARD: Mutex<()> = Mutex::new(());

fn resolve_default_desktop_data_dir(base: &Path, debug: bool) -> Result<PathBuf, String> {
    let (legacy, target) = if debug {
        (base.join("isolated-vnext-development"), base.join("dev"))
    } else {
        (base.join("vnext"), base.to_path_buf())
    };
    let _guard = LAYOUT_MIGRATION_GUARD
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    migrate_data_directory(&legacy, &target).map_err(|error| error.to_string())?;
    Ok(target)
}

fn resolve_desktop_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(explicit) = explicit_data_directory()? {
        let _guard = LAYOUT_MIGRATION_GUARD
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        migrate_internal_layout(&explicit).map_err(|error| error.to_string())?;
        Ok(explicit)
    } else if let Some(directory) = app.state::<PackagedRuntime>().portable_data_dir.as_ref() {
        let _guard = LAYOUT_MIGRATION_GUARD
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        migrate_internal_layout(directory).map_err(|error| error.to_string())?;
        Ok(directory.clone())
    } else {
        let base = app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?;
        resolve_default_desktop_data_dir(&base, cfg!(debug_assertions))
    }
}

#[tauri::command]
fn desktop_environment(app: tauri::AppHandle) -> Result<Value, String> {
    let data_dir = resolve_desktop_data_dir(&app)?;
    Ok(json!({"dataDir":data_dir,"environment":desktop_runtime_environment()}))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LegacyDataDirectory {
    id: String,
    version: String,
    format: &'static str,
    directory_path: PathBuf,
    import_path: Option<PathBuf>,
    size_bytes: Option<u64>,
    modified_at_ms: Option<u64>,
}

impl LegacyDataDirectory {
    fn to_json(&self) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("id".into(), json!(self.id));
        map.insert("version".into(), json!(self.version));
        map.insert("format".into(), json!(self.format));
        map.insert("directoryPath".into(), json!(self.directory_path));
        if let Some(import_path) = &self.import_path {
            map.insert("importPath".into(), json!(import_path));
        }
        if let Some(size_bytes) = self.size_bytes {
            map.insert("sizeBytes".into(), json!(size_bytes));
        }
        if let Some(ms) = self.modified_at_ms {
            map.insert("modifiedAtMs".into(), json!(ms));
        }
        Value::Object(map)
    }
}

fn metadata_modified_ms(metadata: &std::fs::Metadata) -> Option<u64> {
    metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|d| u64::try_from(d.as_millis()).ok())
}

fn regular_file_metadata(path: &Path) -> Option<std::fs::Metadata> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    metadata.is_file().then_some(metadata)
}

fn real_directory_metadata(path: &Path) -> Option<std::fs::Metadata> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    (metadata.is_dir() && !metadata.file_type().is_symlink()).then_some(metadata)
}

fn newest_marker_file(directory: &Path, markers: &[&str]) -> Option<(u64, Option<u64>)> {
    if real_directory_metadata(directory).is_none() {
        return None;
    }
    let mut found = false;
    let mut total_bytes = 0u64;
    let mut latest_ms: Option<u64> = None;
    for marker in markers {
        if let Some(meta) = regular_file_metadata(&directory.join(marker)) {
            found = true;
            total_bytes = total_bytes.saturating_add(meta.len());
            if let Some(ms) = metadata_modified_ms(&meta) {
                latest_ms = Some(latest_ms.map_or(ms, |prev| prev.max(ms)));
            }
        }
    }
    found.then_some((total_bytes, latest_ms))
}

/// Read-only metadata discovery of historical MintCat / MINT data directories.
/// Never follows symlinks and never opens or modifies legacy databases or files.
fn discover_legacy_data_directories(base_dirs: &[PathBuf]) -> Vec<LegacyDataDirectory> {
    let mut results = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    let mut push_unique = |entry: LegacyDataDirectory| {
        if seen.insert((entry.format, entry.directory_path.clone(), entry.import_path.clone())) {
            results.push(entry);
        }
    };

    for base in base_dirs {
        let v5_dir = base.join("com.mint.cat");
        let sqlite_path = v5_dir.join("mintcat.sqlite");
        if real_directory_metadata(&v5_dir).is_some() {
            if let Some(meta) = regular_file_metadata(&sqlite_path) {
                push_unique(LegacyDataDirectory {
                    id: "mintcat-0.5-sqlite".into(),
                    version: "0.5 / 0.6".into(),
                    format: "legacy-sqlite",
                    directory_path: v5_dir.clone(),
                    import_path: Some(sqlite_path),
                    size_bytes: Some(meta.len()),
                    modified_at_ms: metadata_modified_ms(&meta),
                });
            }
            if let Some((size_bytes, modified_at_ms)) = newest_marker_file(
                &v5_dir,
                &["settings.json", "mods.json", "profile.json", "profile_default.json"],
            ) {
                push_unique(LegacyDataDirectory {
                    id: "mintcat-0.4-json".into(),
                    version: "0.4".into(),
                    format: "legacy-json",
                    directory_path: v5_dir,
                    import_path: None,
                    size_bytes: Some(size_bytes),
                    modified_at_ms,
                });
            }
        }

        let v3_dir = base.join("mint").join("config");
        if let Some((size_bytes, modified_at_ms)) =
            newest_marker_file(&v3_dir, &["config.json", "mod_data.json", "profile_data.json"])
        {
            push_unique(LegacyDataDirectory {
                id: "mintcat-0.3-json".into(),
                version: "0.3".into(),
                format: "legacy-json",
                directory_path: v3_dir,
                import_path: None,
                size_bytes: Some(size_bytes),
                modified_at_ms,
            });
        }

        let v2_dir = base.join("drg-mod-integration").join("config");
        if let Some((size_bytes, modified_at_ms)) =
            newest_marker_file(&v2_dir, &["config.json", "mod_data.json", "profile_data.json"])
        {
            push_unique(LegacyDataDirectory {
                id: "mint-0.2-json".into(),
                version: "0.2".into(),
                format: "legacy-json",
                directory_path: v2_dir,
                import_path: None,
                size_bytes: Some(size_bytes),
                modified_at_ms,
            });
        }

        for (folder, id, label) in [
            ("com.mint.cat.vnext.local", "vnext-local", "vNext (local)"),
            ("com.mint.cat.vnext.dev", "vnext-dev", "vNext (dev)"),
        ] {
            let vnext_dir = base.join(folder).join("vnext");
            if let Some((size_bytes, modified_at_ms)) =
                newest_marker_file(&vnext_dir, &[".mintcat-vnext.json"])
            {
                push_unique(LegacyDataDirectory {
                    id: id.into(),
                    version: label.into(),
                    format: "vnext-dir",
                    directory_path: vnext_dir,
                    import_path: None,
                    size_bytes: Some(size_bytes),
                    modified_at_ms,
                });
            }
        }
    }
    results
}

fn legacy_base_directories(window: &tauri::WebviewWindow) -> Result<Vec<PathBuf>, String> {
    let paths = window.app_handle().path();
    let config_dir = paths.config_dir().map_err(|error| error.to_string())?;
    let mut bases = vec![config_dir];
    if let Ok(data_dir) = paths.data_dir() {
        if data_dir != bases[0] {
            bases.push(data_dir);
        }
    }
    Ok(bases)
}

#[tauri::command]
fn detect_legacy_data_directories(window: tauri::WebviewWindow) -> Result<Vec<Value>, String> {
    if window.label() != "main" {
        return Err("Only the main window can detect legacy directories".into());
    }
    let bases = legacy_base_directories(&window)?;
    Ok(discover_legacy_data_directories(&bases)
        .into_iter()
        .map(|entry| entry.to_json())
        .collect())
}

#[tauri::command]
fn rescue_log(data_dir: String) -> Result<Value, String> {
    use std::io::{Read, Seek, SeekFrom};
    let path = RuntimePaths::new(data_dir)
        .map_err(|error| error.to_string())?
        .layout()
        .runtime_dir
        .join("daemon.log");
    let metadata = std::fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err("Daemon log is not a regular file".into());
    }
    let mut file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let length = file.metadata().map_err(|error| error.to_string())?.len();
    let count = length.min(64 * 1024);
    file.seek(SeekFrom::Start(length - count))
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::with_capacity(count as usize);
    file.take(count)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    Ok(json!({"text":String::from_utf8_lossy(&bytes),"truncated":length > count}))
}

fn validate_external_https_url(raw: &str) -> Result<tauri::Url, String> {
    if raw.is_empty() || raw.len() > 2048 || raw.chars().any(char::is_control) {
        return Err("External URL must be a valid HTTPS web address".to_owned());
    }
    let parsed = tauri::Url::parse(raw)
        .map_err(|_| "External URL must be a valid HTTPS web address".to_owned())?;
    if parsed.scheme() != "https" || parsed.cannot_be_a_base() {
        return Err("Only HTTPS external URLs may be opened".to_owned());
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("External URL must include a host".to_owned());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("External URL must not contain embedded credentials".to_owned());
    }
    Ok(parsed)
}

#[cfg(target_os = "macos")]
fn launch_external_url(url: &tauri::Url) -> Result<(), String> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};

    let raw = NSString::from_str(url.as_str());
    let ns_url = NSURL::URLWithString(&raw).ok_or_else(|| "Invalid external URL".to_owned())?;
    if NSWorkspace::sharedWorkspace().openURL(&ns_url) {
        Ok(())
    } else {
        Err("Unable to open external URL in the default browser".to_owned())
    }
}

#[cfg(windows)]
fn shell_open(target: &std::ffi::OsStr) -> Result<(), isize> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let verb = HSTRING::from("open");
    let target = HSTRING::from(target);
    let instance = unsafe {
        ShellExecuteW(
            None,
            &verb,
            &target,
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    let status = instance.0 as isize;
    if status > 32 {
        Ok(())
    } else {
        Err(status)
    }
}

#[cfg(windows)]
fn launch_external_url(url: &tauri::Url) -> Result<(), String> {
    shell_open(std::ffi::OsStr::new(url.as_str())).map_err(|status| {
        format!("Unable to open external URL in the default browser (status {status})")
    })
}

#[cfg(not(any(target_os = "macos", windows)))]
fn launch_external_url(url: &tauri::Url) -> Result<(), String> {
    use std::process::{Command, Stdio};

    Command::new("xdg-open")
        .arg(url.as_str())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Unable to open external URL: {error}"))
}

#[tauri::command]
async fn open_external_url(window: tauri::WebviewWindow, url: String) -> Result<(), String> {
    let parsed = validate_external_https_url(&url)?;
    #[cfg(target_os = "macos")]
    {
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        window
            .run_on_main_thread(move || {
                let _ = sender.try_send(launch_external_url(&parsed));
            })
            .map_err(|error| error.to_string())?;
        receiver
            .recv()
            .await
            .ok_or_else(|| "External URL launcher callback was released".to_owned())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        launch_external_url(&parsed)
    }
}

fn validate_steam_app_id(app_id: &str) -> Result<tauri::Url, String> {
    let trimmed = app_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 12
        || !trimmed.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err("Steam App ID must be a positive numeric identifier".to_owned());
    }
    tauri::Url::parse(&format!("steam://rungameid/{trimmed}"))
        .map_err(|_| "Unable to construct Steam launch URI".to_owned())
}

#[tauri::command]
async fn launch_steam_game(window: tauri::WebviewWindow, app_id: String) -> Result<(), String> {
    let parsed = validate_steam_app_id(&app_id)?;
    #[cfg(target_os = "macos")]
    {
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        window
            .run_on_main_thread(move || {
                let _ = sender.try_send(launch_external_url(&parsed));
            })
            .map_err(|error| error.to_string())?;
        receiver
            .recv()
            .await
            .ok_or_else(|| "Game launcher callback was released".to_owned())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        launch_external_url(&parsed)
    }
}

#[derive(serde::Serialize)]
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
#[serde(untagged)]
enum PickedLocalPaths {
    Single(String),
    Multiple(Vec<String>),
}

#[cfg(target_os = "macos")]
fn pick_local_path_native(
    kind: &str,
    title: Option<String>,
    extensions: Option<Vec<String>>,
    multiple: bool,
) -> Result<Option<PickedLocalPaths>, String> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSModalResponseOK, NSOpenPanel};
    use objc2_foundation::{NSArray, NSString};

    let mtm = MainThreadMarker::new()
        .ok_or_else(|| "Native file picker must run on the main thread".to_owned())?;
    let panel = NSOpenPanel::openPanel(mtm);
    let choose_directory = kind == "directory";
    panel.setCanChooseFiles(!choose_directory);
    panel.setCanChooseDirectories(choose_directory);
    panel.setAllowsMultipleSelection(multiple);
    panel.setResolvesAliases(true);
    if let Some(title) = title.filter(|value| !value.trim().is_empty()) {
        panel.setTitle(Some(&NSString::from_str(&title)));
    }
    if !choose_directory {
        if let Some(exts) = extensions.filter(|items| !items.is_empty()) {
            let ns_exts: Vec<_> = exts
                .iter()
                .map(|ext| NSString::from_str(ext.trim_start_matches('.')))
                .collect();
            let array = NSArray::from_retained_slice(&ns_exts);
            #[allow(deprecated)]
            panel.setAllowedFileTypes(Some(&array));
        }
    }
    let response = panel.runModal();
    if response != NSModalResponseOK {
        return Ok(None);
    }
    if multiple {
        let urls = panel.URLs();
        let count = urls.count();
        let mut paths = Vec::with_capacity(count);
        for index in 0..count {
            let path = urls
                .objectAtIndex(index)
                .path()
                .ok_or_else(|| "Selected URL has no local path".to_owned())?;
            paths.push(path.to_string());
        }
        return Ok(Some(PickedLocalPaths::Multiple(paths)));
    }
    Ok(panel
        .URL()
        .and_then(|url| url.path())
        .map(|path| PickedLocalPaths::Single(path.to_string())))
}

#[cfg(target_os = "macos")]
fn pick_save_path_native(
    title: Option<String>,
    default_name: Option<String>,
    extensions: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSModalResponseOK, NSSavePanel};
    use objc2_foundation::{NSArray, NSString};

    let mtm = MainThreadMarker::new()
        .ok_or_else(|| "Native save picker must run on the main thread".to_owned())?;
    let panel = NSSavePanel::savePanel(mtm);
    panel.setCanCreateDirectories(true);
    if let Some(title) = title.filter(|value| !value.trim().is_empty()) {
        panel.setTitle(Some(&NSString::from_str(&title)));
    }
    if let Some(name) = default_name.filter(|value| !value.trim().is_empty()) {
        panel.setNameFieldStringValue(&NSString::from_str(&name));
    }
    if let Some(exts) = extensions.filter(|items| !items.is_empty()) {
        let ns_exts: Vec<_> = exts
            .iter()
            .map(|ext| NSString::from_str(ext.trim_start_matches('.')))
            .collect();
        let array = NSArray::from_retained_slice(&ns_exts);
        #[allow(deprecated)]
        panel.setAllowedFileTypes(Some(&array));
    }
    let response = panel.runModal();
    if response != NSModalResponseOK {
        return Ok(None);
    }
    let Some(url) = panel.URL() else {
        return Ok(None);
    };
    Ok(url.path().map(|path| path.to_string()))
}

#[cfg(windows)]
fn pick_local_path_native(
    kind: &str,
    title: Option<String>,
    extensions: Option<Vec<String>>,
    multiple: bool,
) -> Result<Option<PickedLocalPaths>, String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{
        Common::COMDLG_FILTERSPEC, FileOpenDialog, IFileOpenDialog, IShellItem, FOS_ALLOWMULTISELECT,
        FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };

    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = (|| -> Result<Option<PickedLocalPaths>, String> {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
            let mut options = dialog.GetOptions().map_err(|e| e.to_string())?;
            options |= FOS_FORCEFILESYSTEM;
            if kind == "directory" {
                options |= FOS_PICKFOLDERS;
            } else if multiple {
                options |= FOS_ALLOWMULTISELECT;
            }
            dialog.SetOptions(options).map_err(|e| e.to_string())?;
            if kind == "file" {
                if let Some(exts) = extensions.filter(|items| !items.is_empty()) {
                    let mut pattern = String::new();
                    for ext in exts {
                        if !pattern.is_empty() {
                            pattern.push(';');
                        }
                        pattern.push_str("*.");
                        pattern.push_str(ext.trim_start_matches('.'));
                    }
                    let pattern = HSTRING::from(pattern);
                    let filter = PCWSTR(pattern.as_ptr());
                    dialog
                        .SetFileTypes(&[COMDLG_FILTERSPEC {
                            pszName: filter,
                            pszSpec: filter,
                        }])
                        .map_err(|e| e.to_string())?;
                }
            }
            if let Some(title) = title.filter(|value| !value.trim().is_empty()) {
                let htitle = HSTRING::from(title);
                dialog.SetTitle(&htitle).map_err(|e| e.to_string())?;
            }
            if dialog.Show(None).is_err() {
                return Ok(None);
            }
            let display_path = |item: IShellItem| {
                let path = item.GetDisplayName(SIGDN_FILESYSPATH).map_err(|e| e.to_string())?;
                let text = path.to_string().map_err(|e| e.to_string());
                windows::Win32::System::Com::CoTaskMemFree(Some(path.0 as _));
                text
            };
            if multiple {
                let items = dialog.GetResults().map_err(|e| e.to_string())?;
                let count = items.GetCount().map_err(|e| e.to_string())?;
                let mut paths = Vec::with_capacity(count as usize);
                for index in 0..count {
                    paths.push(display_path(items.GetItemAt(index).map_err(|e| e.to_string())?)?);
                }
                return Ok(Some(PickedLocalPaths::Multiple(paths)));
            }
            let item = dialog.GetResult().map_err(|e| e.to_string())?;
            Ok(Some(PickedLocalPaths::Single(display_path(item)?)))
        })();
        if initialized {
            CoUninitialize();
        }
        result
    }
}

#[cfg(windows)]
fn pick_save_path_native(
    title: Option<String>,
    default_name: Option<String>,
    _extensions: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    use windows::core::HSTRING;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{
        FileSaveDialog, IFileSaveDialog, FOS_FORCEFILESYSTEM, FOS_OVERWRITEPROMPT,
        SIGDN_FILESYSPATH,
    };

    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = (|| -> Result<Option<String>, String> {
            let dialog: IFileSaveDialog =
                CoCreateInstance(&FileSaveDialog, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
            let mut options = dialog.GetOptions().map_err(|e| e.to_string())?;
            options |= FOS_FORCEFILESYSTEM | FOS_OVERWRITEPROMPT;
            dialog.SetOptions(options).map_err(|e| e.to_string())?;
            if let Some(title) = title.filter(|value| !value.trim().is_empty()) {
                let htitle = HSTRING::from(title);
                dialog.SetTitle(&htitle).map_err(|e| e.to_string())?;
            }
            if let Some(name) = default_name.filter(|value| !value.trim().is_empty()) {
                let hname = HSTRING::from(name);
                dialog.SetFileName(&hname).map_err(|e| e.to_string())?;
            }
            if dialog.Show(None).is_err() {
                return Ok(None);
            }
            let item = dialog.GetResult().map_err(|e| e.to_string())?;
            let path = item
                .GetDisplayName(SIGDN_FILESYSPATH)
                .map_err(|e| e.to_string())?;
            let text = path.to_string().map_err(|e| e.to_string())?;
            windows::Win32::System::Com::CoTaskMemFree(Some(path.0 as _));
            Ok(Some(text))
        })();
        if initialized {
            CoUninitialize();
        }
        result
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn pick_local_path_native(
    _kind: &str,
    _title: Option<String>,
    _extensions: Option<Vec<String>>,
    _multiple: bool,
) -> Result<Option<PickedLocalPaths>, String> {
    Err("Native path picker is not supported on this platform".to_owned())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn pick_save_path_native(
    _title: Option<String>,
    _default_name: Option<String>,
    _extensions: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    Err("Native save picker is not supported on this platform".to_owned())
}

async fn open_directory_native(window: &tauri::WebviewWindow, path: &Path) -> Result<(), String> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("Directory is not available: {error}"))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("Target path must be a real directory".to_owned());
    }
    #[cfg(windows)]
    {
        let _ = window;
        shell_open(path.as_os_str())
            .map_err(|status| format!("Unable to open directory in File Explorer (status {status})"))
    }
    #[cfg(not(windows))]
    let file_url = tauri::Url::from_directory_path(path)
        .map_err(|_| "Unable to format directory path".to_owned())?;
    #[cfg(target_os = "macos")]
    {
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        window
            .run_on_main_thread(move || {
                let _ = sender.try_send(launch_external_url(&file_url));
            })
            .map_err(|error| error.to_string())?;
        receiver
            .recv()
            .await
            .ok_or_else(|| "Directory opener callback was released".to_owned())?
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = window;
        launch_external_url(&file_url)
    }
}

#[tauri::command]
fn data_directories(data_dir: String) -> Result<Value, String> {
    let layout = RuntimePaths::new(data_dir)
        .map_err(|error| error.to_string())?
        .layout();
    let (cache_dir, cache_is_default) =
        ArtifactStore::cache_directory_for_layout(&layout).map_err(|error| error.to_string())?;
    Ok(json!({
        "cacheDir": (!mintcat_runtime_kernel::is_system_volume(&cache_dir)).then_some(cache_dir),
        "cacheIsDefault": cache_is_default,
        "configDir": layout.config_dir,
    }))
}

#[tauri::command]
async fn open_data_dir(window: tauri::WebviewWindow, data_dir: String) -> Result<(), String> {
    let path = RuntimePaths::new(data_dir)
        .map_err(|error| error.to_string())?
        .layout()
        .data_dir;
    open_directory_native(&window, &path).await
}

fn local_mod_location(
    data_dir: &Path,
    original_path: Option<PathBuf>,
    artifact_digest: Option<&str>,
) -> Result<PathBuf, String> {
    if let Some(path) = original_path.filter(|path| {
        path.is_absolute() && std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() || m.is_dir())
    }) {
        return Ok(path);
    }
    if let Some(digest) = artifact_digest {
        let layout = RuntimePaths::new(data_dir).map_err(|error| error.to_string())?.layout();
        let path = ArtifactStore::blob_path_for_layout(&layout, digest)
            .map_err(|error| error.to_string())?;
        if std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
            return Ok(path);
        }
    }
    Err("Local mod file is not available".to_owned())
}

#[cfg(windows)]
fn reveal_local_item(path: &Path) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{SHOpenFolderAndSelectItems, SHParseDisplayName};

    let path = HSTRING::from(path.as_os_str());
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().map_err(|e| e.to_string())?;
        let mut item = std::ptr::null_mut();
        let result = SHParseDisplayName(&path, None, &mut item, 0, None)
            .and_then(|()| SHOpenFolderAndSelectItems(item, None, 0));
        CoTaskMemFree(Some(item.cast()));
        CoUninitialize();
        result.map_err(|e| e.to_string())
    }
}

#[cfg(target_os = "macos")]
fn reveal_local_item(path: &Path) -> Result<(), String> {
    let status = std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(path)
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Finder could not reveal the local mod: {status}"))
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn reveal_local_item(path: &Path) -> Result<(), String> {
    let folder = tauri::Url::from_directory_path(path.parent().unwrap_or(path))
        .map_err(|_| "Unable to format the local mod folder".to_owned())?;
    launch_external_url(&folder)
}

#[tauri::command]
async fn reveal_local_mod(
    window: tauri::WebviewWindow,
    data_dir: PathBuf,
    original_path: Option<PathBuf>,
    artifact_digest: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main window can reveal local mods".to_owned());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path = local_mod_location(&data_dir, original_path, artifact_digest.as_deref())?;
        reveal_local_item(&path)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn open_legacy_data_dir(
    window: tauri::WebviewWindow,
    directory_path: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main window can open legacy directories".into());
    }
    let requested = PathBuf::from(&directory_path);
    let bases = legacy_base_directories(&window)?;
    let matched = discover_legacy_data_directories(&bases)
        .into_iter()
        .find(|entry| entry.directory_path == requested)
        .ok_or_else(|| "Requested path is not a recognized legacy data directory".to_owned())?;
    open_directory_native(&window, &matched.directory_path).await
}

#[tauri::command]
async fn pick_local_path(
    window: tauri::WebviewWindow,
    kind: String,
    title: Option<String>,
    extensions: Option<Vec<String>>,
    multiple: Option<bool>,
) -> Result<Option<PickedLocalPaths>, String> {
    if !matches!(kind.as_str(), "file" | "directory") {
        return Err("Picker kind must be 'file' or 'directory'".to_owned());
    }
    let multiple = multiple.unwrap_or(false);
    if multiple && kind != "file" {
        return Err("Multiple selection is only supported for files".to_owned());
    }
    #[cfg(target_os = "macos")]
    {
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        window
            .run_on_main_thread(move || {
                let _ = sender.try_send(pick_local_path_native(&kind, title, extensions, multiple));
            })
            .map_err(|error| error.to_string())?;
        receiver
            .recv()
            .await
            .ok_or_else(|| "Native path picker callback was released".to_owned())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        tauri::async_runtime::spawn_blocking(move || {
            pick_local_path_native(&kind, title, extensions, multiple)
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

#[tauri::command]
async fn pick_save_path(
    window: tauri::WebviewWindow,
    title: Option<String>,
    default_name: Option<String>,
    extensions: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        window
            .run_on_main_thread(move || {
                let _ = sender.try_send(pick_save_path_native(title, default_name, extensions));
            })
            .map_err(|error| error.to_string())?;
        receiver
            .recv()
            .await
            .ok_or_else(|| "Native save picker callback was released".to_owned())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        tauri::async_runtime::spawn_blocking(move || {
            pick_save_path_native(title, default_name, extensions)
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

#[cfg(windows)]
fn disable_webview_find_shortcut(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webview2_com::{
        AcceleratorKeyPressedEventHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT};

    // WebView2 handles Ctrl+F before the page can cancel it.
    window.with_webview(|webview| {
        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let mut key = 0;
                let mut kind = Default::default();
                unsafe {
                    args.VirtualKey(&mut key)?;
                    args.KeyEventKind(&mut kind)?;
                    if key == u32::from(b'F')
                        && kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                        && GetKeyState(i32::from(VK_CONTROL.0)) < 0
                        && GetKeyState(i32::from(VK_MENU.0)) >= 0
                        && GetKeyState(i32::from(VK_SHIFT.0)) >= 0
                    {
                        args.SetHandled(true)?;
                    }
                }
            }
            Ok(())
        }));
        let mut token = 0;
        let result = unsafe {
            webview
                .controller()
                .add_AcceleratorKeyPressed(&handler, &mut token)
        };
        if let Err(error) = result {
            eprintln!("Could not disable the WebView2 find shortcut: {error}");
        }
    })
}

pub fn run() {
    let context = tauri::generate_context!();
    if std::env::args_os().any(|argument| argument == "--verify-embedded-ui") {
        if context
            .assets()
            .get(&tauri_utils::assets::AssetKey::from("index.html"))
            .is_none()
        {
            eprintln!("OFFLINE_UI_NOT_EMBEDDED: build the desktop with --features custom-protocol");
            std::process::exit(2);
        }
        println!("{}", json!({"embeddedUi":true,"entry":"index.html"}));
        return;
    }
    let builder = tauri::Builder::default().manage(supporter_link::SupporterLink::default());
    #[cfg(any(windows, target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        if !supporter_link::receive(app, args.iter().skip(1)) {
            supporter_link::focus_main(app);
        }
    }));
    let app = builder
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            #[cfg(any(windows, target_os = "linux"))]
            {
                let args = std::env::args_os().skip(1).filter_map(|arg| arg.into_string().ok());
                supporter_link::receive(app.handle(), args);
            }
            let runtime =
                configure_packaged_runtime(app.handle()).map_err(std::io::Error::other)?;
            app.manage(runtime);
            if let (Ok(data_dir), Ok(daemon_bin)) = (
                resolve_desktop_data_dir(app.handle()),
                sibling_daemon_executable(),
            ) {
                if let Ok(paths) = RuntimePaths::new(data_dir) {
                    let environment = desktop_runtime_environment();
                    tauri::async_runtime::spawn(async move {
                        let _ = connect_or_start_desktop(&paths, &daemon_bin, environment).await;
                    });
                }
            }
            for config in app.config().app.windows.iter() {
                let placement = if config.label == "main" {
                    MainWindowPlacement::load(app.handle())
                } else {
                    None
                };
                let restore_before_show = placement
                    .as_ref()
                    .is_some_and(MainWindowPlacement::has_saved);
                // Keep task observations responsive while the workbench is in the background.
                let _window = tauri::WebviewWindowBuilder::from_config(app.handle(), config)?
                    .visible(config.visible && !restore_before_show)
                    .transparent(cfg!(any(target_os = "macos", windows)))
                    .background_throttling(
                        tauri::utils::config::BackgroundThrottlingPolicy::Disabled,
                    )
                    .on_new_window(|url, _features| {
                        if let Ok(validated) = validate_external_https_url(url.as_str()) {
                            let _ = launch_external_url(&validated);
                        }
                        tauri::webview::NewWindowResponse::Deny
                    })
                    .build()?;
                #[cfg(windows)]
                disable_webview_find_shortcut(&_window)?;
                if let Some(placement) = placement {
                    placement.restore(
                        &_window.as_ref().window(),
                        config.visible && restore_before_show,
                    )?;
                    app.manage(placement);
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let Some(placement) = window.try_state::<MainWindowPlacement>() {
                    placement.on_event(window, event);
                }
            }
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                window_surface::prepare_for_destruction(window.label());
            }
        })
        .invoke_handler(tauri::generate_handler![
            daemon_status,
            daemon_doctor,
            daemon_call,
            desktop_environment,
            detect_legacy_data_directories,
            open_legacy_data_dir,
            rescue_log,
            diagnostics::export_diagnostics,
            open_external_url,
            supporter_link::supporter_link_pending,
            supporter_link::supporter_link_discard,
            supporter_link::supporter_link_confirm,
            data_directories,
            open_data_dir,
            reveal_local_mod,
            launch_steam_game,
            store_game::launch_drg_microsoft_store,
            pick_local_path,
            pick_save_path,
            window_surface::desktop_window_surface
        ])
        .build(context)
        .expect("vNext desktop host failed");
    app.run(|app, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls, .. } = &event {
            supporter_link::receive(app, urls.iter().map(tauri::Url::as_str));
        }
        if matches!(event, tauri::RunEvent::Exit) {
            if let (Some(window), Some(placement)) = (
                app.get_webview_window("main"),
                app.try_state::<MainWindowPlacement>(),
            ) {
                placement.save(&window.as_ref().window());
            }
            #[cfg(target_os = "macos")]
            window_surface::prepare_for_termination();
        }
    });
}

#[cfg(test)]
mod tests {
    use mintcat_daemon::BoundDaemon;
    use mintcat_runtime_kernel::{RuntimeEnvironment, RuntimePaths};
    use tempfile::tempdir;
    use tokio::sync::oneshot;

    use super::{
        discover_legacy_data_directories, request_running_daemon, validate_external_https_url,
        validate_steam_app_id, LegacyDataDirectory,
    };

    #[test]
    fn legacy_directory_json_uses_camel_case_and_omits_absent_fields() {
        let mut entry = LegacyDataDirectory {
            id: "mintcat-0.5-sqlite".into(),
            version: "0.5 / 0.6".into(),
            format: "legacy-sqlite",
            directory_path: "/tmp/com.mint.cat".into(),
            import_path: Some("/tmp/com.mint.cat/mintcat.sqlite".into()),
            size_bytes: Some(6),
            modified_at_ms: Some(123),
        };
        assert_eq!(
            entry.to_json(),
            serde_json::json!({
                "id": "mintcat-0.5-sqlite",
                "version": "0.5 / 0.6",
                "format": "legacy-sqlite",
                "directoryPath": "/tmp/com.mint.cat",
                "importPath": "/tmp/com.mint.cat/mintcat.sqlite",
                "sizeBytes": 6,
                "modifiedAtMs": 123
            })
        );

        entry.import_path = None;
        entry.size_bytes = None;
        entry.modified_at_ms = None;
        assert_eq!(
            entry.to_json(),
            serde_json::json!({
                "id": "mintcat-0.5-sqlite",
                "version": "0.5 / 0.6",
                "format": "legacy-sqlite",
                "directoryPath": "/tmp/com.mint.cat"
            })
        );
    }

    #[test]
    fn legacy_directory_discovery_handles_empty_and_multiple_versions() {
        let dir = tempdir().unwrap();
        assert!(discover_legacy_data_directories(&[dir.path().to_path_buf()]).is_empty());

        let v5 = dir.path().join("com.mint.cat");
        std::fs::create_dir_all(&v5).unwrap();
        std::fs::write(v5.join("mintcat.sqlite"), b"sqlite").unwrap();
        std::fs::write(v5.join("mods.json"), b"{}").unwrap();

        let v3 = dir.path().join("mint").join("config");
        std::fs::create_dir_all(&v3).unwrap();
        std::fs::write(v3.join("config.json"), b"{}").unwrap();

        let v2 = dir.path().join("drg-mod-integration").join("config");
        std::fs::create_dir_all(&v2).unwrap();
        std::fs::write(v2.join("mod_data.json"), b"{}").unwrap();

        let vnext = dir.path().join("com.mint.cat.vnext.local").join("vnext");
        std::fs::create_dir_all(&vnext).unwrap();
        std::fs::write(vnext.join(".mintcat-vnext.json"), b"{}").unwrap();

        let found = discover_legacy_data_directories(&[dir.path().to_path_buf(), dir.path().to_path_buf()]);
        let ids: Vec<&str> = found.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "mintcat-0.5-sqlite",
                "mintcat-0.4-json",
                "mintcat-0.3-json",
                "mint-0.2-json",
                "vnext-local"
            ]
        );
        assert_eq!(found[0].import_path, Some(v5.join("mintcat.sqlite")));
        assert_eq!(found[0].size_bytes, Some(6));
        assert_eq!(found[1].import_path, None);
    }

    #[cfg(unix)]
    #[test]
    fn legacy_directory_discovery_rejects_symlinks() {
        let dir = tempdir().unwrap();
        let real_target = dir.path().join("real.sqlite");
        std::fs::write(&real_target, b"legacy").unwrap();

        let v5 = dir.path().join("com.mint.cat");
        std::fs::create_dir_all(&v5).unwrap();
        std::os::unix::fs::symlink(&real_target, v5.join("mintcat.sqlite")).unwrap();

        let real_v2 = dir.path().join("real-v2");
        std::fs::create_dir_all(&real_v2).unwrap();
        std::fs::write(real_v2.join("config.json"), b"{}").unwrap();
        std::fs::create_dir_all(dir.path().join("drg-mod-integration")).unwrap();
        std::os::unix::fs::symlink(&real_v2, dir.path().join("drg-mod-integration").join("config")).unwrap();

        assert!(discover_legacy_data_directories(&[dir.path().to_path_buf()]).is_empty());
    }

    #[test]
    fn steam_app_id_validation_allows_only_digits() {
        for valid in ["548430", "2605790", "2860770"] {
            assert_eq!(
                validate_steam_app_id(valid).unwrap().as_str(),
                format!("steam://rungameid/{valid}")
            );
        }
        for rejected in ["", "drg", "548430/../../etc", "548430?a=1", "1234567890123"] {
            assert!(
                validate_steam_app_id(rejected).is_err(),
                "expected rejection for {rejected:?}"
            );
        }
    }

    #[test]
    fn external_url_validation_allows_only_credential_free_https_urls() {
        for valid in [
            "https://mod.io/me/access",
            "https://mod.io/me/access#tokens",
            "https://www.nexusmods.com/users/myaccount?tab=api%20access",
            "https://modcat.top",
        ] {
            assert_eq!(validate_external_https_url(valid).unwrap().scheme(), "https");
        }
        for rejected in [
            "",
            "http://mod.io/me/access",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:secret@mod.io/me/access",
            "https://mod.io/me/access\nmalicious",
            "/relative/path",
        ] {
            assert!(
                validate_external_https_url(rejected).is_err(),
                "expected rejection for {rejected:?}"
            );
        }
    }

    #[tokio::test]
    async fn desktop_connector_uses_the_same_authenticated_daemon() {
        let sandbox = tempdir().unwrap();
        let paths = RuntimePaths::new(sandbox.path().join("data")).unwrap();
        let daemon = BoundDaemon::bind(&paths, RuntimeEnvironment::Test).unwrap();
        let generation = daemon.ready().generation_id;
        let (shutdown, receiver) = oneshot::channel();
        let task = tokio::spawn(daemon.run(async {
            let _ = receiver.await;
        }));

        let response = request_running_daemon(paths.data_dir(), "system.status")
            .await
            .unwrap();

        assert!(response.error.is_none());
        assert_eq!(response.result.unwrap()["generationId"], generation);
        shutdown.send(()).unwrap();
        task.await.unwrap().unwrap();
    }

    #[test]
    fn default_desktop_data_dir_migrates_release_and_debug_layouts() {
        let sandbox = tempdir().unwrap();
        let base = sandbox.path().join("work.mintcat.vnext");
        let legacy_release = base.join("vnext");
        std::fs::create_dir_all(legacy_release.join("state/mintcat.library")).unwrap();
        std::fs::create_dir_all(legacy_release.join("artifacts/blobs/sha256")).unwrap();
        std::fs::write(
            legacy_release.join(".mintcat-vnext.json"),
            r#"{"productId":"mintcat-vnext","layoutVersion":1,"environment":"production"}"#,
        )
        .unwrap();
        std::fs::write(legacy_release.join("state/mintcat.library/library.sqlite"), b"prod-db").unwrap();
        std::fs::write(legacy_release.join("artifacts/blobs/sha256/0123"), b"prod-blob").unwrap();

        let resolved_release = super::resolve_default_desktop_data_dir(&base, false).unwrap();
        assert_eq!(resolved_release, base);
        assert!(!legacy_release.exists());
        assert_eq!(std::fs::read(base.join("config/library.sqlite")).unwrap(), b"prod-db");
        assert_eq!(std::fs::read(base.join("cache/0123")).unwrap(), b"prod-blob");

        let legacy_debug = base.join("isolated-vnext-development");
        std::fs::create_dir_all(legacy_debug.join("state/mintcat.library")).unwrap();
        std::fs::create_dir_all(legacy_debug.join("artifacts/blobs/sha256")).unwrap();
        std::fs::write(
            legacy_debug.join(".mintcat-vnext.json"),
            r#"{"productId":"mintcat-vnext","layoutVersion":1,"environment":"development"}"#,
        )
        .unwrap();
        std::fs::write(legacy_debug.join("state/mintcat.library/library.sqlite"), b"dev-db").unwrap();

        let resolved_debug = super::resolve_default_desktop_data_dir(&base, true).unwrap();
        assert_eq!(resolved_debug, base.join("dev"));
        assert!(!legacy_debug.exists());
        assert_eq!(std::fs::read(base.join("dev/config/library.sqlite")).unwrap(), b"dev-db");

        let dirs = super::data_directories(resolved_release.to_string_lossy().into_owned()).unwrap();
        assert_eq!(dirs["configDir"], base.join("config").to_string_lossy().as_ref());
        assert_eq!(dirs["cacheIsDefault"], true);
        if !mintcat_runtime_kernel::is_system_volume(&base.join("cache")) {
            assert_eq!(dirs["cacheDir"], base.join("cache").to_string_lossy().as_ref());
        }
    }
}
