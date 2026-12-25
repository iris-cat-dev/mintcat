use std::{collections::BTreeMap, fs::OpenOptions, io::{self, BufWriter, Write}, path::Path};

use mintcat_loader_ue4ss::DeploymentManifest;
use mintcat_runtime_artifacts::{ArtifactStore, WorkerModuleGrant};
use mintcat_sdk::{ArtifactGrantDescriptor, MAX_WORKER_FRAME_BYTES};
use serde::{Deserialize, Serialize};

use crate::{BuiltGameOutput, DeployPrecondition, GameBuildPlan, GameContractError};

/// Invocation-local progress. Input indices refer to the frozen build order;
/// the host resolves them to mod names rather than accepting worker text.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "stage", content = "index", rename_all = "kebab-case")]
pub enum GameBuildProgress {
    Game,
    Prepare,
    Loader,
    Conflicts,
    Scan(usize),
    Materialize(usize),
    Merge(usize),
    Patch,
    Write,
    Verify,
    Publish,
    Plan,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerInputGrant {
    pub input_id: String,
    pub grant_id: String,
    pub mod_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerGameDependency {
    pub contract_id: String,
    pub contract_version: u64,
    pub package_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerGameBuildRequest {
    pub plan: GameBuildPlan,
    pub dependencies: Vec<WorkerGameDependency>,
    pub base_grant_id: String,
    pub inputs: Vec<WorkerInputGrant>,
    pub patch_package: Option<WorkerModuleGrant>,
    pub patch_archive_path: Option<String>,
    pub resources: Vec<WorkerModuleGrant>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerBuiltOutput {
    pub output: BuiltGameOutput,
    pub grant: ArtifactGrantDescriptor,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerGameBuildResponse {
    pub outputs: Vec<WorkerBuiltOutput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerGameConflict {
    pub relative_path: String,
    pub winner_input_id: String,
    pub shadowed_input_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerGamePreparationResponse {
    pub conflicts: Vec<WorkerGameConflict>,
    pub companion_manifests: Vec<DeploymentManifest>,
    pub grants: Vec<ArtifactGrantDescriptor>,
}

/// Preparation can describe every conflicting game path and every deployment file.
/// The report is consumed under the producing worker's workspace lease.
pub const MAX_PREPARATION_REPORT_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum WorkerGamePreparationResult {
    Report(WorkerGamePreparationReport),
    Inline(WorkerGamePreparationResponse),
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerGamePreparationReport {
    pub preparation_report: ArtifactGrantDescriptor,
}

impl WorkerGamePreparationResponse {
    pub fn into_worker_value(self, store: &ArtifactStore, build_dir: &Path) -> Result<serde_json::Value, GameContractError> {
        struct CountBytes(usize);
        impl io::Write for CountBytes {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.0 += bytes.len();
                Ok(bytes.len())
            }
            fn flush(&mut self) -> io::Result<()> { Ok(()) }
        }

        let mut bytes = CountBytes(0);
        serde_json::to_writer(&mut bytes, &self)?;
        // Leave space for the supervisor's UUID and response envelope.
        if bytes.0 <= MAX_WORKER_FRAME_BYTES - 128 {
            return Ok(serde_json::to_value(self)?);
        }

        let path = build_dir.join("preparation-report.json");
        let input_error = |error: io::Error| GameContractError::Input(Box::new(error));
        let mut file = BufWriter::new(OpenOptions::new().write(true).create_new(true).open(&path).map_err(input_error)?);
        serde_json::to_writer(&mut file, &self)?;
        file.flush().map_err(input_error)?;
        drop(file);
        let artifact_error = |error| GameContractError::Input(Box::new(error));
        let report = store.publish_staged_blob_file(&path, Some("application/json".into())).map_err(artifact_error)?;
        let grant = store.grant_blob(&report).map_err(artifact_error)?;
        Ok(serde_json::to_value(WorkerGamePreparationReport { preparation_report: grant.descriptor.clone() })?)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerGameDeployRequest {
    pub build_plan: GameBuildPlan,
    pub built_outputs: Vec<BuiltGameOutput>,
    pub loader_manifests: Vec<DeploymentManifest>,
    pub preconditions: BTreeMap<String, DeployPrecondition>,
}
