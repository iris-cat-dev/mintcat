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
    avoid_system_disk: bool,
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
        self.avoid_system_disk || self.current.is_some()
    }

    pub(super) fn enable_desktop_policy(&mut self, root: &Path, default: &Path) {
        self.avoid_system_disk = true;
        let active = self.active(default);
        // A missing external volume must not change the user's chosen directory.
        if active.is_dir() && mintcat_runtime_kernel::is_system_volume(active) {
            if let Err(error) = self.select(root, default, None) {
                // The daemon must still start so that storage settings and old files work.
                eprintln!("MintCat cache location needs selection: {error}");
            }
        }
    }

    pub(super) fn writable<'a>(&'a self, default: &'a Path) -> Result<&'a Path, ArtifactError> {
        let path = self.active(default);
        if !usable_directory(path)? {
            return Err(ArtifactError::InvalidCacheDirectory(path.to_path_buf()));
        }
        if self.avoid_system_disk && mintcat_runtime_kernel::is_system_volume(path) {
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
        let executable;
        let parent = if automatic && self.avoid_system_disk && mintcat_runtime_kernel::is_system_volume(default) {
            executable = std::env::current_exe()?;
            Some(executable.parent().ok_or(ArtifactError::CacheLocationRequired)?)
        } else {
            parent
        };
        let mut new_directory = None;
        let next = if let Some(parent) = parent {
            if !parent.is_absolute() {
                return Err(ArtifactError::InvalidCacheDirectory(parent.to_path_buf()));
            }
            let parent = dunce::canonicalize(parent)?;
            if self.avoid_system_disk && mintcat_runtime_kernel::is_system_volume(&parent) {
                return Err(ArtifactError::CacheLocationRequired);
            }
            if let Some(path) = self.current.iter().chain(&self.previous).find(|path| {
                (path.parent() == Some(parent.as_path()) || path.as_path() == parent)
                    && usable_directory(path).unwrap_or(false)
            }) {
                Some(path.clone())
            } else {
                let directory = tempfile::Builder::new().prefix("MintCat-cache-").tempdir_in(parent)?;
                let path = directory.path().to_path_buf();
                new_directory = Some(directory);
                Some(path)
            }
        } else {
            fs::create_dir_all(default)?;
            usable_directory(default)?;
            None
        };
        // Reusing a previous cache must still prove it is writable.
        let selected = next.as_deref().unwrap_or(default);
        if self.avoid_system_disk && mintcat_runtime_kernel::is_system_volume(selected) {
            return Err(ArtifactError::CacheLocationRequired);
        }
        tempfile::NamedTempFile::new_in(selected)?.close()?;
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
