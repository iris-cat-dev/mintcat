use std::{sync::Arc, time::Duration};

use mintcat_feature_backup::MaintenanceGate;
use mintcat_runtime_broker::{
    BrokerError, CancellationToken, CredentialBinding, CredentialPlacement, CredentialRef,
    NetworkBroker, NetworkRequest, Origin,
};
use mintcat_sdk::{AppError, ApplicationCommand, SupporterStatusResult};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;

use super::{application::failure, DaemonState};

const MIGRATION: &str = "CREATE TABLE supporter_account (
    slot INTEGER PRIMARY KEY CHECK (slot = 1), credential_ref TEXT
);";

#[derive(Clone, Copy, Debug)]
pub(super) enum SupporterError {
    InvalidInput,
    Rejected,
    Unavailable,
    Storage,
    Busy,
}

impl SupporterError {
    fn report(self, id: &str) -> Box<AppError> {
        let (code, key) = match self {
            Self::InvalidInput => ("INVALID_ARGUMENT", "supporter.token_format"),
            Self::Rejected => ("SUPPORTER_INVALID", "supporter.token_rejected"),
            Self::Unavailable => (
                "SUPPORTER_UNAVAILABLE",
                "supporter.verification_unavailable",
            ),
            Self::Storage => ("SUPPORTER_STORAGE", "supporter.credential_storage"),
            Self::Busy => ("RESOURCE_BUSY", "runtime.maintenance"),
        };
        failure(id, code, key, json!({}))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortalStatus {
    vip_status: Option<PortalVipStatus>,
    vip_expiration_time: Option<String>,
}

#[derive(Deserialize)]
enum PortalVipStatus {
    Active,
    Expired,
    None,
}

fn status(status: &str, expires_at: Option<String>) -> SupporterStatusResult {
    SupporterStatusResult {
        status: status.to_owned(),
        expires_at,
    }
}

async fn verify(
    broker: &NetworkBroker,
    endpoint: Url,
    reference: CredentialRef,
) -> Result<SupporterStatusResult, SupporterError> {
    let allowed = vec![Origin::from_url(&endpoint).map_err(|_| SupporterError::Unavailable)?];
    let mut request = NetworkRequest::get("mintcat-supporter", endpoint, allowed.clone());
    request.credential = Some(CredentialBinding {
        reference,
        placement: CredentialPlacement::Bearer,
        allowed_origins: allowed,
    });
    request.timeout = Duration::from_secs(12);
    request.max_response_bytes = 16 * 1024;
    request.max_redirects = 0;
    request.accept_http_errors = true;
    let response = broker
        .execute(&request, &CancellationToken::default())
        .await
        .map_err(|error| match error {
            BrokerError::CredentialUnavailable(_) => SupporterError::Rejected,
            BrokerError::CredentialStore => SupporterError::Storage,
            _ => SupporterError::Unavailable,
        })?;
    match response.status {
        401 | 403 => return Err(SupporterError::Rejected),
        200 => {}
        _ => return Err(SupporterError::Unavailable),
    }
    let portal: PortalStatus =
        serde_json::from_slice(&response.body).map_err(|_| SupporterError::Unavailable)?;
    let vip = match portal.vip_status {
        Some(PortalVipStatus::Active) => "active",
        Some(PortalVipStatus::Expired) => "expired",
        Some(PortalVipStatus::None) | None => "non-supporter",
    };
    let expires_at = portal
        .vip_expiration_time
        .filter(|date| date.len() <= 100 && !date.is_empty());
    Ok(status(vip, expires_at))
}

fn connection(
    state: &DaemonState,
) -> Result<std::sync::MutexGuard<'_, rusqlite::Connection>, SupporterError> {
    let database = state.jobs.database();
    database
        .apply_migration("runtime.supporter", 1, MIGRATION)
        .map_err(|_| SupporterError::Storage)?;
    database.connection().map_err(|_| SupporterError::Storage)
}

fn parse_reference(raw: String) -> Result<CredentialRef, SupporterError> {
    serde_json::from_value(Value::String(raw)).map_err(|_| SupporterError::Storage)
}

// A NULL row records an explicit sign-out and suppresses the legacy import fallback.
fn slot(db: &rusqlite::Connection) -> Result<Option<Option<CredentialRef>>, SupporterError> {
    let row: Option<Option<String>> = db
        .query_row(
            "SELECT credential_ref FROM supporter_account WHERE slot = 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| SupporterError::Storage)?;
    row.map(|value| value.map(parse_reference).transpose())
        .transpose()
}

pub(super) fn credential_ref(state: &DaemonState) -> Result<Option<CredentialRef>, SupporterError> {
    let saved = {
        let db = connection(state)?;
        slot(&db)?
    };
    if let Some(reference) = saved {
        return Ok(reference);
    }
    state
        .library
        .legacy_credential_refs()
        .map_err(|_| SupporterError::Storage)?
        .into_iter()
        .find(|(provider, _)| provider == "mintcat")
        .map(|(_, reference)| parse_reference(reference))
        .transpose()
}

fn save_slot(state: &DaemonState, reference: Option<&CredentialRef>) -> Result<(), SupporterError> {
    let _admission =
        MaintenanceGate::enter_mutation(&state.layout).map_err(|_| SupporterError::Busy)?;
    let mut db = connection(state)?;
    let transaction = db.transaction().map_err(|_| SupporterError::Storage)?;
    let previous = slot(&transaction)?.flatten();
    transaction
        .execute(
            "INSERT INTO supporter_account (slot, credential_ref) VALUES (1, ?1)
         ON CONFLICT (slot) DO UPDATE SET credential_ref = excluded.credential_ref",
            [reference.map(CredentialRef::as_str)],
        )
        .map_err(|_| SupporterError::Storage)?;
    transaction.commit().map_err(|_| SupporterError::Storage)?;
    drop(db);
    if let Some(previous) = previous {
        let _ = state.credential_vault.delete(&previous);
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(
    run: impl FnOnce() -> Result<T, SupporterError> + Send + 'static,
) -> Result<T, SupporterError> {
    tokio::task::spawn_blocking(run)
        .await
        .map_err(|_| SupporterError::Storage)?
}

async fn execute(
    state: &Arc<DaemonState>,
    command: &ApplicationCommand,
    endpoint: Url,
) -> Result<SupporterStatusResult, SupporterError> {
    let _account_operation = state.supporter_lock.lock().await;
    match command {
        ApplicationCommand::SupporterStatus(_) => {
            let owner = Arc::clone(state);
            let Some(reference) = blocking(move || credential_ref(&owner)).await? else {
                return Ok(status("signed-out", None));
            };
            match verify(&state.network_broker, endpoint, reference).await {
                Err(SupporterError::Rejected) => Ok(status("invalid", None)),
                result => result,
            }
        }
        ApplicationCommand::SupporterSignIn(input) => {
            let secret = super::sources::parse_secret_input(&input.secret)
                .map_err(|_| SupporterError::InvalidInput)?;
            let vault = state.credential_vault.clone();
            let reference =
                blocking(move || vault.store(secret).map_err(|_| SupporterError::Storage)).await?;
            let verified = verify(&state.network_broker, endpoint, reference.clone()).await;
            let owner = Arc::clone(state);
            blocking(move || {
                let result = verified.and_then(|verified| {
                    save_slot(&owner, Some(&reference))?;
                    Ok(verified)
                });
                if result.is_err() {
                    let _ = owner.credential_vault.delete(&reference);
                }
                result
            })
            .await
        }
        ApplicationCommand::SupporterSignOut(_) => {
            let owner = Arc::clone(state);
            blocking(move || save_slot(&owner, None)).await?;
            Ok(status("signed-out", None))
        }
        _ => unreachable!("supporter command dispatch"),
    }
}

pub(super) async fn handle(
    state: &Arc<DaemonState>,
    command: &ApplicationCommand,
    id: &str,
) -> Result<Value, Box<AppError>> {
    let mut endpoint = Url::parse(super::MINTCAT_API_ORIGIN).expect("valid MintCat API origin");
    endpoint.set_path("/v1/validate-access-token");
    let result = execute(state, command, endpoint)
        .await
        .map_err(|error| error.report(id))?;
    serde_json::to_value(result).map_err(|_| SupporterError::Storage.report(id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{BoundDaemon, RuntimeEnvironment, RuntimePaths};
    use mintcat_sdk::{SupporterSignInParams, SupporterSignOutParams, SupporterStatusParams};
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
    };

    #[tokio::test]
    async fn failed_replacement_keeps_the_verified_account_until_sign_out() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Url::parse(&format!(
            "http://{}/v1/validate-access-token",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let server = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                let mut authorization = String::new();
                assert!(stream.read_line(&mut line).await.unwrap() > 0);
                assert!(line.starts_with("GET /v1/validate-access-token "));
                loop {
                    line.clear();
                    if stream.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':') {
                        if name.eq_ignore_ascii_case("authorization") {
                            authorization = value.trim().to_owned();
                        }
                    }
                }
                let (http_status, body) = match authorization.as_str() {
                    "Bearer active-fixture" => (
                        "200 OK",
                        r#"{"vipStatus":"Active","vipExpirationTime":"2037-04-02T00:00:00Z"}"#,
                    ),
                    "Bearer expired-fixture" => (
                        "200 OK",
                        r#"{"vipStatus":"Expired","vipExpirationTime":"2020-04-02T00:00:00Z"}"#,
                    ),
                    "Bearer unavailable-fixture" => ("503 Service Unavailable", "{}"),
                    _ => ("401 Unauthorized", "{}"),
                };
                let response = format!("HTTP/1.1 {http_status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                stream
                    .get_mut()
                    .write_all(response.as_bytes())
                    .await
                    .unwrap();
            }
        });

        let sandbox = tempfile::tempdir().unwrap();
        let paths = RuntimePaths::new(sandbox.path().join("data")).unwrap();
        let daemon = BoundDaemon::bind(&paths, RuntimeEnvironment::Test).unwrap();
        let check = ApplicationCommand::SupporterStatus(SupporterStatusParams {});
        let login = |secret: &str| {
            ApplicationCommand::SupporterSignIn(SupporterSignInParams {
                secret: secret.into(),
            })
        };
        let result = execute(&daemon.state, &login("active-fixture"), endpoint.clone())
            .await
            .unwrap();
        assert_eq!(result.status, "active");
        assert_eq!(result.expires_at.as_deref(), Some("2037-04-02T00:00:00Z"));
        for (secret, expected) in [
            ("wrong-fixture", "SUPPORTER_INVALID"),
            ("unavailable-fixture", "SUPPORTER_UNAVAILABLE"),
        ] {
            let error = execute(&daemon.state, &login(secret), endpoint.clone())
                .await
                .unwrap_err()
                .report("test");
            assert_eq!(error.code, expected);
            assert_eq!(
                execute(&daemon.state, &check, endpoint.clone())
                    .await
                    .unwrap()
                    .status,
                "active"
            );
        }
        let expired = execute(&daemon.state, &login("expired-fixture"), endpoint.clone())
            .await
            .unwrap();
        assert_eq!(expired.status, "expired");
        let logout = ApplicationCommand::SupporterSignOut(SupporterSignOutParams {});
        execute(&daemon.state, &logout, endpoint.clone())
            .await
            .unwrap();
        drop(daemon);

        let reopened = BoundDaemon::bind(&paths, RuntimeEnvironment::Test).unwrap();
        assert_eq!(
            execute(&reopened.state, &check, endpoint)
                .await
                .unwrap()
                .status,
            "signed-out"
        );
        server.abort();
    }
}
