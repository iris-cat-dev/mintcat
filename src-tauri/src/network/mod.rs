//! One HTTP transport for the desktop process. A forward proxy affects every
//! client; the MintCat relay only rewrites opted-in external destinations.
mod client;
mod error;
pub mod request;
mod system_proxy;
#[cfg(test)]
mod tests;
mod transfer;

use client::ClientPool;
use reqwest::{Method, Url};
use serde::{Deserialize, Serialize};
use std::{sync::Mutex, time::Duration};
use tauri::State;

pub use error::NetworkError;
pub use transfer::{retryable_status, Transfer};

const REQUEST_MS: u64 = 5_000;
const MANIFEST_MS: u64 = 30_000;
const DOWNLOAD_SECS: u64 = 300;
const BACKUP_MS: u64 = 60_000;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoutePolicy {
    #[default]
    Direct,
    External,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Redirect {
    #[default]
    Follow,
    Error,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelayMode {
    #[default]
    Auto,
    Enabled,
    Disabled,
}

const ORIGINS: [&str; 2] = ["https://api.v1st.net", "https://api.mintcat.work"];

#[derive(Clone, Copy)]
struct Routing {
    mode: RelayMode,
    origin: &'static str,
}

impl Default for Routing {
    fn default() -> Self {
        Self {
            mode: RelayMode::Auto,
            origin: ORIGINS[1],
        }
    }
}

impl Routing {
    fn use_relay(self, url: &Url, policy: RoutePolicy, attempt: u32) -> bool {
        if matches!(policy, RoutePolicy::Direct)
            || ORIGINS
                .iter()
                .any(|origin| origin.strip_prefix("https://") == url.host_str())
        {
            return false;
        }
        match self.mode {
            RelayMode::Auto => attempt > 1,
            RelayMode::Enabled => true,
            RelayMode::Disabled => false,
        }
    }
}

#[derive(Default)]
struct NetworkState {
    pool: ClientPool,
    routing: Routing,
}

#[derive(Default)]
pub struct NetworkService(Mutex<NetworkState>);

impl NetworkService {
    fn state(&self) -> std::sync::MutexGuard<'_, NetworkState> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn request(
        &self,
        method: Method,
        url: &str,
        policy: RoutePolicy,
        redirect: Redirect,
        timeout_ms: Option<u64>,
        max_try: Option<u32>,
    ) -> Result<Transfer, NetworkError> {
        let url = Url::parse(url.trim()).map_err(|_| NetworkError::InvalidRequest)?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(NetworkError::InvalidRequest);
        }
        let attempts = if matches!(method, Method::GET | Method::HEAD) {
            max_try.unwrap_or(2).max(1)
        } else {
            // A failed write may already have committed. Never replay its body.
            1
        };
        let mut state = self.state();
        Ok(Transfer {
            client: state.pool.client(redirect)?,
            method,
            url,
            routing: state.routing,
            policy,
            budget: Duration::from_millis(timeout_ms.unwrap_or(REQUEST_MS)),
            attempts,
            streaming: false,
        })
    }

    pub fn download(
        &self,
        url: &str,
        timeout_secs: Option<u64>,
        retry_count: Option<u32>,
    ) -> Result<Transfer, NetworkError> {
        let mut transfer = self.request(
            Method::GET,
            url,
            RoutePolicy::External,
            Redirect::Follow,
            Some(timeout_secs.unwrap_or(DOWNLOAD_SECS).saturating_mul(1000)),
            Some(retry_count.unwrap_or(3).saturating_add(1)),
        )?;
        transfer.streaming = true;
        // Signed Nexus file URLs authorize a specific user. Never forward them to the MintCat relay.
        if crate::nexus_download::is_nexus_cdn(&transfer.url) {
            transfer.policy = RoutePolicy::Direct;
        }
        Ok(transfer)
    }

    /// Updates are verified by their installer before activation. Keep the
    /// response buffer intact rather than copying the full archive into a Vec.
    pub async fn update_asset(&self, url: &str) -> Result<bytes::Bytes, NetworkError> {
        self.download(url, None, None)?
            .run(|request, _| async move {
                let response = successful(request.send().await?)?;
                Ok(response.bytes().await?)
            })
            .await
    }

    pub fn signed_backup(&self, url: &Url) -> Result<Transfer, NetworkError> {
        self.request(
            Method::GET,
            url.as_str(),
            RoutePolicy::Direct,
            Redirect::Error,
            Some(BACKUP_MS),
            Some(1),
        )
    }
}

pub fn successful(response: reqwest::Response) -> Result<reqwest::Response, NetworkError> {
    if response.status().is_success() {
        Ok(response)
    } else {
        Err(NetworkError::Http(response.status().as_u16()))
    }
}

#[tauri::command]
pub fn set_network_proxy(state: State<'_, NetworkService>, proxy: Option<String>) {
    state.state().pool.manual_proxy = proxy.filter(|s| !s.trim().is_empty());
}

#[tauri::command]
pub fn set_network_route(
    state: State<'_, NetworkService>,
    mode: Option<RelayMode>,
    origin: Option<String>,
) -> Result<(), &'static str> {
    let mut state = state.state();
    if let Some(origin) = origin {
        state.routing.origin = ORIGINS
            .into_iter()
            .find(|&value| value == origin)
            .ok_or("Invalid API origin")?;
    }
    if let Some(mode) = mode {
        state.routing.mode = mode;
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy: Option<String>,
    timeout: u64,
    download_timeout: u64,
}

#[tauri::command]
pub fn updater_options(state: State<'_, NetworkService>) -> UpdaterOptions {
    UpdaterOptions {
        proxy: state.state().pool.proxy().map(|proxy| proxy.into_owned()),
        timeout: MANIFEST_MS,
        download_timeout: DOWNLOAD_SECS * 1000,
    }
}

#[tauri::command]
pub async fn fetch_update_manifest(
    state: State<'_, NetworkService>,
    url: String,
) -> Result<Vec<serde_json::Value>, String> {
    // This manifest supplies the expected hashes. Do not let the same relay
    // provide both the trust metadata and the binary it authenticates.
    let transfer = state
        .request(
            Method::GET,
            &url,
            RoutePolicy::Direct,
            Redirect::Follow,
            Some(MANIFEST_MS),
            None,
        )
        .map_err(|e| e.to_string())?;
    let bytes = transfer
        .run(|request, _| async move {
            let response = successful(
                request
                    .header(reqwest::header::ACCEPT, "application/json")
                    .send()
                    .await?,
            )?;
            Ok(response.bytes().await?)
        })
        .await
        .map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|_| "Invalid update manifest".to_string())
}
