use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use super::{sync_directory, ArtifactError};

const CONFIG_FILE: &str = "cache-directories.json";

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct BlobDirectories {
    current: Option<PathBuf>,
    previous: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    automatic: bool,
    #[serde(skip)]
    desktop_policy: bool,
}

impl BlobDirectories {
    pub(super) fn load(root: &Path) -> Result<Self, ArtifactError> {
        match File::open(root.join(CONFIG_FILE)) {
            Ok(file) => Ok(serde_json::from_reader(io::BufReader::new(file))?),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn active<'a>(&'a self, default: &'a Path) -> &'a Path {
        self.current.as_deref().unwrap_or(default)
    }

    pub(super) fn is_default(&self) -> bool {
        self.current.is_none() || self.automatic
    }

    pub(super) fn requires_cache_workspace(&self) -> bool {
        self.desktop_policy || self.current.is_some()
    }

    pub(super) fn enable_desktop_policy(&mut self, root: &Path, default: &Path) {
        self.desktop_policy = true;
        // Never move an explicit choice, even when its volume is disconnected.
        if self.is_default() && (self.automatic && !self.active(default).is_dir()
            || self.current.is_none() && mintcat_runtime_kernel::is_system_volume(default))
        {
            if let Err(error) = self.select(root, default, None) {
                // The daemon must still start so that storage settings and old files work.
                eprintln!("MintCat cache location needs selection: {error}");
            }
        }
    }

    pub(super) fn writable<'a>(&'a self, default: &'a Path) -> Result<&'a Path, ArtifactError> {
        let path = self.active(default);
        if !usable_directory(path)? {
            if self.current.is_none() {
                fs::create_dir_all(default)?;
                usable_directory(default)?;
                return Ok(default);
            }
            return Err(ArtifactError::CacheLocationRequired);
        }
        Ok(path)
    }

    pub(super) fn locations<'a>(&'a self, default: &'a Path) -> impl Iterator<Item = &'a Path> {
        std::iter::once(self.active(default))
            .chain(self.previous.iter().map(PathBuf::as_path))
            .chain(self.current.as_ref().map(|_| default))
    }

    pub(super) fn select(
        &mut self,
        root: &Path,
        default: &Path,
        parent: Option<&Path>,
    ) -> Result<PathBuf, ArtifactError> {
        let automatic = parent.is_none();
        let preferred = if automatic && self.desktop_policy && mintcat_runtime_kernel::is_system_volume(default) {
            std::env::current_exe().ok()
                .and_then(|exe| exe.parent().map(Path::to_owned))
                .filter(|dir| !mintcat_runtime_kernel::is_system_volume(dir))
        } else {
            None
        };
        let candidate = match parent {
            Some(parent) => Some(self.prepare_directory(parent)?),
            // The executable may be under a read-only installation folder.
            None => preferred.as_deref().and_then(|dir| self.prepare_directory(dir).ok()),
        };
        let (next, new_directory) = match candidate {
            Some((path, directory)) => (Some(path), directory),
            None => {
                fs::create_dir_all(default)?;
                usable_directory(default)?;
                tempfile::NamedTempFile::new_in(default)?.close()?;
                (None, None)
            }
        };
        let automatic = automatic && next.is_some();
        if next == self.current && self.automatic == automatic {
            return Ok(self.active(default).to_path_buf());
        }

        let mut updated = self.clone();
        updated.automatic = automatic;
        if let Some(next) = &next {
            updated.previous.retain(|path| path != next);
        }
        if let Some(old) = std::mem::replace(&mut updated.current, next) {
            if updated.current.as_ref() != Some(&old) {
                updated.previous.insert(0, old);
            }
        }
        let mut file = tempfile::NamedTempFile::new_in(root)?;
        serde_json::to_writer(file.as_file_mut(), &updated)?;
        file.as_file().sync_all()?;
        file.persist(root.join(CONFIG_FILE)).map_err(|error| error.error)?;
        if let Some(directory) = new_directory {
            let _ = directory.keep();
        }
        *self = updated;
        sync_directory(root)?;
        Ok(self.active(default).to_path_buf())
    }

    fn prepare_directory(&self, parent: &Path) -> Result<(PathBuf, Option<tempfile::TempDir>), ArtifactError> {
        if !parent.is_absolute() {
            return Err(ArtifactError::InvalidCacheDirectory(parent.to_path_buf()));
        }
        let parent = dunce::canonicalize(parent)?;
        if let Some(path) = self.current.iter().chain(&self.previous).find(|path| {
            (path.parent() == Some(parent.as_path()) || path.as_path() == parent)
                && usable_directory(path).unwrap_or(false)
        }) {
            tempfile::NamedTempFile::new_in(path)?.close()?;
            return Ok((path.clone(), None));
        }
        let directory = tempfile::Builder::new().prefix("MintCat-cache-").tempdir_in(parent)?;
        tempfile::NamedTempFile::new_in(directory.path())?.close()?;
        Ok((directory.path().to_path_buf(), Some(directory)))
    }

    pub(super) fn find_blob(&self, default: &Path, hex: &str) -> Result<PathBuf, ArtifactError> {
        for directory in self.locations(default) {
            let path = directory.join(hex);
            match fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.is_file() && usable_directory(directory)? => return Ok(path),
                Ok(_) => continue,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            }
        }
        Err(ArtifactError::NotFound(format!("sha256:{hex}")))
    }
}

pub(super) fn usable_directory(path: &Path) -> Result<bool, ArtifactError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !is_reparse_point(&metadata) => Ok(true),
        Ok(_) => Err(ArtifactError::InvalidCacheDirectory(path.to_path_buf())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}
