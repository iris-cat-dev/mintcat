use std::{
    borrow::Cow,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use percent_encoding::percent_decode_str;
use serde::Deserialize;
use tauri::{
    webview::{DownloadEvent, NewWindowResponse},
    Manager, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tokio::{
    sync::{mpsc, Notify},
    time::Instant,
};
use uuid::Uuid;

const TIMEOUT: Duration = Duration::from_secs(300);
const CANCELLED: &str = "cancelled";
const OPEN_FAILED: &str = "openFailed";

pub(crate) fn is_nexus_cdn(url: &Url) -> bool {
    matches!(url.host_str(), Some("cf-files.nexusmods.com" | "cf-files.nexus-cdn.com"))
}

// An OS-delivered nxm link has no window ID. Only one authorization may be
// pending across all callers; time spent waiting in the queue isn't a timeout.
#[derive(Default)]
pub(crate) struct NexusDownloads {
    queue: tokio::sync::Mutex<()>,
    active: Mutex<Option<Arc<Pending>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Target {
    domain: String,
    mod_id: u32,
    file_id: u32,
    game_id: Option<u32>,
    file_name: Option<String>,
}

#[derive(Debug, PartialEq)]
enum Route {
    Navigate,
    Accept,
    Retry,
    Block,
}

fn unique_param<'a>(url: &'a Url, name: &str) -> Option<Cow<'a, str>> {
    let mut values = url.query_pairs().filter(|(k, _)| k.eq_ignore_ascii_case(name));
    let (key, value) = values.next()?;
    (key == name && !value.trim().is_empty() && values.next().is_none()).then_some(value)
}

fn unexpired(url: &Url) -> bool {
    let Some(expires) = unique_param(url, "expires").and_then(|s| s.parse::<u64>().ok()) else {
        return false;
    };
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .is_ok_and(|now| expires > now.as_secs())
}

impl Target {
    fn page(&self) -> Result<Url, &'static str> {
        if !matches!(
            self.domain.as_str(),
            "deeprockgalactic" | "deeprockgalacticroguecore"
        ) || self.mod_id == 0
            || self.file_id == 0
        {
            return Err("invalidTarget");
        }
        Url::parse(&format!(
            "https://www.nexusmods.com/{}/mods/{}?tab=files&file_id={}",
            self.domain, self.mod_id, self.file_id
        ))
        .map_err(|_| "invalidTarget")
    }

    // Manual Slow Download returns no file ID. Match the game's numeric ID,
    // mod ID and exact decoded archive name from the selected REST file.
    fn matches_archive(&self, url: &Url) -> bool {
        let (Some(game_id), Some(name)) = (self.game_id, self.file_name.as_deref()) else {
            return false;
        };
        let Some((dir, file)) = url.path().rsplit_once('/') else {
            return false;
        };
        game_id > 0
            && !name.is_empty()
            && !name.contains(['/', '\\'])
            && dir == format!("/cdn/{game_id}/{}", self.mod_id)
            && percent_decode_str(file).decode_utf8().is_ok_and(|f| f == name)
    }

    fn route(&self, url: &Url) -> Route {
        if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
            return Route::Block;
        }
        match (url.scheme(), url.host_str()) {
            (
                "https",
                Some(
                    "www.nexusmods.com"
                    | "nexusmods.com"
                    | "users.nexusmods.com"
                    | "challenges.cloudflare.com",
                ),
            ) => Route::Navigate,
            ("nxm", Some(domain)) => {
                if domain.eq_ignore_ascii_case(&self.domain)
                    && url.path() == format!("/mods/{}/files/{}", self.mod_id, self.file_id)
                    && url.fragment().is_none()
                    && unique_param(url, "key").is_some()
                    && unexpired(url)
                {
                    Route::Accept
                } else {
                    Route::Retry
                }
            }
            ("https", _) if is_nexus_cdn(url) => {
                if url.fragment().is_none() && self.matches_archive(url) && unexpired(url) {
                    Route::Accept
                } else {
                    Route::Retry
                }
            }
            _ => Route::Block,
        }
    }
}

struct Pending {
    target: Target,
    deadline: Instant,
    result: mpsc::Sender<Result<String, &'static str>>,
    retry: Notify,
}

impl Pending {
    // Only login and the download page navigate. The first valid callback or
    // close wins, even if multiple native WebView hooks see the same URL.
    fn navigate(&self, url: &Url) -> bool {
        if Instant::now() >= self.deadline {
            return false;
        }
        match self.target.route(url) {
            Route::Navigate => return true,
            Route::Accept => {
                let _ = self.result.try_send(Ok(url.to_string()));
            }
            Route::Retry => self.retry.notify_one(),
            Route::Block => {}
        }
        false
    }

    fn open(
        self: &Arc<Self>,
        parent: &WebviewWindow,
        page: Url,
        title: String,
    ) -> tauri::Result<WebviewWindow> {
        let label = format!("nexus-download-{}", Uuid::new_v4());
        let app = parent.app_handle().clone();
        let navigation = self.clone();
        let popup = self.clone();
        let download = self.clone();
        let window = WebviewWindowBuilder::new(parent, label.clone(), WebviewUrl::External(page))
            .parent(parent)?
            .title(title)
            .inner_size(1100.0, 760.0)
            .center()
            .focused(true)
            .devtools(false)
            .on_navigation(move |url| navigation.navigate(url))
            .on_new_window(move |url, _| {
                if popup.navigate(&url) {
                    let app = app.clone();
                    let label = label.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(window) = app.get_webview_window(&label) {
                            let _ = window.navigate(url);
                        }
                    });
                }
                NewWindowResponse::Deny
            })
            .on_download(move |_, event| {
                if let DownloadEvent::Requested { url, .. } = event {
                    download.navigate(&url);
                }
                false
            })
            .build()?;
        let result = self.result.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) {
                let _ = result.try_send(Err(CANCELLED));
            }
        });
        Ok(window)
    }
}

#[tauri::command]
pub(crate) async fn request_nexus_download(
    window: WebviewWindow,
    downloads: State<'_, NexusDownloads>,
    target: Target,
    title: String,
    retry_title: String,
) -> Result<String, &'static str> {
    if !matches!(window.label(), "main" | "add-mod-dialog") {
        return Err(OPEN_FAILED);
    }
    let page = target.page()?;
    let _turn = downloads.queue.lock().await;
    if window.get_webview_window(window.label()).is_none() {
        return Err(CANCELLED);
    }
    let (result, mut receiver) = mpsc::channel(1);
    let pending = Arc::new(Pending {
        target,
        deadline: Instant::now() + TIMEOUT,
        result,
        retry: Notify::new(),
    });
    let browser = pending.open(&window, page, title).map_err(|_| OPEN_FAILED)?;
    *downloads.active.lock().unwrap() = Some(pending.clone());
    let outcome = loop {
        tokio::select! {
            result = receiver.recv() => break result.unwrap_or(Err(CANCELLED)),
            _ = tokio::time::sleep_until(pending.deadline) => break Err("timeout"),
            _ = pending.retry.notified() => {
                let _ = browser.set_title(&retry_title);
                let _ = browser.set_focus();
            }
        }
    };
    downloads.active.lock().unwrap().take();
    let _ = browser.destroy();
    outcome
}

// Consume mismatched nxm callbacks while the browser is open as well. They
// must not fall through to the standalone installer for a different file.
#[tauri::command]
pub(crate) fn accept_nexus_callback(
    window: WebviewWindow,
    downloads: State<'_, NexusDownloads>,
    url: String,
) -> bool {
    if window.label() != "main" {
        return false;
    }
    let Some(pending) = downloads.active.lock().unwrap().clone() else {
        return false;
    };
    if let Ok(url) = Url::parse(&url) {
        if url.scheme() == "nxm" {
            pending.navigate(&url);
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Target {
        Target {
            domain: "deeprockgalactic".into(),
            mod_id: 7,
            file_id: 10,
            game_id: Some(123),
            file_name: Some("Old File.zip".into()),
        }
    }

    #[test]
    fn browser_stays_on_nexus_and_its_login_origins() {
        let mut target = target();
        target.domain = "deeprockgalacticroguecore".into();
        assert_eq!(target.route(&target.page().unwrap()), Route::Navigate);
        assert_eq!(
            target.route(&Url::parse("https://users.nexusmods.com/auth/sign_in").unwrap()),
            Route::Navigate
        );
        for link in [
            "https://users.nexusmods.com.example.org/",
            "https://example.com@www.nexusmods.com/",
            "http://www.nexusmods.com/",
            "https://cf-files.nexusmods.com:8443/cdn/123/7/Old%20File.zip?expires=4102444800",
            "https://cf-files.nexus-cdn.com.example.org/cdn/123/7/Old%20File.zip?expires=4102444800",
            "tauri://localhost/",
            "mintcat://oauth/callback",
        ] {
            assert_eq!(target.route(&Url::parse(link).unwrap()), Route::Block);
        }
        target.domain = "example.org".into();
        assert!(target.page().is_err());
    }

    #[test]
    fn nxm_authorization_must_be_unambiguous_current_and_for_the_exact_file() {
        let target = target();
        let url = "nxm://deeprockgalactic/mods/7/files/10?key=opaque&expires=4102444800";
        assert_eq!(target.route(&Url::parse(url).unwrap()), Route::Accept);
        for wrong in [
            url.replace("galactic", "galacticroguecore"),
            url.replace("/7/", "/8/"),
            url.replace("/10?", "/11?"),
            url.replace("opaque", ""),
            url.replace("4102444800", "1"),
            format!("{url}&KEY=extra"),
            format!("{url}&expires=1"),
            format!("{url}#extra"),
        ] {
            assert_eq!(target.route(&Url::parse(&wrong).unwrap()), Route::Retry);
        }
    }

    #[test]
    fn manual_download_binds_decoded_rest_filename_and_numeric_game_and_mod() {
        let mut target = target();
        let url = "https://cf-files.nexus-cdn.com/cdn/123/7/Old%20File.zip?expires=4102444800";
        let parsed = Url::parse(url).unwrap();
        assert_eq!(target.route(&parsed), Route::Accept);
        for wrong in [
            url.replace("Old", "New"),
            url.replace("/123/", "/124/"),
            url.replace("/7/", "/8/"),
            url.replace("4102444800", "1"),
        ] {
            assert_eq!(target.route(&Url::parse(&wrong).unwrap()), Route::Retry);
        }
        target.file_name = None;
        assert_eq!(target.route(&parsed), Route::Retry);
    }
}
