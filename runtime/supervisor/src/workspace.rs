use std::{
    ffi::OsStr,
    fs::{self, File},
    io,
    path::{Path, PathBuf},
};

use fs2::FileExt;
use uuid::{Uuid, Variant};

use self::platform::Directory;

const ROOT: &str = "worker-workspaces";
const ADMISSION: &str = ".admission.lock";
const WORKER_LOCK: &str = ".worker.lock";

pub(super) struct WorkerWorkspace {
    root: WorkspaceRoot,
    path: PathBuf,
    active: Option<(Directory, File)>,
}

impl WorkerWorkspace {
    pub(super) fn create(runtime_dir: &Path, id: Uuid) -> io::Result<Self> {
        if !is_v4(id) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "workspace ID must be a v4 UUID"));
        }
        let root = open_root(runtime_dir, true)?;
        let _admission = admit(&root.dir)?;
        let mut buffer = Uuid::encode_buffer();
        let name = OsStr::new(id.hyphenated().encode_lower(&mut buffer));
        // An existing UUID is never reused, even if its lock is available.
        root.dir.create_child(name)?;
        let initialized = (|| {
            let dir = root.dir.child(name)?;
            let path = fs::canonicalize(root.path.join(name))?;
            if path.parent() != Some(root.path.as_path()) || path.file_name() != Some(name) {
                return Err(invalid_entry("workspace did not resolve to its private directory"));
            }
            let lock = dir.marker(WORKER_LOCK, Marker::New)?;
            FileExt::try_lock_exclusive(&lock)?;
            Ok((path, dir, lock))
        })();
        match initialized {
            Ok((path, dir, lock)) => Ok(Self { root, path, active: Some((dir, lock)) }),
            Err(error) => {
                if let Err(rollback) = root.dir.remove_entry(name) {
                    eprintln!("could not roll back worker workspace {}: {rollback}", root.path.join(name).display());
                }
                Err(error)
            }
        }
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    #[cfg(unix)]
    pub(super) fn configure_child(&self, command: &mut tokio::process::Command) -> io::Result<()> {
        use std::os::fd::AsRawFd;

        let (_, lock) = self.active.as_ref().expect("live worker workspace");
        let inherited_lock = lock.try_clone()?;
        // The duplicate shares the flock with the parent. Keep it across exec so a
        // daemon crash cannot make a still-running child look abandoned to a sweep.
        // SAFETY: The hook only calls async-signal-safe fcntl and reads its result.
        unsafe {
            command.pre_exec(move || {
                let fd = inherited_lock.as_raw_fd();
                let flags = libc::fcntl(fd, libc::F_GETFD);
                if flags == -1 || libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        Ok(())
    }

    pub(super) fn clean_game_build(&self) -> io::Result<()> {
        let (dir, _) = self.active.as_ref().expect("live worker workspace");
        let build = dir.remove_entry(OsStr::new("build"));
        let cache = dir.clean_contents_below(&["state", "cache"]);
        let legacy_blobs = dir.clean_contents_below(&["state", "artifacts", "blobs", "sha256"]);
        build.and(cache).and(legacy_blobs)
    }

    pub(super) fn close(mut self) -> io::Result<()> {
        self.cleanup()
    }

    pub(super) fn leave_for_sweep(mut self) {
        self.active.take();
    }

    fn cleanup(&mut self) -> io::Result<()> {
        let Some((dir, lock)) = self.active.take() else { return Ok(()); };
        let _admission = admit(&self.root.dir)?;
        let name = self.path.file_name().expect("canonical workspace UUID");
        reap(&self.root.dir, name, dir, Some(lock))
    }
}

impl Drop for WorkerWorkspace {
    fn drop(&mut self) {
        if let Err(error) = self.cleanup() {
            eprintln!("could not clean worker workspace {}: {error}", self.path.display());
        }
    }
}

/// Returns whether there are locked workspaces to revisit on a later sweep.
pub(super) fn sweep_abandoned(runtime_dir: &Path) -> io::Result<bool> {
    let root = match open_root(runtime_dir, false) {
        Ok(root) => root,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    let _admission = admit(&root.dir)?;
    let mut locked = false;
    root.dir.visit(|name| {
        let Some(text) = name.to_str() else { return Ok(()); };
        if !Uuid::parse_str(text).is_ok_and(|id| {
            is_v4(id) && &*id.hyphenated().encode_lower(&mut Uuid::encode_buffer()) == text
        }) {
            return Ok(());
        }
        let skipped = sweep_one(&root.dir, name).map_err(|error| {
            io::Error::new(error.kind(), format!("sweeping {}: {error}", root.path.join(name).display()))
        })?;
        locked |= skipped;
        Ok(())
    })?;
    Ok(locked)
}

fn sweep_one(root: &Directory, name: &OsStr) -> io::Result<bool> {
    let dir = match root.child(name) {
        Ok(dir) => dir,
        // Files and reparse entries named after UUIDs are not identifiable as ours.
        Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::InvalidData) => return Ok(false),
        Err(error) => return Err(error),
    };
    let lock = match dir.marker(WORKER_LOCK, Marker::Existing) {
        Ok(lock) => {
            match FileExt::try_lock_exclusive(&lock) {
                Ok(()) => Some(lock),
                Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => return Ok(true),
                Err(error) => return Err(error),
            }
        }
        // Old signed workers' workspaces were never guarded. Admission prevents a
        // concurrent create from looking like one before it has installed its lock.
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    reap(root, name, dir, lock)?;
    Ok(false)
}

fn reap(root: &Directory, name: &OsStr, dir: Directory, lock: Option<File>) -> io::Result<()> {
    // Remove the marker last; if removing other entries fails, leave it for a future
    // sweep. Admission and the worker's lock both remain held through dir removal.
    dir.remove_contents(Some(OsStr::new(WORKER_LOCK)))?;
    if lock.is_some() {
        dir.unlink_marker(WORKER_LOCK)?;
    }
    drop(dir);
    let result = root.remove_child(name);
    drop(lock);
    result
}

struct WorkspaceRoot {
    path: PathBuf,
    dir: Directory,
    // Windows traversal uses pinned absolute paths rather than relative handles.
    #[cfg(windows)]
    _runtime: Directory,
}

fn open_root(runtime_dir: &Path, create: bool) -> io::Result<WorkspaceRoot> {
    let runtime_path = fs::canonicalize(runtime_dir)?;
    let runtime = Directory::open_parent(&runtime_path)?;
    let name = OsStr::new(ROOT);
    if create {
        match runtime.create_child(name) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            result => result?,
        }
    }
    let dir = runtime.child(name)?;
    let path = fs::canonicalize(runtime_path.join(name))?;
    if path.parent() != Some(runtime_path.as_path()) {
        return Err(invalid_entry("workspace root resolved outside its parent"));
    }
    Ok(WorkspaceRoot {
        path,
        dir,
        #[cfg(windows)]
        _runtime: runtime,
    })
}

fn admit(root: &Directory) -> io::Result<File> {
    let file = root.marker(ADMISSION, Marker::Admission)?;
    FileExt::lock_exclusive(&file)?;
    Ok(file)
}

fn is_v4(id: Uuid) -> bool {
    id.get_version_num() == 4 && id.get_variant() == Variant::RFC4122
}

fn invalid_entry(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn missing_ok(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[derive(Clone, Copy)]
enum Marker {
    Existing,
    New,
    Admission,
}

impl Directory {
    fn clean_contents_below(&self, path: &[&str]) -> io::Result<()> {
        let Some((part, rest)) = path.split_first() else {
            return self.remove_contents(None);
        };
        // Keep every ancestor alive until cleanup returns; on Windows its
        // handle prevents each component from becoming a reparse point.
        match self.child(OsStr::new(part)) {
            Ok(child) => child.clean_contents_below(rest),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }

    fn remove_contents(&self, except: Option<&OsStr>) -> io::Result<()> {
        self.visit(|name| {
            if Some(name) == except {
                return Ok(());
            }
            self.remove_entry(name)
        })
    }

    #[cfg(unix)]
    fn remove_entry(&self, name: &OsStr) -> io::Result<()> {
        match self.child(name) {
            Ok(child) => {
                child.remove_contents(None)?;
                drop(child);
                self.remove_child(name)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::InvalidData => self.remove_leaf(name),
            Err(error) => Err(error),
        }
    }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::os::{fd::OwnedFd, unix::ffi::OsStrExt};

    use rustix::{
        fs::{self as fd, AtFlags, Dir, Mode, OFlags},
        io::Errno,
    };

    const DIRECTORY: OFlags = OFlags::RDONLY.union(OFlags::DIRECTORY).union(OFlags::NOFOLLOW).union(OFlags::CLOEXEC);
    const PRIVATE_DIR: Mode = Mode::RUSR.union(Mode::WUSR).union(Mode::XUSR);

    // Descriptor-relative traversal ensures a symlink swapped in under the worker
    // cannot redirect us, even between opening a child directory and visiting it.
    pub(super) struct Directory(OwnedFd);

    impl Directory {
        pub(super) fn open_parent(path: &Path) -> io::Result<Self> {
            open_dir(fd::open(path, DIRECTORY, Mode::empty()))
        }

        pub(super) fn child(&self, name: &OsStr) -> io::Result<Self> {
            open_dir(fd::openat(&self.0, name, DIRECTORY, Mode::empty()))
        }

        pub(super) fn create_child(&self, name: &OsStr) -> io::Result<()> {
            Ok(fd::mkdirat(&self.0, name, PRIVATE_DIR)?)
        }

        pub(super) fn marker(&self, name: &str, marker: Marker) -> io::Result<File> {
            let create = match marker {
                Marker::Existing => OFlags::empty(),
                Marker::New => OFlags::CREATE | OFlags::EXCL,
                Marker::Admission => OFlags::CREATE,
            };
            let flags = OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK | create;
            let file = File::from(fd::openat(&self.0, name, flags, Mode::RUSR | Mode::WUSR)?);
            if !file.metadata()?.is_file() {
                return Err(invalid_entry("workspace lock is not a regular file"));
            }
            Ok(file)
        }

        pub(super) fn unlink_marker(&self, name: &str) -> io::Result<()> {
            self.remove_leaf(OsStr::new(name))
        }

        pub(super) fn remove_leaf(&self, name: &OsStr) -> io::Result<()> {
            missing_ok(fd::unlinkat(&self.0, name, AtFlags::empty()).map_err(Into::into))
        }

        pub(super) fn remove_child(&self, name: &OsStr) -> io::Result<()> {
            missing_ok(fd::unlinkat(&self.0, name, AtFlags::REMOVEDIR).map_err(Into::into))
        }

        pub(super) fn visit(&self, mut visit: impl FnMut(&OsStr) -> io::Result<()>) -> io::Result<()> {
            let mut result = Ok(());
            for entry in Dir::read_from(&self.0)? {
                let next = entry.map_err(io::Error::from).and_then(|entry| {
                    let name = entry.file_name().to_bytes();
                    if matches!(name, b"." | b"..") {
                        return Ok(());
                    }
                    visit(OsStr::from_bytes(name))
                });
                result = result.and(next);
            }
            result
        }
    }

    fn open_dir(result: rustix::io::Result<OwnedFd>) -> io::Result<Directory> {
        match result {
            Ok(fd) => Ok(Directory(fd)),
            Err(Errno::NOTDIR | Errno::LOOP) => Err(invalid_entry("workspace entry is not a real directory")),
            Err(error) => Err(error.into()),
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::{fs::{MetadataExt, OpenOptionsExt}, io::AsRawHandle};

    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfoEx, SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_FLAG_DELETE,
        FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
        FILE_DISPOSITION_INFO_EX, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    pub(super) struct Directory {
        path: PathBuf,
        // All pins deny replacement. Only the shared parent allows writes.
        _pin: File,
    }

    impl Directory {
        pub(super) fn open_parent(path: &Path) -> io::Result<Self> {
            // The cache also receives .part -> digest renames, which need write
            // sharing on the destination directory. Keep denying delete, and pin
            // worker-workspaces itself and all descendants without write sharing.
            Self::open_path(path.to_owned(), FILE_SHARE_READ | FILE_SHARE_WRITE)
        }

        fn open_path(path: PathBuf, share: u32) -> io::Result<Self> {
            let pin = fs::OpenOptions::new()
                .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
                .share_mode(share)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(&path)?;
            let metadata = pin.metadata()?;
            if !metadata.is_dir() || is_reparse(&metadata) {
                return Err(invalid_entry("workspace entry is not a real directory"));
            }
            Ok(Self { path, _pin: pin })
        }

        pub(super) fn child(&self, name: &OsStr) -> io::Result<Self> {
            let path = self.path.join(name);
            let metadata = fs::symlink_metadata(&path)?;
            if !metadata.is_dir() || is_reparse(&metadata) {
                return Err(invalid_entry("workspace entry is not a real directory"));
            }
            Self::open_path(path, FILE_SHARE_READ)
        }

        pub(super) fn create_child(&self, name: &OsStr) -> io::Result<()> {
            fs::create_dir(self.path.join(name))
        }

        pub(super) fn marker(&self, name: &str, marker: Marker) -> io::Result<File> {
            let share_delete = if matches!(marker, Marker::Admission) { 0 } else { FILE_SHARE_DELETE };
            let file = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(matches!(marker, Marker::Admission))
                .create_new(matches!(marker, Marker::New))
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | share_delete)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(self.path.join(name))?;
            let metadata = file.metadata()?;
            if !metadata.is_file() || is_reparse(&metadata) {
                return Err(invalid_entry("workspace lock is not a regular file"));
            }
            Ok(file)
        }

        pub(super) fn unlink_marker(&self, name: &str) -> io::Result<()> {
            missing_ok(unlink_posix(&self.path.join(name)))
        }

        pub(super) fn remove_entry(&self, name: &OsStr) -> io::Result<()> {
            let path = self.path.join(name);
            missing_ok((|| {
                let metadata = fs::symlink_metadata(&path)?;
                let reparse = is_reparse(&metadata);
                if metadata.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0 {
                    if reparse {
                        return fs::remove_dir(path);
                    }
                    let child = Self::open_path(path, FILE_SHARE_READ)?;
                    child.remove_contents(None)?;
                    drop(child._pin);
                    fs::remove_dir(child.path)
                } else if metadata.permissions().readonly() {
                    // Read-only is shared across hard links; never clear it to delete
                    // the workspace's name for a blob stored in the persistent store.
                    unlink_posix(&path)
                } else {
                    fs::remove_file(&path)
                }
            })())
        }

        pub(super) fn remove_child(&self, name: &OsStr) -> io::Result<()> {
            missing_ok(fs::remove_dir(self.path.join(name)))
        }

        pub(super) fn visit(&self, mut visit: impl FnMut(&OsStr) -> io::Result<()>) -> io::Result<()> {
            let mut result = Ok(());
            for entry in fs::read_dir(&self.path)? {
                let next = entry.and_then(|entry| visit(&entry.file_name()));
                result = result.and(next);
            }
            result
        }
    }

    fn is_reparse(metadata: &fs::Metadata) -> bool {
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }

    fn unlink_posix(path: &Path) -> io::Result<()> {
        let file = fs::OpenOptions::new()
            .access_mode(DELETE)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let disposition = FILE_DISPOSITION_INFO_EX {
            Flags: FILE_DISPOSITION_FLAG_DELETE
                | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS
                | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
        };
        // SAFETY: Both the open file handle and the correctly sized info buffer
        // remain live for the duration of this call.
        let result = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfoEx,
                (&disposition as *const FILE_DISPOSITION_INFO_EX).cast(),
                std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
            )
        };
        if result == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sweeps_only_unlocked_canonical_workspaces() {
        let runtime = tempfile::tempdir().unwrap();
        let workspace = WorkerWorkspace::create(runtime.path(), Uuid::new_v4()).unwrap();
        let active = workspace.path().to_owned();
        let root = active.parent().unwrap();
        let legacy = root.join(Uuid::new_v4().to_string());
        let unrelated = root.join("keep-me");
        let uppercase = root.join("AAAAAAAA-AAAA-4AAA-AAAA-AAAAAAAAAAAA");
        let canonical_file = root.join(Uuid::new_v4().to_string());
        for dir in [&legacy, &unrelated, &uppercase] {
            fs::create_dir(dir).unwrap();
        }
        fs::write(&canonical_file, b"keep me").unwrap();

        assert!(sweep_abandoned(runtime.path()).unwrap());
        assert!(active.is_dir());
        assert!(!legacy.exists());
        assert!(unrelated.is_dir() && uppercase.is_dir());
        assert!(canonical_file.is_file());

        workspace.leave_for_sweep();
        assert!(active.is_dir());
        assert!(!sweep_abandoned(runtime.path()).unwrap());
        assert!(!active.exists());

        let unspawned = WorkerWorkspace::create(runtime.path(), Uuid::new_v4()).unwrap();
        let path = unspawned.path().to_owned();
        drop(unspawned);
        assert!(!path.exists());
    }

    #[test]
    fn clears_build_and_readonly_blob_links_without_altering_store() {
        let runtime = tempfile::tempdir().unwrap();
        let workspace = WorkerWorkspace::create(runtime.path(), Uuid::new_v4()).unwrap();
        let build = workspace.path().join("build");
        let cache = workspace.path().join("state/cache");
        let legacy_blobs = workspace.path().join("state/artifacts/blobs/sha256");
        let private_config = workspace.path().join("state/artifacts/config");
        let persistent_blob = runtime.path().join("persistent-blob");
        fs::create_dir_all(build.join("staging")).unwrap();
        fs::create_dir_all(&cache).unwrap();
        fs::create_dir_all(&legacy_blobs).unwrap();
        fs::write(&private_config, b"keep config").unwrap();
        fs::write(build.join("staging/output"), b"staged build").unwrap();
        fs::write(&persistent_blob, b"persistent data").unwrap();
        fs::hard_link(&persistent_blob, cache.join("hard-link")).unwrap();
        fs::hard_link(&persistent_blob, legacy_blobs.join("legacy-hard-link")).unwrap();
        let original_mode = fs::metadata(&persistent_blob).unwrap().permissions();
        let mut readonly = original_mode.clone();
        readonly.set_readonly(true);
        fs::set_permissions(&persistent_blob, readonly.clone()).unwrap();
        let private_blob = cache.join("private-only");
        fs::write(&private_blob, b"worker output").unwrap();
        fs::set_permissions(&private_blob, readonly.clone()).unwrap();
        let legacy_private_blob = legacy_blobs.join("older-private-only");
        fs::write(&legacy_private_blob, b"older worker output").unwrap();
        fs::set_permissions(&legacy_private_blob, readonly).unwrap();

        workspace.clean_game_build().unwrap();
        assert!(!build.exists());
        assert!(fs::read_dir(&cache).unwrap().next().is_none());
        assert!(fs::read_dir(&legacy_blobs).unwrap().next().is_none());
        assert_eq!(fs::read(&private_config).unwrap(), b"keep config");
        assert_eq!(fs::read(&persistent_blob).unwrap(), b"persistent data");
        assert!(fs::metadata(&persistent_blob).unwrap().permissions().readonly());
        fs::set_permissions(&persistent_blob, original_mode).unwrap();

        let path = workspace.path().to_owned();
        workspace.close().unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn never_visits_targets_of_workspace_links() {
        let runtime = tempfile::tempdir().unwrap();
        let workspace = WorkerWorkspace::create(runtime.path(), Uuid::new_v4()).unwrap();
        let outside = runtime.path().join("outside");
        let victim = outside.join("cache/keep");
        let legacy_victim = outside.join("artifacts/blobs/sha256/keep");
        fs::create_dir_all(victim.parent().unwrap()).unwrap();
        fs::create_dir_all(legacy_victim.parent().unwrap()).unwrap();
        fs::write(&victim, b"keep me").unwrap();
        fs::write(&legacy_victim, b"keep legacy").unwrap();
        let build = workspace.path().join("build");
        let state = workspace.path().join("state");
        let root_link = workspace.path().parent().unwrap().join(Uuid::new_v4().to_string());
        #[cfg(unix)]
        use std::os::unix::fs::symlink as link_dir;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_dir as link_dir;
        if let Err(error) = link_dir(&outside, &root_link) {
            #[cfg(windows)]
            if error.raw_os_error() == Some(1314) {
                // Windows symlink creation needs Developer Mode or this privilege.
                return;
            }
            panic!("could not create workspace test directory link: {error}");
        }
        link_dir(&outside, &state).unwrap();
        link_dir(&outside, &build).unwrap();

        sweep_abandoned(runtime.path()).unwrap();
        assert!(fs::symlink_metadata(&root_link).unwrap().is_symlink());
        // The staging link itself can be removed; a linked blob ancestor is invalid.
        assert_eq!(workspace.clean_game_build().unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert!(!build.exists());
        workspace.close().unwrap();
        assert_eq!(fs::read(&victim).unwrap(), b"keep me");
        assert_eq!(fs::read(&legacy_victim).unwrap(), b"keep legacy");
    }
}
