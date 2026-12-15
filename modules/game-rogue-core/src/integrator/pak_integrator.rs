//! Rogue Core (UE 5.6) mod 整合：仅合并 mod pak / unpacked，不做 FSD 专用 patch

use mintcat_engine_unreal_pak::{UnrealEngineLimits, UnrealZipInput};
use mintcat_integrator_core::common::audio_pak::{audio_pak_filename, verify_audio_only_pak};
use mintcat_integrator_core::common::mod_bundle_writer::ModBundleWriter;
use mintcat_integrator_core::common::ue4ss::{
    dir_contains_js_mod, install_ue4ss, install_ue4ss_js_mod_from_dir,
    install_ue4ss_js_mod_from_zip_targeted, install_ue4ss_mod, zip_contains_js_mod,
};
use mintcat_integrator_core::common::unpacked_mod::UnpackedMod;
use mintcat_game_api::GameBuildProgress;
use mintcat_integrator_core::uasset_utils::paths::PakPath;
use mintcat_integrator_core::ReadSeek;
use mintcat_runtime_artifacts::ArtifactGrant;
use mintcat_unreal_pak::{PakBuildTarget, PakFileDigest};
use anyhow::{Context, Result};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{self, BufReader, BufWriter, Read, Seek};
use std::path::{Path, PathBuf};
use zip::read::ZipArchive;

use crate::integrator::{
    installation::RcInstallation, ue4ss::ensure_rogue_core_ue4ss_settings_file,
};

pub(crate) struct ModInput<'a> {
    pub name: &'a str,
    pub source: ModSource<'a>,
    pub audio_only: bool,
}

pub(crate) enum ModSource<'a> {
    Archive {
        grant: &'a ArtifactGrant,
        declared_zip: bool,
    },
    Directory(PathBuf),
}

pub struct RcPakIntegrator {
    installation: RcInstallation,
    bundle: ModBundleWriter<BufWriter<fs::File>>,
    added_paths: HashSet<String>,
}

impl RcPakIntegrator {
    pub fn new(
        staged_pak_path: &Path,
        reference_paths: &[String],
        target: &PakBuildTarget,
    ) -> Result<Self> {
        let installation = RcInstallation::from_pak_path(staged_pak_path)
            .context("Failed to determine staged RC game layout")?;

        let mod_pak_path = installation.paks_path().join(installation.mod_pak_name());
        let bundle = ModBundleWriter::new(
            BufWriter::new(
                fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .truncate(true)
                    .open(&mod_pak_path)
                    .with_context(|| format!("Failed to create mod pak: {:?}", mod_pak_path))?,
            ),
            reference_paths,
            target,
        )
        .context("Failed to initialize mod bundle writer")?;

        Ok(Self {
            installation,
            bundle,
            added_paths: HashSet::new(),
        })
    }

    /// 从 RC.zip 读取 Paks/ 目录下全部文件，映射为 RogueCore/Content/ 下的 pak 路径。
    /// 跳过目录条目、__MACOSX、.DS_Store 等无关文件。
    fn collect_files_from_rc_zip(
        zip_path: &Path,
        files: &mut BTreeMap<String, Vec<u8>>,
    ) -> Result<()> {
        const ZIP_PREFIX: &str = "Paks/";
        const KEY_PREFIX: &str = "RogueCore/Content/";
        let file = fs::File::open(zip_path)
            .with_context(|| format!("Failed to open RC zip: {:?}", zip_path))?;
        let mut archive = ZipArchive::new(file).context("Failed to parse RC zip")?;
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).context("Failed to read zip entry")?;
            let name = entry.name().to_string();
            let name_normalized = name.replace('\\', "/");
            if !name_normalized.starts_with(ZIP_PREFIX) || name_normalized.ends_with('/') {
                continue;
            }
            if name_normalized.contains("__MACOSX") || name_normalized.contains(".DS_Store") {
                continue;
            }
            let suffix = name_normalized.trim_start_matches(ZIP_PREFIX);
            let key = format!("{KEY_PREFIX}{}", suffix);
            let mut content = Vec::new();
            entry
                .read_to_end(&mut content)
                .context("Failed to read zip entry content")?;
            files.insert(key, content);
        }
        Ok(())
    }

    pub(crate) fn install(
        mut self,
        report: &dyn Fn(GameBuildProgress),
        mods: &[ModInput<'_>],
        skip_ue4ss: bool,
        ue4ss_zip_path: Option<&Path>,
        rc_zip_path: Option<&Path>,
    ) -> Result<Vec<PakFileDigest>> {
        let ue4ss_enabled = !skip_ue4ss;

        // 有传入 ue4ssl.zip 且未勾选跳过时安装 UE4SS
        if ue4ss_enabled {
            if let Some(zip_path) = ue4ss_zip_path {
                report(GameBuildProgress::Loader);
                install_ue4ss(&self.installation.binaries_directory(), Some(zip_path))?;
            }
        }

        for (index, mod_info) in mods.iter().enumerate() {
            report(GameBuildProgress::Merge(index));
            self.process_mod(mod_info, ue4ss_enabled)
                .with_context(|| format!("Mod install failed: {}", mod_info.name))?;
        }

        // RC.zip：将 Paks/ 目录下全部文件写入 mod pak（RogueCore/Content/...）
        if let Some(zip_path) = rc_zip_path {
            report(GameBuildProgress::Patch);
            let mut rc_files = BTreeMap::new();
            Self::collect_files_from_rc_zip(zip_path, &mut rc_files)?;
            for (pak_path, data) in rc_files {
                self.bundle
                    .write_file(&data, &pak_path)
                    .with_context(|| format!("Failed to write RC zip file: {}", pak_path))?;
            }
        }

        report(GameBuildProgress::Write);
        if ue4ss_enabled {
            ensure_rogue_core_ue4ss_settings_file(&self.installation.binaries_directory())?;
        }
        self.bundle.finish().context("Failed to finalize mod pak")
    }

    /// The stem used for naming standalone audio PAK outputs.
    fn game_pak_stem(&self) -> &str {
        self.installation
            .pak_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("RogueCore-Windows")
    }

    fn try_direct_copy_audio_mod(
        &self,
        name: &str,
        grant: &ArtifactGrant,
        reader: &mut BufReader<fs::File>,
        is_zip: bool,
    ) -> Result<bool> {
        let target_path = self
            .installation
            .paks_path()
            .join(audio_pak_filename(self.game_pak_stem(), name));

        if is_zip {
            let mut zip = UnrealZipInput::open(&mut *reader, name, UnrealEngineLimits::default())?;
            if zip.pak_count() != 1 || zip.has_dll() || zip.has_asset_registry()
                || zip_contains_js_mod(grant.open_read()?)
            {
                return Ok(false);
            }
            let mut staged = tempfile::NamedTempFile::new_in(self.installation.paks_path())?;
            zip.copy_pak(0, staged.as_file_mut())?;
            staged.as_file_mut().rewind()?;
            if !verify_audio_only_pak(&mut BufReader::new(staged.as_file_mut()))? {
                return Ok(false);
            }
            staged.persist(&target_path)
                .with_context(|| format!("Failed to publish audio pak: {:?}", target_path))?;
            Ok(true)
        } else {
            if !verify_audio_only_pak(reader)? {
                return Ok(false);
            }
            reader.rewind()?;
            let mut output = fs::File::create(&target_path)
                .with_context(|| format!("Failed to create audio pak: {:?}", target_path))?;
            io::copy(reader, &mut output)
                .with_context(|| format!("Failed to copy audio pak to: {:?}", target_path))?;
            Ok(true)
        }
    }

    fn process_mod(&mut self, mod_info: &ModInput<'_>, ue4ss_enabled: bool) -> Result<()> {
        let name = mod_info.name;
        let (grant, declared_zip) = match &mod_info.source {
            ModSource::Directory(path) => {
                return self
                    .process_directory_mod(name, path, ue4ss_enabled)
                    .with_context(|| format!("Failed to process directory mod: {name}"));
            }
            ModSource::Archive { grant, declared_zip } => (*grant, *declared_zip),
        };
        let mut reader = BufReader::new(grant.open_read().context("Failed to open mod file")?);
        let mut header = [0; 4];
        reader.read_exact(&mut header).context("Failed to read mod file header")?;
        reader.rewind()?;
        // Declared ZIPs include empty or prefixed archives; retain local-header sniffing
        // for ZIPs handed to the compatibility builder as PAKs.
        let is_zip = declared_zip || header == *b"PK\x03\x04";

        if mod_info.audio_only {
            match self.try_direct_copy_audio_mod(name, grant, &mut reader, is_zip) {
                Ok(true) => return Ok(()),
                Ok(false) => {
                    log::info!(
                        "Audio-only verification failed for '{}', falling back to normal processing",
                        name
                    );
                }
                Err(e) => {
                    log::warn!(
                        "Audio direct copy failed for '{}', falling back: {:#}",
                        name,
                        e
                    );
                }
            }
            reader.rewind()?;
        }

        self.process_archive_mod(name, &mut reader, is_zip, ue4ss_enabled)?;
        if ue4ss_enabled {
            reader.rewind()?;
            if zip_contains_js_mod(&mut reader) {
                reader.rewind()?;
                install_ue4ss_js_mod_from_zip_targeted(
                    &self.installation.binaries_directory(),
                    name,
                    reader,
                )
                .with_context(|| format!("Failed to install JS mod: {name}"))?;
            }
        }
        Ok(())
    }

    /// Process a directory-based mod that may contain multiple content types:
    /// Content/ (unpacked UE assets), pak/ (.pak files), js/ (UE4SS scripts), dll/ (UE4SS native mods)
    fn process_directory_mod(
        &mut self,
        name: &str,
        path: &Path,
        ue4ss_enabled: bool,
    ) -> Result<()> {
        let mut processed_any = false;

        if UnpackedMod::is_valid_unpacked_mod(path) {
            self.process_unpacked_mod(path).with_context(|| {
                format!("Failed to process unpacked content: {name}")
            })?;
            processed_any = true;
        }

        let pak_dir = path.join("pak");
        if pak_dir.is_dir() {
            let mut entries = fs::read_dir(&pak_dir)
                .with_context(|| format!("Failed to read pak directory: {:?}", pak_dir))?
                .collect::<std::io::Result<Vec<_>>>()?;
            entries.sort_unstable_by_key(|entry| entry.file_name());
            for entry in entries {
                let entry_path = entry.path();
                if entry_path.is_file()
                    && entry_path
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("pak"))
                {
                    let file = fs::File::open(&entry_path)
                        .with_context(|| format!("Failed to open pak: {:?}", entry_path))?;
                    self.process_pak_files(&mut BufReader::new(file))
                        .with_context(|| format!("Failed to process pak: {:?}", entry_path))?;
                    processed_any = true;
                }
            }
        }

        if dir_contains_js_mod(path) {
            if ue4ss_enabled {
                install_ue4ss_js_mod_from_dir(
                    &self.installation.binaries_directory(),
                    name,
                    path,
                )
                .with_context(|| format!("Failed to install JS mod: {name}"))?;
            }
            processed_any = true;
        }

        let dll_dir = path.join("dll");
        if dll_dir.is_dir() {
            if !ue4ss_enabled {
                return Ok(());
            }
            for entry in fs::read_dir(&dll_dir)
                .with_context(|| format!("Failed to read dll directory: {:?}", dll_dir))?
            {
                let entry = entry?;
                let entry_path = entry.path();
                if entry_path.is_file()
                    && entry_path
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("dll"))
                {
                    let file = fs::File::open(&entry_path)
                        .with_context(|| format!("Failed to open dll: {:?}", entry_path))?;
                    let mut reader: Box<dyn ReadSeek> = Box::new(BufReader::new(file));
                    install_ue4ss_mod(
                        &self.installation.binaries_directory(),
                        name,
                        &mut reader,
                    )?;
                    processed_any = true;
                    break;
                }
            }
        }

        if !processed_any {
            anyhow::bail!("No recognized mod content in directory: {:?}", path);
        }

        Ok(())
    }

    fn process_unpacked_mod(&mut self, mod_path: &Path) -> Result<()> {
        let mut unpacked_mod = UnpackedMod::new(mod_path)
            .with_context(|| format!("Failed to create unpacked mod: {:?}", mod_path))?;
        unpacked_mod
            .load_files(self.installation.content_prefix())
            .with_context(|| format!("Failed to load unpacked mod files: {:?}", mod_path))?;

        let mut ordered = unpacked_mod.iter().collect::<Vec<_>>();
        ordered.sort_unstable_by(|(left, _), (right, _)| left.cmp(right));
        for (pak_path, data) in ordered {
            let lowercase = pak_path.to_lowercase();
            if self.added_paths.contains(&lowercase) {
                continue;
            }
            if pak_path.ends_with("AssetRegistry.bin") || pak_path.ends_with(".ushaderbytecode") {
                continue;
            }
            self.bundle
                .write_file(data, pak_path)
                .with_context(|| format!("Failed to write unpacked mod file: {}", pak_path))?;
            self.added_paths.insert(lowercase);
        }
        Ok(())
    }

    fn process_archive_mod(
        &mut self,
        name: &str,
        reader: &mut BufReader<fs::File>,
        is_zip: bool,
        ue4ss_enabled: bool,
    ) -> Result<()> {
        let process_context = || format!("Failed to process pak for mod: {name}");
        if !is_zip {
            return self.process_pak_files(reader).with_context(process_context);
        }

        let mut zip = UnrealZipInput::open(reader, name, UnrealEngineLimits::default())?;
        for position in 0..zip.pak_count() {
            let mut staged = tempfile::tempfile_in(self.installation.paks_path())?;
            zip.copy_pak(position, &mut staged)?;
            staged.rewind()?;
            self.process_pak_files(&mut BufReader::new(staged)).with_context(process_context)?;
        }
        if ue4ss_enabled && zip.has_dll() {
            let mut staged = tempfile::tempfile_in(self.installation.paks_path())?;
            zip.copy_first_dll(&mut staged)?;
            staged.rewind()?;
            let mut dll: Box<dyn ReadSeek> = Box::new(staged);
            install_ue4ss_mod(&self.installation.binaries_directory(), name, &mut dll)
                .with_context(|| format!("Failed to process DLL for mod: {name}"))?;
        }
        Ok(())
    }

    fn process_pak_files(&mut self, pak_buf: &mut (impl Read + Seek)) -> Result<()> {
        let pak = repak::PakBuilder::new()
            .reader(pak_buf)
            .context("Failed to parse mod pak")?;
        let mount = PakPath::new(pak.mount_point());
        let pak_files = self.normalize_pak_paths(&pak, mount)?;
        self.write_mod_assets(pak, pak_files, pak_buf)?;
        Ok(())
    }

    fn normalize_pak_paths(
        &self,
        pak: &repak::PakReader,
        mount: &PakPath,
    ) -> Result<BTreeMap<PathBuf, String>> {
        pak.files()
            .into_iter()
            .map(|p| {
                let full_path = mount.join(&p);
                let normalized = full_path
                    .strip_prefix("../../../")
                    .with_context(|| format!("Invalid pak path: {}", p))?;
                Ok((PathBuf::from(normalized.as_str()), p))
            })
            .collect()
    }

    fn write_mod_assets(
        &mut self,
        pak: repak::PakReader,
        pak_files: BTreeMap<PathBuf, String>,
        pak_buf: &mut (impl Read + Seek),
    ) -> Result<()> {
        for (pak_file, pak_path) in pak_files {
            let lowercase = pak_file.to_str().unwrap().to_lowercase();
            if self.added_paths.contains(&lowercase) {
                continue;
            }
            if let Some(filename) = pak_file.file_name() {
                if filename == "AssetRegistry.bin" {
                    continue;
                }
                if pak_file.extension().and_then(std::ffi::OsStr::to_str) == Some("ushaderbytecode")
                {
                    continue;
                }
            }
            let file_data = pak
                .get(&pak_path, pak_buf)
                .with_context(|| format!("Failed to read file from pak: {}", pak_path))?;
            self.bundle
                .write_file(&file_data, pak_file.to_str().unwrap())
                .with_context(|| format!("Failed to write mod file: {:?}", pak_file))?;
            self.added_paths.insert(lowercase);
        }
        Ok(())
    }

}
