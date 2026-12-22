use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use mintcat_game_api::GameInputFormat;
use mintcat_library_service::{LibraryAuthorization, LibraryError, LibraryStore};
use mintcat_runtime_file_transactions::InstallReceipt;
use mintcat_sdk::{
    ArtifactRef, DeployedProfile, InstallReceiptSummary, InstallReceiptsResult, ReinstallReason,
    SettingsGetParams, SettingsScope,
};
use mintcat_source_local::{ChangedPaths, LocalSource};
use parking_lot::Mutex;

use crate::{file_events::{Changes, FileEvents}, ImmutableInstallPlan, InstallError};

const RESCAN: Duration = Duration::from_secs(300);
const DEGRADED_RESCAN: Duration = Duration::from_secs(30);
const SETTINGS_REFRESH: Duration = Duration::from_secs(5);

// Serialize checks for the same installation, not disk I/O for unrelated games.
type Slot = Arc<Mutex<Option<Deployment>>>;

#[derive(Clone, Default)]
pub(crate) struct Monitors(Arc<Mutex<BTreeMap<String, Slot>>>);

impl Monitors {
    pub fn slot(&self, id: &str) -> Slot {
        let mut slots = self.0.lock();
        if let Some(slot) = slots.get(id) {
            return slot.clone();
        }
        let slot = Slot::default();
        slots.insert(id.to_owned(), slot.clone());
        slot
    }

    pub fn remove(&self, id: &str) {
        let removed = self.0.lock().remove(id);
        drop(removed); // Release the watcher outside the registry lock.
    }
}

struct LocalInput {
    artifact: ArtifactRef,
    directory: bool,
    used_copy: bool,
}

struct Target {
    path: PathBuf,
    local: Option<LocalInput>,
}

impl Target {
    fn check(&self, source: &LocalSource, changes: Option<&ChangedPaths>) -> Option<ReinstallReason> {
        let Some(local) = &self.local else {
            return (!self.path.is_file()).then_some(ReinstallReason::DeployedFileMissing);
        };
        match source.matches_snapshot(&self.path, local.directory, &local.artifact, changes) {
            Ok(None) if local.used_copy => None,
            Ok(None) => Some(ReinstallReason::LocalSourceMissing),
            Ok(Some(true)) if !local.used_copy => None,
            // Unreadable or unsafe replacements must not be reported as installed.
            _ => Some(ReinstallReason::LocalSourceChanged),
        }
    }
}

struct Settings {
    request: SettingsGetParams,
    applied: serde_json::Value,
    changed: bool,
    checked: Instant,
}

pub(crate) struct Deployment {
    pub summary: InstallReceiptsResult,
    targets: Vec<Target>,
    events: Option<FileEvents>,
    // Keep independent mismatches: restoring one file must not clear another warning.
    differences: BTreeMap<usize, ReinstallReason>,
    settings: Option<Settings>,
    scanned: Instant,
}

impl Deployment {
    pub fn load(
        installation_id: &str,
        receipts: Vec<InstallReceipt>,
        plan: Option<ImmutableInstallPlan>,
        library: &LibraryStore,
        authorization: &LibraryAuthorization,
        watch: bool,
    ) -> Result<Self, InstallError> {
        let mut targets = Vec::new();
        let mut settings = None;
        let mut deployed_profile = None;
        if let (Some(receipt), Some(plan)) = (receipts.first(), plan) {
            let profile = plan.profile;
            let root = Path::new(&receipt.root_path);
            let mut sources = match library.local_sources(authorization, &profile.profile_id, profile.content_revision) {
                // The client compares profile identity and revision separately.
                Err(LibraryError::NotFound(_) | LibraryError::RevisionConflict { .. }) => BTreeMap::new(),
                result => result?,
            };
            targets.reserve(receipt.files.len() + sources.len());
            targets.extend(receipt.files.iter().map(|file| Target {
                path: root.join(&file.relative_path), local: None,
            }));
            for input in profile.ordered_inputs {
                let Some(path) = sources.remove(&input.profile_mod_id) else { continue };
                targets.push(Target {
                    path,
                    local: Some(LocalInput {
                        artifact: input.input.artifact,
                        directory: input.input.format == GameInputFormat::DirectorySnapshot,
                        used_copy: plan.missing_local_sources.contains(&input.profile_mod_id),
                    }),
                });
            }
            settings = Some(Settings {
                request: SettingsGetParams {
                    scope: SettingsScope::Value(serde_json::json!({"kind": "game", "gameId": profile.game_id})),
                    section: "game".into(),
                },
                applied: plan.settings.options,
                changed: false,
                checked: Instant::now(),
            });
            deployed_profile = Some(DeployedProfile {
                profile_id: profile.profile_id,
                profile_incarnation_id: profile.profile_incarnation_id,
                content_revision: profile.content_revision,
                installation_incarnation_id: profile.installation_incarnation_id,
                variant_id: plan.variant_id,
                reinstall_reason: None,
            });
        }
        let items = receipts.into_iter().map(|receipt| InstallReceiptSummary {
            receipt_id: receipt.receipt_id,
            installation_id: receipt.installation_id,
            profile_revision: receipt.profile_revision,
            plan_hash: receipt.plan_hash,
            file_count: receipt.files.len() as u64,
            committed_at_ms: receipt.committed_at_ms.max(0) as u64,
        }).collect();
        // Register before taking the baseline so writes during a long scan are not lost.
        let events = (watch && !targets.is_empty()).then(|| Self::listen(&targets));
        Ok(Self {
            summary: InstallReceiptsResult { installation_id: installation_id.to_owned(), items, deployed_profile },
            targets, events, settings, differences: BTreeMap::new(), scanned: Instant::now(),
        })
    }

    fn listen(targets: &[Target]) -> FileEvents {
        FileEvents::new(targets.iter().map(|target| {
            (target.path.as_path(), target.local.as_ref().is_some_and(|local| local.directory))
        }))
    }

    pub fn receipt_id(&self) -> &str {
        &self.summary.items[0].receipt_id
    }

    pub fn refresh(
        &mut self,
        library: &LibraryStore,
        authorization: &LibraryAuthorization,
        source: &LocalSource,
        force: bool,
    ) -> Result<(), InstallError> {
        let Some(settings) = &mut self.settings else { return Ok(()) };
        if force || settings.checked.elapsed() >= SETTINGS_REFRESH {
            let saved = library.get_settings(authorization, &settings.request)?;
            // The adapter supplies defaults for options not yet saved.
            settings.changed = saved.values.as_object().is_some_and(|values| {
                values.iter().any(|(key, value)| settings.applied.get(key) != Some(value))
            });
            settings.checked = Instant::now();
        }
        let settings_changed = settings.changed;
        self.refresh_files(source, force);
        let first = self.differences.values().next();
        let reason = match first {
            Some(ReinstallReason::DeployedFileMissing) => Some(ReinstallReason::DeployedFileMissing),
            _ if settings_changed => Some(ReinstallReason::SettingsChanged),
            _ => first.cloned(),
        };
        if let Some(profile) = &mut self.summary.deployed_profile {
            profile.reinstall_reason = reason;
        }
        Ok(())
    }

    fn refresh_files(&mut self, source: &LocalSource, force: bool) {
        let degraded = self.events.as_ref().is_some_and(FileEvents::degraded);
        let due = self.scanned.elapsed() >= if degraded { DEGRADED_RESCAN } else { RESCAN };
        let changes = self.events.as_ref().map_or(Changes::Empty, |events| events.take(force || due));
        let rescan = matches!(changes, Changes::Rescan);
        // A moved parent can silently detach a native watch even without an error.
        if rescan || due && self.events.is_some() {
            self.events = Some(Self::listen(&self.targets));
        }
        let changed = match changes {
            Changes::Files(files) => files,
            Changes::Empty if !force && !due => return,
            _ => BTreeMap::new(),
        };
        if force || due || rescan {
            self.differences.clear();
            for index in 0..self.targets.len() {
                self.check(index, source, changed.get(&index));
            }
            self.scanned = Instant::now();
        } else {
            for (index, paths) in changed {
                self.check(index, source, Some(&paths));
            }
        }
        if let Err(error) = source.flush_fingerprints() {
            eprintln!("Could not persist local source fingerprints: {error}");
        }
    }

    fn check(&mut self, index: usize, source: &LocalSource, changes: Option<&ChangedPaths>) {
        match self.targets[index].check(source, changes) {
            Some(reason) => { self.differences.insert(index, reason); }
            None => { self.differences.remove(&index); }
        }
    }
}
