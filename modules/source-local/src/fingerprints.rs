use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use mintcat_runtime_broker::DirectorySnapshot;
use mintcat_runtime_kernel::KernelDatabase;
use rusqlite::{params, TransactionBehavior};
use sha2::{Digest as _, Sha256};

use crate::LocalSourceError;

const MIGRATION: &str = r#"
CREATE TABLE local_source_fingerprints (
  path_key BLOB PRIMARY KEY,
  stamp BLOB NOT NULL,
  digest TEXT NOT NULL,
  differs INTEGER NOT NULL,
  members BLOB NOT NULL,
  checksum BLOB NOT NULL
) WITHOUT ROWID;
"#;

type Hash = [u8; 32];

/// Relative paths from a native watch. Hints select members to verify; never
/// open a path from an event, only entries in the authorized inventory.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ChangedPaths(HashSet<PathBuf>);

impl ChangedPaths {
    pub fn insert(&mut self, path: &Path) -> bool {
        #[cfg(windows)]
        let path = PathBuf::from(path.to_string_lossy().to_uppercase());
        #[cfg(not(windows))]
        let path = path.to_owned();
        self.0.insert(path)
    }

    pub fn len(&self) -> usize { self.0.len() }

    pub fn is_empty(&self) -> bool { self.0.is_empty() }

    fn includes(&self, relative: &str) -> bool {
        #[cfg(windows)]
        let relative = relative.to_uppercase();
        self.0.is_empty() || Path::new(&relative).ancestors().any(|p| self.0.contains(p))
    }
}

pub(super) fn path_key(path: &Path) -> Hash {
    Sha256::digest(path.as_os_str().as_encoded_bytes()).into()
}

fn timestamp(time: SystemTime) -> [u8; 16] {
    let nanos = match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_nanos() as i128,
        Err(error) => -(error.duration().as_nanos() as i128),
    };
    nanos.to_le_bytes()
}

pub(super) fn file_stamp(size: u64, modified: SystemTime) -> Hash {
    Sha256::new().chain_update(size.to_le_bytes()).chain_update(timestamp(modified)).finalize().into()
}

// The bundle is ordered by relative path. A different layout alone proves a
// mismatch; only equal layouts can use the corresponding per-entry digests.
pub(super) fn directory_stamps(snapshot: &DirectorySnapshot) -> (Hash, Hash) {
    let mut layout = Sha256::new().chain_update(mintcat_sdk::DIRECTORY_SNAPSHOT_MAGIC);
    let mut stamp = Sha256::new();
    for entry in &snapshot.entries {
        layout.update((entry.relative_path.len() as u64).to_le_bytes());
        layout.update(entry.relative_path.as_bytes());
        layout.update(entry.size.to_le_bytes());
        stamp.update(timestamp(entry.modified));
    }
    let layout: Hash = layout.finalize().into();
    (stamp.chain_update(layout).finalize().into(), layout)
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Fingerprint {
    stamp: Hash,
    pub digest: String,
    // A member comparison can disprove this bundle digest without computing a new one.
    differs: bool,
    // Layout hash, then (mtime in ns, verified SHA-256) in bundle order. No paths.
    members: Vec<u8>,
}

const MEMBER_BYTES: usize = 16 + 32;

impl Fingerprint {
    pub fn exact(stamp: Hash, digest: String) -> Self {
        Self { stamp, digest, differs: false, members: Vec::new() }
    }

    pub fn captured(snapshot: &DirectorySnapshot, digest: String) -> Self {
        let (stamp, layout) = directory_stamps(snapshot);
        let mut result = Self::exact(stamp, digest);
        if let Some(hashes) = &snapshot.digests {
            result.members.reserve(32 + MEMBER_BYTES * hashes.len());
            result.members.extend_from_slice(&layout);
            for (entry, hash) in snapshot.entries.iter().zip(hashes) {
                result.members.extend_from_slice(&timestamp(entry.modified));
                result.members.extend_from_slice(hash);
            }
        }
        result
    }

    pub fn matches(&self, stamp: Hash, expected: &str) -> Option<bool> {
        if self.stamp != stamp || (self.differs && self.digest != expected) {
            return None;
        }
        Some(!self.differs && self.digest == expected)
    }

    pub fn compare_members(
        &self,
        snapshot: &DirectorySnapshot,
        layout: Hash,
        changes: Option<&ChangedPaths>,
        mut hash: impl FnMut(&str, u64) -> Result<Hash, LocalSourceError>,
    ) -> Result<Option<bool>, LocalSourceError> {
        if self.members.is_empty() {
            return Ok(None);
        }
        if !self.members.starts_with(&layout) || self.members.len() != 32 + MEMBER_BYTES * snapshot.entries.len() {
            return Ok(Some(false));
        }
        // Verify touched entries even if their timestamps were restored. When
        // recovering a mismatch the previous pass may have stopped at the first
        // difference, so also verify the remaining members before clearing it.
        for touched in [true, false] {
            if !touched && !self.differs {
                break;
            }
            for (entry, member) in snapshot.entries.iter().zip(self.members[32..].chunks_exact(MEMBER_BYTES)) {
                let edited = timestamp(entry.modified) != member[..16]
                    || changes.is_some_and(|paths| paths.includes(&entry.relative_path));
                if edited == touched
                    && hash(&entry.relative_path, entry.size)? != member[16..]
                {
                    return Ok(Some(false));
                }
            }
        }
        Ok(Some(true))
    }

    fn update_directory(&mut self, snapshot: &DirectorySnapshot, stamp: Hash, matches: bool) {
        self.stamp = stamp;
        self.differs = !matches;
        if matches {
            for (entry, member) in snapshot.entries.iter().zip(self.members[32..].chunks_exact_mut(MEMBER_BYTES)) {
                member[..16].copy_from_slice(&timestamp(entry.modified));
            }
        }
    }

    // A malformed cache row is a miss, never a source of an installed status.
    fn checksum(&self, key: &Hash) -> Hash {
        Sha256::new().chain_update(key).chain_update(self.stamp).chain_update(self.digest.as_bytes())
            .chain_update([u8::from(self.differs)]).chain_update(&self.members).finalize().into()
    }
}

#[derive(Default)]
struct State {
    known: BTreeMap<Hash, Arc<Fingerprint>>,
    dirty: BTreeSet<Hash>,
}

pub(super) struct Fingerprints {
    database: KernelDatabase,
    state: Mutex<State>,
}

impl Fingerprints {
    pub fn open(database: KernelDatabase) -> Result<Self, LocalSourceError> {
        database.apply_migration("modules.source-local", 1, MIGRATION)?;
        let mut state = State::default();
        {
            let connection = database.connection()?;
            let mut query = connection.prepare(
                "SELECT path_key, stamp, digest, differs, members, checksum FROM local_source_fingerprints",
            )?;
            let mut rows = query.query([])?;
            while let Some(row) = rows.next()? {
                let (Ok(key), Ok(stamp), Ok(digest), Ok(differs), Ok(members), Ok(checksum)) = (
                    row.get::<_, Hash>(0), row.get(1), row.get(2), row.get(3), row.get(4), row.get::<_, Hash>(5),
                ) else { continue };
                let value = Fingerprint { stamp, digest, differs, members };
                if value.checksum(&key) == checksum {
                    state.known.insert(key, Arc::new(value));
                }
            }
        }
        Ok(Self { database, state: Mutex::new(state) })
    }

    pub fn get(&self, key: &Hash) -> Option<Arc<Fingerprint>> {
        self.state.lock().expect("source cache poisoned").known.get(key).cloned()
    }

    pub fn record(&self, key: Hash, value: Fingerprint) {
        let mut state = self.state.lock().expect("source cache poisoned");
        if state.known.get(&key).map(Arc::as_ref) != Some(&value) {
            state.known.insert(key, Arc::new(value));
            state.dirty.insert(key);
        }
    }

    pub fn update_directory(
        &self, key: Hash, previous: Arc<Fingerprint>, snapshot: &DirectorySnapshot, stamp: Hash, matches: bool,
    ) {
        if previous.matches(stamp, &previous.digest) == Some(matches) {
            return;
        }
        let mut state = self.state.lock().expect("source cache poisoned");
        let Some(current) = state.known.get_mut(&key) else { return };
        if Arc::ptr_eq(current, &previous) {
            // Reuse the manifest unless another reader still holds it.
            drop(previous);
            Arc::make_mut(current).update_directory(snapshot, stamp, matches);
            state.dirty.insert(key);
        }
    }

    pub fn forget(&self, key: Hash) {
        let mut state = self.state.lock().expect("source cache poisoned");
        if state.known.remove(&key).is_some() {
            state.dirty.insert(key);
        }
    }

    pub fn flush(&self) -> Result<(), LocalSourceError> {
        let mut state = self.state.lock().expect("source cache poisoned");
        if state.dirty.is_empty() {
            return Ok(());
        }
        let mut connection = self.database.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut delete = transaction.prepare("DELETE FROM local_source_fingerprints WHERE path_key = ?1")?;
            let mut save = transaction.prepare(
                "INSERT OR REPLACE INTO local_source_fingerprints(path_key, stamp, digest, differs, members, checksum)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for key in &state.dirty {
                if let Some(value) = state.known.get(key) {
                    save.execute(params![key, value.stamp, value.digest, value.differs, value.members, value.checksum(key)])?;
                } else {
                    delete.execute([key])?;
                }
            }
        }
        transaction.commit()?;
        state.dirty.clear();
        Ok(())
    }
}
