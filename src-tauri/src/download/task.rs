use crate::download::checksum::{swap_hex_nibbles_per_byte, ChecksumCalculator, ChecksumType};
use crate::network::{NetworkError, Transfer};
use futures::StreamExt;
use reqwest::header::{CONTENT_RANGE, RANGE};
use reqwest::{RequestBuilder, StatusCode};
use serde::Serialize;
use std::collections::HashMap;
use std::future::Future;
use std::io::ErrorKind;
use std::path::Path;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::fs::{self, File, OpenOptions};
use tokio::io::AsyncWriteExt;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress<'a> {
    download_id: &'a str,
    downloaded_bytes: u64,
    total_bytes: u64,
    speed_bytes_per_sec: f64,
    eta_secs: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadStatus<'a> {
    download_id: &'a str,
    status: &'static str,
    error: Option<String>,
    file_path: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<u16>,
}

impl<'a> DownloadStatus<'a> {
    fn new(download_id: &'a str, file_path: &'a str, result: Result<(), NetworkError>) -> Self {
        let (status, error, file_path) = match &result {
            Ok(()) => ("completed", None, Some(file_path)),
            Err(NetworkError::Cancelled) => ("cancelled", None, None),
            Err(error) => ("failed", Some(error.to_string()), None),
        };
        let failure = result.err();
        Self {
            download_id,
            status,
            error,
            file_path,
            error_code: failure.as_ref().map(NetworkError::code),
            http_status: failure.as_ref().and_then(NetworkError::status),
        }
    }
}

pub struct DownloadTask {
    pub id: String,
    pub file_path: String,
    pub checksum: Option<(ChecksumType, String)>,
    pub resume: bool,
    pub headers: HashMap<String, String>,
    pub app: AppHandle,
    pub transfer: Transfer,
}

impl DownloadTask {
    fn emit_progress(&self, downloaded: u64, total: u64, speed: f64, eta: f64) {
        let _ = self.app.emit(
            "download-progress",
            DownloadProgress {
                download_id: &self.id,
                downloaded_bytes: downloaded,
                total_bytes: total,
                speed_bytes_per_sec: speed,
                eta_secs: eta,
            },
        );
    }

    pub fn emit_status(&self, result: Result<(), NetworkError>) {
        let _ = self.app.emit(
            "download-status",
            DownloadStatus::new(&self.id, &self.file_path, result),
        );
    }

    pub async fn execute(&self, cancelled: oneshot::Receiver<()>) -> Result<(), NetworkError> {
        let destination = Path::new(&self.file_path);
        let part_path = if destination
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("part"))
        {
            destination.with_extension("part.part")
        } else {
            destination.with_extension("part")
        };
        let download = async {
            if let Some(parent) = part_path.parent() {
                fs::create_dir_all(parent).await?;
            }
            self.transfer
                .run(|request, _| self.download_with_resume(request, &part_path))
                .await
        };
        save_download(destination, &part_path, cancelled, download).await
    }

    async fn download_with_resume(
        &self,
        mut request: RequestBuilder,
        part_path: &Path,
    ) -> Result<(), NetworkError> {
        // Checksummed downloads always hash a fresh, complete body.
        let start_byte = if self.resume && self.checksum.is_none() {
            match fs::metadata(part_path).await {
                Ok(metadata) => metadata.len(),
                Err(error) if error.kind() == ErrorKind::NotFound => 0,
                Err(error) => return Err(error.into()),
            }
        } else {
            0
        };
        for (key, value) in &self.headers {
            request = request.header(key, value);
        }
        if start_byte > 0 {
            request = request.header(RANGE, format!("bytes={start_byte}-"));
        }

        let response = request.send().await?;
        let status = response.status();
        if !status.is_success() {
            return Err(NetworkError::Http(status.as_u16()));
        }

        let (start_byte, expected_size) = if status == StatusCode::PARTIAL_CONTENT {
            let total = response
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|header| header.to_str().ok())
                .and_then(|range| partial_total(range, start_byte))
                .ok_or(NetworkError::Integrity)?;
            (start_byte, Some(total))
        } else {
            // A server may ignore Range. Truncate the partial file rather than append.
            (0, response.content_length())
        };
        let total_size = expected_size.unwrap_or(0);
        let mut checksum_calculator = self
            .checksum
            .as_ref()
            .map(|(kind, _)| ChecksumCalculator::new(kind.clone()));

        // Open file for writing (append when resuming, create fresh otherwise)
        let mut file = if start_byte > 0 {
            OpenOptions::new().append(true).open(part_path).await?
        } else {
            File::create(part_path).await?
        };

        // Download with progress tracking
        let mut downloaded = start_byte;
        let mut stream = response.bytes_stream();
        let start_time = Instant::now();
        let mut last_progress_time = Instant::now();

        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(chunk) => chunk,
                Err(error) => {
                    // The next attempt uses the on-disk length for its Range header.
                    file.flush().await?;
                    return Err(error.into());
                }
            };
            file.write_all(&chunk).await?;

            if let Some(calculator) = &mut checksum_calculator {
                calculator.update(&chunk);
            }

            downloaded += chunk.len() as u64;

            // Emit progress every 100ms
            if last_progress_time.elapsed() >= Duration::from_millis(100) {
                let elapsed = start_time.elapsed().as_secs_f64();
                let speed = if elapsed > 0.0 {
                    (downloaded - start_byte) as f64 / elapsed
                } else {
                    0.0
                };
                let eta = if speed > 0.0 && total_size > downloaded {
                    (total_size - downloaded) as f64 / speed
                } else {
                    0.0
                };

                self.emit_progress(downloaded, total_size, speed, eta);
                last_progress_time = Instant::now();
            }
        }

        file.flush().await?;
        drop(file);

        if expected_size.is_some_and(|size| downloaded != size) {
            return Err(NetworkError::Integrity);
        }
        if let (Some((kind, expected)), Some(calculator)) = (&self.checksum, checksum_calculator) {
            let actual = calculator.finalize();
            let expected = expected.trim();
            if !actual.eq_ignore_ascii_case(expected)
                && !(matches!(kind, ChecksumType::Md5)
                    && swap_hex_nibbles_per_byte(expected).as_deref() == Some(actual.as_str()))
            {
                return Err(NetworkError::ChecksumMismatch);
            }
        }
        Ok(())
    }
}

// A response to bytes=N- must cover the rest of the file, starting exactly at N.
fn partial_total(value: &str, requested: u64) -> Option<u64> {
    let (unit, value) = value.split_once(' ')?;
    let (range, total) = value.split_once('/')?;
    let (first, last) = range.split_once('-')?;
    let first = first.parse::<u64>().ok()?;
    let last = last.parse::<u64>().ok()?;
    let total = total.parse::<u64>().ok()?;
    (unit.eq_ignore_ascii_case("bytes")
        && first == requested
        && first <= last
        && last.checked_add(1) == Some(total))
    .then_some(total)
}

async fn save_download(
    destination: &Path,
    part_path: &Path,
    mut cancelled: oneshot::Receiver<()>,
    download: impl Future<Output = Result<(), NetworkError>>,
) -> Result<(), NetworkError> {
    let result = tokio::select! {
        biased;
        _ = &mut cancelled => return Err(NetworkError::Cancelled),
        result = download => result,
    };
    // Honor a cancellation accepted while polling the final chunk, then close
    // the cancellation window before starting the non-cancellable rename.
    cancelled.close();
    if cancelled.try_recv().is_ok() {
        return Err(NetworkError::Cancelled);
    }

    let result = match result {
        Ok(()) => fs::rename(part_path, destination)
            .await
            .map_err(NetworkError::from),
        Err(error) => Err(error),
    };
    if result.is_err() {
        let _ = fs::remove_file(part_path).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::download::manager::DownloadManager;

    #[test]
    fn terminal_status_reports_http_codes_only_for_http_failures() {
        let payload =
            |result| serde_json::to_value(DownloadStatus::new("id", "target", result)).unwrap();
        let failed = payload(Err(NetworkError::Http(403)));
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["errorCode"], "http");
        assert_eq!(failed["httpStatus"], 403);
        assert!(failed["filePath"].is_null());

        let cancelled = payload(Err(NetworkError::Cancelled));
        assert_eq!(cancelled["status"], "cancelled");
        assert_eq!(cancelled["errorCode"], "cancelled");
        assert!(cancelled.get("httpStatus").is_none());

        let completed = payload(Ok(()));
        assert_eq!(completed["status"], "completed");
        assert_eq!(completed["filePath"], "target");
        assert!(completed.get("errorCode").is_none());
        assert!(completed.get("httpStatus").is_none());
    }

    #[test]
    fn partial_response_must_match_the_requested_suffix() {
        assert_eq!(partial_total("bytes 42-99/100", 42), Some(100));
        assert_eq!(partial_total("bytes 0-99/100", 42), None);
        assert_eq!(partial_total("bytes 42-88/100", 42), None);
        assert_eq!(partial_total("bytes 42-99/*", 42), None);
    }

    #[tokio::test]
    async fn cancellation_interrupts_a_waiting_transfer_but_keeps_it_registered_until_exit(
    ) -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let dest = dir.path().join("asset.zip");
        let part = dest.with_extension("part");
        fs::write(&dest, b"original").await?;
        fs::write(&part, b"partial").await?;
        let mut manager = DownloadManager::default();
        let cancelled = manager.add_download("id".into());
        let waiting = async {
            manager.cancel_download("id").unwrap();
            std::future::pending().await
        };
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            save_download(&dest, &part, cancelled, waiting),
        )
        .await
        .expect("cancellation must wake a pending transfer");
        assert!(matches!(result, Err(NetworkError::Cancelled)));
        assert_eq!(fs::read(&dest).await?, b"original");
        assert_eq!(fs::read(&part).await?, b"partial");
        assert!(!manager.is_idle().await);
        manager.remove_download("id");
        assert!(manager.is_idle().await);
        Ok(())
    }

    #[tokio::test]
    async fn only_successful_transfers_replace_existing_files() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let dest = dir.path().join("asset.zip");
        let part = dest.with_extension("part");
        fs::write(&dest, b"original").await?;
        for error in [NetworkError::Timeout, NetworkError::ChecksumMismatch] {
            fs::write(&part, b"invalid").await?;
            let (_cancel, cancelled) = oneshot::channel();
            let result = save_download(&dest, &part, cancelled, async { Err(error) }).await;
            assert!(result.is_err());
            assert!(!part.exists());
            assert_eq!(fs::read(&dest).await?, b"original");
        }

        fs::write(&part, b"replacement").await?;
        let (cancel, cancelled) = oneshot::channel();
        let result = save_download(&dest, &part, cancelled, async {
            cancel.send(()).unwrap();
            Ok(())
        })
        .await;
        assert!(matches!(result, Err(NetworkError::Cancelled)));
        assert_eq!(fs::read(&dest).await?, b"original");

        let (_cancel, cancelled) = oneshot::channel();
        save_download(&dest, &part, cancelled, async { Ok(()) })
            .await
            .unwrap();
        assert_eq!(fs::read(&dest).await?, b"replacement");
        assert!(!part.exists());
        Ok(())
    }
}
