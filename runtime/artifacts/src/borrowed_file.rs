use std::{fs::{self, File, Metadata, OpenOptions}, io::Read, path::{Path, PathBuf}};

use mintcat_sdk::{ArtifactGrantAccess, ArtifactGrantDescriptor, ArtifactRef};
use uuid::Uuid;

use super::{checked_relative_path, digest_reader, ArtifactError, ArtifactGrant};

/// Holds the verified installed file open for the worker invocation. On Windows
/// sharing permits only other readers; on Unix metadata detects concurrent writes
/// or replacement before any output is adopted.
pub struct BorrowedFile {
    file: File,
    requested_path: PathBuf,
    path: PathBuf,
    initial: Metadata,
}

impl BorrowedFile {
    /// Only for host-validated installation paths, not application-supplied grants.
    pub fn open(
        root: &Path,
        relative_path: &str,
        expected: &ArtifactRef,
    ) -> Result<(Self, ArtifactGrant), ArtifactError> {
        let root = root.canonicalize()?;
        let requested_path = root.join(checked_relative_path(relative_path)?);
        let path = requested_path.canonicalize()?;
        if !expected.verified || !path.starts_with(&root) {
            return Err(invalid_file(&path, "expected a verified file in the installation"));
        }
        let initial = fs::symlink_metadata(&path)?;
        if !is_regular(&initial) || initial.len() != expected.size {
            return Err(invalid_file(&path, "installed file size or type changed after validation"));
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_SHARE_READ: u32 = 1;
            options.share_mode(FILE_SHARE_READ);
        }
        let file = options.open(&path)?;
        let borrowed = Self { file, requested_path, path, initial };
        borrowed.verify_unchanged()?;
        let (digest, size) = digest_reader(&mut (&borrowed.file).take(expected.size.saturating_add(1)))?;
        borrowed.verify_unchanged()?;
        if size != expected.size || digest != expected.digest {
            return Err(invalid_file(&borrowed.path, "installed file bytes changed after validation"));
        }
        let descriptor = ArtifactGrantDescriptor {
            grant_id: Uuid::new_v4().to_string(),
            digest,
            size,
            path: borrowed.path.to_str().ok_or_else(|| invalid_file(&borrowed.path, "installed file path is not UTF-8"))?.to_owned(),
            access: ArtifactGrantAccess::Read,
        };
        let grant = ArtifactGrant {
            issued_descriptor: descriptor.clone(),
            descriptor,
            path: borrowed.path.clone(),
            _lease: None,
        };
        Ok((borrowed, grant))
    }

    pub fn verify_unchanged(&self) -> Result<(), ArtifactError> {
        if self.requested_path.canonicalize()? != self.path
            || !matches_metadata(&self.initial, &self.file.metadata()?)?
            || !matches_metadata(&self.initial, &fs::symlink_metadata(&self.path)?)?
        {
            return Err(invalid_file(&self.path, "installed file changed during the build"));
        }
        Ok(())
    }
}

fn is_regular(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_file()
}

fn matches_metadata(before: &Metadata, current: &Metadata) -> Result<bool, ArtifactError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (before.dev(), before.ino(), before.ctime(), before.ctime_nsec())
            != (current.dev(), current.ino(), current.ctime(), current.ctime_nsec())
        {
            return Ok(false);
        }
    }
    Ok(is_regular(current) && before.len() == current.len() && before.modified()? == current.modified()?)
}

fn invalid_file(path: &Path, message: &str) -> ArtifactError {
    ArtifactError::InvalidFile { path: path.display().to_string(), message: message.to_owned() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn borrowed_pak_rejects_same_size_changes_without_writing_the_source() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("main.pak");
        fs::write(&path, b"original").unwrap();
        let (digest, size) = digest_reader(&mut File::open(&path).unwrap()).unwrap();
        let expected = ArtifactRef { digest, size, verified: true, media_type: None };
        let (guard, grant) = BorrowedFile::open(root.path(), "main.pak", &expected).unwrap();
        assert_eq!(fs::read(&grant.descriptor.path).unwrap(), b"original");
        #[cfg(windows)]
        {
            assert!(fs::write(&path, b"modified").is_err());
            assert_eq!(fs::read(&path).unwrap(), b"original");
        }
        #[cfg(unix)]
        {
            // Replace the inode even if the filesystem has coarse timestamps.
            let new_path = root.path().join("replacement.pak");
            fs::write(&new_path, b"modified").unwrap();
            fs::rename(new_path, &path).unwrap();
            assert!(guard.verify_unchanged().is_err());
        }
        drop(guard);
        fs::write(path, b"modified").unwrap();
        assert!(BorrowedFile::open(root.path(), "main.pak", &expected).is_err());
    }
}
