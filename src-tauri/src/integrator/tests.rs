use super::Game;
use anyhow::Result;
use mintcat_game_core::uasset_utils::asset_registry::{AssetRegistry, Writable};
use mintcat_game_core::{
    check_mod_conflicts, ConflictCheckModInfo, InstallEvent, InstallProgress, InstallRequest,
    ModInfo,
};
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zip::{write::SimpleFileOptions, ZipWriter};

#[derive(Default)]
struct Events(Mutex<Vec<String>>);

impl InstallProgress for Events {
    fn emit(&self, event: InstallEvent<'_>) -> Result<()> {
        if let InstallEvent::ModLog {
            key: "backend.install.process_mod_success",
            name,
        } = event
        {
            self.0.lock().unwrap().push(name.to_owned());
        }
        Ok(())
    }
}

fn pak(files: &[(&str, &[u8])]) -> Result<Vec<u8>> {
    let mut writer = repak::PakBuilder::new().writer(
        Cursor::new(Vec::new()),
        repak::Version::V11,
        "../../../".into(),
        None,
    );
    for &(path, bytes) in files {
        writer.write_file(path, false, bytes)?;
    }
    Ok(writer.write_index()?.into_inner())
}

fn archive(path: &Path, files: &[(&str, &[u8])]) -> Result<()> {
    let mut zip = ZipWriter::new(fs::File::create(path)?);
    for &(name, bytes) in files {
        zip.start_file(name, SimpleFileOptions::default())?;
        zip.write_all(bytes)?;
    }
    zip.finish()?;
    Ok(())
}

fn game(root: &Path, prefix: &str, stem: &str) -> Result<(String, PathBuf)> {
    let paks = root.join(prefix).join("Content/Paks");
    fs::create_dir_all(&paks)?;
    fs::create_dir_all(root.join(prefix).join("Binaries/Win64"))?;
    let mut registry = Vec::new();
    AssetRegistry::default().write(&mut registry)?;
    let base = paks.join(format!("{stem}.pak"));
    fs::write(
        &base,
        pak(&[(&format!("{prefix}/AssetRegistry.bin"), &registry)])?,
    )?;
    Ok((
        base.to_str().unwrap().into(),
        paks.join(format!("{stem}_Mods.pak")),
    ))
}

fn item(path: &Path, audio: bool) -> ModInfo {
    ModInfo {
        modio_id: None,
        name: path.file_stem().unwrap().to_string_lossy().into_owned(),
        pak_path: path.to_str().unwrap().into(),
        is_unpacked: false,
        is_audio_only: audio,
        sync_to_room: false,
        room_display_name: None,
    }
}

fn scan(path: &Path, mod_id: i64) -> ConflictCheckModInfo {
    ConflictCheckModInfo {
        mod_id,
        cache_path: path.to_str().unwrap().into(),
        is_unpacked: false,
    }
}

fn request(game_path: String, mods: Vec<ModInfo>, compress_mod_pak: bool) -> InstallRequest {
    InstallRequest {
        game_path,
        mods,
        skip_ue4ss: true,
        compress_mod_pak,
        ue4ss_zip_path: None,
        game_zip_path: None,
    }
}

#[test]
fn both_games_merge_sorted_paks_preserving_outer_priority_and_compression() -> Result<()> {
    for (prefix, stem) in [
        ("FSD", "FSD-WindowsNoEditor"),
        ("RogueCore", "RogueCore-Windows"),
    ] {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let (base, output) = game(root, prefix, stem)?;
        let integrator = Game::from_pak(&base).integrator();
        let first = format!("{prefix}/Content/First.wem");
        let second = format!("{prefix}/Content/Second.wem");
        let duplicate = format!("{prefix}/Content/Shared.wem");
        let outer = format!("{prefix}/Content/Outer.wem");
        let payload = vec![0x42; 128 * 1024];
        let a = pak(&[(&first, &payload), (&duplicate, b"a"), (&outer, b"inner")])?;
        let b = pak(&[(&second, b"second"), (&duplicate.to_lowercase(), b"b")])?;
        let bundle = root.join("bundle.zip");
        archive(&bundle, &[("Z/A.pak", &b), ("a\\Z.PAK", &a)])?;
        let prior = root.join("prior.pak");
        fs::write(&prior, pak(&[(&outer, b"prior")])?)?;

        for compress in [false, true] {
            let request = request(
                base.clone(),
                vec![item(&prior, false), item(&bundle, true)],
                compress,
            );
            let events = Events::default();
            integrator.install(&request, &events)?;
            assert_eq!(*events.0.lock().unwrap(), ["prior", "bundle"]);
            let mut reader = fs::File::open(&output)?;
            let installed = repak::PakBuilder::new().reader(&mut reader)?;
            assert_eq!(installed.get(&first, &mut reader)?, payload);
            assert_eq!(installed.get(&second, &mut reader)?, b"second");
            assert_eq!(installed.get(&duplicate, &mut reader)?, b"a");
            assert_eq!(installed.get(&outer, &mut reader)?, b"prior");
            assert!(!installed.files().contains(&duplicate.to_lowercase()));
            let methods = installed.used_compression();
            if compress {
                assert!(matches!(methods.as_slice(), [repak::Compression::Zlib]));
            } else {
                assert!(methods.is_empty());
            }
        }

        // Only a later member overlaps this other mod. The ZIP's own overlap is not a conflict.
        let other = root.join("other.pak");
        fs::write(&other, pak(&[(&second, b"other")])?)?;
        let conflicts = check_mod_conflicts(
            &[scan(&bundle, 1), scan(&other, 2)],
            integrator.content_prefix(),
        )?;
        assert_eq!(conflicts.len(), 2);
        for conflict in conflicts {
            assert_eq!(conflict.conflicting_mods, [3 - conflict.mod_id]);
            assert_eq!(conflict.conflicting_files, [second.to_lowercase()]);
        }
    }
    Ok(())
}

#[test]
fn audio_fast_path_is_limited_to_a_single_pak_without_ue4ss_content() -> Result<()> {
    use mintcat_game_core::common::zip::install_mod_archive;

    let root = tempfile::tempdir()?;
    let path = root.path().join("music.zip");
    let target = root.path().join("music_P.pak");
    let sound = pak(&[("FSD/Content/Music.wem", b"music")])?;
    archive(&path, &[("nested/SOUND.PAK", &sound)])?;
    install_mod_archive(&item(&path, true), true, Some(target.clone()), None, |_| {
        anyhow::bail!("single audio PAK should be copied directly")
    })?;
    assert_eq!(fs::read(&target)?, sound);
    fs::remove_file(&target)?;

    archive(
        &path,
        &[
            ("nested/SOUND.PAK", &sound),
            ("loader/main.dll", b"native"),
            ("loader/js/main.js", b"script"),
        ],
    )?;
    let binaries = root.path().join("Binaries");
    let mut files = Vec::new();
    install_mod_archive(
        &item(&path, true),
        true,
        Some(target.clone()),
        Some(binaries.clone()),
        |reader| {
            files.extend(repak::PakBuilder::new().reader(reader)?.files());
            Ok(())
        },
    )?;
    assert_eq!(files, ["FSD/Content/Music.wem"]);
    assert!(!target.exists());
    let installed = binaries.join("ue4ss/mods/music");
    assert_eq!(fs::read(installed.join("main.dll"))?, b"native");
    assert_eq!(fs::read(installed.join("js/main.js"))?, b"script");
    Ok(())
}

#[test]
fn corrupt_later_pak_fails_scan_and_install_without_publishing_partial_output() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (base, output) = game(root.path(), "FSD", "FSD-WindowsNoEditor")?;
    let bundle = root.path().join("broken.zip");
    let good = pak(&[("FSD/Content/Sound.wem", b"sound")])?;
    archive(&bundle, &[("a.pak", &good), ("z.pak", b"corrupt")])?;
    let integrator = Game::from_pak(&base).integrator();
    let error = check_mod_conflicts(&[scan(&bundle, 1)], integrator.content_prefix()).unwrap_err();
    assert!(format!("{error:#}").contains("z.pak"));
    let request = request(base, vec![item(&bundle, true)], false);
    let error = integrator
        .install(&request, &Events::default())
        .unwrap_err();
    assert!(format!("{error:#}").contains("z.pak"));
    assert!(!output.exists());
    Ok(())
}
