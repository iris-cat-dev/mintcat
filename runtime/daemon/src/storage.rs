use super::{
    application::failure, now_ms, AppError, ApplicationCommand as Command, ArtifactError,
    DaemonState, UpdatesCoordinator,
};
use anyhow::Result;
use mintcat_feature_backup::MaintenanceGate;
use mintcat_runtime_artifacts::{BlobInventory, GarbageCollectionReport};
use mintcat_runtime_kernel::{filesystem_details, physical_volume, volume_for_path};
use mintcat_runtime_transfers::{invalidate_transfer_artifacts, retained_artifact_digests_in};
use mintcat_sdk::{StorageCategory, StorageVolume, SystemStoragePreviewResult};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::{Path, PathBuf},
};

#[derive(Debug, thiserror::Error)]
enum StorageError {
    #[error("storage selection changed")]
    Changed,
    #[error("storage in use")]
    Busy,
    #[error("not enough space for cache migration")]
    Space {
        required: u64,
        available: u64,
        volume: Option<String>,
    },
}

pub(super) fn write_failure(
    id: &str,
    details: Value,
    default_code: &str,
    default_key: &str,
) -> Box<AppError> {
    let (code, key) = match details["reason"].as_str() {
        Some("insufficient_space" | "quota_exceeded") => {
            ("INSUFFICIENT_SPACE", "storage.insufficient_space")
        }
        Some("permission_denied" | "read_only") => {
            ("PERMISSION_DENIED", "storage.permission_denied")
        }
        Some("cache_location_required") => {
            ("CACHE_LOCATION_REQUIRED", "storage.cache_location_required")
        }
        _ => (default_code, default_key),
    };
    failure(id, code, key, details)
}

pub(super) fn run(
    state: &DaemonState,
    id: &str,
    command: &Command,
) -> Result<Value, Box<AppError>> {
    execute(state, command).map_err(|error| {
        match error.downcast_ref::<StorageError>() {
            Some(StorageError::Changed) => return failure(id, "RESOURCE_BUSY", "storage.preview_changed", json!({"reason":"preview_changed"})),
            Some(StorageError::Busy) => return failure(id, "RESOURCE_BUSY", "runtime.maintenance", json!({"reason":"resource_busy"})),
            Some(StorageError::Space { required, available, volume }) => {
                let mut details = json!({"reason":"insufficient_space", "stage":"migration", "requiredBytes":required, "availableBytes":available});
                if let Some(volume) = volume { details["volume"] = json!(volume); }
                return failure(id, "INSUFFICIENT_SPACE", "storage.insufficient_space", details);
            }
            None => {}
        }
        if error.chain().filter_map(|cause| cause.downcast_ref::<rusqlite::Error>())
            .any(|e| e.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull)) {
            return failure(id, "INSUFFICIENT_SPACE", "storage.insufficient_space", json!({"reason":"insufficient_space","stage":"database"}));
        }
        let stage = if matches!(command, Command::SystemMigrateCache(_)) { "migration" } else { "cleanup" };
        let details = match error.downcast_ref::<ArtifactError>() {
            Some(ArtifactError::Write { path, source }) => filesystem_details(stage, Some(path), source),
            Some(ArtifactError::Io(source)) => filesystem_details(stage, None, source),
            Some(ArtifactError::CacheLocationRequired | ArtifactError::InvalidCacheDirectory(_)) => {
                json!({"reason":"cache_location_required"})
            }
            Some(ArtifactError::UnverifiedArtifact(_)) => json!({"reason":"artifact_not_verified"}),
            _ => match error.downcast_ref::<std::io::Error>() {
                Some(source) => filesystem_details(stage, None, source),
                None => json!({"reason":"storage_reference_check"}),
            },
        };
        write_failure(id, details, "RECOVERY_REQUIRED", "storage.inspection")
    })
}

fn execute(state: &DaemonState, command: &Command) -> Result<Value> {
    if matches!(command, Command::SystemStoragePreview(_)) {
        let _admission =
            MaintenanceGate::enter_mutation(&state.layout).map_err(|_| StorageError::Busy)?;
        let scan = Scan::read(state)?;
        let cache = state.artifacts.writable_blob_directory().ok();
        let migration_bytes = cache
            .as_ref()
            .filter(|_| scan.inventory.unavailable.is_empty())
            .map_or(0, |path| scan.inventory.migration_size(path).0);
        return Ok(serde_json::to_value(SystemStoragePreviewResult {
            volumes: scan.volumes.into_values().map(Volume::result).collect(),
            unavailable: scan.unavailable.into_iter().collect(),
            migration_bytes,
            cache_dir: cache
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default(),
        })?);
    }

    // Also fences the interval between install/pack publishing a blob and recording
    // its plan or result. Active download consumers are protected independently.
    let _exclusive =
        MaintenanceGate::exclusive(&state.layout, false).map_err(|_| StorageError::Busy)?;
    if !matches!(command, Command::SystemMigrateCache(_)) {
        let pending = state.jobs.database().connection()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM jobs
             WHERE command IN ('install.plan', 'install.apply', 'install.uninstall', 'mods.pack')
               AND state NOT IN ('succeeded', 'cancelled', 'failed', 'awaiting-approval'))",
            [],
            |row| row.get::<_, bool>(0),
        )?;
        if pending {
            return Err(StorageError::Busy.into());
        }
    }
    match command {
        Command::SystemMigrateCache(input) => {
            let target = state.artifacts.writable_blob_directory()?;
            if target != Path::new(&input.cache_dir) {
                return Err(StorageError::Changed.into());
            }
            let inventory = state.artifacts.blob_inventory();
            if !inventory.unavailable.is_empty() {
                return Err(StorageError::Changed.into());
            }
            let (_, required) = inventory.migration_size(&target);
            let available = fs2::available_space(&target)?;
            if required > available {
                return Err(StorageError::Space {
                    required,
                    available,
                    volume: volume_for_path(&target),
                }
                .into());
            }
            let moved = state.artifacts.migrate_blobs(&inventory, &target)?;
            Ok(json!({"movedBytes":moved}))
        }
        Command::SystemStorageCleanup(input) => {
            let scan = Scan::read(state)?;
            let mut volume = scan
                .volumes
                .into_values()
                .find(|volume| volume.id() == input.volume_id)
                .filter(|volume| volume.fingerprint() == input.fingerprint)
                .ok_or(StorageError::Changed)?;
            let mut removed = 0;
            if input.include_online && !volume.online.is_empty() {
                // This transaction retires version/reuse indexes before any unlink.
                let invalidated = state
                    .library
                    .invalidate_online_artifacts(&state.library_authorization, &volume.online)?;
                volume.safe.extend(invalidated);
            }
            if !volume.safe.is_empty() {
                removed += collect(state, &scan.inventory, volume.safe, Some(&volume.physical))?.0;
            }
            if !volume.parts.is_empty() {
                for path in &volume.parts {
                    check_volume(path, &volume.physical)?;
                }
                removed += state.transfers.cleanup_parts(&volume.parts)?;
            }
            for root in &volume.games {
                check_volume(root, &volume.physical)?;
                removed += state.transactions.cleanup_history(root)?.bytes;
            }
            Ok(json!({"removedBytes":removed}))
        }
        Command::UpdatesGc(_) => {
            // Legacy GC never opts into historical game files or online versions.
            let inventory = state.artifacts.blob_inventory();
            let candidates = inventory
                .locations
                .iter()
                .flat_map(|l| l.blobs.keys())
                .cloned()
                .collect();
            Ok(serde_json::to_value(
                collect(state, &inventory, candidates, None)?.1,
            )?)
        }
        _ => unreachable!("only storage commands are routed here"),
    }
}

fn check_volume(path: &Path, physical: &str) -> Result<()> {
    if !path.try_exists()? || physical_volume(path).as_deref() != Some(physical) {
        return Err(StorageError::Changed.into());
    }
    Ok(())
}

fn kernel_retention(state: &DaemonState, connection: &Connection) -> Result<HashSet<String>> {
    let mut retained = UpdatesCoordinator::storage_retained_in(state.updates.as_ref(), connection)?;
    retained.extend(retained_artifact_digests_in(connection)?);
    retained.extend(
        state
            .install
            .service()
            .storage_retained_artifact_digests_in(connection, now_ms()?)?,
    );
    Ok(retained)
}

fn collect(
    state: &DaemonState,
    inventory: &BlobInventory,
    mut candidates: HashSet<String>,
    volume: Option<&str>,
) -> Result<(u64, GarbageCollectionReport)> {
    let legacy = if volume.is_none() {
        state
            .install
            .service()
            .retained_artifact_digests(now_ms()?)?
    } else {
        BTreeSet::new()
    };
    // Lock order: Library writer -> kernel connection -> directory/grant registry.
    // Commit invalidations *before* removal. A crash can orphan bytes, never
    // resurrect a transfer whose verified payload no longer exists.
    state.library.with_locked_artifact_retention(
        &state.library_authorization,
        |mut retained| -> Result<_> {
            retained.extend(legacy);
            let mut connection = state.jobs.database().connection()?;
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            retained.extend(kernel_retention(state, &tx)?);
            candidates.retain(|digest| !retained.contains(digest));
            invalidate_transfer_artifacts(&tx, &candidates)?;
            tx.commit()?;
            let fence = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            retained.extend(kernel_retention(state, &fence)?);
            let report = state.artifacts.collect_selected_blobs(
                inventory,
                &candidates,
                &retained,
                volume,
            )?;
            fence.commit()?;
            Ok(report)
        },
    )?
}

#[derive(Default)]
struct Volume {
    physical: String,
    label: String,
    paths: BTreeSet<String>,
    available: Option<u64>,
    total: Option<u64>,
    usage: BTreeMap<&'static str, (u64, u64)>,
    safe: HashSet<String>,
    online: HashSet<String>,
    games: BTreeSet<PathBuf>,
    parts: HashSet<PathBuf>,
    candidates: Sha256,
}

impl Volume {
    fn id(&self) -> String {
        format!("{:x}", Sha256::digest(self.physical.as_bytes()))
    }

    // Inputs arrive in stable directory/digest, transfer-attempt and game-root
    // order. Free space and unrelated retained files do not invalidate consent.
    fn candidate(&mut self, path: &Path, kind: &str, size: u64, entry: &[u8]) {
        self.candidates.update(path.as_os_str().as_encoded_bytes());
        self.candidates.update([0]);
        self.candidates.update(kind.as_bytes());
        self.candidates.update(size.to_le_bytes());
        self.candidates.update(entry);
    }

    fn fingerprint(&self) -> String {
        let hash = self
            .candidates
            .clone()
            .chain_update(self.physical.as_bytes());
        format!("{:x}", hash.finalize())
    }

    fn account(&mut self, kind: &'static str, used: u64, cleanable: u64) {
        let (total, free) = self.usage.entry(kind).or_default();
        *total += used;
        *free += cleanable;
    }

    fn result(self) -> StorageVolume {
        StorageVolume {
            volume_id: self.id(),
            fingerprint: self.fingerprint(),
            label: self.label,
            paths: self.paths.into_iter().collect(),
            available_bytes: self.available,
            total_bytes: self.total,
            categories: self
                .usage
                .into_iter()
                .map(|(kind, (used_bytes, cleanable_bytes))| StorageCategory {
                    kind: kind.into(),
                    used_bytes,
                    cleanable_bytes,
                })
                .collect(),
        }
    }
}

struct Scan {
    volumes: BTreeMap<String, Volume>,
    inventory: BlobInventory,
    unavailable: BTreeSet<String>,
}

fn display_location(path: &Path) -> String {
    let volume = volume_for_path(path).unwrap_or_default();
    let tail = path.file_name().unwrap_or_default().to_string_lossy();
    format!("{volume}…{}{tail}", std::path::MAIN_SEPARATOR)
}

fn volume_for<'a>(
    volumes: &'a mut BTreeMap<String, Volume>,
    physical: String,
    path: &Path,
) -> &'a mut Volume {
    let volume = volumes.entry(physical.clone()).or_insert_with(|| Volume {
        physical,
        label: volume_for_path(path).unwrap_or_else(|| display_location(path)),
        available: fs2::available_space(path).ok(),
        total: fs2::total_space(path).ok(),
        ..Volume::default()
    });
    volume.paths.insert(display_location(path));
    volume
}

impl Scan {
    fn read(state: &DaemonState) -> Result<Self> {
        let mut volumes = BTreeMap::new();
        let inventory = state.artifacts.blob_inventory();
        let mut unavailable: BTreeSet<_> = inventory
            .unavailable
            .iter()
            .map(|p| display_location(p))
            .collect();
        let library: HashSet<_> = state
            .library
            .retained_artifact_digests(&state.library_authorization)?
            .into_iter()
            .collect();
        let online = state
            .library
            .online_cleanup_candidates(&state.library_authorization)?;
        let reserved = {
            let connection = state.jobs.database().connection()?;
            kernel_retention(state, &connection)?
        };
        for location in &inventory.locations {
            let volume = volume_for(&mut volumes, location.volume.clone(), &location.directory);
            volume.account("artifacts", 0, 0);
            for (digest, &bytes) in &location.blobs {
                let is_online = online.contains(digest);
                let kind = if is_online { "online" } else { "artifacts" };
                let eligible = (is_online || !library.contains(digest))
                    && !reserved.contains(digest)
                    && !location.leased.contains(digest);
                volume.account(kind, bytes, if eligible { bytes } else { 0 });
                if eligible {
                    let set = if is_online {
                        &mut volume.online
                    } else {
                        &mut volume.safe
                    };
                    set.insert(digest.clone());
                    volume.candidate(&location.directory, kind, bytes, digest.as_bytes());
                }
            }
        }
        for part in state.transfers.part_usage()? {
            let Some(directory) = part.path.parent() else {
                continue;
            };
            let Some(device) = physical_volume(directory) else {
                unavailable.insert(display_location(directory));
                continue;
            };
            let volume = volume_for(&mut volumes, device, directory);
            volume.account(
                "temporary",
                part.bytes,
                if part.reclaimable { part.bytes } else { 0 },
            );
            if part.reclaimable {
                volume.candidate(&part.path, "temporary", part.bytes, &[]);
                volume.parts.insert(part.path);
            }
        }
        for root in state.transactions.transaction_roots()? {
            let (Some(device), Ok(usage)) = (
                physical_volume(&root),
                state.transactions.preview_cleanup(&root),
            ) else {
                unavailable.insert(display_location(&root));
                continue;
            };
            let volume = volume_for(&mut volumes, device, &root);
            volume.account("game", usage.bytes + usage.retained_bytes, usage.bytes);
            if usage.files != 0 {
                volume.candidate(&root, "game", usage.bytes, &usage.files.to_le_bytes());
                volume.games.insert(root);
            }
        }
        Ok(Self {
            volumes,
            inventory,
            unavailable,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{BoundDaemon, RuntimeEnvironment, RuntimePaths};
    use mintcat_sdk::{SystemStorageCleanupParams, SystemStoragePreviewParams};

    #[tokio::test]
    async fn stale_selection_never_authorizes_new_or_leased_files() {
        let sandbox = tempfile::tempdir().unwrap();
        let paths = RuntimePaths::new(sandbox.path().join("data")).unwrap();
        let daemon = BoundDaemon::bind(&paths, RuntimeEnvironment::Test).unwrap();
        let state = &daemon.state;
        let preview = || {
            let value = run(
                state,
                "preview",
                &Command::SystemStoragePreview(SystemStoragePreviewParams {}),
            )
            .unwrap();
            mintcat_sdk::validate_command_result("system.storagePreview", 1, &value).unwrap();
            let result: SystemStoragePreviewResult = serde_json::from_value(value).unwrap();
            result
                .volumes
                .into_iter()
                .find(|volume| volume.categories.iter().any(|c| c.kind == "artifacts"))
                .unwrap()
        };
        let cleanup = |volume: &StorageVolume| {
            run(
                state,
                "cleanup",
                &Command::SystemStorageCleanup(SystemStorageCleanupParams {
                    volume_id: volume.volume_id.clone(),
                    fingerprint: volume.fingerprint.clone(),
                    include_online: false,
                }),
            )
        };
        let first = state
            .artifacts
            .publish_blob_reader(&mut &b"first"[..], None)
            .unwrap();
        let initial = preview();
        let second = state
            .artifacts
            .publish_blob_reader(&mut &b"second"[..], None)
            .unwrap();
        assert_eq!(
            cleanup(&initial).unwrap_err().message_key,
            "storage.preview_changed"
        );
        let both = preview();
        let lease = state.artifacts.grant_blob(&first).unwrap();
        assert_eq!(
            cleanup(&both).unwrap_err().message_key,
            "storage.preview_changed"
        );
        assert_eq!(cleanup(&preview()).unwrap()["removedBytes"], second.size);
        assert!(state.artifacts.grant_blob(&second).is_err());
        assert!(lease.open_read().is_ok());
        drop(lease);
        assert_eq!(cleanup(&preview()).unwrap()["removedBytes"], first.size);
        assert_eq!(cleanup(&preview()).unwrap()["removedBytes"], 0);
    }
}
