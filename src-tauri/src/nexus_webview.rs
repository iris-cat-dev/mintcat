use percent_encoding::percent_decode_str;
use serde::Deserialize;
use std::{sync::Arc, time::Duration};
use tauri::{
    webview::{DownloadEvent, NewWindowResponse},
    AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tokio::sync::mpsc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTarget {
    domain: String,
    mod_id: u32,
    file_id: u32,
    file_name: Option<String>,
}

impl DownloadTarget {
    fn page_url(&self) -> Result<Url, &'static str> {
        if !matches!(
            self.domain.as_str(),
            "deeprockgalactic" | "deeprockgalacticroguecore"
        ) || self.mod_id == 0
            || self.file_id == 0
        {
            return Err("invalid_target");
        }
        Url::parse(&format!(
            "https://www.nexusmods.com/{}/mods/{}?tab=files&file_id={}",
            self.domain, self.mod_id, self.file_id
        ))
        .map_err(|_| "invalid_target")
    }

    fn allows_page(&self, url: &Url) -> bool {
        if !plain_authority(url) || url.scheme() != "https" {
            return false;
        }
        match url.host_str() {
            Some("users.nexusmods.com") => true,
            Some("www.nexusmods.com" | "nexusmods.com") => {
                let path = url.path().trim_matches('/');
                let path = path.strip_prefix("games/").unwrap_or(path);
                let mut segments = path.split('/');
                segments.next() == Some(self.domain.as_str())
                    && segments.next() == Some("mods")
                    && next_id(&mut segments) == Some(self.mod_id)
                    && match segments.next() {
                        None => true,
                        Some("files") => {
                            next_id(&mut segments) == Some(self.file_id) && segments.next().is_none()
                        }
                        _ => false,
                    }
                    && url.query_pairs().all(|(name, value)| {
                        name != "file_id" || value.parse::<u32>().ok() == Some(self.file_id)
                    })
            }
            _ => false,
        }
    }

    fn matches_download(&self, url: &Url) -> bool {
        if !plain_authority(url) || url.fragment().is_some() {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        match url.scheme() {
            "nxm" if host.eq_ignore_ascii_case(&self.domain) => {
                let Some(mut segments) = url.path_segments() else {
                    return false;
                };
                segments.next() == Some("mods")
                    && next_id(&mut segments) == Some(self.mod_id)
                    && segments.next() == Some("files")
                    && next_id(&mut segments) == Some(self.file_id)
                    && segments.next().is_none()
            }
            "https" if host == "nexus-cdn.com" || host.ends_with(".nexus-cdn.com") => {
                // CDN URLs do not carry a file ID. Only accept the exact archive from files.json.
                let Some(expected) = self.file_name.as_deref() else {
                    return false;
                };
                !expected.is_empty()
                    && url
                        .path_segments()
                        .and_then(|mut path| path.next_back())
                        .is_some_and(|name| percent_decode_str(name).eq(expected.bytes()))
            }
            _ => false,
        }
    }
}

fn plain_authority(url: &Url) -> bool {
    url.username().is_empty() && url.password().is_none() && url.port().is_none()
}

fn next_id<'a>(segments: &mut impl Iterator<Item = &'a str>) -> Option<u32> {
    segments.next()?.parse().ok()
}

struct Capture {
    target: DownloadTarget,
    result: mpsc::Sender<Option<String>>,
}

impl Capture {
    fn intercept(&self, url: &Url) -> bool {
        if self.target.matches_download(url) {
            let _ = self.result.try_send(Some(url.to_string()));
            return false;
        }
        self.target.allows_page(url)
    }
}

#[tauri::command]
pub async fn open_nexus_download_webview(
    app: AppHandle,
    request: DownloadTarget,
) -> Result<String, &'static str> {
    let page = request.page_url()?;
    let script = auto_start_script(&request);
    // A private reply channel per window prevents credentials crossing concurrent requests or
    // reaching event listeners. Even the same file can be requested from two application windows.
    let (result, mut rx) = mpsc::channel(1);
    let capture = Arc::new(Capture {
        target: request,
        result: result.clone(),
    });
    let nav = capture.clone();
    let popup = capture.clone();
    let label = format!("nexus-download-{}", uuid::Uuid::new_v4());
    let popup_app = app.clone();
    let popup_label = label.clone();
    let window = WebviewWindowBuilder::new(&app, label, WebviewUrl::External(page))
        .title("Nexus Mods Download")
        .inner_size(1100.0, 760.0)
        .visible(false)
        .devtools(false)
        .incognito(true)
        .initialization_script(script)
        .on_navigation(move |url| nav.intercept(url))
        .on_new_window(move |url, _| {
            if popup.intercept(&url) {
                let app = popup_app.clone();
                let label = popup_label.clone();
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
                capture.intercept(&url);
            }
            // Never let a remote page write to the downloads folder, even for unmatched files.
            false
        })
        .build()
        .map_err(|_| "open_failed")?;
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = result.try_send(None);
        }
    });
    if window.show().is_err() {
        let _ = window.destroy();
        return Err("open_failed");
    }
    let _ = window.set_focus();
    let response = tokio::time::timeout(Duration::from_secs(120), rx.recv()).await;
    let _ = window.destroy();
    match response {
        Ok(Some(Some(url))) => Ok(url),
        Ok(_) => Err("cancelled"),
        Err(_) => Err("timeout"),
    }
}

// Use the site's normal slow download control, not a second network client or a guessed endpoint.
// Never interact with login, ads, requirements or a different file after an in-page route change.
fn auto_start_script(request: &DownloadTarget) -> String {
    let mut script = format!(
        "(() => {{ const path = '/{}/mods/{}', fileId = '{}';\n",
        request.domain, request.mod_id, request.file_id
    );
    script.push_str(
        r#"
if (window.top !== window || !['www.nexusmods.com', 'nexusmods.com'].includes(location.host)) return;
const deadline = Date.now() + 45000;
function attempt() {
    const current = location.pathname.replace(/\/$/, '').replace(/^\/games\//, '/');
    if (current !== path || new URLSearchParams(location.search).get('file_id') !== fileId) return;
    const visible = element => element.getClientRects().length && getComputedStyle(element).visibility === 'visible';
    const slow = document.querySelector('#slowDownloadButton:not([disabled]):not([aria-disabled="true"])');
    if (slow && visible(slow)) {
        slow.click();
        return;
    }
    if (customElements.get('mod-file-download')) {
        const component = document.querySelector(`mod-file-download[file-id="${fileId}"], mod-file-download[data-file-id="${fileId}"]`);
        if (component && visible(component)) {
            component.dispatchEvent(new CustomEvent('slowDownload', { bubbles: true, composed: true }));
            return;
        }
    }
    if (Date.now() < deadline) setTimeout(attempt, 750);
}
window.addEventListener('DOMContentLoaded', attempt, { once: true });
})();"#,
    );
    script
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> DownloadTarget {
        DownloadTarget {
            domain: "deeprockgalactic".into(),
            mod_id: 42,
            file_id: 123,
            file_name: Some("Mod Name-42-1.zip".into()),
        }
    }

    #[test]
    fn only_navigate_to_the_requested_mod_and_nexus_login() {
        let mut request = target();
        assert!(request.allows_page(&request.page_url().unwrap()));
        for url in [
            "https://www.nexusmods.com/games/deeprockgalactic/mods/42/files/123",
            "https://users.nexusmods.com/auth/sign_in",
        ] {
            assert!(request.allows_page(&Url::parse(url).unwrap()));
        }
        for url in [
            "https://www.nexusmods.com/",
            "http://www.nexusmods.com/deeprockgalactic/mods/42",
            "https://users.nexusmods.com.example.org/",
            "https://www.nexusmods.com/deeprockgalactic/mods/43",
            "https://www.nexusmods.com/deeprockgalactic/mods/42?file_id=123&file_id=124",
            "https://www.nexusmods.com/deeprockgalactic/mods/42/files/124",
            "http://tauri.localhost/",
            "file:///etc/hosts",
        ] {
            assert!(!request.allows_page(&Url::parse(url).unwrap()));
        }
        request.domain = "../other".into();
        assert!(request.page_url().is_err());
    }

    #[test]
    fn nxm_must_identify_the_exact_target() {
        let request = target();
        assert!(request.matches_download(
            &Url::parse("nxm://deeprockgalactic/mods/42/files/123?user_id=1").unwrap()
        ));
        for url in [
            "nxm://deeprockgalacticroguecore/mods/42/files/123",
            "nxm://deeprockgalactic/mods/43/files/123",
            "nxm://deeprockgalactic/mods/42/files/124",
            "nxm://deeprockgalactic/mods/42/files/123/other",
        ] {
            assert!(!request.matches_download(&Url::parse(url).unwrap()));
        }
    }

    #[test]
    fn cdn_requires_trusted_https_and_known_file_name() {
        let mut request = target();
        let cdn = Url::parse("https://a.nexus-cdn.com/games/1/Mod%20Name-42-1.zip").unwrap();
        assert!(request.matches_download(&cdn));
        for url in [
            "http://a.nexus-cdn.com/Mod%20Name-42-1.zip",
            "https://badnexus-cdn.com/Mod%20Name-42-1.zip",
            "https://a.nexus-cdn.com.example.org/Mod%20Name-42-1.zip",
            "https://user@a.nexus-cdn.com/Mod%20Name-42-1.zip",
            "https://a.nexus-cdn.com:8443/Mod%20Name-42-1.zip",
            "https://a.nexus-cdn.com/Other.zip",
        ] {
            assert!(!request.matches_download(&Url::parse(url).unwrap()));
        }
        request.file_name = None;
        assert!(!request.matches_download(&cdn));
    }
}
