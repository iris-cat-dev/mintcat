use super::{retryable_status, NetworkError, NetworkService, Redirect, RoutePolicy};
use reqwest::{header, Method};
use serde::{Deserialize, Serialize};
use std::{borrow::Cow, collections::HashMap};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    State,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestMetadata {
    url: String,
    method: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    policy: RoutePolicy,
    #[serde(default)]
    redirect: Redirect,
    timeout_ms: Option<u64>,
    max_try: Option<u32>,
}

#[derive(Serialize)]
struct ResponseMetadata<'a> {
    status: u16,
    headers: Vec<(&'a str, Cow<'a, str>)>,
}

#[derive(Serialize)]
pub struct RequestError {
    code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
}

impl From<NetworkError> for RequestError {
    fn from(error: NetworkError) -> Self {
        Self {
            code: error.code(),
            status: error.status(),
        }
    }
}

// Both directions use [u32 LE metadata length][UTF-8 JSON metadata][raw body].
fn decode_request(frame: &[u8]) -> Result<(RequestMetadata, &[u8]), NetworkError> {
    let (length, rest) = frame
        .split_first_chunk::<4>()
        .ok_or(NetworkError::InvalidRequest)?;
    let (metadata, body) = rest
        .split_at_checked(u32::from_le_bytes(*length) as usize)
        .ok_or(NetworkError::InvalidRequest)?;
    let metadata = serde_json::from_slice(metadata).map_err(|_| NetworkError::InvalidRequest)?;
    Ok((metadata, body))
}

async fn encode_response(mut response: reqwest::Response) -> Result<Response, NetworkError> {
    // Keep repeated header fields. Fetch hides Set-Cookie and exposes values as byte strings.
    let headers = response
        .headers()
        .iter()
        .filter(|(name, _)| !matches!(name.as_str(), "set-cookie" | "set-cookie2"))
        .map(|(name, value)| {
            let value = match value.to_str() {
                Ok(text) => Cow::Borrowed(text),
                Err(_) => Cow::Owned(value.as_bytes().iter().copied().map(char::from).collect()),
            };
            (name.as_str(), value)
        })
        .collect();
    let metadata = ResponseMetadata {
        status: response.status().as_u16(),
        headers,
    };
    let mut frame = vec![0; 4];
    serde_json::to_writer(&mut frame, &metadata).map_err(|_| NetworkError::Network)?;
    let length = u32::try_from(frame.len() - 4).map_err(|_| NetworkError::Network)?;
    frame[..4].copy_from_slice(&length.to_le_bytes());
    if let Some(size) = response.content_length() {
        frame.reserve(size.min(1024 * 1024) as usize);
    }
    // A truncated error page must not turn a known 401/403/404 into a
    // retryable transport failure that forwards the request to the relay.
    let status = response.status();
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        if status.is_client_error() {
            NetworkError::Http(status.as_u16())
        } else {
            error.into()
        }
    })? {
        frame.extend_from_slice(&chunk);
    }
    Ok(Response::new(frame))
}

#[tauri::command]
pub async fn network_request(
    network: State<'_, NetworkService>,
    request: Request<'_>,
) -> Result<Response, RequestError> {
    let InvokeBody::Raw(frame) = request.body() else {
        return Err(NetworkError::InvalidRequest.into());
    };
    let (meta, body) = decode_request(frame)?;
    let method = match meta.method.as_str() {
        "GET" if body.is_empty() => Method::GET,
        "HEAD" if body.is_empty() => Method::HEAD,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        "OPTIONS" => Method::OPTIONS,
        _ => return Err(NetworkError::InvalidRequest.into()),
    };
    let mut headers: header::HeaderMap = (&meta.headers)
        .try_into()
        .map_err(|_| NetworkError::InvalidRequest)?;
    // Routing, HTTP framing and proxy credentials belong to the native client.
    for name in [
        header::HOST,
        header::CONTENT_LENGTH,
        header::TRANSFER_ENCODING,
        header::CONNECTION,
        header::UPGRADE,
        header::PROXY_AUTHORIZATION,
        header::COOKIE,
    ] {
        if headers.contains_key(name) {
            return Err(NetworkError::InvalidRequest.into());
        }
    }
    if let Some(value) = headers.get_mut(header::AUTHORIZATION) {
        value.set_sensitive(true);
    }
    if let Some(value) = headers.get_mut("apikey") {
        value.set_sensitive(true);
    }
    let reject_redirect = matches!(meta.redirect, Redirect::Error);
    let transfer = network.request(
        method,
        &meta.url,
        meta.policy,
        meta.redirect,
        meta.timeout_ms,
        meta.max_try,
    )?;
    transfer
        .run(|mut request, last| {
            for (name, value) in &headers {
                request = request.header(name, value);
            }
            if !body.is_empty() {
                request = request.body(body.to_vec());
            }
            async move {
                let response = request.send().await?;
                let status = response.status().as_u16();
                if (reject_redirect && matches!(status, 301 | 302 | 303 | 307 | 308))
                    || (!last && retryable_status(status))
                {
                    return Err(NetworkError::Http(status));
                }
                encode_response(response).await
            }
        })
        .await
        .map_err(RequestError::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::{InvokeResponseBody, IpcResponse};

    #[test]
    fn request_frame_keeps_multipart_bytes_out_of_json() {
        let metadata = r#"{"method":"POST","url":"https://example.org/备份","headers":{"content-type":"multipart/form-data; boundary=test"},"redirect":"error","maxTry":1}"#;
        let body = b"--test\r\n\x00\xff\r\n--test--\r\n";
        let mut frame = (metadata.len() as u32).to_le_bytes().to_vec();
        frame.extend_from_slice(metadata.as_bytes());
        frame.extend_from_slice(body);
        let (meta, bytes) = decode_request(&frame).unwrap();
        assert_eq!(bytes, body);
        assert_eq!(
            meta.headers["content-type"],
            "multipart/form-data; boundary=test"
        );
        assert!(matches!(meta.redirect, Redirect::Error));
        assert!(matches!(meta.policy, RoutePolicy::Direct));
        assert_eq!(meta.max_try, Some(1));
        assert!(decode_request(&frame[..3]).is_err());
        assert!(decode_request(&frame[..metadata.len()]).is_err());
    }

    #[tokio::test]
    async fn response_frame_preserves_http_errors_and_binary_body() {
        let response = tauri::http::Response::builder()
            .status(422)
            .header("x-example", "one")
            .header("x-example", "two")
            .header("set-cookie", "session=test")
            .body(vec![0u8, 255])
            .unwrap();
        let ipc = encode_response(response.into()).await.unwrap();
        let InvokeResponseBody::Raw(frame) = ipc.body().unwrap() else {
            panic!("expected binary IPC");
        };
        let (len, rest) = frame.split_first_chunk::<4>().unwrap();
        let (metadata, body) = rest.split_at(u32::from_le_bytes(*len) as usize);
        assert_eq!(body, &[0, 255]);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(metadata).unwrap(),
            serde_json::json!({"status": 422, "headers": [["x-example", "one"], ["x-example", "two"]]})
        );
    }

    #[tokio::test]
    async fn interrupted_forbidden_body_keeps_the_non_retryable_status() {
        let body = reqwest::Body::wrap_stream(futures::stream::iter([
            Ok(bytes::Bytes::from_static(b"den")),
            Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof)),
        ]));
        let response = tauri::http::Response::builder()
            .status(403)
            .body(body)
            .unwrap();
        assert!(matches!(
            encode_response(response.into()).await,
            Err(NetworkError::Http(403))
        ));
    }
}
