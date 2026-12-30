use std::error::Error;
use std::fs::{self, File};
use std::io::{BufReader, Read, Seek};
use std::path::{Path, PathBuf};
use anyhow::{ensure, Context};
use zip::read::ZipArchive;

use super::audio_pak::try_copy_audio_pak;
use super::ue4ss::{install_ue4ss_js_mod_from_zip_targeted, install_ue4ss_mod};
use crate::ModInfo;

pub enum ModArchive {
    Pak(BufReader<File>),
    Zip(ModZip),
}

pub struct ModZip {
    archive: ZipArchive<BufReader<File>>,
    paks: Vec<(String, usize)>,
    dll: Option<usize>,
    js_prefix: Option<String>,
    has_registry: bool,
}

impl ModZip {
    fn open(mut archive: ZipArchive<BufReader<File>>) -> anyhow::Result<Self> {
        let mut paks = Vec::new();
        let mut dll = None;
        let mut js_prefix = None;
        let mut has_registry = false;
        for index in 0..archive.len() {
            let entry = archive.by_index_raw(index)?;
            if entry.is_dir() {
                continue;
            }
            let name = entry.name().replace('\\', "/");
            let ext = Path::new(&name).extension();
            if ext.is_some_and(|ext| ext.eq_ignore_ascii_case("pak")) {
                ensure!(
                    entry.enclosed_name().is_some() && !entry.is_symlink(),
                    "Invalid ZIP PAK path: {name}"
                );
                paks.push((name, index));
            } else if ext.is_some_and(|ext| ext.eq_ignore_ascii_case("dll")) {
                dll.get_or_insert(index);
            } else if js_prefix.is_none() && name.rsplit_once('/').is_some_and(|(dir, file)| {
                file.eq_ignore_ascii_case("main.js")
                    && dir.rsplit('/').next().is_some_and(|part| part.eq_ignore_ascii_case("js"))
            }) {
                let mut prefix = name;
                prefix.truncate(prefix.len() - "main.js".len());
                js_prefix = Some(prefix);
            } else if name.rsplit('/').next().is_some_and(|file| file.eq_ignore_ascii_case("AssetRegistry.bin")) {
                has_registry = true;
            }
        }
        ensure!(
            !paks.is_empty() || dll.is_some() || js_prefix.is_some(),
            "No recognized mod content in ZIP"
        );
        // Match local and room priority. Archive position breaks case-insensitive ties.
        paks.sort_unstable_by(|(left, i), (right, j)| {
            left.bytes().map(|c| c.to_ascii_lowercase())
                .cmp(right.bytes().map(|c| c.to_ascii_lowercase()))
                .then_with(|| i.cmp(j))
        });
        Ok(Self { archive, paks, dll, js_prefix, has_registry })
    }

    pub fn visit_paks(
        &mut self,
        mut visit: impl FnMut(&mut dyn Read, &str) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        for (name, index) in &self.paks {
            let mut entry = self.archive.by_index(*index)
                .with_context(|| format!("Failed to open ZIP member {name}"))?;
            let filename = name.rsplit('/').next().unwrap_or_default();
            visit(&mut entry, filename)
                .with_context(|| format!("Failed to process ZIP member {name}"))?;
        }
        Ok(())
    }
}

impl ModArchive {
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        let mut file = File::open(path)?;
        let mut magic = [0; 4];
        file.read_exact(&mut magic)?;
        file.rewind()?;
        if &magic == b"PK\x03\x04" {
            let archive = ZipArchive::new(BufReader::new(file)).context("Failed to parse mod ZIP")?;
            return Ok(Self::Zip(ModZip::open(archive)?));
        }
        // A .zip cache entry can be a prefixed ZIP or a standalone PAK.
        if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("zip")) {
            if let Ok(archive) = ZipArchive::new(BufReader::new(file.try_clone()?)) {
                return Ok(Self::Zip(ModZip::open(archive)?));
            }
            file.rewind()?;
        }
        Ok(Self::Pak(BufReader::new(file)))
    }

    pub(crate) fn for_each_pak(
        &mut self,
        mut process: impl FnMut(&mut BufReader<File>) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        match self {
            Self::Pak(file) => process(file),
            // repak needs random access. Only stage one member at a time, never the entire ZIP.
            Self::Zip(zip) => zip.visit_paks(|entry, _| {
                let mut staged = tempfile::tempfile()?;
                std::io::copy(entry, &mut staged)?;
                staged.rewind()?;
                process(&mut BufReader::new(staged))
            }),
        }
    }
}

pub fn install_mod_archive(
    item: &ModInfo,
    include_paks: bool,
    audio_target: Option<PathBuf>,
    ue4ss_target: Option<PathBuf>,
    mut process: impl FnMut(&mut BufReader<File>) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let path = Path::new(&item.pak_path);
    let mut archive = ModArchive::open(path).with_context(|| format!("Failed to open mod {path:?}"))?;
    if include_paks {
        let can_copy_audio = match &archive {
            ModArchive::Pak(_) => true,
            ModArchive::Zip(zip) => {
                zip.paks.len() == 1 && zip.dll.is_none() && zip.js_prefix.is_none() && !zip.has_registry
            }
        };
        archive.for_each_pak(|reader| {
            if let Some(target) = audio_target.as_ref().filter(|_| can_copy_audio) {
                match try_copy_audio_pak(reader, target) {
                    Ok(true) => return Ok(()),
                    Ok(false) => (),
                    Err(error) => log::warn!("Audio direct copy failed for '{}', falling back: {error:#}", item.name),
                }
                reader.rewind()?;
            }
            process(reader)
        })?;
    }
    if let (Some(target), ModArchive::Zip(mut zip)) = (ue4ss_target, archive) {
        if let Some(index) = zip.dll {
            install_ue4ss_mod(&target, &item.name, &mut zip.archive.by_index(index)?)?;
        }
        if let Some(prefix) = zip.js_prefix {
            install_ue4ss_js_mod_from_zip_targeted(&target, &item.name, &mut zip.archive, &prefix)?;
        }
    }
    Ok(())
}

/// Validates that a file is a valid ZIP archive by checking if it can be parsed.
pub fn is_valid_zip_file(path: &str) -> bool {
    match File::open(path) {
        Ok(file) => ZipArchive::new(file).is_ok(),
        Err(_) => false,
    }
}

/// Extracts all files from a ZIP archive to a specified directory
/// preserving the directory structure.
pub fn extract_zip_to_directory(
    zip_path: &str,
    output_dir: &str,
    loader_archive: bool,
) -> Result<(), Box<dyn Error>> {
    let file = File::open(zip_path)?;
    let mut archive = ZipArchive::new(file)?;
    let output_path = Path::new(output_dir);

    // Create output directory if it doesn't exist
    if !output_path.exists() {
        fs::create_dir_all(output_path)?;
    }

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let entry_path = match entry.enclosed_name() {
            Some(path) => path.to_owned(),
            None => continue,
        };

        let full_path = output_path.join(&entry_path);

        if entry.is_dir() {
            fs::create_dir_all(&full_path)?;
        } else {
            // Create parent directories if needed
            if let Some(parent) = full_path.parent() {
                if !parent.exists() {
                    fs::create_dir_all(parent)?;
                }
            }

            // Extract file
            if loader_archive && entry_path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("dll")) {
                let mut contents = Vec::new();
                entry.read_to_end(&mut contents)?;
                super::managed_dll::install(&full_path, &contents)?;
            } else {
                std::io::copy(&mut entry, &mut File::create(&full_path)?)?;
                if let Some(parent) = full_path.parent().filter(|p| loader_archive && *p != output_path) {
                    fs::write(parent.join(super::ue4ss::LOADER_MARKER), [])?;
                }
            }
        }
    }

    Ok(())
}
