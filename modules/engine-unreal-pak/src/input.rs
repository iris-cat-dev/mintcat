use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Component, Path},
};

use mintcat_loader_ue4ss::RoomPakInput;
use mintcat_runtime_artifacts::ArtifactStore;
use mintcat_sdk::{read_directory_snapshot_index, ArtifactRef, DirectorySnapshotError, DirectorySnapshotLimits};
use mintcat_unreal_pak::{normalize_entry_path, PakArchive};
use zip::ZipArchive;

use crate::{
    io_error, InputInspection, PakContainerInspection, UnrealEngineError, UnrealEngineLimits,
    UnrealInput, UnrealInputFormat, OUTPUT_MEDIA_TYPE,
};

pub(crate) struct Candidate {
    pub input_id: String,
    pub relative_path: String,
    pub key: String,
    pub payload: CandidatePayload,
}

#[derive(Clone)]
pub(crate) enum CandidatePayload {
    InspectionOnly,
    Pak {
        source_index: usize,
        stored_path: String,
    },
    Snapshot {
        source_index: usize,
        offset: u64,
        size: u64,
    },
}

struct PakSource {
    input_id: String,
    file: File,
    archive: PakArchive,
}

struct SnapshotSource {
    input_id: String,
    file: File,
}

enum Payloads<'a> {
    Build,
    Inspect,
    Room(&'a mut Vec<File>),
}

pub(crate) struct RoomPakRequest<'a> {
    pub artifacts: &'a ArtifactStore,
    pub input: &'a ArtifactRef,
    pub display_name: &'a str,
}

/// Validated ZIP metadata shared by PAK inspection and compatibility execution.
/// Members are indexed without reading payloads and copied on demand.
pub struct UnrealZipInput<R> {
    archive: ZipArchive<R>,
    input_id: String,
    paks: Vec<(String, usize)>,
    first_dll: Option<(String, usize)>,
    has_asset_registry: bool,
}

impl<R: Read + Seek> UnrealZipInput<R> {
    pub fn open(
        reader: R,
        input_id: &str,
        limits: UnrealEngineLimits,
    ) -> Result<Self, UnrealEngineError> {
        let invalid = |reason| UnrealEngineError::InvalidInput {
            input_id: input_id.to_owned(),
            reason,
        };
        let limit = |limit| UnrealEngineError::LimitExceeded {
            input_id: input_id.to_owned(),
            limit,
        };
        let mut archive = ZipArchive::new(reader).map_err(|error| zip_error(input_id, error))?;
        if archive.len() as u64 > limits.max_entries {
            return Err(limit(format!("entry count exceeds {}", limits.max_entries)));
        }
        let mut paths = BTreeMap::new();
        let mut paks = Vec::new();
        let mut first_dll = None;
        let mut has_asset_registry = false;
        let mut expanded = 0_u64;
        for index in 0..archive.len() {
            let entry = archive.by_index(index).map_err(|error| zip_error(input_id, error))?;
            validate_zip_type(&entry).map_err(invalid)?;
            let decoded = mintcat_loader_ue4ss::decode_zip_entry_name(entry.name_raw())
                .map_err(invalid)?;
            let path = checked_portable_path(&decoded, limits.max_path_bytes).map_err(invalid)?;
            register_archive_path(&mut paths, &path, entry.is_dir())
                .map_err(|reason| invalid(format!("ZIP {reason}")))?;
            if entry.size() > limits.max_entry_bytes {
                return Err(limit(format!("ZIP entry exceeds {} bytes", limits.max_entry_bytes)));
            }
            expanded = expanded.checked_add(entry.size())
                .ok_or_else(|| limit("ZIP expanded byte count overflow".to_owned()))?;
            if expanded > limits.max_expanded_bytes {
                return Err(limit(format!("ZIP expanded bytes exceed {}", limits.max_expanded_bytes)));
            }
            if entry.size() > 0
                && (entry.compressed_size() == 0
                    || entry.size() > entry.compressed_size().saturating_mul(limits.max_compression_ratio))
            {
                return Err(limit("ZIP compression ratio".to_owned()));
            }
            if !entry.is_dir() {
                if has_extension(&path, "pak") {
                    paks.push((path, index));
                } else if has_extension(&path, "dll") {
                    if first_dll.as_ref().map_or(true, |(name, _): &(String, usize)| {
                        zip_path_cmp(&path, name).is_lt()
                    }) {
                        first_dll = Some((path, index));
                    }
                } else if path.rsplit('/').next().is_some_and(|name| {
                    name.eq_ignore_ascii_case("AssetRegistry.bin")
                }) {
                    has_asset_registry = true;
                }
            }
        }
        paks.sort_unstable_by(|(a, _), (b, _)| zip_path_cmp(a, b));
        Ok(Self {
            archive,
            input_id: input_id.to_owned(),
            paks,
            first_dll,
            has_asset_registry,
        })
    }

    pub fn pak_count(&self) -> usize {
        self.paks.len()
    }

    pub fn has_dll(&self) -> bool {
        self.first_dll.is_some()
    }

    pub fn has_asset_registry(&self) -> bool {
        self.has_asset_registry
    }

    /// Copy the PAK at the given position in case-folded member-path order.
    pub fn copy_pak(
        &mut self,
        position: usize,
        output: &mut impl Write,
    ) -> Result<(), UnrealEngineError> {
        let (name, index) = self.paks.get(position).ok_or_else(|| {
            UnrealEngineError::InvalidRequest("ZIP PAK member position".to_owned())
        })?;
        copy_zip_member(&mut self.archive, &self.input_id, name, *index, output)
    }

    pub fn copy_first_dll(&mut self, output: &mut impl Write) -> Result<(), UnrealEngineError> {
        let (name, index) = self.first_dll.as_ref().ok_or_else(|| {
            UnrealEngineError::InvalidRequest("ZIP DLL member is absent".to_owned())
        })?;
        copy_zip_member(&mut self.archive, &self.input_id, name, *index, output)
    }
}

fn zip_path_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.bytes().map(|byte| byte.to_ascii_lowercase())
        .cmp(b.bytes().map(|byte| byte.to_ascii_lowercase()))
}

fn zip_error(input_id: &str, error: zip::result::ZipError) -> UnrealEngineError {
    UnrealEngineError::Archive {
        input_id: input_id.to_owned(),
        reason: error.to_string(),
    }
}

fn copy_zip_member<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    input_id: &str,
    name: &str,
    index: usize,
    output: &mut impl Write,
) -> Result<(), UnrealEngineError> {
    let mut entry = archive.by_index(index).map_err(|error| zip_error(input_id, error))?;
    let declared_size = entry.size();
    let copied = io::copy(
        &mut Read::by_ref(&mut entry).take(declared_size.saturating_add(1)),
        output,
    ).map_err(|source| io_error(format!("extracting ZIP member {name}"), source))?;
    if copied != declared_size {
        return Err(UnrealEngineError::Archive {
            input_id: input_id.to_owned(),
            reason: format!("ZIP member {name} size does not match its declaration"),
        });
    }
    Ok(())
}

pub(crate) struct MaterializedInputs {
    pub inspections: Vec<InputInspection>,
    pub candidates: Vec<Candidate>,
    pak_sources: Vec<PakSource>,
    snapshot_sources: Vec<SnapshotSource>,
    limits: UnrealEngineLimits,
    observed_entries: u64,
}

impl MaterializedInputs {
    pub fn new(limits: UnrealEngineLimits, input_count: usize) -> Self {
        Self {
            inspections: Vec::with_capacity(input_count),
            candidates: Vec::new(),
            pak_sources: Vec::new(),
            snapshot_sources: Vec::new(),
            limits,
            observed_entries: 0,
        }
    }

    pub fn open(
        inputs: Vec<UnrealInput<'_>>,
        limits: UnrealEngineLimits,
        workspace: &Path,
    ) -> Result<Self, UnrealEngineError> {
        let mut ids = BTreeSet::new();
        for input in &inputs {
            if input.input_id.trim().is_empty() {
                return Err(UnrealEngineError::InvalidRequest(
                    "every Unreal input requires an id".to_owned(),
                ));
            }
            if !ids.insert(input.input_id.clone()) {
                return Err(UnrealEngineError::DuplicateInput(input.input_id.clone()));
            }
            validate_input_size(input, limits)?;
        }

        let mut materialized = Self::new(limits, inputs.len());
        for input in inputs {
            materialized.open_input(input, workspace, false, &mut Payloads::Build)?;
        }
        Ok(materialized)
    }

    pub fn open_game_input(
        &mut self,
        input: UnrealInput<'_>,
        workspace: &Path,
        drg_layout: bool,
        room: Option<RoomPakRequest<'_>>,
    ) -> Result<Vec<RoomPakInput>, UnrealEngineError> {
        validate_input_size(&input, self.limits)?;
        let candidate_start = self.candidates.len();
        let inspection_start = self.inspections.len();
        let observed_entries = self.observed_entries;
        let mut room_sources = Vec::new();
        let mut payloads = if room.is_some() {
            Payloads::Room(&mut room_sources)
        } else {
            Payloads::Inspect
        };
        let result = self.open_input(input, workspace, drg_layout, &mut payloads).and_then(|()| {
            match room {
                Some(room) => Self::room_paks(&self.inspections[inspection_start], room, room_sources),
                None => Ok(Vec::new()),
            }
        });
        if result.is_err() {
            self.inspections.truncate(inspection_start);
            self.candidates.truncate(candidate_start);
            self.observed_entries = observed_entries;
        }
        result
    }

    fn room_paks(
        inspection: &InputInspection,
        room: RoomPakRequest<'_>,
        sources: Vec<File>,
    ) -> Result<Vec<RoomPakInput>, UnrealEngineError> {
        let count = inspection.pak_containers.len();
        if count == 0 {
            return Err(UnrealEngineError::InvalidInput {
                input_id: inspection.input_id.clone(),
                reason: "no integrated PAK payload (loose assets and UE4SS mods cannot be sent to the room)".into(),
            });
        }
        for container in &inspection.pak_containers {
            if container.metadata.files.iter().any(|path| {
                Path::new(path).extension().and_then(|ext| ext.to_str()).is_some_and(|ext| {
                    ["dll", "exe", "js", "mjs", "cjs", "lua", "bat", "cmd", "ps1", "vbs"]
                        .iter().any(|code| ext.eq_ignore_ascii_case(code))
                })
            }) {
                return Err(UnrealEngineError::InvalidInput {
                    input_id: inspection.input_id.clone(),
                    reason: format!("PAK {} contains executable or script files", container.source_name),
                });
            }
        }
        if inspection.format == UnrealInputFormat::Pak {
            return Ok(vec![RoomPakInput { artifact: room.input.clone(), name: room.display_name.to_owned() }]);
        }
        sources.into_iter().zip(&inspection.pak_containers).map(|(mut source, container)| {
            source.seek(SeekFrom::Start(0))
                .map_err(|error| io_error("rewinding room PAK payload", error))?;
            let name = container.source_name.rsplit(['/', '\\']).next().unwrap_or(&container.source_name).to_owned();
            let artifact = room.artifacts.publish_blob_reader(&mut source, Some(OUTPUT_MEDIA_TYPE.into()))?;
            Ok(RoomPakInput { artifact, name })
        }).collect()
    }

    pub fn copy_candidate(
        &mut self,
        candidate_index: usize,
        output: &mut impl Write,
    ) -> Result<(), UnrealEngineError> {
        let candidate = self
            .candidates
            .get(candidate_index)
            .ok_or_else(|| UnrealEngineError::InvalidRequest("candidate index".to_owned()))?;
        match candidate.payload.clone() {
            CandidatePayload::InspectionOnly => Err(UnrealEngineError::InvalidRequest(
                "candidate was only inspected".to_owned(),
            )),
            CandidatePayload::Pak {
                source_index,
                stored_path,
            } => {
                let source = self.pak_sources.get_mut(source_index).ok_or_else(|| {
                    UnrealEngineError::InvalidRequest("PAK source index".to_owned())
                })?;
                source
                    .archive
                    .read_file_to(&stored_path, &mut source.file, output)
                    .map_err(|error| {
                        if crate::game_inputs::io_source(&error).is_some() {
                            UnrealEngineError::Pak(error)
                        } else {
                            UnrealEngineError::Archive {
                                input_id: source.input_id.clone(),
                                reason: error.to_string(),
                            }
                        }
                    })
            }
            CandidatePayload::Snapshot {
                source_index,
                offset,
                size,
            } => {
                let source = self.snapshot_sources.get_mut(source_index).ok_or_else(|| {
                    UnrealEngineError::InvalidRequest("snapshot source index".to_owned())
                })?;
                source
                    .file
                    .seek(SeekFrom::Start(offset))
                    .map_err(|source_error| {
                        io_error(
                            format!("seeking directory input {}", source.input_id),
                            source_error,
                        )
                    })?;
                let copied = io::copy(&mut Read::by_ref(&mut source.file).take(size), output)
                    .map_err(|source_error| {
                        io_error(
                            format!("reading directory input {}", source.input_id),
                            source_error,
                        )
                    })?;
                if copied != size {
                    return Err(UnrealEngineError::Archive {
                        input_id: source.input_id.clone(),
                        reason: "directory entry ended before its declared size".to_owned(),
                    });
                }
                Ok(())
            }
        }
    }

    fn open_input(
        &mut self,
        input: UnrealInput<'_>,
        workspace: &Path,
        drg_layout: bool,
        payloads: &mut Payloads<'_>,
    ) -> Result<(), UnrealEngineError> {
        let candidate_start = self.candidates.len();
        let mut inspection = InputInspection {
            input_id: input.input_id.clone(),
            format: input.format,
            files: Vec::new(),
            pak_containers: Vec::new(),
            ignored_entries: 0,
        };
        let file = input.artifact.open_read()?;
        match input.format {
            UnrealInputFormat::Pak => {
                reject_content_prefix(&input)?;
                self.add_pak_source(
                    &input.input_id,
                    "artifact.pak".to_owned(),
                    file,
                    &mut inspection,
                    payloads,
                    false,
                )?;
            }
            UnrealInputFormat::Zip => {
                reject_content_prefix(&input)?;
                self.open_zip(&input.input_id, file, workspace, &mut inspection, payloads)?;
            }
            UnrealInputFormat::DirectorySnapshot => {
                let prefix = input.content_prefix.as_deref().ok_or_else(|| {
                    UnrealEngineError::InvalidInput {
                        input_id: input.input_id.clone(),
                        reason: "directory snapshots require content_prefix".to_owned(),
                    }
                })?;
                validate_content_prefix(prefix).map_err(|reason| {
                    UnrealEngineError::InvalidInput {
                        input_id: input.input_id.clone(),
                        reason,
                    }
                })?;
                self.open_snapshot(
                    &input.input_id,
                    prefix,
                    file,
                    workspace,
                    &mut inspection,
                    drg_layout,
                    payloads,
                )?;
            }
        }
        let mut seen = BTreeSet::new();
        inspection.files = self.candidates[candidate_start..]
            .iter()
            .filter(|candidate| seen.insert(candidate.key.as_str()))
            .map(|candidate| candidate.relative_path.clone())
            .collect();
        inspection.files.sort_unstable();
        self.inspections.push(inspection);
        Ok(())
    }

    fn add_pak_source(
        &mut self,
        input_id: &str,
        source_name: String,
        mut file: File,
        inspection: &mut InputInspection,
        payloads: &mut Payloads<'_>,
        nested: bool,
    ) -> Result<(), UnrealEngineError> {
        let archive = PakArchive::open(&mut file).map_err(|error| UnrealEngineError::Archive {
            input_id: input_id.to_owned(),
            reason: error.to_string(),
        })?;
        if archive.metadata().encrypted_index {
            return Err(UnrealEngineError::InvalidInput {
                input_id: input_id.to_owned(),
                reason: "encrypted PAK indexes require an explicit key contract".to_owned(),
            });
        }
        let metadata = archive.metadata().clone();
        let source_index = self.pak_sources.len();
        let mut local_keys = BTreeSet::new();
        for stored_path in &metadata.files {
            self.bump_entries(input_id, 1)?;
            let relative_path =
                normalize_entry_path(&metadata.mount_point, stored_path).map_err(|error| {
                    UnrealEngineError::InvalidInput {
                        input_id: input_id.to_owned(),
                        reason: error.to_string(),
                    }
                })?;
            self.validate_path_limit(input_id, &relative_path)?;
            let key = relative_path.to_ascii_lowercase();
            if !local_keys.insert(key.clone()) {
                return Err(UnrealEngineError::InvalidInput {
                    input_id: input_id.to_owned(),
                    reason: format!("PAK contains case-colliding path {relative_path}"),
                });
            }
            self.candidates.push(Candidate {
                input_id: input_id.to_owned(),
                relative_path,
                key,
                payload: if matches!(payloads, Payloads::Build) {
                    CandidatePayload::Pak { source_index, stored_path: stored_path.clone() }
                } else {
                    CandidatePayload::InspectionOnly
                },
            });
        }
        inspection.pak_containers.push(PakContainerInspection {
            source_name,
            metadata,
        });
        match payloads {
            Payloads::Build => self.pak_sources.push(PakSource {
                input_id: input_id.to_owned(),
                file,
                archive,
            }),
            Payloads::Room(sources) if nested => sources.push(file),
            _ => {}
        }
        Ok(())
    }

    fn open_zip(
        &mut self,
        input_id: &str,
        file: File,
        workspace: &Path,
        inspection: &mut InputInspection,
        payloads: &mut Payloads<'_>,
    ) -> Result<(), UnrealEngineError> {
        let mut archive = UnrealZipInput::open(file, input_id, self.limits)?;
        self.bump_entries(input_id, archive.archive.len() as u64)?;
        if archive.pak_count() == 0 {
            return Err(UnrealEngineError::ZipPakCount {
                input_id: input_id.to_owned(),
                found: 0,
            });
        }
        inspection.ignored_entries = (archive.archive.len() - archive.pak_count()) as u64;
        for position in 0..archive.pak_count() {
            let mut output = stage_pak(workspace, "creating ZIP PAK staging")?;
            archive.copy_pak(position, &mut output)?;
            output.rewind().map_err(|source| io_error("rewinding ZIP PAK payload", source))?;
            self.add_pak_source(input_id, archive.paks[position].0.clone(), output, inspection, payloads, true)?;
        }
        Ok(())
    }

    fn open_snapshot(
        &mut self,
        input_id: &str,
        content_prefix: &str,
        mut file: File,
        workspace: &Path,
        inspection: &mut InputInspection,
        drg_layout: bool,
        payloads: &mut Payloads<'_>,
    ) -> Result<(), UnrealEngineError> {
        let snapshot = read_directory_snapshot_index(
            &mut file,
            DirectorySnapshotLimits {
                max_entries: self.limits.max_entries,
                max_path_bytes: self.limits.max_path_bytes,
                max_entry_bytes: self.limits.max_entry_bytes,
                max_total_bytes: self.limits.max_expanded_bytes,
            },
        )
        .map_err(|error| match error {
            DirectorySnapshotError::Limit(limit) => UnrealEngineError::LimitExceeded {
                input_id: input_id.to_owned(),
                limit,
            },
            error => UnrealEngineError::Archive {
                input_id: input_id.to_owned(),
                reason: error.to_string(),
            },
        })?;
        self.bump_entries(input_id, snapshot.entries.len() as u64)?;
        let source_index = self.snapshot_sources.len();
        let mut loose = Vec::new();
        let mut nested_paks = Vec::new();
        for entry in snapshot.entries {
            if let Some(relative_path) = content_output_path(content_prefix, &entry.relative_path) {
                loose.push((relative_path, entry.content_offset, entry.size));
            } else if is_nested_pak(&entry.relative_path, drg_layout) {
                nested_paks.push((entry.relative_path, entry.content_offset, entry.size));
            } else {
                inspection.ignored_entries += 1;
            }
        }

        loose.sort_by(|left, right| {
            left.0
                .to_ascii_lowercase()
                .cmp(&right.0.to_ascii_lowercase())
        });
        for (relative_path, offset, size) in loose {
            self.validate_path_limit(input_id, &relative_path)?;
            self.candidates.push(Candidate {
                input_id: input_id.to_owned(),
                key: relative_path.to_ascii_lowercase(),
                relative_path,
                payload: if matches!(payloads, Payloads::Build) {
                    CandidatePayload::Snapshot { source_index, offset, size }
                } else {
                    CandidatePayload::InspectionOnly
                },
            });
        }

        nested_paks.sort_by_key(|entry| entry.0.to_ascii_lowercase());
        for (source_name, offset, size) in nested_paks {
            let mut output = stage_pak(workspace, "creating snapshot PAK staging")?;
            file
                .seek(SeekFrom::Start(offset))
                .map_err(|source| io_error("seeking snapshot PAK", source))?;
            let copied = io::copy(&mut Read::by_ref(&mut file).take(size), &mut output)
                .map_err(|source| io_error("extracting snapshot PAK", source))?;
            if copied != size {
                return Err(UnrealEngineError::Archive {
                    input_id: input_id.to_owned(),
                    reason: "snapshot PAK ended before its declared size".to_owned(),
                });
            }
            output
                .seek(SeekFrom::Start(0))
                .map_err(|source| io_error("rewinding snapshot PAK", source))?;
            self.add_pak_source(input_id, source_name, output, inspection, payloads, true)?;
        }
        if matches!(payloads, Payloads::Build) {
            self.snapshot_sources.push(SnapshotSource { input_id: input_id.to_owned(), file });
        }
        Ok(())
    }

    fn bump_entries(&mut self, input_id: &str, count: u64) -> Result<(), UnrealEngineError> {
        self.observed_entries = self.observed_entries.checked_add(count).ok_or_else(|| {
            UnrealEngineError::LimitExceeded {
                input_id: input_id.to_owned(),
                limit: "entry count overflow".to_owned(),
            }
        })?;
        if self.observed_entries > self.limits.max_entries {
            return Err(UnrealEngineError::LimitExceeded {
                input_id: input_id.to_owned(),
                limit: format!("entry count exceeds {}", self.limits.max_entries),
            });
        }
        Ok(())
    }

    fn validate_path_limit(&self, input_id: &str, path: &str) -> Result<(), UnrealEngineError> {
        if path.len() > self.limits.max_path_bytes {
            return Err(UnrealEngineError::LimitExceeded {
                input_id: input_id.to_owned(),
                limit: format!("path exceeds {} bytes", self.limits.max_path_bytes),
            });
        }
        Ok(())
    }
}

fn validate_input_size(input: &UnrealInput<'_>, limits: UnrealEngineLimits) -> Result<(), UnrealEngineError> {
    if input.artifact.descriptor.size > limits.max_input_bytes {
        return Err(UnrealEngineError::LimitExceeded {
            input_id: input.input_id.clone(),
            limit: format!("input exceeds {} bytes", limits.max_input_bytes),
        });
    }
    Ok(())
}

fn reject_content_prefix(input: &UnrealInput<'_>) -> Result<(), UnrealEngineError> {
    if input.content_prefix.is_some() {
        Err(UnrealEngineError::InvalidInput {
            input_id: input.input_id.clone(),
            reason: "content_prefix is valid only for directory snapshots".to_owned(),
        })
    } else {
        Ok(())
    }
}

fn validate_content_prefix(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        Err("content_prefix must be one portable path component".to_owned())
    } else {
        Ok(())
    }
}

pub(crate) fn checked_portable_path(value: &str, max_bytes: usize) -> Result<String, String> {
    if value.is_empty()
        || value.len() > max_bytes
        || value.starts_with(['/', '\\'])
        || value.contains('\\')
        || value.contains(':')
        || value.contains('\0')
    {
        return Err("archive entry path is not a portable relative path".to_owned());
    }
    let path = Path::new(value);
    let mut normalized = String::new();
    for component in path.components() {
        let Component::Normal(component) = component else {
            return Err("archive entry path contains traversal".to_owned());
        };
        let component = component
            .to_str()
            .ok_or_else(|| "archive entry path is not UTF-8".to_owned())?;
        if component.is_empty() || component == "." || component == ".." {
            return Err("archive entry path contains traversal".to_owned());
        }
        if !normalized.is_empty() {
            normalized.push('/');
        }
        normalized.push_str(component);
    }
    if normalized.is_empty() {
        Err("archive entry path is empty".to_owned())
    } else {
        Ok(normalized)
    }
}

fn content_output_path(content_prefix: &str, path: &str) -> Option<String> {
    let mut components = path.split('/');
    if !components.next()?.eq_ignore_ascii_case("content") {
        return None;
    }
    let remainder = components.collect::<Vec<_>>().join("/");
    if remainder.is_empty() {
        None
    } else {
        Some(format!("{content_prefix}/Content/{remainder}"))
    }
}

fn is_nested_pak(path: &str, drg_layout: bool) -> bool {
    path.split_once('/').is_some_and(|(folder, file)| {
        folder.eq_ignore_ascii_case("pak") && (!drg_layout || !file.contains('/'))
    }) && has_extension(path, "pak")
}

fn has_extension(path: &str, expected: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case(expected))
}

fn register_archive_path(
    paths: &mut BTreeMap<String, bool>,
    path: &str,
    is_directory: bool,
) -> Result<(), String> {
    let key = path.to_ascii_lowercase();
    if paths.contains_key(&key) {
        return Err(format!("contains duplicate or case-colliding path {path}"));
    }
    for (end, _) in key.match_indices('/') {
        let prefix = &key[..end];
        if paths
            .get(prefix)
            .is_some_and(|existing_is_directory| !existing_is_directory)
        {
            return Err(format!("file {prefix} collides with child path {path}"));
        }
    }
    if !is_directory {
        let child_prefix = format!("{key}/");
        if paths
            .range::<str, _>((std::ops::Bound::Included(child_prefix.as_str()), std::ops::Bound::Unbounded))
            .next()
            .is_some_and(|(existing, _)| existing.starts_with(&child_prefix))
        {
            return Err(format!("file {path} collides with an existing child path"));
        }
    }
    paths.insert(key, is_directory);
    Ok(())
}

fn validate_zip_type<R: Read>(entry: &zip::read::ZipFile<'_, R>) -> Result<(), String> {
    let Some(mode) = entry.unix_mode() else {
        return Ok(());
    };
    let file_type = mode & 0o170000;
    if file_type == 0 || file_type == 0o100000 || (file_type == 0o040000 && entry.is_dir()) {
        Ok(())
    } else {
        Err("ZIP contains a link or special file".to_owned())
    }
}

fn stage_pak(workspace: &Path, scope: &str) -> Result<File, UnrealEngineError> {
    tempfile::tempfile_in(workspace).map_err(|source| io_error(scope, source))
}
