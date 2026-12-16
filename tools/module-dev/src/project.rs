use std::{collections::BTreeSet, fs, io::{self, Cursor, Read, Write}, path::{Path, PathBuf}, process::Command};
use mintcat_runtime_artifacts::module_signing_digest;
use mintcat_runtime_release::{key_id, read_json, read_signing_key, validate_game_manifest, VerificationPolicy};
use mintcat_sdk::{ModuleFile, ModuleManifest};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

type Result<T, E = Box<dyn std::error::Error>> = std::result::Result<T, E>;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Project {
    manifest: ModuleManifest,
    policy: VerificationPolicy,
    worker_binary: String,
}

fn executable_paths(manifest: &mut ModuleManifest, worker: &str) -> Result<BTreeSet<String>> {
    let mut paths: BTreeSet<String> = manifest.files.iter().filter(|file| file.executable).map(|file| file.path.clone()).collect();
    paths.insert(worker.into());
    if let Some(resources) = manifest.contributes.get("bundledResources") {
        for resource in resources.as_array().ok_or("bundledResources must be an array")? {
            if let Some(bindings) = resource.get("deploymentBindings") {
                for binding in bindings.as_array().ok_or("deploymentBindings must be an array")? {
                    let target = binding.get("targetRelativePath").and_then(serde_json::Value::as_str).ok_or("deployment binding target is missing")?;
                    let source = binding.get("packagePath").and_then(serde_json::Value::as_str).ok_or("deployment binding source is missing")?;
                    if target.rsplit_once('.').is_some_and(|(_, extension)| extension.eq_ignore_ascii_case("dll") || extension.eq_ignore_ascii_case("exe")) {
                        paths.insert(source.into());
                    }
                }
            }
        }
    }
    for file in &mut manifest.files {
        if paths.contains(&file.path) { file.executable = true; }
    }
    Ok(paths)
}

fn file_identity(path: &Path) -> Result<(u64, String)> {
    let mut file = fs::File::open(path)?;
    let size = file.metadata()?.len();
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 8192];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 { break; }
        hash.update(&buffer[..count]);
    }
    Ok((size, format!("sha256:{:x}", hash.finalize())))
}

fn copy_resources(source: &Path, destination: &Path) -> Result<()> {
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let output = destination.join(entry.file_name());
        if kind.is_dir() {
            fs::create_dir(&output)?;
            copy_resources(&entry.path(), &output)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), output)?;
        } else {
            return Err("game resources must be regular files or directories, never symlinks".into());
        }
    }
    Ok(())
}

fn files(root: &Path, directory: &Path, out: &mut Vec<ModuleFile>, executables: &BTreeSet<String>) -> Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_dir() {
            files(root, &path, out, executables)?;
        } else if kind.is_file() {
            let relative = path.strip_prefix(root)?.to_str().ok_or("non-UTF8 resource path")?.replace('\\', "/");
            let executable = executables.contains(&relative);
            #[cfg(unix)] {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(if executable { 0o755 } else { 0o644 }))?;
            }
            let (size, sha256) = file_identity(&path)?;
            out.push(ModuleFile { executable, path: relative, size, sha256 });
        } else {
            return Err("game payload must contain only regular files".into());
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ue4ssPackage {
    archive: Ue4ssArchive,
    resource_version: String,
    files: Vec<String>,
}

#[derive(Deserialize)]
struct Ue4ssArchive {
    size: u64,
    sha256: String,
}

fn add_ue4ss(path: &Path, payload: &Path, manifest: &mut ModuleManifest) -> Result<()> {
    if !matches!(manifest.contributes["scopeId"].as_str(), Some("game:drg" | "game:rogue-core"))
        || manifest.target != "x86_64-pc-windows-msvc" {
        return Err("the pinned UE4SS archive is for Windows x64 Deep Rock Galactic and Rogue Core".into());
    }
    let resources = manifest.contributes["bundledResources"].as_array_mut()
        .ok_or("game project has no bundled resource list")?;
    if resources.iter().any(|resource| resource["resourceId"] == "resource.ue4ss") {
        return Err("game project already declares a bundled UE4SS resource".into());
    }
    let spec: Ue4ssPackage = serde_json::from_str(include_str!("../../../modules/loader-ue4ss/ue4ss-package.json"))?;
    // Hash and extract the same bounded snapshot before it can enter the signed payload.
    let mut bytes = Vec::with_capacity(spec.archive.size as usize);
    fs::File::open(path)?.take(spec.archive.size + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != spec.archive.size || format!("{:x}", Sha256::digest(&bytes)) != spec.archive.sha256 {
        return Err("UE4SSL ZIP does not match the pinned size and SHA-256".into());
    }
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))?;
    let mut bindings = Vec::with_capacity(spec.files.len());
    for target in spec.files {
        let mut entry = archive.by_name(&target)?;
        if !entry.is_file() {
            return Err(format!("UE4SSL ZIP entry must be a file: {target}").into());
        }
        let package_path = format!("resources/ue4ss/{target}");
        let destination = payload.join(&package_path);
        fs::create_dir_all(destination.parent().ok_or("UE4SS resource parent is absent")?)?;
        let mut output = fs::OpenOptions::new().write(true).create_new(true).open(destination)?;
        io::copy(&mut entry, &mut output)?;
        bindings.push(json!({"packagePath": package_path, "targetRelativePath": target}));
    }
    resources.push(json!({
        "resourceId": "resource.ue4ss", "version": spec.resource_version, "deploymentBindings": bindings,
    }));
    Ok(())
}

type PakSyncInputs<'a> = ((&'a Path, &'a str), (&'a Path, &'a str));

fn read_reviewed_pe(path: &Path, sha256: &str, label: &str) -> Result<Vec<u8>> {
    const MAX_PE_BYTES: u64 = 8 * 1024 * 1024;
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(MAX_PE_BYTES + 1).read_to_end(&mut bytes)?;
    if !bytes.starts_with(b"MZ") || bytes.len() as u64 > MAX_PE_BYTES
        || !format!("{:x}", Sha256::digest(&bytes)).eq_ignore_ascii_case(sha256)
    {
        return Err(format!("PakSync {label} does not match the reviewed SHA-256 or PE file limits").into());
    }
    Ok(bytes)
}

fn add_paksync(
    ((dll_path, dll_sha), (helper_path, helper_sha)): PakSyncInputs<'_>,
    payload: &Path,
    manifest: &mut ModuleManifest,
) -> Result<()> {
    if manifest.contributes["scopeId"] != "game:drg" || manifest.target != "x86_64-pc-windows-msvc" {
        return Err("PakSync requires the Windows x64 Deep Rock Galactic package".into());
    }
    let dll = read_reviewed_pe(dll_path, dll_sha, "DLL")?;
    let helper = read_reviewed_pe(helper_path, helper_sha, "helper")?;
    let config = format!(
        "dry_run=false\nenable_detours=true\nmanaged_paks=true\nhost_manifest_timeout_ms=60000\nhelper_sha256={}\n",
        helper_sha.to_ascii_lowercase(),
    );

    let mut bindings = Vec::new();
    for (name, bytes) in [
        ("main.dll", dll.as_slice()),
        ("paksync-room.exe", helper.as_slice()),
        ("enabled.txt", &[]),
        ("config/paksync.ini", config.as_bytes()),
    ] {
        let target = format!("ue4ss/mods/UE4SSL.PakSync/{name}");
        let package_path = format!("resources/paksync/{target}");
        let destination = payload.join(&package_path);
        fs::create_dir_all(destination.parent().ok_or("PakSync resource parent is absent")?)?;
        fs::OpenOptions::new().write(true).create_new(true).open(destination)?.write_all(bytes)?;
        bindings.push(json!({"packagePath": package_path, "targetRelativePath": target}));
    }
    manifest.contributes["bundledResources"].as_array_mut().ok_or("bundledResources must be an array")?
        .push(json!({"resourceId": "resource.drg.paksync", "version": "1.2.0", "deploymentBindings": bindings}));
    Ok(())
}

fn add_drg_wingdk_hook(directory: &Path, target_directory: &Path, manifest: &ModuleManifest, payload: &Path) -> Result<()> {
    let resource = manifest.contributes["bundledResources"].as_array()
        .and_then(|resources| resources.iter().find(|resource| resource["resourceId"] == "resource.drg.patch"))
        .ok_or("DRG project has no declared patch resource")?;
    let archive = resource["archivePath"].as_str().ok_or("DRG project has no declared patch archive")?;
    // Keep the standard missing-payload diagnostic; never build a hook without the base patch.
    let archive = payload.join(archive);
    if !archive.try_exists()? {
        return Ok(());
    }
    let hook = directory.join("wingdk-hook");
    let build = target_directory.join("drg-wingdk-hook");
    // The game is x64, even when hosted by a worker compiled for a different architecture.
    let target = if manifest.target == "x86_64-pc-windows-gnu" {
        manifest.target.as_str()
    } else {
        "x86_64-pc-windows-msvc"
    };
    let status = Command::new("cargo")
        .args(["build", "--locked", "--release", "--lib", "--target", target, "--target-dir"])
        .arg(&build)
        .arg("--manifest-path")
        .arg(hook.join("Cargo.toml"))
        .status()?;
    if !status.success() {
        return Err("DRG WinGDK hook build failed; diagnostics are above".into());
    }
    let dll_path = build.join(target).join("release/d3d9.dll");
    mintcat_runtime_release::validate_native_payload(&dll_path, target)?;
    let mut dll = fs::File::open(dll_path)?;
    let archive = fs::OpenOptions::new().read(true).write(true).open(archive)?;
    let mut archive = zip::ZipWriter::new_append(archive)?;
    archive.start_file("DLLs/d3d9.dll", zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated))?;
    io::copy(&mut dll, &mut archive)?;
    archive.finish()?;

    let licenses = payload.join("resources/licenses");
    fs::create_dir_all(&licenses)?;
    fs::copy(hook.join("LICENSES.txt"), licenses.join("drg-wingdk-hook.txt"))?;
    Ok(())
}

fn build(
    directory: &Path, target: Option<&str>, patch_archive: Option<&Path>,
    ue4ss_archive: Option<&Path>, paksync: Option<PakSyncInputs<'_>>,
) -> Result<(Project, tempfile::TempDir)> {
    let directory = directory.canonicalize()?;
    let manifest_path = directory.join("Cargo.toml");
    let mut project: Project = read_json(&directory.join("module-project.json"))?;
    if let Some(target) = target {
        project.manifest.target = target.into();
        project.policy.target = target.into();
    } else if project.manifest.target == "host" {
        project.manifest.target = target_lexicon::HOST.to_string();
        project.policy.target = project.manifest.target.clone();
    }
    let triple = project.manifest.target.parse::<target_lexicon::Triple>().map_err(|error| error.to_string())?;
    if triple.to_string() != project.manifest.target || triple.operating_system == target_lexicon::OperatingSystem::Unknown || triple.architecture == target_lexicon::Architecture::Unknown {
        return Err("a canonical complete target triple is required".into());
    }
    if project.worker_binary.is_empty() || !project.worker_binary.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte)) {
        return Err("workerBinary must name the game's Cargo binary".into());
    }
    let component = project.manifest.components.iter_mut().find(|component| component.runtime == "worker").ok_or("game requires its worker component")?;
    let previous_entry = component.entry.clone();
    if previous_entry.contains('/') || previous_entry.contains('\\') || previous_entry == ".." { return Err("worker entry must be a simple filename".into()); }
    let windows = project.manifest.target.contains("windows");
    let stem = previous_entry.strip_suffix(".exe").unwrap_or(&previous_entry);
    let worker = format!("{stem}{}", if windows { ".exe" } else { "" });
    component.entry = worker.clone();
    for file in &mut project.manifest.files { if file.path == previous_entry { file.path = worker.clone(); } }
    let mut executables = executable_paths(&mut project.manifest, &worker)?;
    validate_game_manifest(&project.manifest)?;
    project.policy.validate(&project.manifest)?;
    let metadata = Command::new("cargo").args(["metadata", "--locked", "--no-deps", "--format-version", "1", "--manifest-path"]).arg(&manifest_path).output()?;
    if !metadata.status.success() { return Err(String::from_utf8_lossy(&metadata.stderr).into_owned().into()); }
    let metadata: serde_json::Value = serde_json::from_slice(&metadata.stdout)?;
    let target_directory = PathBuf::from(metadata["target_directory"].as_str().ok_or("Cargo metadata lacks target_directory")?);
    let status = Command::new("cargo").args(["build", "--locked", "--release", "--bin", &project.worker_binary, "--manifest-path"]).arg(&manifest_path).args(["--target", &project.manifest.target]).status()?;
    if !status.success() { return Err("game worker build failed; diagnostics are above".into()); }
    let staging = target_directory.join("game-payloads");
    fs::create_dir_all(&staging)?;
    let payload = tempfile::Builder::new().prefix("game-").tempdir_in(staging)?;
    let resources = directory.join("payload");
    if resources.exists() {
        let metadata = fs::symlink_metadata(&resources)?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() { return Err("game resources must be a real directory".into()); }
        copy_resources(&resources, payload.path())?;
    }
    if let Some(archive) = patch_archive {
        let [binding] = project.manifest.contributes["bundledResources"].as_array()
            .map(Vec::as_slice).unwrap_or_default() else {
            return Err("patch override requires exactly one bundled resource".into());
        };
        let path = binding["archivePath"].as_str().ok_or("project has no declared patch archive")?;
        // validate_game_manifest already checked that this path is portable and declared.
        let destination = payload.path().join(path);
        fs::create_dir_all(destination.parent().ok_or("patch archive parent is absent")?)?;
        fs::copy(archive, destination)?;
    }
    if windows && project.manifest.contributes["scopeId"] == "game:drg" {
        add_drg_wingdk_hook(&directory, &target_directory, &project.manifest, payload.path())?;
    }
    if let Some(archive) = ue4ss_archive {
        add_ue4ss(archive, payload.path(), &mut project.manifest)?;
    }
    if let Some(inputs) = paksync {
        add_paksync(inputs, payload.path(), &mut project.manifest)?;
    }
    if ue4ss_archive.is_some() || paksync.is_some() {
        executables = executable_paths(&mut project.manifest, &worker)?;
    }
    let executable = format!("{}{}", project.worker_binary, if windows { ".exe" } else { "" });
    fs::copy(target_directory.join(&project.manifest.target).join("release").join(executable), payload.path().join(&worker))?;
    project.manifest.files.clear();
    files(payload.path(), payload.path(), &mut project.manifest.files, &executables)?;
    project.manifest.files.sort_by(|left, right| left.path.cmp(&right.path));
    project.policy.validate(&project.manifest)?;
    validate_game_manifest(&project.manifest)?;
    module_signing_digest(payload.path(), &project.manifest)?;
    mintcat_runtime_release::validate_component_payloads(payload.path(), &project.manifest)?;
    Ok((project, payload))
}

pub fn check(directory: &Path, target: Option<&str>) -> Result<()> {
    let (project, _payload) = build(directory, target, None, None, None)?;
    println!("{}", serde_json::to_string_pretty(&json!({"game": project.manifest, "policy": project.policy, "status": "validated-build-and-payload"}))?);
    Ok(())
}

pub fn pack(
    directory: &Path, target: Option<&str>, key: &Path, output: &Path,
    patch_archive: Option<&Path>, ue4ss_archive: Option<&Path>, paksync: Option<PakSyncInputs<'_>>,
) -> Result<()> {
    let (project, payload) = build(directory, target, patch_archive, ue4ss_archive, paksync)?;
    mintcat_runtime_artifacts::validate_production_origin(&project.manifest)?;
    let key = read_signing_key(key)?;
    let record = mintcat_runtime_release::pack(payload.path(), project.manifest, &key_id(&key.verifying_key()), &key, &project.policy, output)?;
    println!("{}", serde_json::to_string_pretty(&record)?);
    Ok(())
}
