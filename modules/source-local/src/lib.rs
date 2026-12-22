use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, Write},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use mintcat_runtime_artifacts::{digest_reader, ArtifactError, ArtifactStore};
use mintcat_runtime_broker::{
    interaction_binding, AuthorizedDirectory, AuthorizedFile, BrokerError, DirectorySelectionRequest, DirectorySnapshot,
    FileSelectionRequest, InputSnapshotLimits, InteractionClient, InteractionContext,
};
use mintcat_runtime_kernel::{KernelDatabase, KernelDatabaseError};
use mintcat_sdk::{
    ActionRequired, ArtifactRef, ModRef, DIRECTORY_SNAPSHOT_MAGIC, DIRECTORY_SNAPSHOT_MEDIA_TYPE,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use thiserror::Error;
use uuid::Uuid;
use zip::ZipArchive;

mod fingerprints;
pub use fingerprints::ChangedPaths;
use fingerprints::{directory_stamps, file_stamp, path_key, Fingerprint, Fingerprints};

pub const SOURCE_ID: &str = "local";
const ALLOWED_FILE_EXTENSIONS: &[&str] = &["pak", "zip", "js", "dll", "exe", "so", "dylib"];

#[derive(Debug, Clone, Copy)]
pub struct LocalImportLimits {
    pub max_input_bytes: u64,
    pub max_entries: u64,
    pub max_entry_bytes: u64,
    pub max_expanded_bytes: u64,
    pub max_compression_ratio: u64,
    pub max_path_depth: u32,
}

impl Default for LocalImportLimits {
    fn default() -> Self {
        Self {
            max_input_bytes: 2 * 1024 * 1024 * 1024,
            max_entries: 20_000,
            max_entry_bytes: 2 * 1024 * 1024 * 1024,
            max_expanded_bytes: 8 * 1024 * 1024 * 1024,
            max_compression_ratio: 1_000,
            max_path_depth: 64,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum LocalInputKind {
    Pak,
    ZipArchive,
    JavaScript,
    NativeBinary,
    UnpackedDirectory,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "kebab-case")]
pub enum LocalContentKind {
    UnrealAssets,
    Pak,
    ZipArchive,
    JavaScript,
    NativeBinary,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalInputRisk {
    pub script_files: u64,
    pub native_binary_files: u64,
    pub requires_approval: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalImport {
    pub mod_ref: ModRef,
    pub display_name: String,
    pub input_kind: LocalInputKind,
    pub content_kinds: Vec<LocalContentKind>,
    pub risk: LocalInputRisk,
    pub entry_count: u64,
    pub expanded_bytes: u64,
    pub artifact: ArtifactRef,
    #[serde(skip)]
    pub source_path: PathBuf,
}

#[derive(Debug, Error)]
pub enum LocalSourceError {
    #[error(transparent)]
    Broker(#[from] BrokerError),
    #[error(transparent)]
    Artifact(#[from] ArtifactError),
    #[error(transparent)]
    Kernel(#[from] KernelDatabaseError),
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    #[error("local input changed while its immutable snapshot was created")]
    InputChanged,
    #[error("local input I/O failed: {0}")]
    Io(#[from] io::Error),
    #[error("unsupported local input: {0}")]
    Unsupported(String),
    #[error("unsafe local input path: {0}")]
    UnsafePath(String),
    #[error("local input exceeds its resource limit: {0}")]
    ResourceLimit(String),
    #[error("local archive is invalid: {0}")]
    InvalidArchive(String),
}

#[derive(Clone)]
pub struct LocalSource {
    artifacts: ArtifactStore,
    interactions: InteractionClient,
    limits: LocalImportLimits,
    // Advisory only. Packaging always opens and verifies the actual bytes.
    observed: Arc<Fingerprints>,
    #[cfg(test)]
    comparison_opens: Arc<std::sync::atomic::AtomicUsize>,
}

impl LocalSource {
    pub fn new(
        artifacts: ArtifactStore,
        interactions: InteractionClient,
        limits: LocalImportLimits,
        database: KernelDatabase,
    ) -> Result<Self, LocalSourceError> {
        validate_limits(limits)?;
        Ok(Self {
            artifacts,
            interactions,
            limits,
            observed: Arc::new(Fingerprints::open(database)?),
            #[cfg(test)]
            comparison_opens: Arc::default(),
        })
    }

    /// Persist all observations from a check or build in one transaction.
    pub fn flush_fingerprints(&self) -> Result<(), LocalSourceError> {
        self.observed.flush()
    }

    pub fn request_file_input(
        &self,
        job_id: &str,
        context: &InteractionContext,
        purpose: impl Into<String>,
    ) -> Result<ActionRequired, LocalSourceError> {
        Ok(self.interactions.request_file_selection(
            job_id,
            context,
            FileSelectionRequest {
                purpose: purpose.into(),
                allowed_extensions: ALLOWED_FILE_EXTENSIONS
                    .iter()
                    .map(|extension| (*extension).to_owned())
                    .collect(),
            },
        )?)
    }

    pub fn request_directory_input(
        &self,
        job_id: &str,
        context: &InteractionContext,
        purpose: impl Into<String>,
    ) -> Result<ActionRequired, LocalSourceError> {
        Ok(self.interactions.request_directory_selection(
            job_id,
            context,
            DirectorySelectionRequest {
                purpose: purpose.into(),
            },
        )?)
    }

    pub fn import_file(
        &self,
        action: &ActionRequired,
        remote_game_key: &str,
    ) -> Result<LocalImport, LocalSourceError> {
        validate_game_key(remote_game_key)?;
        let selected = self
            .interactions
            .consume_selected_file(&action.action_id, &interaction_binding(action))?;
        let name = display_name(selected.file_name());
        let path = selected.path().to_owned();
        let (kind, artifact) = self.snapshot_file(selected, false)?;
        let inspection = self.inspect_file(kind, &artifact)?;
        Ok(build_import(remote_game_key, name, kind, inspection, artifact, path))
    }

    /// Snapshot a previously authorized source without changing its original import.
    /// Only a missing source falls back to the imported copy.
    pub fn resnapshot(
        &self,
        path: PathBuf,
        directory: bool,
        imported_digest: &str,
    ) -> Result<Option<ArtifactRef>, LocalSourceError> {
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                self.observed.forget(path_key(&path));
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
            Ok(_) => {}
        }
        let artifact = if directory {
            self.snapshot_directory(AuthorizedDirectory::reopen(path)?)?.1
        } else {
            let (kind, artifact) = self.snapshot_file(AuthorizedFile::reopen(path)?, true)?;
            if artifact.digest == imported_digest {
                return Ok(Some(artifact));
            }
            self.inspect_file(kind, &artifact)?;
            artifact
        };
        Ok(Some(artifact))
    }

    /// Check against the last install without publishing artifacts. Only a missing
    /// original yields `None`. An event invalidates even a matching metadata stamp.
    pub fn matches_snapshot(
        &self, path: &Path, directory: bool, expected: &ArtifactRef, changes: Option<&ChangedPaths>,
    ) -> Result<Option<bool>, LocalSourceError> {
        let key = path_key(path);
        let result = self.compare_snapshot(key, path, directory, expected, changes);
        if !matches!(result, Ok(Some(_))) {
            self.observed.forget(key);
        }
        result
    }

    fn compare_snapshot(
        &self, key: [u8; 32], path: &Path, directory: bool, expected: &ArtifactRef, changes: Option<&ChangedPaths>,
    ) -> Result<Option<bool>, LocalSourceError> {
        let metadata = match fs::symlink_metadata(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            result => result?,
        };
        let (stamp, listing) = if directory {
            let listing = AuthorizedDirectory::reopen(path.to_owned())?.inventory(self.snapshot_limits())?;
            let (stamp, layout) = directory_stamps(&listing);
            (stamp, Some((listing, layout)))
        } else {
            if !metadata.is_file() || metadata.len() != expected.size || metadata.len() > self.limits.max_input_bytes {
                self.observed.forget(key);
                return Ok(Some(false));
            }
            (file_stamp(metadata.len(), metadata.modified()?), None)
        };
        if let Some(previous) = self.observed.get(&key) {
            if changes.is_none() {
                if let Some(matches) = previous.matches(stamp, &expected.digest) {
                    return Ok(Some(matches));
                }
            }
            if let Some((listing, layout)) = &listing {
                if previous.digest == expected.digest {
                    let matches = previous.compare_members(listing, *layout, changes, |relative, size| {
                        let file = self.open_for_comparison(path.join(checked_bundle_path(relative)?))?;
                        let mut hash = Sha256::new();
                        if io::copy(&mut file.take(size.saturating_add(1)), &mut hash)? != size {
                            return Err(LocalSourceError::InputChanged);
                        }
                        Ok(hash.finalize().into())
                    })?;
                    if let Some(matches) = matches {
                        self.observed.update_directory(key, previous, listing, stamp, matches);
                        return Ok(Some(matches));
                    }
                }
            }
        }
        // No verified member list for this digest (e.g. a pre-cache install).
        // Reconstruct the exact wire digest rather than combining file hashes.
        let digest = if let Some((listing, _)) = listing {
            let mut hash = Sha256::new();
            stream_directory_bundle(&listing, &mut hash, |relative| self.open_for_comparison(path.join(relative)))?;
            format!("sha256:{:x}", hash.finalize())
        } else {
            let file = self.open_for_comparison(path.to_owned())?;
            let (digest, size) = digest_reader(&mut file.take(expected.size.saturating_add(1)))?;
            if size != expected.size {
                return Err(LocalSourceError::InputChanged);
            }
            digest
        };
        let matches = digest == expected.digest;
        self.observed.record(key, Fingerprint::exact(stamp, digest));
        Ok(Some(matches))
    }

    fn open_for_comparison(&self, path: PathBuf) -> Result<File, LocalSourceError> {
        #[cfg(test)]
        self.comparison_opens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Ok(AuthorizedFile::reopen(path)?.into_file())
    }

    fn snapshot_file(
        &self,
        mut selected: AuthorizedFile,
        reuse_cached: bool,
    ) -> Result<(LocalInputKind, ArtifactRef), LocalSourceError> {
        if selected.size() > self.limits.max_input_bytes {
            return Err(LocalSourceError::ResourceLimit(
                "input file bytes".to_owned(),
            ));
        }
        let input_kind = classify_root_file(selected.file_name())?;
        let media_type = media_type(input_kind).to_owned();
        let selected_size = selected.size();
        let file = selected.file_mut();
        let modified = file.metadata()?.modified()?;
        let limit = self.limits.max_input_bytes.saturating_add(1);
        let check = |file: &File, size| {
            if size > self.limits.max_input_bytes {
                return Err(LocalSourceError::ResourceLimit("input file bytes".to_owned()));
            }
            let current = file.metadata()?;
            if size != selected_size || current.len() != selected_size || current.modified()? != modified {
                return Err(LocalSourceError::InputChanged);
            }
            Ok(())
        };
        let remember = |path: &Path, artifact: &ArtifactRef| {
            self.observed.record(path_key(path), Fingerprint::exact(
                file_stamp(artifact.size, modified), artifact.digest.clone(),
            ));
        };
        let observed = if reuse_cached {
            let (digest, size) = digest_reader(&mut Read::by_ref(file).take(limit))?;
            check(file, size)?;
            let existing = ArtifactRef { digest, size, verified: true, media_type: Some(media_type.clone()) };
            match self.artifacts.grant_blob(&existing) {
                Ok(_) => {
                    remember(selected.path(), &existing);
                    return Ok((input_kind, existing));
                }
                Err(ArtifactError::NotFound(_)) => {
                    selected.file_mut().rewind()?;
                    Some(existing)
                }
                Err(error) => return Err(error.into()),
            }
        } else {
            None
        };
        let file = selected.file_mut();
        let artifact = self.artifacts.publish_blob_reader(&mut Read::by_ref(file).take(limit), Some(media_type))?;
        check(file, artifact.size)?;
        if let Some(observed) = observed {
            if observed.digest != artifact.digest || observed.size != artifact.size {
                return Err(LocalSourceError::InputChanged);
            }
        }
        remember(selected.path(), &artifact);
        Ok((input_kind, artifact))
    }

    fn inspect_file(&self, input_kind: LocalInputKind, artifact: &ArtifactRef) -> Result<Inspection, LocalSourceError> {
        Ok(match input_kind {
            LocalInputKind::ZipArchive => {
                let grant = self.artifacts.grant_blob(artifact)?;
                inspect_zip(Path::new(&grant.descriptor.path), self.limits)?
            }
            LocalInputKind::Pak => Inspection::single(LocalContentKind::Pak, artifact.size),
            LocalInputKind::JavaScript => {
                Inspection::single(LocalContentKind::JavaScript, artifact.size)
            }
            LocalInputKind::NativeBinary => {
                Inspection::single(LocalContentKind::NativeBinary, artifact.size)
            }
            LocalInputKind::UnpackedDirectory => {
                unreachable!("directory input uses import_directory")
            }
        })
    }

    pub fn import_directory(
        &self,
        action: &ActionRequired,
        remote_game_key: &str,
    ) -> Result<LocalImport, LocalSourceError> {
        validate_game_key(remote_game_key)?;
        let selected = self
            .interactions
            .consume_selected_directory(&action.action_id, &interaction_binding(action))?;
        let display_name = selected.directory_name().to_owned();
        let path = selected.path().to_owned();
        let (inspection, artifact) = self.snapshot_directory(selected)?;
        Ok(build_import(
            remote_game_key,
            display_name,
            LocalInputKind::UnpackedDirectory,
            inspection,
            artifact,
            path,
        ))
    }

    fn snapshot_limits(&self) -> InputSnapshotLimits {
        InputSnapshotLimits {
            max_entries: self.limits.max_entries,
            max_file_bytes: self.limits.max_entry_bytes,
            max_total_bytes: self.limits.max_expanded_bytes,
            max_depth: self.limits.max_path_depth,
        }
    }

    fn snapshot_directory(
        &self,
        selected: AuthorizedDirectory,
    ) -> Result<(Inspection, ArtifactRef), LocalSourceError> {
        let workspace = self
            .artifacts.writable_blob_directory()?
            .join(format!("directory-import-{}", Uuid::new_v4()));
        fs::create_dir(&workspace)?;
        let result = (|| {
            let snapshot_root = workspace.join("snapshot");
            let snapshot = selected.snapshot_to(&snapshot_root, self.snapshot_limits())?;
            let inspection = inspect_directory(&snapshot)?;
            if inspection.content_kinds.is_empty() {
                return Err(LocalSourceError::Unsupported(
                    "directory contains no supported mod content".to_owned(),
                ));
            }
            let bundle = workspace.join("snapshot.mintcat-directory");
            write_directory_bundle(&snapshot_root, &snapshot, &bundle)?;
            let artifact = self
                .artifacts
                .publish_staged_blob_file(&bundle, Some(DIRECTORY_SNAPSHOT_MEDIA_TYPE.to_owned()))?;
            self.observed.record(
                path_key(selected.path()), Fingerprint::captured(&snapshot, artifact.digest.clone()),
            );
            Ok((inspection, artifact))
        })();
        let cleanup = fs::remove_dir_all(&workspace);
        match (result, cleanup) {
            (Ok(value), Ok(())) => Ok(value),
            (Err(error), _) => Err(error),
            (Ok(_), Err(error)) => Err(error.into()),
        }
    }
}

#[derive(Debug)]
struct Inspection {
    content_kinds: Vec<LocalContentKind>,
    risk: LocalInputRisk,
    entry_count: u64,
    expanded_bytes: u64,
}

impl Inspection {
    fn single(kind: LocalContentKind, size: u64) -> Self {
        let mut risk = LocalInputRisk::default();
        record_risk(kind, &mut risk);
        Self {
            content_kinds: vec![kind],
            risk,
            entry_count: 1,
            expanded_bytes: size,
        }
    }
}

fn validate_limits(limits: LocalImportLimits) -> Result<(), LocalSourceError> {
    if limits.max_input_bytes == 0
        || limits.max_entries == 0
        || limits.max_entry_bytes == 0
        || limits.max_expanded_bytes == 0
        || limits.max_compression_ratio == 0
        || limits.max_path_depth == 0
    {
        return Err(LocalSourceError::ResourceLimit(
            "all local import limits must be positive".to_owned(),
        ));
    }
    Ok(())
}

fn validate_game_key(value: &str) -> Result<(), LocalSourceError> {
    if value.trim().is_empty() {
        return Err(LocalSourceError::Unsupported(
            "local imports require an explicit game binding".to_owned(),
        ));
    }
    Ok(())
}

fn classify_root_file(file_name: &str) -> Result<LocalInputKind, LocalSourceError> {
    match extension(file_name).as_deref() {
        Some("pak") => Ok(LocalInputKind::Pak),
        Some("zip") => Ok(LocalInputKind::ZipArchive),
        Some("js") => Ok(LocalInputKind::JavaScript),
        Some("dll" | "exe" | "so" | "dylib") => Ok(LocalInputKind::NativeBinary),
        _ => Err(LocalSourceError::Unsupported(file_name.to_owned())),
    }
}

fn media_type(kind: LocalInputKind) -> &'static str {
    match kind {
        LocalInputKind::Pak => "application/vnd.unreal.pak",
        LocalInputKind::ZipArchive => "application/zip",
        LocalInputKind::JavaScript => "text/javascript",
        LocalInputKind::NativeBinary => "application/x-native-binary",
        LocalInputKind::UnpackedDirectory => DIRECTORY_SNAPSHOT_MEDIA_TYPE,
    }
}

fn display_name(file_name: &str) -> String {
    Path::new(file_name)
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or(file_name)
        .to_owned()
}

fn extension(path: &str) -> Option<String> {
    Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
}

fn inspect_directory(snapshot: &DirectorySnapshot) -> Result<Inspection, LocalSourceError> {
    let mut content_kinds = BTreeMap::new();
    let mut risk = LocalInputRisk::default();
    for entry in &snapshot.entries {
        if let Some(kind) = classify_content_path(&entry.relative_path) {
            content_kinds.insert(kind, ());
            record_risk(kind, &mut risk);
        }
    }
    Ok(Inspection {
        content_kinds: content_kinds.into_keys().collect(),
        risk,
        entry_count: u64::try_from(snapshot.entries.len())
            .map_err(|_| LocalSourceError::ResourceLimit("entry count".to_owned()))?,
        expanded_bytes: snapshot.total_bytes,
    })
}

fn inspect_zip(path: &Path, limits: LocalImportLimits) -> Result<Inspection, LocalSourceError> {
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file)
        .map_err(|error| LocalSourceError::InvalidArchive(error.to_string()))?;
    let entry_count = u64::try_from(archive.len())
        .map_err(|_| LocalSourceError::ResourceLimit("archive entry count".to_owned()))?;
    if entry_count > limits.max_entries {
        return Err(LocalSourceError::ResourceLimit(
            "archive entry count".to_owned(),
        ));
    }
    let mut expanded_bytes = 0_u64;
    let mut case_paths = BTreeMap::new();
    let mut content_kinds = BTreeMap::new();
    let mut risk = LocalInputRisk::default();
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| LocalSourceError::InvalidArchive(error.to_string()))?;
        validate_zip_entry_type(&entry)?;
        let decoded_name = decode_zip_entry_name(entry.name_raw())?;
        let relative = checked_archive_path(&decoded_name, limits.max_path_depth)?;
        validate_archive_collision(&mut case_paths, &relative, entry.is_dir())?;
        if entry.is_dir() {
            continue;
        }
        if entry.size() > limits.max_entry_bytes {
            return Err(LocalSourceError::ResourceLimit(
                "archive entry bytes".to_owned(),
            ));
        }
        expanded_bytes = expanded_bytes
            .checked_add(entry.size())
            .ok_or_else(|| LocalSourceError::ResourceLimit("expanded bytes".to_owned()))?;
        if expanded_bytes > limits.max_expanded_bytes {
            return Err(LocalSourceError::ResourceLimit("expanded bytes".to_owned()));
        }
        if entry.size() > 0
            && (entry.compressed_size() == 0
                || entry.size()
                    > entry
                        .compressed_size()
                        .saturating_mul(limits.max_compression_ratio))
        {
            return Err(LocalSourceError::ResourceLimit(
                "archive compression ratio".to_owned(),
            ));
        }
        let copied = io::copy(&mut entry, &mut io::sink())?;
        if copied != entry.size() {
            return Err(LocalSourceError::InvalidArchive(
                "archive entry ended before its declared size".to_owned(),
            ));
        }
        if let Some(kind) = classify_content_path(&relative) {
            content_kinds.insert(kind, ());
            record_risk(kind, &mut risk);
        }
    }
    Ok(Inspection {
        content_kinds: content_kinds.into_keys().collect(),
        risk,
        entry_count,
        expanded_bytes,
    })
}
fn validate_archive_collision(
    paths: &mut BTreeMap<String, (String, bool)>,
    relative: &str,
    is_directory: bool,
) -> Result<(), LocalSourceError> {
    let key = relative.to_ascii_lowercase();
    if paths.contains_key(&key) {
        return Err(LocalSourceError::UnsafePath(
            "archive has duplicate or case-colliding entries".to_owned(),
        ));
    }
    let mut prefix = String::new();
    let components = key.split('/').collect::<Vec<_>>();
    for component in components.iter().take(components.len().saturating_sub(1)) {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(component);
        if paths
            .get(&prefix)
            .is_some_and(|(_, existing_is_directory)| !existing_is_directory)
        {
            return Err(LocalSourceError::UnsafePath(
                "archive file collides with a child path".to_owned(),
            ));
        }
    }
    if !is_directory {
        let child_prefix = format!("{key}/");
        if paths
            .keys()
            .any(|existing| existing.starts_with(&child_prefix))
        {
            return Err(LocalSourceError::UnsafePath(
                "archive file collides with a directory path".to_owned(),
            ));
        }
    }
    paths.insert(key, (relative.to_owned(), is_directory));
    Ok(())
}

fn validate_zip_entry_type<R: Read>(
    entry: &zip::read::ZipFile<'_, R>,
) -> Result<(), LocalSourceError> {
    let Some(mode) = entry.unix_mode() else {
        return Ok(());
    };
    let file_type = mode & 0o170000;
    if file_type == 0 || file_type == 0o100000 || (file_type == 0o040000 && entry.is_dir()) {
        return Ok(());
    }
    Err(LocalSourceError::UnsafePath(
        "archive contains a link or special file".to_owned(),
    ))
}
fn decode_zip_entry_name(raw: &[u8]) -> Result<String, LocalSourceError> {
    if raw.contains(&0) {
        return Err(LocalSourceError::UnsafePath(
            "archive entry name contains NUL byte".to_owned(),
        ));
    }
    if let Ok(utf8) = std::str::from_utf8(raw) {
        return Ok(utf8.to_owned());
    }
    for encoding in [
        encoding_rs::GB18030,
        encoding_rs::SHIFT_JIS,
        encoding_rs::EUC_KR,
    ] {
        if let Some(decoded) = encoding.decode_without_bom_handling_and_without_replacement(raw) {
            return Ok(decoded.into_owned());
        }
    }
    let (decoded, _) = encoding_rs::WINDOWS_1252.decode_without_bom_handling(raw);
    Ok(decoded.into_owned())
}

fn checked_archive_path(value: &str, max_depth: u32) -> Result<String, LocalSourceError> {
    let path = Path::new(value);
    if value.is_empty()
        || path.is_absolute()
        || value
            .as_bytes()
            .first()
            .is_some_and(|byte| matches!(*byte, b'/' | b'\\'))
    {
        return Err(LocalSourceError::UnsafePath(
            "archive entry is not relative".to_owned(),
        ));
    }
    let mut normalized = String::new();
    let mut depth = 0_u32;
    for component in path.components() {
        let Component::Normal(component) = component else {
            return Err(LocalSourceError::UnsafePath(
                "archive entry contains traversal".to_owned(),
            ));
        };
        let component = component.to_str().ok_or_else(|| {
            LocalSourceError::UnsafePath("archive path is not valid UTF-8".to_owned())
        })?;
        if component.is_empty() || component.bytes().any(|byte| matches!(byte, b':' | b'\\')) {
            return Err(LocalSourceError::UnsafePath(
                "archive entry is not a portable path".to_owned(),
            ));
        }
        depth = depth
            .checked_add(1)
            .ok_or_else(|| LocalSourceError::ResourceLimit("archive path depth".to_owned()))?;
        if depth > max_depth {
            return Err(LocalSourceError::ResourceLimit(
                "archive path depth".to_owned(),
            ));
        }
        if !normalized.is_empty() {
            normalized.push('/');
        }
        normalized.push_str(component);
    }
    if normalized.is_empty() {
        return Err(LocalSourceError::UnsafePath(
            "archive entry path is empty".to_owned(),
        ));
    }
    Ok(normalized)
}

fn classify_content_path(path: &str) -> Option<LocalContentKind> {
    let extension = extension(path)?;
    if matches!(extension.as_str(), "uasset" | "uexp" | "ubulk")
        && path
            .split('/')
            .any(|component| component.eq_ignore_ascii_case("Content"))
    {
        return Some(LocalContentKind::UnrealAssets);
    }
    match extension.as_str() {
        "pak" => Some(LocalContentKind::Pak),
        "zip" => Some(LocalContentKind::ZipArchive),
        "js" => Some(LocalContentKind::JavaScript),
        "dll" | "exe" | "so" | "dylib" => Some(LocalContentKind::NativeBinary),
        _ => None,
    }
}

fn record_risk(kind: LocalContentKind, risk: &mut LocalInputRisk) {
    match kind {
        LocalContentKind::JavaScript => risk.script_files += 1,
        LocalContentKind::NativeBinary => risk.native_binary_files += 1,
        LocalContentKind::UnrealAssets | LocalContentKind::Pak | LocalContentKind::ZipArchive => {}
    }
    risk.requires_approval = risk.script_files > 0 || risk.native_binary_files > 0;
}

fn write_directory_bundle(
    root: &Path,
    snapshot: &DirectorySnapshot,
    destination: &Path,
) -> Result<(), LocalSourceError> {
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)?;
    stream_directory_bundle(snapshot, &mut output, |path| Ok(File::open(root.join(path))?))?;
    output.sync_all()?;
    Ok(())
}

fn stream_directory_bundle(
    snapshot: &DirectorySnapshot,
    output: &mut impl Write,
    open: impl Fn(&Path) -> Result<File, LocalSourceError>,
) -> Result<(), LocalSourceError> {
    output.write_all(DIRECTORY_SNAPSHOT_MAGIC)?;
    output.write_all(
        &u64::try_from(snapshot.entries.len())
            .map_err(|_| LocalSourceError::ResourceLimit("entry count".to_owned()))?
            .to_be_bytes(),
    )?;
    for entry in &snapshot.entries {
        let path = checked_bundle_path(&entry.relative_path)?;
        let path_bytes = entry.relative_path.as_bytes();
        output.write_all(
            &u32::try_from(path_bytes.len())
                .map_err(|_| LocalSourceError::ResourceLimit("path bytes".to_owned()))?
                .to_be_bytes(),
        )?;
        output.write_all(path_bytes)?;
        output.write_all(&entry.size.to_be_bytes())?;
        let mut input = open(path)?;
        let copied = io::copy(&mut Read::by_ref(&mut input).take(entry.size), output)?;
        if copied != entry.size {
            return Err(LocalSourceError::InvalidArchive(
                "directory snapshot file changed after capture".to_owned(),
            ));
        }
        let mut trailing = [0_u8; 1];
        if input.read(&mut trailing)? != 0 {
            return Err(LocalSourceError::InvalidArchive(
                "directory snapshot file grew after capture".to_owned(),
            ));
        }
    }
    Ok(())
}

fn checked_bundle_path(value: &str) -> Result<&Path, LocalSourceError> {
    let path = Path::new(value);
    if value.is_empty()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(LocalSourceError::UnsafePath(
            "directory snapshot entry is not relative".to_owned(),
        ));
    }
    Ok(path)
}

fn build_import(
    remote_game_key: &str,
    display_name: String,
    input_kind: LocalInputKind,
    inspection: Inspection,
    artifact: ArtifactRef,
    source_path: PathBuf,
) -> LocalImport {
    let digest = artifact.digest.clone();
    LocalImport {
        mod_ref: ModRef {
            source_id: SOURCE_ID.to_owned(),
            remote_game_key: remote_game_key.to_owned(),
            remote_mod_id: digest.clone(),
            version_id: Some(digest.clone()),
            remote_file_id: Some(digest),
        },
        display_name,
        input_kind,
        content_kinds: inspection.content_kinds,
        risk: inspection.risk,
        entry_count: inspection.entry_count,
        expanded_bytes: inspection.expanded_bytes,
        artifact,
        source_path,
    }
}

#[cfg(test)]
mod tests;
