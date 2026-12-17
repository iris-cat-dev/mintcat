use std::{
    fs::{self, File, Metadata},
    io::{self, ErrorKind},
    path::{Path, PathBuf},
};

use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use tempfile::{Builder, NamedTempFile};

use crate::page_iter;

pub(crate) fn validate_relative(path: &str) -> Result<()> {
    ensure!(
        !path.is_empty() && path.len() <= 4096,
        "invalid workspace path length"
    );
    for part in path.split('/') {
        ensure!(
            !part.is_empty()
                && !part.ends_with(['.', ' '])
                && !part.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
                && !part.chars().any(char::is_control),
            "expected portable relative path with / separators"
        );
        let stem = part.split('.').next().unwrap().trim_end();
        if stem.len() <= 7 {
            let name = stem.to_ascii_uppercase();
            let serial = name
                .strip_prefix("COM")
                .or_else(|| name.strip_prefix("LPT"));
            ensure!(
                !matches!(
                    name.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                ) && !serial.is_some_and(|s| matches!(
                    s,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )),
                "reserved device name"
            );
        }
    }
    Ok(())
}

fn regular(metadata: &Metadata) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            metadata.file_attributes() & 0x400 == 0,
            "reparse points are not allowed"
        );
    }
    ensure!(
        metadata.is_dir() || metadata.is_file(),
        "links and special files are not allowed"
    );
    Ok(())
}

pub(crate) fn check_entry(path: &Path) -> Result<Metadata> {
    let metadata = fs::symlink_metadata(path)?;
    regular(&metadata)?;
    Ok(metadata)
}

fn directory(path: &Path, create: bool) -> Result<bool> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if !create {
                return Ok(false);
            }
            match fs::create_dir(path) {
                Ok(()) => (),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
                Err(error) => return Err(error.into()),
            }
            fs::symlink_metadata(path)?
        }
        Err(error) => return Err(error.into()),
    };
    regular(&metadata)?;
    ensure!(metadata.is_dir(), "expected a workspace directory");
    Ok(true)
}

fn unused(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
        Ok(_) => Err(io::Error::new(
            ErrorKind::AlreadyExists,
            "output already exists; choose a new path",
        )
        .into()),
    }
}

pub(crate) fn extension(path: &Path, expected: &str) -> Result<()> {
    ensure!(
        path.extension()
            .and_then(|part| part.to_str())
            .is_some_and(|part| part.eq_ignore_ascii_case(expected)),
        "expected a .{expected} file"
    );
    Ok(())
}

pub(crate) struct Workspace {
    root: PathBuf,
}

impl Workspace {
    pub(crate) fn open(data: &Path, custom: Option<&str>, writing: bool) -> Result<Self> {
        if let Some(path) = custom {
            let path = Path::new(path);
            ensure!(
                path.is_absolute(),
                "workspace must be an absolute directory"
            );
            ensure!(check_entry(path)?.is_dir(), "workspace is not a directory");
            return Ok(Self {
                root: path.canonicalize()?,
            });
        }
        let parent = data.join("modding");
        let root = parent.join("drg");
        if directory(&parent, writing)? {
            directory(&root, writing)?;
        }
        Ok(Self { root })
    }

    fn resolve(&self, relative: &str, output: bool) -> Result<PathBuf> {
        validate_relative(relative)?;
        let mut path = self.root.clone();
        let mut parts = relative.split('/').peekable();
        while let Some(part) = parts.next() {
            path.push(part);
            if parts.peek().is_some() {
                if !directory(&path, output)? {
                    bail!(io::Error::new(ErrorKind::NotFound, "directory not found"));
                }
            } else if output {
                unused(&path)?;
            } else {
                check_entry(&path).with_context(|| format!("cannot open {relative}"))?;
            }
        }
        Ok(path)
    }

    pub(crate) fn list(
        &self,
        directory: Option<&str>,
        offset: usize,
        limit: usize,
        agent: bool,
    ) -> Result<Value> {
        let path = match directory {
            Some(relative) => self.resolve(relative, false)?,
            None => self.root.clone(),
        };
        let mut entries = Vec::new();
        if path.try_exists()? {
            for entry in fs::read_dir(path)? {
                let entry = entry?;
                let name = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("non-UTF8 path"))?;
                if name.starts_with(".mintcat-stage-") {
                    continue;
                }
                validate_relative(&name)?;
                let meta = check_entry(&entry.path())?;
                entries.push((name, meta.is_dir()));
            }
        }
        entries.sort_unstable();
        let items = entries.iter().skip(offset).map(|(name, is_dir)| {
            let path = match directory {
                Some(dir) => format!("{dir}/{name}"),
                None => name.clone(),
            };
            json!({"path":path,"directory":is_dir})
        });
        let mut result = page_iter(entries.len(), items, offset, limit)?;
        result["root"] = if agent {
            json!("<data-dir>/modding/drg")
        } else {
            json!(self.root)
        };
        Ok(result)
    }

    pub(crate) fn archive(&self, input: &str) -> Result<PathBuf> {
        let path = self.resolve(input, false)?;
        extension(&path, "pak")?;
        ensure!(path.is_file(), "expected a PAK file");
        Ok(path)
    }

    pub(crate) fn asset(&self, input: &str) -> Result<PathBuf> {
        let path = self.resolve(input, false)?;
        extension(&path, "uasset")?;
        for file in [&path, &path.with_extension("uexp")] {
            let meta = check_entry(file).context("expected a .uasset and sibling .uexp")?;
            ensure!(
                meta.is_file() && (1..=128 * 1024 * 1024).contains(&meta.len()),
                "asset must be a non-empty pair of files up to 128 MiB each"
            );
        }
        Ok(path)
    }

    pub(crate) fn pack(
        &self,
        input: &str,
        output: &str,
        write: impl FnOnce(&Path, &mut File) -> Result<Value>,
    ) -> Result<Value> {
        let source = self.resolve(input, false)?;
        ensure!(source.is_dir(), "pack input must be a directory");
        extension(Path::new(output), "pak")?;
        // Reject a nested output before resolving it can create directories in the source.
        ensure!(
            !output
                .get(..input.len())
                .is_some_and(|p| p.eq_ignore_ascii_case(input))
                || output.as_bytes().get(input.len()) != Some(&b'/'),
            "place the PAK outside its input directory"
        );
        let dest = self.resolve(output, true)?;
        let parent = dest.parent().unwrap();
        ensure!(
            !parent.canonicalize()?.starts_with(source.canonicalize()?),
            "place the PAK outside its input directory"
        );
        let mut temp: NamedTempFile = Builder::new()
            .prefix(".mintcat-stage-")
            .tempfile_in(parent)?;
        let result = write(&source, temp.as_file_mut())?;
        temp.persist_noclobber(dest).map_err(|e| e.error)?;
        Ok(result)
    }

    pub(crate) fn unpack(
        &self,
        output: &str,
        write: impl FnOnce(&Path) -> Result<Value>,
    ) -> Result<Value> {
        let dest = self.resolve(output, true)?;
        let temp = Builder::new()
            .prefix(".mintcat-stage-")
            .tempdir_in(dest.parent().unwrap())?;
        let result = write(temp.path())?;
        unused(&dest)?;
        fs::rename(temp.path(), dest)?;
        Ok(result)
    }

    pub(crate) fn edit(
        &self,
        output: &str,
        write: impl FnOnce(&Path) -> Result<Value>,
    ) -> Result<Value> {
        extension(Path::new(output), "uasset")?;
        let dest = self.resolve(output, true)?;
        let bulk = dest.with_extension("uexp");
        unused(&bulk)?;
        let stage = Builder::new()
            .prefix(".mintcat-stage-")
            .tempdir_in(dest.parent().unwrap())?;
        let file = stage.path().join(dest.file_name().unwrap());
        let result = write(&file)?;
        // Publish the header last. Hard links create new entries without overwriting a concurrent writer.
        fs::hard_link(file.with_extension("uexp"), &bulk)?;
        if let Err(error) = fs::hard_link(file, &dest) {
            fs::remove_file(&bulk).context("failed to roll back .uexp publication")?;
            return Err(error.into());
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_header_creation_does_not_leave_a_mixed_pair() -> Result<()> {
        let data = tempfile::tempdir()?;
        let ws = Workspace::open(data.path(), None, true)?;
        let header = ws.root.join("Example.uasset");
        let result = ws.edit("Example.uasset", |staged| {
            fs::write(staged, b"new header")?;
            fs::write(staged.with_extension("uexp"), b"new data")?;
            fs::write(&header, b"other writer")?;
            Ok(Value::Null)
        });
        assert_eq!(
            result.unwrap_err().downcast::<io::Error>()?.kind(),
            ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(&header)?, b"other writer");
        assert!(!header.with_extension("uexp").try_exists()?);
        Ok(())
    }

    #[test]
    fn rejects_nonportable_archive_paths() {
        for path in [
            "../Example",
            "C:/mod",
            "folder\\mod",
            "x:stream",
            "x/COM1.txt",
            "x/LPT²",
            "CONOUT$",
            "dir./file",
            "/Game/X",
            "a//b",
        ] {
            assert!(validate_relative(path).is_err(), "accepted {path}");
        }
    }
}
