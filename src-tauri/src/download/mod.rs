mod checksum;
mod manager;
mod task;

use crate::download::checksum::ChecksumType;
use crate::download::manager::DownloadManager;
use crate::download::task::DownloadTask;
use crate::network::{NetworkError, NetworkService};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::{AppHandle, State};
use tokio::sync::Mutex;

// Global download manager
pub struct DownloadManagerState(pub Arc<Mutex<DownloadManager>>);

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadOptionsDto {
    pub checksum: Option<String>,
    pub checksum_type: Option<String>,
    pub timeout_secs: Option<u64>,
    pub retry_count: Option<u32>,
    pub resume: Option<bool>,
    pub headers: Option<std::collections::HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub download_id: String,
    pub file_path: String,
}

#[tauri::command]
pub async fn download_file(
    app: AppHandle,
    manager_state: State<'_, DownloadManagerState>,
    network: State<'_, NetworkService>,
    url: String,
    file_path: String,
    options: Option<DownloadOptionsDto>,
) -> Result<DownloadResult, String> {
    let options = options.unwrap_or_default();
    let transfer = network
        .download(&url, options.timeout_secs, options.retry_count)
        .map_err(|error| error.to_string())?;
    let checksum = match options.checksum {
        Some(value) => {
            let algorithm = options
                .checksum_type
                .as_deref()
                .and_then(ChecksumType::from_str)
                .ok_or_else(|| NetworkError::InvalidRequest.to_string())?;
            Some((algorithm, value))
        }
        None => None,
    };

    let download_id = uuid::Uuid::new_v4().to_string();
    let task = DownloadTask {
        id: download_id.clone(),
        file_path: file_path.clone(),
        app,
        transfer,
        checksum,
        resume: options.resume.unwrap_or(true),
        headers: options.headers.unwrap_or_default(),
    };
    let manager = manager_state.0.clone();
    let cancelled = manager.lock().await.add_download(download_id.clone());

    tauri::async_runtime::spawn(async move {
        let result = task.execute(cancelled).await;
        manager.lock().await.remove_download(&task.id);
        task.emit_status(result);
    });

    Ok(DownloadResult {
        download_id,
        file_path,
    })
}

#[tauri::command]
pub async fn cancel_download(
    manager_state: State<'_, DownloadManagerState>,
    download_id: String,
) -> Result<(), String> {
    manager_state.0.lock().await.cancel_download(&download_id)
}

pub fn init_download_manager() -> DownloadManagerState {
    DownloadManagerState(Arc::new(Mutex::new(DownloadManager::default())))
}
