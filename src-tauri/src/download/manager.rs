use std::collections::HashMap;
use tokio::sync::oneshot;

#[derive(Default)]
pub struct DownloadManager {
    // DownloadManagerState guards this map, including during cache deletion.
    active_downloads: HashMap<String, Option<oneshot::Sender<()>>>,
}

impl DownloadManager {
    pub fn add_download(&mut self, download_id: String) -> oneshot::Receiver<()> {
        let (cancel, cancelled) = oneshot::channel();
        self.active_downloads.insert(download_id, Some(cancel));
        cancelled
    }

    pub fn remove_download(&mut self, download_id: &str) {
        self.active_downloads.remove(download_id);
    }

    pub async fn is_idle(&self) -> bool {
        self.active_downloads.is_empty()
    }

    pub fn cancel_download(&mut self, download_id: &str) -> Result<(), String> {
        // A cancelled task is still active until it has stopped writing the partial file.
        let cancel = self
            .active_downloads
            .get_mut(download_id)
            .and_then(Option::take)
            .ok_or_else(|| "Download not active".to_string())?;
        cancel
            .send(())
            .map_err(|_| "Download not active".to_string())
    }
}
