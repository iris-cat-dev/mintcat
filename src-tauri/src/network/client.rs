use super::{system_proxy, NetworkError, Redirect};
use reqwest::{Client, Proxy};
use std::{borrow::Cow, time::Duration};

/// The two redirect policies cannot share a reqwest client. A proxy change
/// invalidates both pools, without interrupting transfers already in progress.
#[derive(Default)]
pub(super) struct ClientPool {
    pub manual_proxy: Option<String>,
    active_proxy: Option<String>,
    follow: Option<Client>,
    private: Option<Client>,
}

impl ClientPool {
    pub fn proxy(&self) -> Option<Cow<'_, str>> {
        let proxy = self
            .manual_proxy
            .as_deref()
            .map(Cow::Borrowed)
            .or_else(|| system_proxy::get_system_proxy_url().map(Cow::Owned))?;
        // reqwest accepts host:port, but Tauri Updater requires an absolute URL.
        if proxy.contains("://") {
            Some(proxy)
        } else {
            Some(Cow::Owned(format!("http://{proxy}")))
        }
    }

    pub fn client(&mut self, redirect: Redirect) -> Result<Client, NetworkError> {
        let proxy = self.proxy();
        if self.active_proxy.as_deref() != proxy.as_deref() {
            self.active_proxy = proxy.map(Cow::into_owned);
            self.follow = None;
            self.private = None;
        }
        let slot = match redirect {
            Redirect::Follow => &mut self.follow,
            Redirect::Error => &mut self.private,
        };
        if let Some(client) = slot {
            return Ok(client.clone());
        }
        let mut builder = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(10)
            .pool_idle_timeout(Duration::from_secs(90))
            .referer(false)
            .retry(reqwest::retry::never())
            .no_proxy();
        if let Some(url) = self.active_proxy.as_deref() {
            builder = builder.proxy(Proxy::all(url).map_err(|_| NetworkError::InvalidProxy)?);
        }
        if matches!(redirect, Redirect::Error) {
            builder = builder.redirect(reqwest::redirect::Policy::none());
        }
        let client = builder.build()?;
        *slot = Some(client.clone());
        Ok(client)
    }
}
