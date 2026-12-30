use super::{progress::TauriInstallProgress, Game};
use anyhow::Context;
use mintcat_game_core::{
    ConflictCheckModInfo, InstallEvent, InstallProgress, InstallRequest, ModConflict,
};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use tauri::{fs::Scope, utils::config::FsScope, AppHandle, Webview};
use tauri_plugin_fs::{FsExt, SafeFilePath};

// Frontend hot updates must check the linked installer before uninstalling existing mods.
#[tauri::command]
pub fn integrator_capabilities() -> [&'static str; 2] {
    ["multi-pak-zip", "pak-compression"]
}

#[tauri::command]
pub fn install_mods(
    app: AppHandle,
    game_path: String,
    mod_list_json: Box<str>,
    skip_ue4ss: bool,
    compress_mod_pak: Option<bool>,
    ue4ss_zip_path: Option<PathBuf>,
    drg_zip_path: Option<PathBuf>,
    rc_zip_path: Option<PathBuf>,
) {
    std::thread::spawn(move || {
        let progress = TauriInstallProgress::new(app);
        // The command returns before installation finishes. A panic must also settle the listener.
        let result = catch_unwind(AssertUnwindSafe(|| {
            let game = Game::from_pak(&game_path);
            let request = InstallRequest {
                game_path,
                mods: serde_json::from_str(&mod_list_json).context("Failed to parse mod list")?,
                skip_ue4ss,
                compress_mod_pak: compress_mod_pak.unwrap_or_default(),
                ue4ss_zip_path,
                game_zip_path: match game {
                    Game::Drg => drg_zip_path,
                    Game::RogueCore => rc_zip_path,
                },
            };
            progress.emit(InstallEvent::StatusLog("backend.install.start"))?;
            progress.emit(InstallEvent::Percent(5.0))?;
            progress.emit(InstallEvent::StatusLog("backend.install.load_mods"))?;
            progress.emit(InstallEvent::Percent(10.0))?;
            let timestamp = game.integrator().install(&request, &progress)?;
            progress.emit(InstallEvent::StatusLog("backend.install.success"))?;
            progress.emit(InstallEvent::Percent(100.0))?;
            Ok(timestamp)
        }))
        .unwrap_or_else(|_| Err(anyhow::anyhow!("integrator panic")));
        if let Err(error) = progress.finish(result) {
            log::error!("Failed to deliver install result: {error}");
        }
    });
}

#[tauri::command]
pub fn room_sync_resource() -> Option<&'static str> {
    mintcat_game_drg::room_sync_resource()
}

#[tauri::command]
pub fn uninstall_mods(game_path: String, is_delete_ue4ss: bool) -> Result<bool, String> {
    Game::from_pak(&game_path)
        .integrator()
        .uninstall(&game_path, is_delete_ue4ss)
        .map(|()| true)
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn check_installed(game_path: String, install_time: u64) -> Result<String, String> {
    Game::from_pak(&game_path)
        .integrator()
        .check_installed(&game_path, install_time)
        .map_err(|e| format!("{e:#}"))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Store {
    Steam,
    MicrosoftStore,
}

#[tauri::command]
pub async fn find_game_pak(game_name: String, store: Store) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || match store {
        Store::Steam => Ok(Game::from_name(&game_name)
            .integrator()
            .find_game_pak()
            .and_then(|path| path.into_os_string().into_string().ok())
            .unwrap_or_default()),
        #[cfg(windows)]
        Store::MicrosoftStore if game_name == "drg" => crate::store_game::find_drg_pak(),
        Store::MicrosoftStore => Err("Xbox PC discovery requires DRG on Windows".into()),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Check for foreign .pak files in game Paks directory (not game nor MintCat-generated).
/// Invalid installation paths and unreadable directories return an error.
#[tauri::command]
pub fn check_foreign_paks_in_paks_dir(game_path: String) -> Result<Vec<String>, String> {
    Game::from_pak(&game_path)
        .integrator()
        .foreign_paks(&game_path)
        .map_err(|e| format!("{e:#}"))
}

/// Check if a directory is a valid mod directory.
/// Returns true for: Content/ (unpacked UE assets), pak/ (.pak files), js/ (scripts), dll/ (native mods)
#[tauri::command]
pub fn is_valid_unpacked_mod(path: String) -> bool {
    mintcat_game_core::is_valid_mod_directory(&path)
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
                && mintcat_game_core::is_valid_mod_directory(&input);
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
    mod_list_json: String,
    game_name: Option<String>,
) -> Result<Vec<ModConflict>, String> {
    let mods: Vec<ConflictCheckModInfo> = serde_json::from_str(&mod_list_json)
        .map_err(|_| "backend.error.parse_mod_list".to_owned())?;
    let game = Game::from_name(game_name.as_deref().unwrap_or_default());
    mintcat_game_core::check_mod_conflicts(&mods, game.integrator().content_prefix())
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub fn validate_zip_file(path: String) -> bool {
    mintcat_game_core::common::zip::is_valid_zip_file(&path)
}
