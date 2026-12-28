use crate::integrator::progress::TauriInstallProgress;
use crate::integrator::runtime::{
    check_foreign_paks_with_runtime, check_installed_with_runtime,
    check_mod_conflicts_with_runtime, find_game_pak_with_runtime, install_mods_with_runtime,
    is_valid_unpacked_mod_with_runtime, uninstall_mods_with_runtime,
    unpacked_mod_checker, validate_zip_file_with_runtime,
};
use mintcat_integrator_api::{
    text, InstallEvent, InstallProgress, InstallRequest, ModConflict, ModInfo,
};
use std::path::PathBuf;
use tauri::{fs::Scope, utils::config::FsScope, AppHandle, Webview};
use tauri_plugin_fs::{FsExt, SafeFilePath};

#[tauri::command]
pub fn install_mods(
    app: AppHandle,
    game_path: String,
    mod_list_json: Box<str>,
    skip_ue4ss: bool,
    ue4ss_zip_path: Option<String>,
    drg_zip_path: Option<String>,
    rc_zip_path: Option<String>,
) {
    std::thread::spawn(move || {
        let progress = TauriInstallProgress::new(app.clone());
        let mods = match serde_json::from_str::<Vec<ModInfo>>(&mod_list_json) {
            Ok(mods) => mods,
            Err(error) => {
                let error_msg = format!("Failed to parse mod list: {:#}", error);
                eprintln!("{}", error_msg);
                let _ = progress.emit(InstallEvent::Error(text(error_msg)));
                return;
            }
        };
        let request = InstallRequest::new(
            game_path,
            mods,
            skip_ue4ss,
            ue4ss_zip_path,
            drg_zip_path,
            rc_zip_path,
        );
        if let Err(e) = install_mods_with_runtime(&app, &progress, request) {
            let error_msg = format!("{:#}", e);
            eprintln!("{}", error_msg);
            let _ = progress.emit(InstallEvent::Error(text(error_msg)));
        }
    });
}

#[tauri::command]
pub fn uninstall_mods(
    app: AppHandle,
    game_path: String,
    is_delete_ue4ss: bool,
) -> Result<bool, String> {
    uninstall_mods_with_runtime(&app, game_path, is_delete_ue4ss).map_err(|e| format!("{:#}", e))
}

#[tauri::command]
pub fn check_installed(
    app: AppHandle,
    game_path: String,
    install_time: u64,
) -> Result<String, String> {
    check_installed_with_runtime(&app, game_path, install_time).map_err(|e| format!("{:#}", e))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Store {
    Steam,
    MicrosoftStore,
}

#[tauri::command]
pub async fn find_game_pak(app: AppHandle, game_name: String, store: Store) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || match store {
        Store::Steam => find_game_pak_with_runtime(&app, Some(game_name))
            .map_err(|e| format!("{e:#}")),
        #[cfg(windows)]
        Store::MicrosoftStore if game_name == "drg" => crate::store_game::find_drg_pak(),
        Store::MicrosoftStore => Err("Xbox PC discovery requires DRG on Windows".into()),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Check for foreign .pak files in game Paks directory (not game nor MintCat-generated).
/// Returns list of foreign .pak file names; empty if none or on error (e.g. path invalid).
#[tauri::command]
pub fn check_foreign_paks_in_paks_dir(
    app: AppHandle,
    game_path: String,
) -> Result<Vec<String>, String> {
    check_foreign_paks_with_runtime(&app, game_path).map_err(|e| format!("{:#}", e))
}

/// Check if a directory is a valid mod directory.
/// Returns true for: Content/ (unpacked UE assets), pak/ (.pak files), js/ (scripts), dll/ (native mods)
#[tauri::command]
pub fn is_valid_unpacked_mod(app: AppHandle, path: String) -> bool {
    is_valid_unpacked_mod_with_runtime(&app, path).unwrap_or(false)
}

// The plugin's dynamic fs_scope alone does not include the window's command permissions.
fn manifest_scope(webview: &Webview, command: &str) -> Option<Scope> {
    #[derive(Debug, serde::Deserialize)]
    struct Entry {
        path: PathBuf,
    }

    let permissions = webview.resolve_command_scope::<Entry>("fs", command).ok()??;
    let global = permissions.global_scope();
    let local = permissions.command_scope();
    Scope::new(
        webview,
        &FsScope::Scope {
            allow: global
                .allows()
                .iter()
                .chain(local.allows())
                .map(|e| e.path.clone())
                .collect(),
            deny: global
                .denies()
                .iter()
                .chain(local.denies())
                .map(|e| e.path.clone())
                .collect(),
            require_literal_leading_dot: None,
        },
    )
    .ok()
}

/// One ordered scan off the UI thread. Only the mod prefix needs directory detection.
#[tauri::command]
pub async fn install_manifest_stats(
    app: AppHandle,
    webview: Webview,
    paths: Vec<String>,
    mod_count: usize,
) -> Result<Vec<(u64, u64, bool)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dynamic = webview.fs_scope();
        let Some(stat) = manifest_scope(&webview, "stat") else {
            return vec![(0, 0, false); paths.len()];
        };
        let exists = manifest_scope(&webview, "exists");
        let dynamic_deny = dynamic.forbidden_patterns();
        let stat_deny = stat.forbidden_patterns();
        let exists_deny = exists.as_ref().map(Scope::forbidden_patterns).unwrap_or_default();
        // In the shipped capabilities these scopes match; avoid resolving each path twice.
        let same_scope = exists.as_ref().is_some_and(|scope| {
            exists_deny == stat_deny && scope.allowed_patterns() == stat.allowed_patterns()
        });
        let checker = std::cell::OnceCell::new();
        let inspect = |(index, input): (usize, String)| {
            if input.is_empty() {
                return None;
            }
            let path = input.parse::<SafeFilePath>().ok()?.into_path().ok()?;
            let real = path.canonicalize().ok()?;
            // A deny on either the supplied name or its target overrides dynamic grants.
            let allowed = |scope: &Scope| scope.is_allowed(&real) || dynamic.is_allowed(&real);
            if dynamic_deny
                .iter()
                .chain(&stat_deny)
                .any(|p| p.matches_path(&path) || p.matches_path(&real))
                || !allowed(&stat)
            {
                return None;
            }
            let meta = real.metadata().ok()?;
            let unpacked = index < mod_count
                && meta.is_dir()
                && checker
                    .get_or_init(|| unpacked_mod_checker(&app).ok())
                    .as_ref()
                    .and_then(|check| check(input).ok())
                    .unwrap_or(false);
            if !same_scope
                && (!exists.as_ref().is_some_and(allowed)
                    || exists_deny.iter().any(|p| p.matches_path(&path) || p.matches_path(&real)))
            {
                return Some((0, 0, unpacked));
            }
            // Match plugin-fs stat's millisecond conversion, including pre-epoch times.
            let mtime = meta
                .modified()
                .map(|time| {
                    time.duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_else(|err| err.duration())
                        .as_millis() as u64
                })
                .unwrap_or_default();
            Some((meta.len(), mtime, unpacked))
        };
        paths
            .into_iter()
            .enumerate()
            .map(|item| inspect(item).unwrap_or_default())
            .collect()
    })
    .await
    .map_err(|err| err.to_string())
}

/// Check for file conflicts between mods
/// Returns a list of mods that have conflicts with other mods
/// `game_name`: current active game name (e.g. "drg" or "rc") for unpacked mod path prefix
#[tauri::command]
pub fn check_mod_conflicts(
    app: AppHandle,
    mod_list_json: String,
    game_name: Option<String>,
) -> Result<Vec<ModConflict>, String> {
    check_mod_conflicts_with_runtime(&app, mod_list_json, game_name).map_err(|e| format!("{:#}", e))
}

#[tauri::command]
pub fn validate_zip_file(app: AppHandle, path: String) -> bool {
    validate_zip_file_with_runtime(&app, path).unwrap_or(false)
}
