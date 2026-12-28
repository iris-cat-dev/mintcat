use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use tempfile::{NamedTempFile, TempDir};
use zip::ZipArchive;

use crate::common::ue4ss::install_ue4ss;
use crate::{
    text, DRGInstallation, DRGInstallationType, InstallEvent, InstallProgress, InstallRequest,
    ModInfo,
};

const PLUGIN: &str = "ue4ss/mods/UE4SSL.PakSync";
const INVENTORY: &str = "paks/mintcat-paks.txt";
const RECEIVER_FILES: [&str; 4] = [
    "config/paksync.ini",
    "main.dll",
    "paksync-room.exe",
    "enabled.txt",
];

struct Receiver {
    id: &'static str,
    dll: &'static [u8],
    helper: &'static [u8],
    config: &'static str,
}

#[cfg(mintcat_paksync)]
const RECEIVER: Option<Receiver> =
    Some(Receiver {
        id: concat!(
            "1.2.0:",
            env!("PAKSYNC_DLL_SHA256"),
            ":",
            env!("PAKSYNC_HELPER_SHA256")
        ),
        dll: include_bytes!(concat!(env!("OUT_DIR"), "/main.dll")),
        helper: include_bytes!(concat!(env!("OUT_DIR"), "/paksync-room.exe")),
        config: concat!(
        "dry_run=false\nenable_detours=true\nmanaged_paks=true\nhost_manifest_timeout_ms=60000\n",
        "helper_sha256=", env!("PAKSYNC_HELPER_SHA256"), "\n"
    ),
    });
#[cfg(not(mintcat_paksync))]
const RECEIVER: Option<Receiver> = None;

pub fn resource_id() -> Option<&'static str> {
    RECEIVER.map(|receiver| receiver.id)
}

pub(crate) fn installed(game: &DRGInstallation) -> bool {
    matches!(game.install_type(), DRGInstallationType::Steam)
        && game
            .binaries_directory()
            .join(PLUGIN)
            .join(INVENTORY)
            .is_file()
}

fn check_target(target: &Path) -> Result<()> {
    for dir in [
        target.to_owned(),
        target.join("config"),
        target.join("paks"),
    ] {
        ensure!(
            !dir.is_symlink(),
            "Refusing a linked PakSync directory: {dir:?}"
        );
    }
    if !target.join(INVENTORY).is_file() {
        for name in RECEIVER_FILES {
            ensure!(
                !target.join(name).try_exists()?,
                "A local mod conflicts with PakSync: {name}"
            );
        }
    }
    Ok(())
}

pub(crate) fn cleanup(game: &DRGInstallation) -> Result<()> {
    if !installed(game) {
        return Ok(());
    }
    let target = game.binaries_directory().join(PLUGIN);
    check_target(&target)?;
    // Remove only inventory-owned PAKs, not user files or the receiver's download cache.
    let inventory = target.join(INVENTORY);
    let remove = |path: PathBuf| -> Result<()> {
        if path.try_exists()? {
            fs::remove_file(path)?;
        }
        Ok(())
    };
    for name in RECEIVER_FILES.into_iter().rev() {
        remove(target.join(name))?;
    }
    for line in fs::read_to_string(&inventory)?.lines() {
        let digest = line.split('\t').next().unwrap_or_default();
        if digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            remove(target.join(format!("paks/mintcat-{digest}.pak")))?;
        }
    }
    remove(inventory)?;
    for dir in [target.join("config"), target.join("paks"), target] {
        if dir.is_dir() && fs::read_dir(&dir)?.next().is_none() {
            fs::remove_dir(dir)?;
        }
    }
    Ok(())
}

pub(crate) struct RoomSync {
    binaries: PathBuf,
    stage: TempDir,
    by_mod: Vec<Vec<PathBuf>>,
}

pub(crate) fn prepare(request: &InstallRequest) -> Result<Option<RoomSync>> {
    let game = DRGInstallation::from_pak_path(&request.game_path)?;
    let receiver = RECEIVER.filter(|_| {
        matches!(game.install_type(), DRGInstallationType::Steam) && !request.skip_ue4ss
    });
    let Some(receiver) = receiver else {
        ensure!(
            !request.mods.iter().any(|item| item.sync_to_room),
            "Room Pak Sync requires DRG Steam, UE4SS and a provisioned PakSync receiver"
        );
        return Ok(None);
    };
    ensure!(game.pak_path.is_file(), "DRG Steam game PAK not found");
    ensure!(
        request
            .ue4ss_zip_path
            .as_ref()
            .is_some_and(|path| path.is_file()),
        "Room Pak Sync requires UE4SSL.zip"
    );
    let binaries = game.binaries_directory();
    let target = binaries.join(PLUGIN);
    check_target(&target)?;
    // Outside ue4ss: replacing the previous installation must not remove this snapshot.
    let stage = tempfile::Builder::new()
        .prefix(".mintcat-room-")
        .tempdir_in(&binaries)?;
    let by_mod = stage_inventory(stage.path(), &request.mods)?;
    fs::create_dir(stage.path().join("config"))?;
    fs::write(stage.path().join("config/paksync.ini"), receiver.config)?;
    fs::write(stage.path().join("main.dll"), receiver.dll)?;
    fs::write(stage.path().join("paksync-room.exe"), receiver.helper)?;
    fs::write(stage.path().join("enabled.txt"), [])?;
    Ok(Some(RoomSync {
        binaries,
        stage,
        by_mod,
    }))
}

impl RoomSync {
    pub(crate) fn paks(&self, index: usize) -> &[PathBuf] {
        &self.by_mod[index]
    }

    pub(crate) fn deploy(&self) -> Result<()> {
        let target = self.binaries.join(PLUGIN);
        if !target.exists() {
            return fs::rename(self.stage.path(), target)
                .context("Installing the PakSync receiver");
        }
        // A previous receiver can leave a cache. Publish the enable marker last.
        check_target(&target)?;
        fs::create_dir_all(target.join("config"))?;
        fs::create_dir_all(target.join("paks"))?;
        let publish = |name: &Path| -> Result<()> {
            let destination = target.join(name);
            ensure!(
                !destination.try_exists()?,
                "Refusing to replace {destination:?}"
            );
            fs::rename(self.stage.path().join(name), destination)?;
            Ok(())
        };
        for entry in fs::read_dir(self.stage.path().join("paks"))? {
            publish(&Path::new("paks").join(entry?.file_name()))?;
        }
        for name in RECEIVER_FILES {
            publish(Path::new(name))?;
        }
        Ok(())
    }

    pub(crate) fn install_receiver_only(
        &self,
        progress: &dyn InstallProgress,
        archive: Option<&Path>,
    ) -> Result<()> {
        progress.emit(InstallEvent::StatusLog(text("backend.install.ue4ss")))?;
        install_ue4ss(&self.binaries, archive)?;
        self.deploy()?;
        let modified = fs::metadata(self.binaries.join(PLUGIN).join(INVENTORY))?.modified()?;
        progress.emit(InstallEvent::StatusLog(text("backend.install.success")))?;
        progress.emit(InstallEvent::Percent(100.0))?;
        progress.emit(InstallEvent::Success(
            modified.duration_since(UNIX_EPOCH)?.as_secs(),
        ))
    }
}

fn stage_inventory(stage: &Path, mods: &[ModInfo]) -> Result<Vec<Vec<PathBuf>>> {
    let paks = stage.join("paks");
    fs::create_dir(&paks)?;
    let mut inventory = File::create(stage.join(INVENTORY))?;
    let mut by_mod = Vec::with_capacity(mods.len());
    for item in mods {
        let mut paths = Vec::new();
        if item.sync_to_room {
            ensure!(
                !item.is_audio_only,
                "Room Pak Sync: {} is audio-only",
                item.name
            );
            visit_paks(item, |source, name| {
                let mut temp = NamedTempFile::new_in(&paks)?;
                let mut hash = Sha256::new();
                let mut buf = [0; 64 * 1024];
                loop {
                    let n = source.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    temp.write_all(&buf[..n])?;
                    hash.update(&buf[..n]);
                }
                let digest = format!("{:x}", hash.finalize());
                let path = paks.join(format!("mintcat-{digest}.pak"));
                // First occurrence wins, in the same order as the local integration.
                if !path.exists() {
                    temp.rewind()?;
                    check_pak(&mut BufReader::new(temp.as_file()))?;
                    temp.persist_noclobber(&path)?;
                    if inventory.stream_position()? == 0 {
                        writeln!(inventory, "#paksync-order-v1")?;
                    }
                    writeln!(inventory, "{digest}\t{}", label(name, &digest))?;
                }
                paths.push(path);
                Ok(())
            })
            .with_context(|| format!("Room Pak Sync: {}", item.name))?;
            ensure!(
                !paths.is_empty(),
                "Room Pak Sync: {} has no integrated PAK",
                item.name
            );
        }
        by_mod.push(paths);
    }
    Ok(by_mod)
}

fn visit_paks(
    item: &ModInfo,
    mut visit: impl FnMut(&mut dyn Read, &str) -> Result<()>,
) -> Result<()> {
    let path = Path::new(&item.pak_path);
    if item.is_unpacked {
        let dir = path.join("pak");
        if !dir.is_dir() {
            return Ok(());
        }
        ensure!(!dir.is_symlink(), "Linked PAK directories cannot be shared");
        let mut entries = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
        entries.sort_by_cached_key(|entry| entry.file_name().to_ascii_lowercase());
        for entry in entries {
            let path = entry.path();
            if entry.file_type()?.is_file()
                && path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("pak"))
            {
                visit(&mut File::open(path)?, &entry.file_name().to_string_lossy())?;
            }
        }
    } else {
        let mut file = File::open(path)?;
        let mut magic = [0; 4];
        file.read_exact(&mut magic)?;
        file.rewind()?;
        if &magic == b"PK\x03\x04" {
            let mut archive = ZipArchive::new(BufReader::new(file))?;
            let mut entries = Vec::new();
            for i in 0..archive.len() {
                let entry = archive.by_index_raw(i)?;
                if entry.is_file()
                    && Path::new(entry.name())
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("pak"))
                {
                    ensure!(
                        entry.enclosed_name().is_some() && !entry.is_symlink(),
                        "Invalid ZIP PAK path"
                    );
                    entries.push((entry.name().to_ascii_lowercase(), i));
                }
            }
            entries.sort_unstable();
            for (_, index) in entries {
                let mut entry = archive.by_index(index)?;
                let name = entry
                    .name()
                    .rsplit(['/', '\\'])
                    .next()
                    .unwrap_or_default()
                    .to_owned();
                visit(&mut entry, &name)?;
            }
        } else {
            visit(
                &mut file,
                item.room_display_name.as_deref().unwrap_or(&item.name),
            )?;
        }
    }
    Ok(())
}

fn check_pak(reader: &mut (impl Read + Seek)) -> Result<()> {
    let mut magic = [0; 4];
    reader.read_exact(&mut magic)?;
    ensure!(
        !magic.starts_with(b"MZ") && &magic != b"PK\x03\x04",
        "Not a standalone PAK"
    );
    reader.rewind()?;
    let pak = repak::PakBuilder::new()
        .reader(reader)
        .context("Invalid room PAK")?;
    let mount = pak
        .mount_point()
        .strip_prefix("../../../")
        .context("Invalid room PAK mount point")?;
    let files = pak.files();
    ensure!(!files.is_empty(), "Empty room PAK");
    for name in files {
        let path = format!("{mount}{name}");
        ensure!(
            !path.contains([':', '\\', '\0'])
                && path
                    .split('/')
                    .all(|part| { !part.is_empty() && !part.ends_with(['.', ' ']) }),
            "Unsafe room PAK path: {path}"
        );
        // Only cooked game data. Do not forward executables, scripts, archives, saves or settings.
        let ext = path.rsplit_once('.').map_or("", |(_, ext)| ext);
        ensure!(
            [
                "uasset",
                "uexp",
                "ubulk",
                "uptnl",
                "umap",
                "bin",
                "locres",
                "locmeta",
                "ushaderbytecode",
                "wem",
                "bnk",
                "wav",
                "ogg",
                "png",
                "jpg",
                "dds",
                "ttf",
                "otf",
                "txt",
                "csv"
            ]
            .iter()
            .any(|allowed| ext.eq_ignore_ascii_case(allowed)),
            "Non-asset file in room PAK: {path}"
        );
    }
    Ok(())
}

fn label(name: &str, digest: &str) -> String {
    let name = name.rsplit(['/', '\\']).next().unwrap_or_default().trim();
    let stem = name
        .rsplit_once('.')
        .filter(|(_, ext)| ext.eq_ignore_ascii_case("pak"))
        .map_or(name, |(stem, _)| stem);
    let mut label = String::new();
    for ch in stem.chars() {
        let ch =
            if ch.is_control() || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') {
                ' '
            } else {
                ch
            };
        if label.len() + ch.len_utf8() > 192 - ".pak".len() {
            break;
        }
        label.push(ch);
    }
    label.truncate(label.trim_end().len());
    if label.is_empty() {
        label = format!("Pak {}", &digest[..12]);
    }
    label.push_str(".pak");
    label
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use zip::{write::SimpleFileOptions, ZipWriter};

    fn pak(path: &str) -> Vec<u8> {
        let mut writer = repak::PakBuilder::new().writer(
            Cursor::new(Vec::new()),
            repak::Version::V11,
            "../../../".into(),
            None,
        );
        writer.write_file(path, false, b"asset").unwrap();
        writer.write_index().unwrap().into_inner()
    }

    fn item(path: &Path, selected: bool) -> ModInfo {
        ModInfo {
            modio_id: None,
            name: "mod".into(),
            pak_path: path.to_str().unwrap().into(),
            is_unpacked: path.is_dir(),
            is_audio_only: false,
            sync_to_room: selected,
            room_display_name: Some("组合\t测试.PAK".into()),
        }
    }

    #[test]
    fn ordered_inventory_contains_only_selected_paks_including_mixed_inputs() -> Result<()> {
        let root = tempfile::tempdir()?;
        let raw = root.path().join("raw.pak");
        let a = pak("FSD/Content/A.uasset");
        let b = pak("FSD/Content/B.uasset");
        let c = pak("FSD/Content/C.uasset");
        let d = pak("FSD/Content/D.uasset");
        fs::write(&raw, &a)?;
        let archive = root.path().join("mixed.zip");
        let mut zip = ZipWriter::new(File::create(&archive)?);
        for (name, bytes) in [
            ("z.pak", c.as_slice()),
            ("dir/A.PAK", b.as_slice()),
            ("main.dll", b"MZ"),
            ("js/main.js", b"script"),
        ] {
            zip.start_file(name, SimpleFileOptions::default())?;
            zip.write_all(bytes)?;
        }
        zip.finish()?;
        let unpacked = root.path().join("directory");
        fs::create_dir_all(unpacked.join("pak/subdir"))?;
        fs::write(unpacked.join("pak/subdir/not-integrated.pak"), b"ignored")?;
        fs::write(unpacked.join("pak/copy.pak"), &a)?;
        fs::write(unpacked.join("pak/last.pak"), &d)?;
        let stage = tempfile::tempdir()?;
        let staged = stage_inventory(
            stage.path(),
            &[
                item(&raw, true),
                item(&archive, true),
                item(&unpacked, true),
                item(&root.path().join("unchecked.pak"), false),
            ],
        )?;
        assert_eq!(staged[0][0], staged[2][0]);
        assert_eq!(staged[1].len(), 2);
        assert!(staged[3].is_empty());
        let mut expected = String::from("#paksync-order-v1\n");
        for (label, bytes) in [
            ("组合 测试.pak", &a),
            ("A.pak", &b),
            ("z.pak", &c),
            ("last.pak", &d),
        ] {
            let digest = format!("{:x}", Sha256::digest(bytes));
            expected.push_str(&format!("{digest}\t{label}\n"));
            assert_eq!(
                &fs::read(stage.path().join(format!("paks/mintcat-{digest}.pak")))?,
                bytes
            );
        }
        assert_eq!(fs::read_to_string(stage.path().join(INVENTORY))?, expected);
        assert_eq!(fs::read_dir(stage.path().join("paks"))?.count(), 5);
        Ok(())
    }

    #[test]
    fn rejects_code_traversal_audio_and_loose_only_inputs() -> Result<()> {
        for ext in ["DlL", "eXe", "js", "lua", "ps1", "bat", "sav", "ini"] {
            let bytes = pak(&format!("FSD/Content/hidden.{ext}"));
            assert!(check_pak(&mut Cursor::new(bytes)).is_err());
        }
        assert!(check_pak(&mut Cursor::new(pak("FSD/../escape.uasset"))).is_err());
        assert!(check_pak(&mut Cursor::new(b"not a pak")).is_err());
        let root = tempfile::tempdir()?;
        let mut input = item(root.path(), true);
        assert!(stage_inventory(tempfile::tempdir()?.path(), &[input]).is_err());
        input = item(&root.path().join("audio.pak"), true);
        fs::write(&input.pak_path, pak("FSD/Content/Test.wem"))?;
        input.is_audio_only = true;
        assert!(stage_inventory(tempfile::tempdir()?.path(), &[input]).is_err());
        Ok(())
    }

    #[test]
    fn receiver_has_empty_inventory_and_uninstall_leaves_host_files() -> Result<()> {
        let root = tempfile::tempdir()?;
        let game = DRGInstallation::from_pak_path(
            root.path().join("FSD/Content/Paks/FSD-WindowsNoEditor.pak"),
        )?;
        let binaries = game.binaries_directory();
        let local = binaries.join("ue4ss/mods/Other/main.dll");
        fs::create_dir_all(local.parent().unwrap())?;
        fs::write(&local, b"local")?;
        let stage = tempfile::tempdir_in(&binaries)?;
        let by_mod = stage_inventory(stage.path(), &[])?;
        assert!(fs::read(stage.path().join(INVENTORY))?.is_empty());
        RoomSync {
            binaries,
            stage,
            by_mod,
        }
        .deploy()?;
        let extra = game
            .binaries_directory()
            .join(PLUGIN)
            .join("paks/local.pak");
        fs::write(&extra, b"not in the inventory")?;
        assert!(installed(&game));
        assert!(!game.mod_pak_path().exists());
        crate::drg::pak_integrator::PakIntegrator::uninstall(
            game.pak_path.to_str().unwrap().into(),
            true,
        )?;
        assert!(!installed(&game));
        assert_eq!(fs::read(local)?, b"local");
        assert_eq!(fs::read(extra)?, b"not in the inventory");
        Ok(())
    }
}
