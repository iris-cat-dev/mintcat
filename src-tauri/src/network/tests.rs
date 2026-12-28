use super::*;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::mpsc,
};

// Only the loopback forward proxy receives traffic, including relay attempts.
async fn proxy() -> (String, mpsc::UnboundedReceiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let mut stream = BufReader::new(stream);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            let path = line.split_whitespace().nth(1).unwrap().to_owned();
            loop {
                line.clear();
                if stream.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
                    break;
                }
            }
            let status = if path.ends_with("/missing") {
                404
            } else if path.contains("/proxy/") {
                200
            } else {
                503
            };
            tx.send(path).unwrap();
            let response = format!(
                "HTTP/1.1 {status} Reply\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        }
    });
    (format!("http://{address}"), rx)
}

#[tokio::test]
async fn relay_and_retry_share_a_budget_and_proxy_changes_apply_to_new_transfers() {
    let service = NetworkService::default();
    let (first, mut first_hits) = proxy().await;
    service.state().pool.manual_proxy = Some(first);
    service.state().routing.origin = "http://relay.invalid";
    let url = "http://assets.invalid/file";
    assert_eq!(service.update_asset(url).await.unwrap(), "ok");
    assert_eq!(first_hits.try_recv().unwrap(), url);
    assert_eq!(
        first_hits.try_recv().unwrap(),
        "http://relay.invalid/proxy/http://assets.invalid/file"
    );

    let (second, mut second_hits) = proxy().await;
    service.state().pool.manual_proxy = Some(second);
    let missing = "http://assets.invalid/missing";
    let error = service.update_asset(missing).await.unwrap_err();
    assert_eq!(error.status(), Some(404));
    assert_eq!(second_hits.try_recv().unwrap(), missing);
    assert!(second_hits.try_recv().is_err());
    assert!(first_hits.try_recv().is_err());
}

#[tokio::test]
async fn an_uncertain_write_is_never_replayed_even_with_a_retry_budget() {
    let service = NetworkService::default();
    let (address, mut hits) = proxy().await;
    service.state().pool.manual_proxy = Some(address);
    let url = "http://backup.invalid/upload";
    let transfer = service
        .request(
            Method::POST,
            url,
            RoutePolicy::Direct,
            Redirect::Error,
            None,
            Some(3),
        )
        .unwrap();
    let result = transfer
        .run(|request, _| async move { successful(request.send().await?) })
        .await;
    assert!(matches!(result, Err(NetworkError::Http(503))));
    assert_eq!(hits.try_recv().unwrap(), url);
    assert!(hits.try_recv().is_err());
}

#[test]
fn forced_modes_do_not_fall_back_or_relay_private_targets() {
    let public = Url::parse("https://translate.googleapis.com/translate").unwrap();
    let own = Url::parse("https://api.v1st.net/proxy/https://example.org").unwrap();
    let mut routing = Routing::default();
    routing.mode = RelayMode::Enabled;
    assert!(routing.use_relay(&public, RoutePolicy::External, 1));
    assert!(routing.use_relay(&public, RoutePolicy::External, 2));
    assert!(!routing.use_relay(&own, RoutePolicy::External, 1));
    assert!(!routing.use_relay(&public, RoutePolicy::Direct, 2));
    routing.mode = RelayMode::Disabled;
    assert!(!routing.use_relay(&public, RoutePolicy::External, 2));
}
