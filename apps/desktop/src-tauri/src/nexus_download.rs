use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use mintcat_runtime_ipc::DesktopSession;
use mintcat_sdk::{ActionRequired, ActionState};
use serde::Deserialize;
use serde_json::json;
use tauri::{
    webview::{DownloadEvent, NewWindowResponse},
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tokio::sync::mpsc;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    authorization_url: Url,
    allowed_navigation_origins: Vec<String>,
    callback_origins: Vec<String>,
    callback_schemes: Vec<String>,
    expires_at_ms: u64,
}

#[derive(PartialEq, Debug)]
enum Route {
    Navigate,
    Capture,
    Block,
}

impl Target {
    fn expired(&self) -> bool {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(true, |time| time.as_millis() >= self.expires_at_ms.into())
    }

    fn route(&self, url: &Url) -> Route {
        if !url.username().is_empty() || url.password().is_some() || self.expired() {
            return Route::Block;
        }
        if url.scheme() == "nxm" && self.callback_schemes.iter().any(|s| s == "nxm") {
            return Route::Capture;
        }
        if url.scheme() != "https" {
            return Route::Block;
        }
        let origin = url.origin().ascii_serialization();
        if self.callback_origins.contains(&origin) {
            Route::Capture
        } else if self.allowed_navigation_origins.contains(&origin) {
            Route::Navigate
        } else {
            Route::Block
        }
    }
}

// All three native WebView hooks may observe the same link. Never send the
// signed URL to the renderer, the system browser, or a WebView download path.
#[derive(Clone)]
struct Interceptor {
    target: Arc<Target>,
    links: mpsc::Sender<Url>,
}

impl Interceptor {
    fn navigate(&self, url: &Url) -> bool {
        match self.target.route(url) {
            Route::Navigate => true,
            Route::Block => false,
            Route::Capture => {
                let _ = self.links.try_send(url.clone());
                false
            }
        }
    }
}

struct Download {
    app: AppHandle,
    data_dir: String,
    action_id: String,
    label: String,
}

impl Download {
    async fn action(&self) -> Result<ActionRequired, String> {
        let response = super::daemon_call(
            self.app.state::<DesktopSession>(),
            self.data_dir.clone(),
            "actions.get".into(),
            json!({"actionId": self.action_id}),
            None,
        )
        .await?;
        serde_json::from_value(response.result.ok_or("Download action unavailable")?)
            .map_err(|_| "Invalid download action".into())
    }

    async fn approve(&self, revision: u64, url: Url) -> bool {
        super::daemon_call(
            self.app.state::<DesktopSession>(), self.data_dir.clone(), "actions.approve".into(),
            json!({"actionId": self.action_id, "expectedRevision": revision, "response": {"callbackUrl": url}}),
            Some(Uuid::new_v4().to_string()),
        ).await.is_ok_and(|response| response.error.is_none() && response.result.is_some())
    }

    async fn watch(self, revision: u64, target: Arc<Target>, mut links: mpsc::Receiver<Url>) {
        loop {
            tokio::select! {
                link = links.recv() => {
                    let Some(link) = link else { return };
                    if self.approve(revision, link).await { break; }
                    let Some(window) = self.app.get_webview_window(&self.label) else { return };
                    let _ = window.set_title("MintCat · Nexus Mods — 授权未完成，请重试 / Retry download");
                }
                _ = tokio::time::sleep(Duration::from_secs(3)) => {
                    if self.app.get_webview_window(&self.label).is_none() { return; }
                    if target.expired() || self.app.get_webview_window("main").is_none() { break; }
                    if let Ok(action) = self.action().await {
                        if action.state != ActionState::Pending || action.revision != revision { break; }
                    }
                }
            }
        }
        if let Some(window) = self.app.get_webview_window(&self.label) {
            let _ = window.close();
        }
    }

    async fn open(self, parent: &WebviewWindow) -> Result<(), String> {
        let action = self.action().await?;
        if action.action_id != self.action_id
            || action.kind != "browser-download"
            || action.state != ActionState::Pending
        {
            return Err("Download authorization is no longer pending".into());
        }
        let target = Arc::new(
            serde_json::from_value::<Target>(action.target)
                .map_err(|_| "Invalid download target")?,
        );
        if target.route(&target.authorization_url) != Route::Navigate
            || !target.callback_schemes.iter().any(|s| s == "nxm")
        {
            return Err("Invalid Nexus download page or expired authorization".into());
        }
        if let Some(window) = self.app.get_webview_window(&self.label) {
            let _ = window.unminimize();
            return window.set_focus().map_err(|e| e.to_string());
        }
        let (links, receiver) = mpsc::channel(1);
        let navigation = Interceptor {
            target: target.clone(),
            links,
        };
        let popup = navigation.clone();
        let download = navigation.clone();
        let app = self.app.clone();
        let label = self.label.clone();
        WebviewWindowBuilder::new(
            &self.app,
            &self.label,
            WebviewUrl::External(target.authorization_url.clone()),
        )
        .parent(parent)
        .map_err(|e| e.to_string())?
        .title("MintCat · Nexus Mods — Slow Download")
        .inner_size(1100.0, 760.0)
        .center()
        .focused(true)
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
        .build()
        .map_err(|_| "Could not open Nexus Mods window")?;
        tauri::async_runtime::spawn(self.watch(action.revision, target, receiver));
        Ok(())
    }
}

#[tauri::command]
pub(super) async fn open_nexus_download(
    window: WebviewWindow,
    data_dir: String,
    action_id: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the workbench can open a Nexus download".into());
    }
    let label = format!(
        "nexus-download-{}",
        Uuid::parse_str(&action_id).map_err(|_| "Invalid action ID")?
    );
    Download {
        app: window.app_handle().clone(),
        data_dir,
        action_id,
        label,
    }
    .open(&window)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_stays_inside_and_download_navigation_is_intercepted_only_while_pending() {
        let mut target = Target {
            authorization_url: Url::parse("https://www.nexusmods.com/game/mods/7?file_id=10")
                .unwrap(),
            allowed_navigation_origins: vec![
                "https://www.nexusmods.com".into(),
                "https://users.nexusmods.com".into(),
            ],
            callback_origins: vec!["https://cf-files.nexusmods.com".into()],
            callback_schemes: vec!["nxm".into()],
            expires_at_ms: u64::MAX,
        };
        for (link, route) in [
            ("https://users.nexusmods.com/auth/sign_in", Route::Navigate),
            (
                "https://cf-files.nexusmods.com/cdn/123/7/mod.zip",
                Route::Capture,
            ),
            (
                "nxm://game/mods/7/files/10?key=example&expires=4102444800",
                Route::Capture,
            ),
            ("https://users.nexusmods.com.example.org/", Route::Block),
            ("https://example.com@www.nexusmods.com/", Route::Block),
            ("https://cf-files.nexusmods.com:444/file", Route::Block),
            ("http://www.nexusmods.com/", Route::Block),
            ("tauri://localhost/", Route::Block),
        ] {
            assert_eq!(target.route(&Url::parse(link).unwrap()), route);
        }
        target.expires_at_ms = 1;
        assert_eq!(target.route(&target.authorization_url), Route::Block);
    }
}
