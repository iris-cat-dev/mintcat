use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use mintcat_source_local::ChangedPaths;
use notify::{
    event::{AccessKind, AccessMode, MetadataKind, ModifyKind},
    Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher,
};

const QUIET: Duration = Duration::from_millis(500);
const MAX_PENDING: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Changes {
    Empty,
    Files(BTreeMap<usize, ChangedPaths>),
    Rescan,
}

pub(crate) struct FileEvents {
    _watcher: Option<RecommendedWatcher>,
    pending: Arc<Mutex<Pending>>,
    registration_failed: bool,
}

impl FileEvents {
    pub(crate) fn new<'a>(targets: impl Iterator<Item = (&'a Path, bool)>) -> Self {
        let mut events = Self {
            _watcher: None,
            pending: Arc::default(),
            registration_failed: false,
        };
        let mut index = Index::default();
        for (id, (path, directory)) in targets.enumerate() {
            match std::path::absolute(path) {
                Ok(path) => index.add(id, path, directory),
                Err(_) => events.registration_failed = true,
            }
        }
        if index.roots.is_empty() {
            return events;
        }

        // The callback never takes the service lock or touches the watcher. In particular,
        // dropping a watcher under the service lock can safely wait for callbacks to finish.
        let index = Arc::new(index);
        let callback_index = Arc::clone(&index);
        let pending = Arc::clone(&events.pending);
        let handler = move |event| {
            pending.lock().expect("file events poisoned").record(&callback_index, event, Instant::now());
        };
        let config = Config::default().with_follow_symlinks(false);
        let Ok(mut watcher) = RecommendedWatcher::new(handler, config) else {
            events.registration_failed = true;
            return events;
        };
        for (root, mode) in index.registrations() {
            let directory = match mode {
                RecursiveMode::Recursive => root.symlink_metadata().is_ok_and(|m| m.is_dir()),
                RecursiveMode::NonRecursive => root.is_dir(),
            };
            if !directory || watcher.watch(root, mode).is_err() {
                events.registration_failed = true;
            }
        }
        events._watcher = Some(watcher);
        events
    }

    pub(crate) fn take(&self, force: bool) -> Changes {
        self.pending.lock().expect("file events poisoned").take(Instant::now(), force)
    }

    pub(crate) fn degraded(&self) -> bool {
        self.registration_failed || self.pending.lock().expect("file events poisoned").rescan.is_some()
    }
}

#[derive(Default)]
struct Index {
    files: HashMap<PathBuf, Vec<usize>>,
    trees: HashMap<PathBuf, Vec<usize>>,
    // Comparison key -> original spelling for the OS, including any long-path prefix.
    roots: HashMap<PathBuf, PathBuf>,
}

impl Index {
    fn add(&mut self, id: usize, path: PathBuf, directory: bool) {
        // Verbatim Windows paths do not treat '/' as a separator in Path::parent.
        #[cfg(windows)]
        let path = match path.to_str() {
            Some(s) if s.contains('/') => PathBuf::from(s.replace('/', "\\")),
            _ => path,
        };
        let key = comparison_key(&path).into_owned();
        // Watching a file itself loses the subscription on atomic replacement. A tree
        // also needs its parent: the recursive watch doesn't survive replacing its root.
        if let (Some(parent), Some(original)) = (key.parent(), path.parent()) {
            if !self.roots.contains_key(parent) {
                self.roots.insert(parent.to_owned(), original.to_owned());
            }
        }
        if directory {
            self.roots.entry(key.clone()).or_insert(path);
            self.trees.entry(key).or_default().push(id);
        } else {
            self.files.entry(key).or_default().push(id);
        }
    }

    fn registrations(&self) -> impl Iterator<Item = (&Path, RecursiveMode)> {
        // Keep covered roots in the index: a rename of a containing directory need
        // not produce individual events for the targets inside it.
        self.roots.iter().filter_map(|(key, root)| {
            if !self.trees.is_empty() && key.ancestors().skip(1).any(|p| self.trees.contains_key(p)) {
                return None;
            }
            let mode = if self.trees.contains_key(key) {
                RecursiveMode::Recursive
            } else {
                RecursiveMode::NonRecursive
            };
            Some((root.as_path(), mode))
        })
    }
}

#[cfg(not(windows))]
fn comparison_key(path: &Path) -> Cow<'_, Path> {
    Cow::Borrowed(path)
}

#[cfg(windows)]
fn comparison_key(path: &Path) -> Cow<'_, Path> {
    let mut key = path.to_string_lossy().to_uppercase();
    if key.contains('/') {
        key = key.replace('/', "\\");
    }
    if key.starts_with(r"\\?\UNC\") {
        key.replace_range(..8, r"\\");
    } else if key.starts_with(r"\\?\") && key.as_bytes().get(5) == Some(&b':') {
        key.drain(..4);
    }
    Cow::Owned(key.into())
}

#[derive(Default)]
struct Pending {
    files: BTreeMap<usize, (Instant, ChangedPaths)>,
    member_count: usize,
    rescan: Option<Instant>,
}

impl Pending {
    fn record(&mut self, index: &Index, event: notify::Result<Event>, now: Instant) {
        let Ok(event) = event else { return self.invalidate(now) };
        if event.need_rescan() {
            return self.invalidate(now);
        }
        match event.kind {
            EventKind::Access(AccessKind::Close(AccessMode::Write)) => {}
            EventKind::Access(_) | EventKind::Modify(ModifyKind::Metadata(MetadataKind::AccessTime)) => return,
            _ => {}
        }
        if event.paths.is_empty() {
            return self.invalidate(now);
        }
        let topology = matches!(event.kind,
            EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
        );
        // Rename events may contain both the old and the new path.
        for path in &event.paths {
            let key = comparison_key(path);
            if topology && index.roots.contains_key(key.as_ref()) {
                return self.invalidate(now);
            }
            if let Some(ids) = index.files.get(key.as_ref()) {
                self.mark(ids, None, now);
            }
            if !index.trees.is_empty() {
                for root in key.ancestors() {
                    if let Some(ids) = index.trees.get(root) {
                        self.mark(ids, key.strip_prefix(root).ok(), now);
                    }
                }
            }
        }
    }

    fn invalidate(&mut self, now: Instant) {
        self.files.clear();
        self.member_count = 0;
        self.rescan = Some(now);
    }

    fn mark(&mut self, ids: &[usize], member: Option<&Path>, now: Instant) {
        if self.rescan.is_some() {
            self.rescan = Some(now);
            return;
        }
        for &id in ids {
            let (last, paths) = self.files.entry(id).or_insert_with(|| (now, ChangedPaths::default()));
            *last = now;
            if member.is_some_and(|path| paths.insert(path)) {
                self.member_count += 1;
            }
            if self.files.len() > MAX_PENDING || self.member_count > MAX_PENDING {
                return self.invalidate(now);
            }
        }
    }

    fn take(&mut self, now: Instant, force: bool) -> Changes {
        let ready = |last| force || now.saturating_duration_since(last) >= QUIET;
        if let Some(last) = self.rescan {
            if !ready(last) {
                return Changes::Empty;
            }
            self.rescan = None;
            return Changes::Rescan;
        }
        // A single file being written continuously must not delay independent targets.
        let mut ids = BTreeMap::new();
        self.files.retain(|&id, (last, paths)| {
            if ready(*last) {
                self.member_count -= paths.len();
                ids.insert(id, std::mem::take(paths));
                false
            } else {
                true
            }
        });
        if ids.is_empty() { Changes::Empty } else { Changes::Files(ids) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, Flag, RemoveKind, RenameMode};

    fn files(ids: &[usize]) -> Changes {
        Changes::Files(ids.iter().map(|&id| (id, ChangedPaths::default())).collect())
    }

    fn member(path: &str) -> ChangedPaths {
        let mut paths = ChangedPaths::default();
        paths.insert(Path::new(path));
        paths
    }

    #[test]
    fn replacement_restore_and_deletion_share_one_parent_watch() {
        let mut index = Index::default();
        index.add(0, "mods/a.pak".into(), false);
        index.add(1, "mods/b.pak".into(), false);
        index.add(2, "mods/a.pak".into(), false);
        index.add(3, "game/deployed.pak".into(), false);
        assert_eq!(index.roots.len(), 2);
        let now = Instant::now();
        let mut pending = Pending::default();
        let rename = Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
            .add_path("mods/a.pak".into()).add_path("mods/b.pak".into());
        pending.record(&index, Ok(rename), now);
        let remove = Event::new(EventKind::Remove(RemoveKind::File)).add_path("game/deployed.pak".into());
        pending.record(&index, Ok(remove), now);
        assert_eq!(pending.take(now, true), files(&[0, 1, 2, 3]));
        let create = Event::new(EventKind::Create(CreateKind::File)).add_path("mods/a.pak".into());
        pending.record(&index, Ok(create), now);
        assert_eq!(pending.take(now, true), files(&[0, 2]));
        assert_eq!(pending.take(now, true), Changes::Empty);
    }

    #[test]
    fn tree_events_match_component_ancestors_and_root_removal_rebuilds_watches() {
        let mut index = Index::default();
        index.add(0, "mods/tree".into(), true);
        index.add(1, "mods/tree/sub".into(), true);
        index.add(2, "mods/tree/sub/x".into(), false);
        index.add(3, "mods/tree2".into(), true);
        let registrations: HashMap<_, _> = index.registrations().collect();
        assert_eq!(registrations.len(), 3);
        assert_eq!(registrations[Path::new("mods")], RecursiveMode::NonRecursive);
        assert_eq!(registrations[Path::new("mods/tree")], RecursiveMode::Recursive);
        assert!(!registrations.contains_key(Path::new("mods/tree/sub")));
        let mut pending = Pending::default();
        let now = Instant::now();
        let modify = Event::new(EventKind::Modify(ModifyKind::Any));
        pending.record(&index, Ok(modify.clone().add_path("mods/tree2/y".into())), now);
        assert_eq!(pending.take(now, true), Changes::Files(BTreeMap::from([(3, member("y"))])));
        pending.record(&index, Ok(modify.add_path("mods/tree/sub/x".into())), now);
        assert_eq!(pending.take(now, true), Changes::Files(BTreeMap::from([
            (0, member("sub/x")), (1, member("x")), (2, ChangedPaths::default()),
        ])));
        for root in ["mods/tree/sub", "mods/tree"] {
            let remove = Event::new(EventKind::Remove(RemoveKind::Folder)).add_path(root.into());
            pending.record(&index, Ok(remove), now);
            assert_eq!(pending.take(now + QUIET, false), Changes::Rescan);
        }
    }

    #[test]
    fn debounce_is_per_target_and_ignores_reads_and_sibling_noise() {
        let mut index = Index::default();
        index.add(0, "mods/a".into(), false);
        index.add(1, "mods/b".into(), false);
        let mut pending = Pending::default();
        let start = Instant::now();
        let later = start + Duration::from_millis(499);
        let write = Event::new(EventKind::Modify(ModifyKind::Any));
        pending.record(&index, Ok(write.clone().add_path("mods/a".into()).add_path("mods/b".into())), start);
        let close = Event::new(EventKind::Access(AccessKind::Close(AccessMode::Write)));
        pending.record(&index, Ok(close.add_path("mods/b".into())), later);
        let read = Event::new(EventKind::Access(AccessKind::Close(AccessMode::Read)));
        pending.record(&index, Ok(read.add_path("mods/a".into())), later);
        pending.record(&index, Ok(write.add_path("mods/unrelated".into())), later);
        assert_eq!(pending.take(later, false), Changes::Empty);
        assert_eq!(pending.take(start + QUIET, false), files(&[0]));
        assert_eq!(pending.take(later + QUIET, false), files(&[1]));
        assert_eq!(pending.take(later + QUIET, true), Changes::Empty);
    }

    #[test]
    fn lost_events_and_overflow_replace_partial_results_with_one_rescan() {
        let index = Index::default();
        let mut pending = Pending::default();
        let now = Instant::now();
        pending.mark(&[2], None, now);
        let lost = Event::new(EventKind::Other).set_flag(Flag::Rescan);
        pending.record(&index, Ok(lost), now);
        assert_eq!(pending.take(now, false), Changes::Empty);
        assert_eq!(pending.take(now, true), Changes::Rescan);
        assert_eq!(pending.take(now, true), Changes::Empty);
        pending.record(&index, Err(notify::Error::generic("unavailable")), now);
        assert_eq!(pending.take(now + QUIET, false), Changes::Rescan);
        for id in 0..=MAX_PENDING {
            pending.mark(&[id], None, now);
        }
        assert!(pending.files.is_empty());
        assert_eq!(pending.take(now + QUIET, false), Changes::Rescan);
    }

    #[test]
    fn unavailable_parent_degrades_without_inventing_events() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("unavailable/mod.pak");
        let events = FileEvents::new(std::iter::once((target.as_path(), false)));
        assert!(events.degraded());
        assert_eq!(events.take(true), Changes::Empty);
    }

    #[cfg(windows)]
    #[test]
    fn windows_keys_match_verbatim_disk_and_unc_paths_without_io() {
        let mut index = Index::default();
        index.add(0, r"\\?\C:\Mods\ä.PAK".into(), false);
        index.add(1, r"c:/mods/b.pak".into(), false);
        index.add(2, r"\\?\UNC\Server\Share\Tree".into(), true);
        assert_eq!(index.roots.len(), 3);
        let mut pending = Pending::default();
        let now = Instant::now();
        let event = Event::new(EventKind::Modify(ModifyKind::Any))
            .add_path(r"C:/mods/Ä.pak".into())
            .add_path(r"\\?\C:\MODS\B.PAK".into())
            .add_path(r"\\server\share\tree\sub\x".into());
        pending.record(&index, Ok(event), now);
        assert_eq!(pending.take(now, true), Changes::Files(BTreeMap::from([
            (0, ChangedPaths::default()), (1, ChangedPaths::default()), (2, member("sub/x")),
        ])));
    }
}
