use crate::uasset_utils::paths::{PakPath, PakPathBuf, PakPathComponentTrait};
use anyhow::{Context, Result};
use repak::PakWriter;
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Seek, Write};
use std::path::PathBuf;
use unreal_asset::Asset;

pub(crate) fn visit_pak_paths(
    pak: &repak::PakReader,
    mut visit: impl FnMut(&str, String),
) -> Result<()> {
    let mount = PakPath::new(pak.mount_point());
    for member in pak.files() {
        let full_path = mount.join(&member);
        let path = full_path
            .strip_prefix("../../../")
            .with_context(|| format!("Invalid pak path: {member}"))?;
        visit(path.as_str(), member);
    }
    Ok(())
}

// Resolve priority before collecting Init actors and registry data, not just when writing bytes.
pub fn new_mod_files(
    pak: &repak::PakReader,
    added_paths: &mut HashSet<String>,
) -> Result<HashMap<PathBuf, String>> {
    let mut files = HashMap::new();
    visit_pak_paths(pak, |path, member| {
        if added_paths.insert(path.to_lowercase()) {
            files.insert(PathBuf::from(path), member);
        }
    })?;
    Ok(files)
}

#[derive(Debug, Default)]
struct Dir {
    name: String,
    children: HashMap<String, Dir>,
}

pub struct ModBundleWriter<W: Write + Seek> {
    pak_writer: PakWriter<W>,
    compress: bool,
    directories: HashMap<String, Dir>,
}

impl<W: Write + Seek> ModBundleWriter<W> {
    pub fn new(writer: W, fsd_paths: &[String], compress: bool) -> Result<Self> {
        let mut directories: HashMap<String, Dir> = HashMap::new();
        for f in fsd_paths {
            let mut dir = &mut directories;
            for c in PakPath::new(f).components() {
                dir = &mut dir
                    .entry(c.as_str().to_ascii_lowercase())
                    .or_insert(Dir {
                        name: c.to_string(),
                        children: Default::default(),
                    })
                    .children;
            }
        }

        let builder = if compress {
            repak::PakBuilder::new().compression([repak::Compression::Zlib])
        } else {
            repak::PakBuilder::new()
        };
        Ok(Self {
            pak_writer: builder.writer(writer, repak::Version::V11, "../../../".to_string(), None),
            compress,
            directories,
        })
    }
    /// Used to normalize match path case to existing files in the drg pak.
    pub fn normalize_path(&self, path_str: &str) -> PakPathBuf {
        let mut dir = Some(&self.directories);
        let path = PakPath::new(path_str);
        let mut normalized_path = PakPathBuf::new();
        for c in path.components() {
            if let Some(entry) = dir.and_then(|d| d.get(&c.as_str().to_ascii_lowercase())) {
                normalized_path.push(&entry.name);
                dir = Some(&entry.children);
            } else {
                normalized_path.push(c);
            }
        }
        normalized_path
    }

    pub fn write_file(&mut self, data: &[u8], path: &str) -> Result<()> {
        let normalized_path = self.normalize_path(path);
        self.pak_writer
            .write_file(normalized_path.as_str(), self.compress, data)
            .with_context(|| format!("Failed to write file to pak: {}", path))?;
        Ok(())
    }

    pub fn write_asset<C: Read + Seek>(&mut self, asset: Asset<C>, path: &str) -> Result<()> {
        let mut data_out = (Cursor::new(vec![]), Cursor::new(vec![]));

        asset
            .write_data(&mut data_out.0, Some(&mut data_out.1))
            .with_context(|| format!("Failed to serialize asset: {}", path))?;
        data_out
            .0
            .rewind()
            .context("Failed to rewind uasset buffer")?;
        data_out
            .1
            .rewind()
            .context("Failed to rewind uexp buffer")?;

        self.write_file(&data_out.0.into_inner(), &format!("{path}.uasset"))?;
        self.write_file(&data_out.1.into_inner(), &format!("{path}.uexp"))?;

        Ok(())
    }

    pub fn finish(self) -> Result<()> {
        self.pak_writer
            .write_index()
            .context("Failed to write pak index")?
            .flush()
            .context("Failed to flush mod pak")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compression_is_optional_and_preserves_file_contents() -> Result<()> {
        let path = "FSD/Content/Example.uasset";
        let data = [42u8; 16 * 1024];
        for compress in [false, true] {
            let mut bytes = Cursor::new(Vec::new());
            let mut bundle = ModBundleWriter::new(&mut bytes, &[], compress)?;
            bundle.write_file(&data, path)?;
            bundle.finish()?;

            assert_eq!(bytes.get_ref().len() < data.len(), compress);
            bytes.rewind()?;
            let pak = repak::PakBuilder::new().reader(&mut bytes)?;
            assert_eq!(pak.get(path, &mut bytes)?.as_slice(), data.as_slice());
        }
        Ok(())
    }
}
