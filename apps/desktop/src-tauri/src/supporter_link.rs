use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

use mintcat_sdk::JsonRpcResponse;
use serde_json::json;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State, Url, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;

const LINK_READY: &str = "mintcat-supporter-link-ready";
const EXPIRED: &str = "SUPPORTER_LINK_EXPIRED";
const COPY_MISMATCH: &str = "SUPPORTER_LINK_COPY_MISMATCH";
const CLIPBOARD_ERROR: &str = "SUPPORTER_LINK_CLIPBOARD";
const LINK_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_TOKEN_LEN: usize = 32_768;
type Fingerprint = [u8; 32];

#[derive(Default)]
pub(super) struct SupporterLink(Mutex<Option<Pending>>);

struct Pending {
    fingerprint: Fingerprint,
    expires: Instant,
}

fn fingerprint(token: &str) -> Option<Fingerprint> {
    if token.is_empty()
        || token.len() > MAX_TOKEN_LEN
        || !token.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
    {
        return None;
    }
    Some(Sha256::digest(token.as_bytes()).into())
}

fn parse_callback(raw: &str) -> Option<Fingerprint> {
    if !raw.starts_with("mintcat://oauth/callback?") || raw.len() > MAX_TOKEN_LEN * 3 + 128 {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if url.fragment().is_some() {
        return None;
    }
    let mut platform = None;
    let mut token = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "platform" if platform.is_none() => platform = Some(value == "mintcat"),
            "access_token" if token.is_none() => token = Some(fingerprint(&value)?),
            "platform" | "access_token" | "error" | "code" => return None,
            _ => {}
        }
    }
    if platform == Some(true) {
        token
    } else {
        None
    }
}

impl SupporterLink {
    fn stage(&self, fingerprint: Fingerprint, now: Instant) -> Result<(), &'static str> {
        *self.0.lock().map_err(|_| EXPIRED)? = Some(Pending {
            fingerprint,
            expires: now + LINK_TTL,
        });
        Ok(())
    }

    fn pending(&self, now: Instant) -> bool {
        self.0
            .lock()
            .is_ok_and(|pending| pending.as_ref().is_some_and(|link| now < link.expires))
    }

    fn discard(&self) {
        if let Ok(mut pending) = self.0.lock() {
            *pending = None;
        }
    }

    fn confirm(&self, copied: &str, now: Instant) -> Result<(), &'static str> {
        let proof = fingerprint(copied.trim());
        let mut pending = self.0.lock().map_err(|_| EXPIRED)?;
        let Some(link) = pending.as_ref().filter(|link| now < link.expires) else {
            *pending = None;
            return Err(EXPIRED);
        };
        if proof != Some(link.fingerprint) {
            return Err(COPY_MISMATCH);
        }
        // The legacy portal does not bind its callback to our session with OAuth state.
        // Require independent confirmation from the key the user copied on the portal.
        *pending = None;
        Ok(())
    }
}

pub(super) fn receive(app: &AppHandle, urls: impl IntoIterator<Item = impl AsRef<str>>) -> bool {
    let Some(fingerprint) = urls
        .into_iter()
        .find_map(|url| parse_callback(url.as_ref()))
    else {
        return false;
    };
    if app
        .state::<SupporterLink>()
        .stage(fingerprint, Instant::now())
        .is_err()
    {
        return false;
    }
    focus_main(app);
    let _ = app.emit_to("main", LINK_READY, ());
    true
}

pub(super) fn focus_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[tauri::command]
pub(super) fn supporter_link_pending(link: State<'_, SupporterLink>) -> bool {
    link.pending(Instant::now())
}

#[tauri::command]
pub(super) fn supporter_link_discard(link: State<'_, SupporterLink>) {
    link.discard();
}

#[tauri::command]
pub(super) async fn supporter_link_confirm(
    window: WebviewWindow,
    link: State<'_, SupporterLink>,
    data_dir: String,
) -> Result<JsonRpcResponse, String> {
    if !link.pending(Instant::now()) {
        return Err(EXPIRED.into());
    }
    let text = window
        .clipboard()
        .read_text()
        .map_err(|_| CLIPBOARD_ERROR)?;
    link.confirm(&text, Instant::now())?;
    super::daemon_call(
        window.state(),
        data_dir,
        "supporter.signIn".into(),
        json!({"secret": text.trim()}),
        Some(uuid::Uuid::new_v4().to_string()),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_mintcat_callback_can_offer_one_unambiguous_key() {
        assert_eq!(
            parse_callback("mintcat://oauth/callback?platform=mintcat&access_token=key%2Bvalue%3D"),
            fingerprint("key+value=")
        );
        for invalid in [
            "https://oauth/callback?platform=mintcat&access_token=key",
            "mintcat://oauth/other/../callback?platform=mintcat&access_token=key",
            "mintcat://oauth/callback?platform=mod.io&access_token=key",
            "mintcat://oauth/callback?platform=mintcat&platform=nexusmods&access_token=key",
            "mintcat://oauth/callback?platform=mintcat&access_token=one&access_token=two",
            "mintcat://oauth/callback?platform=mintcat&access_token=key%0Aval",
            "mintcat://oauth/callback?platform=mintcat&access_token=key#error",
            "mintcat://oauth/callback?platform=mintcat&code=key",
        ] {
            assert!(parse_callback(invalid).is_none());
        }
    }

    #[test]
    fn an_unbound_callback_needs_matching_clipboard_proof_and_cannot_be_reused() {
        let link = SupporterLink::default();
        let now = Instant::now();
        assert_eq!(link.confirm("real-portal-key", now), Err(EXPIRED));
        link.stage(fingerprint("other-account-key").unwrap(), now)
            .unwrap();
        assert_eq!(link.confirm("real-portal-key", now), Err(COPY_MISMATCH));
        link.stage(fingerprint("real-portal-key").unwrap(), now)
            .unwrap();
        assert_eq!(
            link.confirm("wrong-clipboard-content", now),
            Err(COPY_MISMATCH)
        );
        assert_eq!(link.confirm("real-portal-key\n", now), Ok(()));
        assert_eq!(link.confirm("real-portal-key", now), Err(EXPIRED));
        link.stage(fingerprint("real-portal-key").unwrap(), now)
            .unwrap();
        assert_eq!(
            link.confirm("real-portal-key", now + LINK_TTL),
            Err(EXPIRED)
        );
    }
}
