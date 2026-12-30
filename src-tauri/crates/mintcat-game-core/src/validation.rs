use std::fs;
use std::path::Path;

use crate::common::{audio_pak::is_mintcat_audio_pak, unpacked_mod::UnpackedMod};

pub fn foreign_paks(directory: &Path, allowed_names: [&str; 2]) -> anyhow::Result<Vec<String>> {
    let mut foreign = Vec::new();
    for entry in fs::read_dir(directory)? {
        let path = entry?.path();
        if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("pak")) || !path.is_file() {
            continue;
        }
        if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
            if !allowed_names.iter().any(|allowed| name.eq_ignore_ascii_case(allowed))
                && !is_mintcat_audio_pak(name)
            {
                foreign.push(name.to_owned());
            }
        }
    }
    foreign.sort();
    Ok(foreign)
}

pub fn is_valid_mod_directory(path: &str) -> bool {
    let path = Path::new(path);
    if !path.is_dir() {
        return false;
    }
    if UnpackedMod::is_valid_unpacked_mod(path) {
        return true;
    }
    path.join("pak").is_dir()
        || path.join("js").join("main.js").exists()
        || path.join("dll").is_dir()
}
