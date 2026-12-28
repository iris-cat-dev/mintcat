use super::{NetworkError, RoutePolicy, Routing};
use rand::Rng;
use reqwest::{Client, Method, RequestBuilder, Url};
use std::{future::Future, time::Duration};
use tokio::time::{sleep, timeout, Instant};

pub fn retryable_status(status: u16) -> bool {
    matches!(status, 408 | 500 | 502 | 503 | 504)
}

impl NetworkError {
    fn retryable(&self) -> bool {
        match self {
            Self::Network | Self::Timeout => true,
            Self::Http(status) => retryable_status(*status),
            _ => false,
        }
    }
}

/// A single budget, including route changes, response reads and backoff.
/// A file can stream for the entire budget; a short request reserves time
/// for a second route even if the first one hangs.
pub struct Transfer {
    pub(super) client: Client,
    pub(super) method: Method,
    pub(super) url: Url,
    pub(super) routing: Routing,
    pub(super) policy: RoutePolicy,
    pub(super) budget: Duration,
    pub(super) attempts: u32,
    pub(super) streaming: bool,
}

impl Transfer {
    pub async fn run<T, F, Fut>(&self, mut perform: F) -> Result<T, NetworkError>
    where
        F: FnMut(RequestBuilder, bool) -> Fut,
        Fut: Future<Output = Result<T, NetworkError>>,
    {
        timeout(self.budget, async {
            let start = Instant::now();
            let mut attempt = 1;
            loop {
                let last = attempt == self.attempts;
                let remaining = self.budget.saturating_sub(start.elapsed());
                let request_timeout = if self.streaming || last {
                    remaining
                } else {
                    remaining / (self.attempts - attempt + 1)
                };
                let relay = self.routing.use_relay(&self.url, self.policy, attempt);
                let url = if relay {
                    Url::parse(&format!("{}/proxy/{}", self.routing.origin, self.url))
                        .map_err(|_| NetworkError::InvalidRequest)?
                } else {
                    self.url.clone()
                };
                let request = self
                    .client
                    .request(self.method.clone(), url)
                    .timeout(request_timeout);
                match perform(request, last).await {
                    Err(error) if !last && error.retryable() => {
                        log::debug!(
                            "[network] {} attempt={attempt} relay={relay} retry: {error}",
                            self.method
                        );
                        let base_ms = 150u64 << (attempt - 1).min(4);
                        let delay = rand::thread_rng().gen_range(base_ms..=base_ms * 2);
                        sleep(Duration::from_millis(delay).min(remaining / 8)).await;
                        attempt += 1;
                    }
                    result => return result,
                }
            }
        })
        .await
        .map_err(|_| NetworkError::Timeout)?
    }
}
