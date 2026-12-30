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

fn decimal(value: &str) -> Option<u32> {
    if value.starts_with(['+', '0']) {
        return None;
    }
    value.parse().ok()
}

fn unexpired(url: &Url) -> bool {
    let Some(expires) = unique_param(url, "expires")
        .filter(|s| !s.starts_with(['+', '0']))
        .and_then(|s| s.parse::<u64>().ok())
    else {
        return false;
    };
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .is_ok_and(|now| expires > now.as_secs())
}

fn valid_grant(url: &Url) -> bool {
    if url.fragment().is_some()
        || !unique_param(url, "key").is_some_and(|key| !key.contains(char::is_whitespace))
        || !unexpired(url)
    {
        return false;
    }
    let mut user_seen = false;
    for (name, value) in url.query_pairs() {
        if name.eq_ignore_ascii_case("user_id") {
            if user_seen || name != "user_id" || decimal(&value).is_none() {
                return false;
            }
            user_seen = true;
        } else if name.eq_ignore_ascii_case("file_id")
            || name.eq_ignore_ascii_case("apikey")
            || name.eq_ignore_ascii_case("api_key")
        {
            return false;
        }
    }
    true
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

    fn matches_page(&self, url: &Url) -> bool {
        let path = url.path().strip_suffix('/').unwrap_or(url.path());
        let mut parts = path
            .strip_prefix("/games/")
            .or_else(|| path.strip_prefix('/'))
            .unwrap_or_default()
            .split('/');
        if parts.next() != Some(self.domain.as_str())
            || parts.next() != Some("mods")
            || parts.next().and_then(decimal) != Some(self.mod_id)
        {
            return false;
        }
        if let Some(section) = parts.next() {
            if section != "files"
                || parts.next().is_some_and(|id| decimal(id) != Some(self.file_id))
                || parts.next().is_some()
            {
                return false;
            }
        }
        let mut files = url.query_pairs().filter(|(key, _)| key.eq_ignore_ascii_case("file_id"));
        match files.next() {
            None => true,
            Some((key, id)) => {
                key == "file_id" && decimal(&id) == Some(self.file_id) && files.next().is_none()
            }
        }
    }

    // Manual Slow Download returns no file ID. Match the game's numeric ID,
    // mod ID and exact decoded archive name from the selected REST file.
    fn matches_archive(&self, url: &Url) -> bool {
        let (Some(game_id), Some(name)) = (self.game_id, self.file_name.as_deref()) else {
            return false;
        };
        let Some(mut parts) = url.path_segments() else {
            return false;
        };
        game_id > 0
            && !name.is_empty()
            && !name.contains(['/', '\\'])
            && parts.next() == Some("cdn")
            && parts.next().and_then(decimal) == Some(game_id)
            && parts.next().and_then(decimal) == Some(self.mod_id)
            && parts.next().is_some_and(|file| percent_decode_str(file).eq(name.bytes()))
            && parts.next().is_none()
    }

    fn route(&self, url: &Url) -> Route {
        if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
            return Route::Block;
        }
        match (url.scheme(), url.host_str()) {
            ("https", Some("users.nexusmods.com" | "challenges.cloudflare.com")) => Route::Navigate,
            ("https", Some("www.nexusmods.com" | "nexusmods.com")) if self.matches_page(url) => {
                Route::Navigate
            }
            ("nxm", Some(domain)) => {
                let path = url.path().strip_suffix('/').unwrap_or(url.path());
                let mut parts = path.split('/');
                if domain.eq_ignore_ascii_case(&self.domain)
                    && parts.next() == Some("")
                    && parts.next() == Some("mods")
                    && parts.next().and_then(decimal) == Some(self.mod_id)
                    && parts.next() == Some("files")
                    && parts.next().and_then(decimal) == Some(self.file_id)
                    && parts.next().is_none()
                    && valid_grant(url)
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
    if !url.get(..6).is_some_and(|prefix| prefix.eq_ignore_ascii_case("nxm://")) {
        return false;
    }
    // Parsing a raw OS callback can silently remove dot segments or whitespace.
    // Keep the browser pending rather than authorizing a normalized target.
    if let Ok(parsed) = Url::parse(&url) {
        let raw_path = url[6..].split(['?', '#']).next().unwrap_or_default();
        if !url.contains(char::is_whitespace) && !url.contains('\\')
            && raw_path.split_once('/').is_some_and(|(domain, path)| {
                domain.eq_ignore_ascii_case(&pending.target.domain)
                    && parsed.path().strip_prefix('/') == Some(path)
            })
        {
            pending.navigate(&parsed);
            return true;
        }
    }
    pending.retry.notify_one();
    true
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
            "https://www.nexusmods.com/",
            "https://www.nexusmods.com/deeprockgalactic/mods/7",
            "https://www.nexusmods.com/deeprockgalacticroguecore/mods/8",
            "https://www.nexusmods.com/deeprockgalacticroguecore/mods/7/files/11",
            "https://www.nexusmods.com/deeprockgalacticroguecore/mods/7?file_id=10&file_id=11",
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
            format!("{url}&file_id=11"),
            format!("{url}&user_id=1&USER_ID=2"),
            url.replace("opaque", "one%20two"),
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
