use std::{
    io::{self, Read},
    path::Path,
    process::Stdio,
    time::Duration,
};

use anyhow::{ensure, Context};
use mintcat_feature_backup::MaintenanceGate;
use mintcat_sdk::{decode_request_value, AppError, ValidatedRequest};
use serde_json::{json, Value};
use tokio::{io::AsyncWriteExt, process::Command, sync::Semaphore};

use super::{
    application::failure, internal_error, library_error, rpc_id_string, DaemonState, Principal,
};

const MAX_REQUEST: usize = 1024 * 1024;
// Avoid a pack reading another write's staging area and bound concurrent parser memory.
static WORKER: Semaphore = Semaphore::const_new(1);

type Reply = Result<Value, (String, String)>;

// Malformed cooked data can panic, exhaust the parser stack or never return. Execute one
// request in a disposable copy of mintcatd; no shell, provider arguments or workspace tools.
pub fn run_worker(data_dir: &Path) -> anyhow::Result<()> {
    let (envelope, main_pak, agent): (Value, Option<(String, String)>, bool) =
        serde_json::from_reader(io::stdin().lock().take(MAX_REQUEST as u64 + 1))?;
    let request = decode_request_value(envelope).map_err(|error| anyhow::anyhow!(error.message))?;
    ensure!(
        request.descriptor.method.starts_with("drg."),
        "not an authoring request"
    );
    let archive = main_pak
        .as_ref()
        .map(|(root, path)| (Path::new(root), path.as_str()));
    let reply: Reply =
        mintcat_mod_authoring::execute(data_dir, &request, archive, agent).map_err(|error| {
            let code = match error.downcast_ref::<io::Error>().map(io::Error::kind) {
                Some(io::ErrorKind::NotFound) => "NOT_FOUND",
                Some(io::ErrorKind::AlreadyExists) => "CONFLICT",
                Some(io::ErrorKind::PermissionDenied) => "PERMISSION_DENIED",
                _ => "INVALID_ARGUMENT",
            };
            (
                code.to_owned(),
                format!("{error:#}").chars().take(1024).collect(),
            )
        });
    serde_json::to_writer(io::stdout().lock(), &reply)?;
    Ok(())
}

async fn worker(data: &Path, payload: &[u8]) -> anyhow::Result<Reply> {
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg("--data-dir")
        .arg(data)
        .arg("drg-worker")
        .env("TOKIO_WORKER_THREADS", "1")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = command.spawn()?;
    child
        .stdin
        .take()
        .context("missing worker input")?
        .write_all(payload)
        .await?;
    let output = child.wait_with_output().await?;
    if !output.status.success() {
        return Ok(Err((
            "INVALID_ARGUMENT".into(),
            "DRG parser stopped; check the file format and size".into(),
        )));
    }
    Ok(serde_json::from_slice(&output.stdout)?)
}

pub(super) async fn handle(
    state: &DaemonState,
    request: ValidatedRequest,
    principal: Principal,
) -> Result<Value, Box<AppError>> {
    let id = rpc_id_string(&request.envelope.id);
    let params = &request.envelope.params;
    let agent = principal == Principal::Agent;
    if agent && params.get("workspace").is_some() {
        return Err(failure(
            &id,
            "PERMISSION_DENIED",
            "drg.workspace_override",
            json!({}),
        ));
    }
    let _permit = WORKER
        .acquire()
        .await
        .expect("authoring semaphore is never closed");
    let _admission = if request.descriptor.classification == "mutation" {
        Some(
            MaintenanceGate::enter_mutation(&state.layout)
                .map_err(|_| failure(&id, "RESOURCE_BUSY", "runtime.maintenance", json!({})))?,
        )
    } else {
        None
    };
    let main_pak = if let Some(key) = params.get("installationId").and_then(Value::as_str) {
        let installation = state
            .library
            .registered_installation(&state.library_authorization, key)
            .map_err(|error| Box::new(library_error(&id, error)))?;
        if installation.game_id != "game:drg" {
            return Err(failure(
                &id,
                "PERMISSION_DENIED",
                "drg.installation",
                json!({}),
            ));
        }
        Some((installation.root_path, installation.main_pak_relative_path))
    } else {
        None
    };
    let payload = serde_json::to_vec(&(&request.envelope, main_pak, agent))
        .map_err(|error| Box::new(internal_error(&id, error.to_string())))?;
    if payload.len() > MAX_REQUEST {
        return Err(failure(
            &id,
            "INVALID_ARGUMENT",
            "drg.request_size",
            json!({"maxBytes":MAX_REQUEST}),
        ));
    }
    let deadline = Duration::from_millis(request.envelope.deadline_ms);
    let reply = tokio::time::timeout(deadline, worker(&state.layout.data_dir, &payload))
        .await
        .map_err(|_| failure(&id, "DEADLINE_EXCEEDED", "drg.timeout", json!({})))?
        .map_err(|error| Box::new(internal_error(&id, error.to_string())))?;
    reply
        .map_err(|(code, message)| failure(&id, &code, "drg.authoring", json!({"message":message})))
}
