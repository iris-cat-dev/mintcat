use crate::library_db;
use crate::library_import::{self, Preview};
use crate::profile_tree::{self, GroupOrder, Key, Position, Tree};
use std::path::PathBuf;
use tauri::Manager;

#[tauri::command]
pub(super) async fn import_library(
    window: tauri::WebviewWindow,
    path: PathBuf,
    fingerprint: Option<String>,
    replace: bool,
) -> Result<Preview, String> {
    if window.label() != "main" || !path.is_absolute() {
        return Err("Invalid import request".into());
    }
    let target = library_db::path(window.app_handle()).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        library_import::import(
            &path,
            &target,
            fingerprint.as_deref().map(|id| (id, replace)),
        )
        .map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(super) async fn commit_mod_download(
    window: tauri::WebviewWindow,
    receipt: crate::download_receipt::Receipt,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("Invalid download target".into());
    }
    let path = library_db::path(window.app_handle()).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = library_db::open_existing(&path)?;
        receipt.commit(&mut db)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub(super) async fn clean_cache(
    window: tauri::WebviewWindow,
    manager: tauri::State<'_, crate::download::DownloadManagerState>,
    fingerprint: Option<String>,
    include_online: bool,
) -> Result<crate::cache_cleanup::Report, String> {
    if window.label() != "main" {
        return Err("Invalid cache request".into());
    }
    let path = library_db::path(window.app_handle()).map_err(|e| e.to_string())?;
    let default_root = window.path().app_cache_dir().map_err(|e| e.to_string())?;
    // Don't hold the lock while the user reads the preview. During confirmation
    // keep the guard inside the blocking task so no download can start mid-delete.
    let guard = if fingerprint.is_some() {
        let guard = manager.0.clone().lock_owned().await;
        if !guard.is_idle().await {
            return Err("downloads_active".into());
        }
        Some(guard)
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let mut db = library_db::open_existing(&path)?;
        crate::cache_cleanup::run(&mut db, &default_root, fingerprint.as_deref(), include_online)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub(super) async fn append_profile_mod(
    window: tauri::WebviewWindow,
    profile_id: i64,
    folder_id: i64,
    item: profile_tree::ImportItem,
) -> Result<bool, String> {
    if !matches!(window.label(), "main" | "add-mod-dialog") {
        return Err("Invalid import window".into());
    }
    let path = library_db::path(window.app_handle()).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = library_db::open_existing(&path)?;
        profile_tree::change(&mut db, profile_id, |tree| tree.append(folder_id, item))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}

async fn edit_tree(
    window: tauri::WebviewWindow,
    profile_id: i64,
    edit: impl FnOnce(&Tree<'_>) -> anyhow::Result<()> + Send + 'static,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Invalid tree edit request".into());
    }
    let path = library_db::path(window.app_handle()).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = library_db::open_existing(&path)?;
        profile_tree::change(&mut db, profile_id, edit)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub(super) async fn move_profile_node(
    window: tauri::WebviewWindow,
    profile_id: i64,
    source: Key,
    target: Key,
    position: Position,
) -> Result<(), String> {
    edit_tree(window, profile_id, move |tree| {
        tree.move_node(source, target, position)
    })
    .await
}

#[tauri::command]
pub(super) async fn move_profile_mods(
    window: tauri::WebviewWindow,
    profile_id: i64,
    profile_mod_ids: Vec<i64>,
    folder_id: Option<i64>,
) -> Result<(), String> {
    edit_tree(window, profile_id, move |tree| {
        tree.move_mods(&profile_mod_ids, folder_id)
    })
    .await
}

#[tauri::command]
pub(super) async fn sort_profile_tree(
    window: tauri::WebviewWindow,
    profile_id: i64,
    groups: Vec<GroupOrder>,
) -> Result<(), String> {
    edit_tree(window, profile_id, move |tree| tree.sort(&groups)).await
}

#[tauri::command]
pub(super) async fn delete_profile_group(
    window: tauri::WebviewWindow,
    profile_id: i64,
    folder_id: i64,
) -> Result<(), String> {
    edit_tree(window, profile_id, move |tree| tree.delete_group(folder_id)).await
}

#[tauri::command]
pub(super) async fn copy_profile(
    window: tauri::WebviewWindow,
    profile_id: i64,
    name: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Invalid profile copy request".into());
    }
    let path = library_db::path(window.app_handle()).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = library_db::open_existing(&path)?;
        profile_tree::copy_profile(&mut db, profile_id, &name)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}
