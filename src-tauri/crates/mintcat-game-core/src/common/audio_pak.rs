use anyhow::{Context, Result};
use std::io::{Read, Seek};
use std::path::Path;

pub const AUDIO_PAK_INFIX: &str = "_audio_";
pub const AUDIO_PAK_SUFFIX: &str = "_P.pak";

pub fn sanitize_mod_name(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub fn audio_pak_filename(game_pak_stem: &str, mod_name: &str) -> String {
    format!(
        "{}{}{}{}",
        game_pak_stem,
        AUDIO_PAK_INFIX,
        sanitize_mod_name(mod_name),
        AUDIO_PAK_SUFFIX
    )
}

pub fn is_mintcat_audio_pak(filename: &str) -> bool {
    filename.contains(AUDIO_PAK_INFIX) && filename.ends_with(AUDIO_PAK_SUFFIX)
}

pub fn cleanup_audio_paks(paks_dir: &Path) -> Result<()> {
    if let Ok(entries) = std::fs::read_dir(paks_dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if is_mintcat_audio_pak(name) {
                    std::fs::remove_file(entry.path()).with_context(|| {
                        format!("Failed to remove audio pak: {:?}", entry.path())
                    })?;
                }
            }
        }
    }
    Ok(())
}

pub(super) fn try_copy_audio_pak(reader: &mut (impl Read + Seek), target: &Path) -> Result<bool> {
    let pak = repak::PakBuilder::new()
        .reader(reader)
        .context("Failed to parse pak for audio verification")?;

    for file_path in pak.files() {
        let lower = file_path.to_lowercase();
        if lower.ends_with("initspacerig.uasset")
            || lower.ends_with("initcave.uasset")
            || lower.ends_with("assetregistry.bin")
            || lower.ends_with(".ushaderbytecode")
        {
            return Ok(false);
        }
    }
    reader.rewind()?;
    let mut pending = tempfile::NamedTempFile::new_in(target.parent().context("Missing Paks directory")?)?;
    std::io::copy(reader, &mut pending)?;
    pending.persist(target).with_context(|| format!("Failed to install audio PAK {target:?}"))?;
    Ok(true)
}
