//! TEST-ONLY host for smoke-games.mjs. Uses the production supervisor/SDK and signed
//! package grants, but only isolated synthetic PAKs and non-installable marker ZIPs.
//! Built in the runner's temporary workspace; not a product binary or a game worker.
use std::{fs, io::{Cursor, ErrorKind, Read}, path::Path, sync::Mutex, time::{Duration, SystemTime, UNIX_EPOCH}};

use anyhow::{ensure, Context, Result};
use mintcat_game_api::{
    GameBuildPlan, GameBuildProgress, GameDescriptor, WorkerGameBuildRequest,
    WorkerGameBuildResponse, WorkerGamePreparationResponse, WorkerGamePreparationResult, WorkerInputGrant,
    GAME_ADAPTER_CONTRACT_ID, GAME_ADAPTER_CONTRACT_VERSION, MAX_PREPARATION_REPORT_BYTES,
};
use mintcat_integrator_core::uasset_utils::asset_registry::{AssetRegistry, Writable};
use mintcat_runtime_artifacts::{ArtifactGrant, ArtifactStore};
use mintcat_runtime_kernel::{RuntimeEnvironment, RuntimePaths};
use mintcat_runtime_release::{load_trust_root, read_json, sha256, verify_package, VerificationPolicy};
use mintcat_runtime_supervisor::{Invocation, ModuleSupervisor, SupervisorError};
use mintcat_sdk::{ArtifactRef, ScopedProviderBinding, MAX_WORKER_FRAME_BYTES};
use mintcat_unreal_pak::{PakBuildTarget, PakBundleWriter};
use serde_json::{json, Value};

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let proof = fs::canonicalize(args.next().context("expected one isolated proof directory")?)?;
    ensure!(args.next().is_none(), "expected one isolated proof directory");
    let marker = fs::read_to_string(proof.parent().context("proof parent is absent")?.join("TEST-ONLY"))?;
    ensure!(marker.starts_with("TEST-ONLY MintCat game worker smoke;"), "refusing a non-fixture directory");
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let root = load_trust_root(&proof.join("root.json"), now)?;
    let policy: VerificationPolicy = read_json(&proof.join("policy.json"))?;
    let record = verify_package(&proof.join("package"), &root, &policy)?;
    let scope = record.manifest.contributes["scopeId"].as_str().context("signed game scope absent")?;
    ensure!(matches!(scope, "game:drg" | "game:rogue-core"), "unexpected fixture game scope");
    let trust = root.artifact_trust_store()?.restrict_to_modules([(&record.manifest, &record.signature)])?;
    let runtime = proof.join("worker-runtime-test");
    fs::create_dir(&runtime)?;
    let layout = RuntimePaths::new(runtime.join("state"))?.initialize(RuntimeEnvironment::Test)?;
    let store = ArtifactStore::from_layout(&layout, RuntimeEnvironment::Test,
        &policy.target, &policy.host_api, trust)?;
    let installed = store.publish_module(&proof.join("package/payload"), &record.manifest, &record.signature)?;
    ensure!(installed.digest == record.digest, "installed signed identity differs from checked package");
    let supervisor = ModuleSupervisor::new(store.clone(), "TEST-ONLY-game-worker-proof", &runtime)?;
    let instance = supervisor.activate(ScopedProviderBinding {
        scope_id: scope.into(), contract_id: GAME_ADAPTER_CONTRACT_ID.into(),
        contract_version: GAME_ADAPTER_CONTRACT_VERSION,
        provider_module_id: record.manifest.id.clone(), provider_digest: record.digest.clone(),
    }).await?;
    let workspace = runtime.join("worker-workspaces").join(&instance);
    let result = async {
        let descriptor = &record.manifest.contributes["games"][0];
        let steam = if scope == "game:drg" { "steam" } else { "steam-release" };
        let mut evidence = exercise(&supervisor, &store, scope, &record.digest, descriptor,
            &proof, &workspace, steam).await?;
        if scope == "game:drg" {
            evidence["winGdk"] = exercise(&supervisor, &store, scope, &record.digest, descriptor,
                &proof, &workspace, "xbox").await?;
        }
        Ok::<_, anyhow::Error>(evidence)
    }.await;
    // Always drain our own worker, including after a failed assertion.
    let drained = supervisor.drain_binding(scope, GAME_ADAPTER_CONTRACT_ID, GAME_ADAPTER_CONTRACT_VERSION).await;
    let mut evidence = result?;
    drained?;
    ensure_absent(&workspace)?;
    evidence["instanceId"] = json!(instance);
    evidence["shutdown"] = json!("PASS supervisor drain removed instance workspace");
    fs::write(proof.join("worker-proof.json"), serde_json::to_vec_pretty(&evidence)?)?;
    println!("PASS {scope}: actual signed worker built a synthetic mod PAK with live progress; marker-only patch rejected");
    Ok(())
}

async fn invoke(supervisor: &ModuleSupervisor, scope: &str, method: &str, params: Value,
    grants: &[ArtifactGrant]) -> std::result::Result<Value, SupervisorError> {
    supervisor.invoke(invocation(scope, method, params, grants)).await
}

fn invocation<'a>(scope: &'a str, method: &'a str, params: Value, grants: &'a [ArtifactGrant]) -> Invocation<'a> {
    Invocation {
        scope_id: scope, contract_id: GAME_ADAPTER_CONTRACT_ID,
        contract_version: GAME_ADAPTER_CONTRACT_VERSION, method, params, grants,
        deadline: Duration::from_secs(30),
    }
}

async fn reject_build(supervisor: &ModuleSupervisor, call: Invocation<'_>, workspace: &Path,
    code: &str, message: &str) -> Result<Value> {
    let result = supervisor.invoke_game_build(call, None, |_, _| Ok(())).await;
    ensure_clean_build_workspace(workspace)?;
    rejected(result, code, message)
}

fn ensure_absent(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("inspecting {}", path.display())),
        Ok(_) => anyhow::bail!("private worker data remains at {}", path.display()),
    }
}

fn ensure_clean_build_workspace(workspace: &Path) -> Result<()> {
    ensure_absent(&workspace.join("build"))?;
    ensure!(fs::read_dir(workspace.join("state/cache"))?.next().is_none(),
        "private worker blob directory is not empty");
    let legacy_blobs = workspace.join("state/artifacts/blobs/sha256");
    if legacy_blobs.exists() {
        ensure!(fs::read_dir(legacy_blobs)?.next().is_none(),
            "legacy private worker blob directory is not empty");
    }
    ensure!(fs::read_dir(workspace.join("state/artifacts/staging"))?.next().is_none(),
        "private worker artifact staging directory is not empty");
    Ok(())
}

fn check_preparation(value: Value) -> std::result::Result<(), SupervisorError> {
    let prepared: WorkerGamePreparationResponse = serde_json::from_value(value)
        .map_err(|error| SupervisorError::InvalidOutput(error.to_string()))?;
    if !(prepared.conflicts.is_empty() && prepared.companion_manifests.is_empty() && prepared.grants.is_empty()) {
        return Err(SupervisorError::InvalidOutput(
            "unexpected outputs from single-PAK inspection with UE4SS disabled".into()));
    }
    Ok(())
}

fn rejected(result: std::result::Result<(), SupervisorError>, code: &str, message: &str) -> Result<Value> {
    match result {
        Err(SupervisorError::WorkerApplication { code: actual, message_key, details }) => {
            ensure!(actual == code && details["message"].as_str().is_some_and(|detail| detail.contains(message)),
                "unexpected rejection: {actual} {message_key} {details}; expected {code}: {message}");
            Ok(json!({"status":"PASS", "code":actual, "messageKey":message_key, "details":details}))
        }
        other => anyhow::bail!("expected worker application rejection {code}: {message}; got {other:?}"),
    }
}

fn pak(path: &str, bytes: &[u8]) -> Result<Vec<u8>> {
    let mut writer = PakBundleWriter::new(Cursor::new(Vec::new()), &[], &PakBuildTarget::default())?;
    writer.write_file(path, bytes)?;
    Ok(writer.finish()?.into_inner())
}

/// Two PAKs are sufficient to exceed the control-frame limit without large files.
async fn exercise_large_preparation(supervisor: &ModuleSupervisor, store: &ArtifactStore, scope: &str,
    workspace: &Path, content: &str, base: &ArtifactRef, template: &WorkerGameBuildRequest) -> Result<u64> {
    const PATHS: usize = 11_000;
    const WINNER: &str = "profile-mod:11111111-1111-4111-8111-111111111111";
    const SHADOWED: &str = "profile-mod:22222222-2222-4222-8222-222222222222";
    let path = |index: usize| format!("{content}/Content/Mods/TEST-ONLY/Shared/ConflictingAsset_{index:06}.bin");
    let mut request = template.clone();
    let input = request.plan.ordered_inputs.pop().context("fixture input absent")?;
    request.inputs.clear();
    let base_grant = store.grant_blob(base)?;
    request.base_grant_id = base_grant.descriptor.grant_id.clone();
    let mut grants = vec![base_grant];
    for id in [WINNER, SHADOWED] {
        let mut writer = PakBundleWriter::new(Cursor::new(Vec::new()), &[], &PakBuildTarget::default())?;
        for index in 0..PATHS {
            writer.write_file(&path(index), id.as_bytes())?;
        }
        let mut pak = writer.finish()?;
        pak.set_position(0);
        let artifact = store.publish_blob_reader(&mut pak, Some("application/vnd.unreal.pak".into()))?;
        let grant = store.grant_blob(&artifact)?;
        request.plan.ordered_inputs.push(mintcat_game_api::PlannedGameInput {
            input_id: id.into(), remote_mod_id: id.into(), artifact, ..input.clone()
        });
        request.inputs.push(WorkerInputGrant {
            input_id: id.into(), mod_id: id.into(), grant_id: grant.descriptor.grant_id.clone(),
        });
        grants.push(grant);
    }
    request.plan.plan_hash = mintcat_game_api::build_plan_hash(&request.plan)?;
    let bytes = supervisor.invoke_game_build(invocation(scope, "build.prepare", serde_json::to_value(request)?, &grants),
        None, |value, outputs| {
            let WorkerGamePreparationResult::Report(report) = serde_json::from_value(value)
                .map_err(|error| SupervisorError::InvalidOutput(error.to_string()))? else {
                return Err(SupervisorError::InvalidOutput("large preparation remained inline".into()));
            };
            let grant = report.preparation_report;
            let preparation: WorkerGamePreparationResponse = outputs.read_json(&grant, MAX_PREPARATION_REPORT_BYTES)?;
            if grant.size <= MAX_WORKER_FRAME_BYTES as u64
                || preparation.conflicts.len() != PATHS
                || preparation.conflicts.iter().enumerate().any(|(index, conflict)|
                    conflict.relative_path != path(index) || conflict.winner_input_id != WINNER
                    || conflict.shadowed_input_ids != [SHADOWED])
            {
                return Err(SupervisorError::InvalidOutput("large preparation lost or changed a conflict".into()));
            }
            Ok(grant.size)
        }).await?;
    ensure_clean_build_workspace(workspace)?;
    Ok(bytes)
}

async fn exercise(supervisor: &ModuleSupervisor, store: &ArtifactStore, scope: &str,
    digest: &str, signed_descriptor: &Value, proof: &Path, workspace: &Path, variant_id: &str) -> Result<Value> {
    let described = invoke(supervisor, scope, "describe", json!({}), &[]).await?;
    ensure!(&described == signed_descriptor, "actual worker descriptor differs from its signed game manifest");
    let descriptor: GameDescriptor = serde_json::from_value(described)?;
    let variant = descriptor.variants.iter().find(|variant| variant.variant_id == variant_id)
        .context("signed variant absent")?;
    let selected_root = proof.join("worker-runtime-test").join(format!("TEST-ONLY-{variant_id}"));
    let (installation_root, binaries_path) = if variant_id == "xbox" {
        (selected_root.join("Content"), "FSD/Binaries/WinGDK")
    } else {
        (selected_root.clone(), variant.binaries_relative_path.as_str())
    };
    fs::create_dir_all(installation_root.join(&variant.paks_relative_path))?;
    fs::create_dir_all(installation_root.join(binaries_path))?;
    fs::write(installation_root.join("TEST-ONLY"), "Synthetic registry/PAK layout, NOT a licensed game installation.\n")?;
    let content = if scope == "game:drg" { "FSD" } else { "RogueCore" };
    let mut registry = Vec::new();
    AssetRegistry::empty().write(&mut registry)?;
    let base_path = installation_root.join(&variant.main_pak_relative_path);
    fs::write(&base_path, pak(&format!("{content}/AssetRegistry.bin"), &registry)?)?;
    let base = store.publish_blob_file(&base_path, Some("application/vnd.unreal.pak".into()))?;
    let mod_bytes = pak(&format!("{content}/Content/Mods/TEST-ONLY/payload.bin"), b"TEST-ONLY worker inspection input")?;
    let mod_artifact = store.publish_blob_reader(&mut Cursor::new(mod_bytes), Some("application/vnd.unreal.pak".into()))?;
    let grants = [store.grant_blob(&base)?, store.grant_blob(&mod_artifact)?];
    let hint = json!({"rootPath":installation_root,"variantId":variant.variant_id});
    let discovered = invoke(supervisor, scope, "installation.discover",
        json!({"roots":[{"rootPath":selected_root,"variantId":variant_id}],"includeSteam":false}), &[]).await?;
    let candidates = discovered.as_array().context("discovery did not return an array")?;
    ensure!(candidates.len() == 1 && candidates[0]["gameId"] == scope
        && candidates[0]["variantId"] == variant_id
        && candidates[0]["rootPath"].as_str().is_some_and(|path| {
            Path::new(path).canonicalize().is_ok_and(|root| root == installation_root)
        }), "discovery escaped the isolated fixture hint");
    let installation = invoke(supervisor, scope, "installation.validate", hint, &[]).await?;
    ensure!(installation["fingerprint"] == base.digest, "validated fixture fingerprint differs from host artifact grant");
    let settings = invoke(supervisor, scope, "settings.snapshot",
        json!({"revision":1,"options":{"compression":"none","ue4ssEnabled":false}}), &[]).await?;
    let plan: GameBuildPlan = serde_json::from_value(invoke(supervisor, scope, "build.plan", json!({
        "installation":installation, "profileRevision":1, "moduleLockDigest":digest, "settings":settings,
        "baseGameArtifact":base, "patchResourceLockDigest":digest,
        "orderedInputs":[{"inputId":"TEST-ONLY-input", "displayName":"TEST-ONLY input", "sourceId":"local",
            "remoteGameKey":scope.strip_prefix("game:").context("game scope prefix absent")?,
            "remoteModId":"TEST-ONLY", "format":"pak", "artifact":mod_artifact, "audioOnlyHint":false}]
    }), &[]).await?)?;
    if variant_id == "xbox" {
        ensure!(plan.outputs.iter().any(|output| output.target_relative_path == "FSD/Binaries/WinGDK/d3d9.dll" && output.executable),
            "WinGDK install plan does not deploy the save hook next to the game executable");
    }
    let lease = store.acquire_module(digest)?;
    let package = store.module_worker_grant(&lease)?;
    let archive = mintcat_game_api::bundled_resources(&package.manifest)?.into_iter()
        .find(|resource| descriptor.resources.iter().any(|requirement| !requirement.optional
            && requirement.resource_id == resource.resource_id))
        .and_then(|resource| resource.archive_path).context("signed mandatory patch archive absent")?;
    let params = WorkerGameBuildRequest {
        plan, dependencies: Vec::new(), base_grant_id: grants[0].descriptor.grant_id.clone(),
        inputs: vec![WorkerInputGrant { input_id:"TEST-ONLY-input".into(),
            grant_id:grants[1].descriptor.grant_id.clone(), mod_id:"TEST-ONLY".into() }],
        patch_package: Some(package), patch_archive_path: Some(archive), resources: Vec::new(),
    };
    supervisor.invoke_game_build(invocation(scope, "build.prepare", serde_json::to_value(&params)?, &grants),
        None, |value, _| check_preparation(value)).await?;
    ensure_clean_build_workspace(workspace)?;
    let unauthorized_input = reject_build(supervisor, invocation(scope, "build.prepare",
        serde_json::to_value(&params)?, &grants[..1]), workspace, "GAME_ADAPTER_FAILED", "was not found").await?;
    let mut forged = params.clone();
    let signature = &mut forged.patch_package.as_mut().context("fixture patch absent")?.signature.signature;
    let replacement = if signature.starts_with('A') { "B" } else { "A" };
    signature.replace_range(0..1, replacement);
    let forged_signature = reject_build(supervisor, invocation(scope, "build.execute",
        serde_json::to_value(forged)?, &grants), workspace, "ARTIFACT_UNAVAILABLE", "module signature verification failed").await?;
    let mut wrong_archive = params.clone();
    wrong_archive.patch_archive_path = Some("resources/NOT-SIGNED.zip".into());
    let unsigned_archive = reject_build(supervisor, invocation(scope, "build.execute",
        serde_json::to_value(wrong_archive)?, &grants), workspace,
        "INVALID_ARGUMENT", "patch signed identity or archive differs from plan").await?;
    let marker_rejection = reject_build(supervisor, invocation(scope, "build.execute",
        serde_json::to_value(&params)?, &grants), workspace,
        "GAME_ADAPTER_FAILED", "undeclared patch resource path TEST-ONLY-NOT-INSTALLABLE.txt").await?;

    let patchless_plan: GameBuildPlan = serde_json::from_value(invoke(supervisor, scope, "build.plan", json!({
        "installation":installation, "profileRevision":1, "moduleLockDigest":digest, "settings":settings,
        "baseGameArtifact":base, "patchResourceLockDigest":null, "orderedInputs":params.plan.ordered_inputs,
    }), &[]).await?)?;
    let pack = WorkerGameBuildRequest {
        plan: patchless_plan, patch_package: None, patch_archive_path: None, ..params
    };
    let stages = Mutex::new(Vec::new());
    let report = |progress| {
        stages.lock().unwrap().push(serde_json::from_value::<GameBuildProgress>(progress).unwrap());
    };
    let pack_params = serde_json::to_value(&pack)?;
    supervisor.invoke_game_build(invocation(scope, "build.prepare", pack_params.clone(), &grants),
        Some(&report), |value, _| check_preparation(value)).await?;
    ensure_clean_build_workspace(workspace)?;
    let adopted = supervisor.invoke_game_build(invocation(scope, "build.execute", pack_params, &grants),
        Some(&report), |value, outputs| {
            let built: WorkerGameBuildResponse = serde_json::from_value(value)
                .map_err(|error| SupervisorError::InvalidOutput(error.to_string()))?;
            if variant_id == "xbox" && built.outputs.first().is_some_and(|output|
                output.output.target_relative_path != "FSD/Content/Paks/FSD-WinGDK_Mods.pak") {
                return Err(SupervisorError::InvalidOutput("WinGDK pack used the wrong PAK name".into()));
            }
            let [output]: [_; 1] = built.outputs.try_into()
                .map_err(|_| SupervisorError::InvalidOutput("synthetic mod did not produce exactly one PAK".into()))?;
            let artifact = output.output.artifact;
            if !artifact.verified || output.grant.digest != artifact.digest || output.grant.size != artifact.size {
                return Err(SupervisorError::InvalidOutput("pack output descriptor differs from its artifact".into()));
            }
            let mut adopted = outputs.adopt(&output.grant)?;
            if !adopted.verified || adopted.digest != artifact.digest || adopted.size != artifact.size {
                return Err(SupervisorError::InvalidOutput("pack output does not match its verified artifact".into()));
            }
            adopted.media_type = artifact.media_type;
            Ok(adopted)
        }).await?;
    ensure_clean_build_workspace(workspace)?;
    let large_preparation_bytes = exercise_large_preparation(
        supervisor, store, scope, workspace, content, &base, &pack,
    ).await?;
    let stages = stages.into_inner()?;
    use GameBuildProgress::*;
    ensure!(stages == [Scan(0), Conflicts, Materialize(0), Game, Merge(0), Write, Verify],
        "unexpected pack progress reported by {scope}: {stages:?}");
    let mut bytes = Vec::new();
    store.grant_blob(&adopted)?.open_read()?.read_to_end(&mut bytes)?;
    ensure!(!bytes.is_empty() && bytes.len() as u64 == adopted.size && sha256(&bytes) == adopted.digest,
        "persisted pack bytes do not match the adopted artifact");
    let other_scope = if scope == "game:drg" { "game:rogue-core" } else { "game:drg" };
    ensure!(matches!(invoke(supervisor, other_scope, "describe", json!({}), &[]).await,
        Err(SupervisorError::ProviderUnavailable { .. })), "game provider escaped its activated scope");
    ensure!(matches!(supervisor.invoke_game_build(invocation(other_scope, "build.execute", json!({}), &[]),
        None, |_, _| Ok(())).await, Err(SupervisorError::ProviderUnavailable { .. })),
        "scoped build escaped its activated game scope");
    Ok(json!({
        "testOnly":true, "gameId":scope, "moduleDigest":digest,
        "protocol":"PASS production supervisor validates handshake, manifest identity and health",
        "describe":"PASS exact signed descriptor", "discovery":discovered,
        "installation":"PASS synthetic layout and immutable artifact fingerprint only",
        "planning":"PASS actual worker build.plan with signed resource digest",
        "preparation":"PASS actual worker build.prepare inspects authorized synthetic PAK input; signed patch context transported",
        "largePreparationReportBytes": large_preparation_bytes,
        "unauthorizedInput":unauthorized_input, "forgedResourceSignature":forged_signature,
        "unsignedArchivePath":unsigned_archive, "nonInstallableMarkerArchive":marker_rejection,
        "packOnlyProgress":stages, "packOnlyOutput":adopted,
        "workspaceCleanup":"PASS build staging and private blobs cleared; persisted pack digest verified",
        "scopeIsolation":"PASS unbound other-game invocation denied",
        "realGameInstallInputs":"UNAVAILABLE: licensed game data, authentic integration archives, optional UE4SS assets",
        "deployment":"NOT ATTEMPTED; marker archive rejected and pack-only output stayed outside game files"
    }))
}
