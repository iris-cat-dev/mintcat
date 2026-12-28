use crate::common::managed_dll;
use crate::common::zip::{extract_zip_to_directory, is_valid_zip_file};
use crate::ReadSeek;
use anyhow::{Context, Result};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use zip::read::ZipArchive;

pub(super) const LOADER_MARKER: &str = ".mintcat-ue4ss";

fn sanitize_dir_name(input: &str) -> String {
    let mut s: String = input
        .chars()
        .map(|c| {
            if c.is_control()
                || std::path::is_separator(c)
                || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|')
            {
                '_'
            } else {
                c
            }
        })
        .collect();

    s = s.trim().trim_matches('.').to_string();
    if s.is_empty() {
        s = "mod".to_string();
    }

    let base = s.split('.').next().unwrap_or(&s);
    let base_upper = base.to_ascii_uppercase();
    let is_reserved = matches!(base_upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || base_upper
            .strip_prefix("COM")
            .and_then(|n| n.parse::<u8>().ok())
            .is_some_and(|n| (1..=9).contains(&n))
        || base_upper
            .strip_prefix("LPT")
            .and_then(|n| n.parse::<u8>().ok())
            .is_some_and(|n| (1..=9).contains(&n));

    if is_reserved {
        format!("_{}", s)
    } else {
        s
    }
}

/// Install UE4SSL by extracting the entire zip to the game directory.
/// Preserves the archive's directory structure. Ensures ue4ss/mods exists for mod loading.
/// Validates the ZIP archive before extraction to provide clear error messages.
pub fn install_ue4ss(install_path: &PathBuf, ue4ss_zip_path: Option<&Path>) -> Result<()> {
    let zip_path = ue4ss_zip_path
        .ok_or_else(|| anyhow::anyhow!("UE4SSL asset zip path is required (UE4SSL.zip)"))?;

    let install_path_str = install_path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Invalid install path"))?;
    let zip_path_str = zip_path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Invalid zip path"))?;

    if !zip_path.exists() {
        anyhow::bail!(
            "UE4SS zip file not found: {:?}. Please re-download the asset.",
            zip_path
        );
    }

    if !is_valid_zip_file(zip_path_str) {
        let file_size = fs::metadata(zip_path).map(|m| m.len()).unwrap_or(0);
        log::error!(
            "UE4SS zip is corrupted or incomplete: {:?} (size: {} bytes)",
            zip_path,
            file_size
        );
        let _ = fs::remove_file(zip_path);
        anyhow::bail!(
            "UE4SS zip file is corrupted (size: {} bytes). The cached file has been removed — please retry installation.",
            file_size
        );
    }

    log::info!("Installing UE4SS: extracting zip to {:?}", install_path);

    extract_zip_to_directory(zip_path_str, install_path_str, true)
        .map_err(|e| anyhow::anyhow!("Failed to extract UE4SSL zip to game directory: {}", e))?;

    let mods_path = install_path.join("ue4ss").join("mods");
    if !mods_path.exists() {
        fs::create_dir_all(&mods_path)
            .with_context(|| format!("Failed to create ue4ss mods directory: {:?}", mods_path))?;
    }

    Ok(())
}

pub fn ensure_ue4ss_config_directory(install_path: &PathBuf) -> Result<()> {
    let ue4ss_dir = install_path.join("ue4ss");
    let config_dir = ue4ss_dir.join("config");

    fs::create_dir_all(&config_dir)
        .with_context(|| format!("Failed to create ue4ss config directory: {:?}", config_dir))?;
    Ok(())
}

pub fn ensure_rogue_core_ue4ss_settings_file(install_path: &PathBuf) -> Result<()> {
    ensure_ue4ss_settings_file(
        install_path,
        &[
            (
                "EngineVersionOverride",
                &[("MajorVersion", "5"), ("MinorVersion", "6")],
            ),
            (
                "Hooks",
                &[
                    ("HookProcessInternal", "1"),
                    ("HookProcessLocalScriptFunction", "1"),
                ],
            ),
        ],
    )
}

pub fn ensure_ue4ss_settings_file(
    install_path: &PathBuf,
    required_sections: &[(&str, &[(&str, &str)])],
) -> Result<()> {
    let ue4ss_dir = install_path.join("ue4ss");
    fs::create_dir_all(&ue4ss_dir)
        .with_context(|| format!("Failed to create ue4ss directory: {:?}", ue4ss_dir))?;

    let settings_path = ue4ss_dir.join("UE4SS-settings.ini");
    let current = if settings_path.exists() {
        fs::read_to_string(&settings_path)
            .with_context(|| format!("Failed to read UE4SS settings file: {:?}", settings_path))?
    } else {
        String::new()
    };

    if let Some(updated) = ensure_ini_entries(&current, required_sections) {
        fs::write(&settings_path, updated)
            .with_context(|| format!("Failed to write UE4SS settings file: {:?}", settings_path))?;
    }

    Ok(())
}

fn ensure_ini_entries(
    content: &str,
    required_sections: &[(&str, &[(&str, &str)])],
) -> Option<String> {
    let mut lines = content.lines().map(str::to_string).collect::<Vec<_>>();
    let mut changed = false;

    for (section, entries) in required_sections {
        changed |= ensure_ini_section_entries(&mut lines, section, entries);
    }

    if !changed {
        return None;
    }

    let mut updated = lines.join("\n");
    if !updated.is_empty() {
        updated.push('\n');
    }
    Some(updated)
}

fn ensure_ini_section_entries(
    lines: &mut Vec<String>,
    section: &str,
    entries: &[(&str, &str)],
) -> bool {
    let Some((start, end)) = find_ini_section_bounds(lines, section) else {
        if !lines.is_empty() && lines.last().is_some_and(|line| !line.trim().is_empty()) {
            lines.push(String::new());
        }
        lines.push(format!("[{}]", section));
        lines.extend(
            entries
                .iter()
                .map(|(key, value)| format!("{key} = {value}")),
        );
        return true;
    };

    let mut changed = false;
    let mut missing = Vec::new();
    for (key, value) in entries {
        let desired = format!("{key} = {value}");
        if let Some(index) = find_ini_key_index(&lines[start + 1..end], key) {
            let line = &mut lines[start + 1 + index];
            if parse_ini_value(line) != Some(*value) {
                *line = desired;
                changed = true;
            }
        } else {
            missing.push(desired);
        }
    }

    if !missing.is_empty() {
        let mut insert_at = end;
        while insert_at > start + 1 && lines[insert_at - 1].trim().is_empty() {
            insert_at -= 1;
        }
        lines.splice(insert_at..insert_at, missing);
        changed = true;
    }

    changed
}

fn find_ini_section_bounds(lines: &[String], section: &str) -> Option<(usize, usize)> {
    let start = lines.iter().position(|line| {
        parse_ini_section(line).is_some_and(|current| current.eq_ignore_ascii_case(section))
    })?;
    let end = lines
        .iter()
        .enumerate()
        .skip(start + 1)
        .find_map(|(index, line)| parse_ini_section(line).map(|_| index))
        .unwrap_or(lines.len());
    Some((start, end))
}

fn find_ini_key_index(lines: &[String], key: &str) -> Option<usize> {
    lines.iter().position(|line| {
        parse_ini_key(line).is_some_and(|current| current.eq_ignore_ascii_case(key))
    })
}

fn parse_ini_section(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('[') && trimmed.ends_with(']') {
        Some(trimmed[1..trimmed.len() - 1].trim())
    } else {
        None
    }
}

fn parse_ini_key(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    if trimmed.starts_with(';') || trimmed.starts_with('#') {
        return None;
    }
    trimmed.split_once('=').map(|(key, _)| key.trim())
}

fn parse_ini_value(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    if trimmed.starts_with(';') || trimmed.starts_with('#') {
        return None;
    }
    trimmed.split_once('=').map(|(_, value)| value.trim())
}

#[cfg(test)]
mod tests {
    use super::{
        ensure_rogue_core_ue4ss_settings_file, ensure_ue4ss_config_directory,
        ensure_ue4ss_settings_file,
    };
    use std::fs;

    #[test]
    fn uninstall_preserves_other_loader_plugins_and_replaced_dlls() -> anyhow::Result<()> {
        use std::io::Write;
        use zip::{write::SimpleFileOptions, ZipWriter};

        let temp = tempfile::tempdir()?;
        let dir = temp.path().join("WinGDK");
        let archive = temp.path().join("UE4SSL.zip");
        let mut zip = ZipWriter::new(fs::File::create(&archive)?);
        for path in ["dwmapi.dll", "ue4ss/UE4SS.dll", "ue4ss/UE4SS-settings.ini"] {
            zip.start_file(path, SimpleFileOptions::default())?;
            zip.write_all(b"loader")?;
        }
        zip.finish()?;
        super::install_ue4ss(&dir, Some(&archive))?;
        let local = dir.join("ue4ss/mods/Local");
        fs::create_dir_all(&local)?;
        fs::write(local.join("main.dll"), b"local")?;
        fs::write(local.join("enabled.txt"), [])?;
        fs::write(dir.join("dwmapi.dll"), b"replacement")?;
        super::uninstall_ue4ss(&dir)?;
        assert_eq!(fs::read(dir.join("dwmapi.dll"))?, b"replacement");
        assert!(!dir.join("ue4ss/UE4SS.dll").exists());
        assert!(!dir.join("ue4ss/UE4SS-settings.ini").exists());
        assert_eq!(fs::read(local.join("main.dll"))?, b"local");
        assert!(local.join("enabled.txt").exists());
        Ok(())
    }

    #[test]
    fn ensure_ue4ss_config_directory_creates_config_dir() {
        let temp_dir = tempfile::tempdir().unwrap();

        ensure_ue4ss_config_directory(&temp_dir.path().to_path_buf()).unwrap();

        assert!(temp_dir.path().join("ue4ss").join("config").is_dir());
    }

    #[test]
    fn ensure_ue4ss_config_directory_works_with_existing_ue4ss_dir() {
        let temp_dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp_dir.path().join("ue4ss")).unwrap();

        ensure_ue4ss_config_directory(&temp_dir.path().to_path_buf()).unwrap();

        assert!(temp_dir.path().join("ue4ss").join("config").is_dir());
    }

    #[test]
    fn ensure_rogue_core_ue4ss_settings_file_creates_required_settings() {
        let temp_dir = tempfile::tempdir().unwrap();

        ensure_rogue_core_ue4ss_settings_file(&temp_dir.path().to_path_buf()).unwrap();

        let settings =
            fs::read_to_string(temp_dir.path().join("ue4ss").join("UE4SS-settings.ini")).unwrap();
        assert!(settings.contains("[EngineVersionOverride]"));
        assert!(settings.contains("MajorVersion = 5"));
        assert!(settings.contains("MinorVersion = 6"));
        assert!(settings.contains("[Hooks]"));
        assert!(settings.contains("HookProcessInternal = 1"));
        assert!(settings.contains("HookProcessLocalScriptFunction = 1"));
    }

    #[test]
    fn ensure_ue4ss_settings_file_updates_managed_values_and_adds_missing_keys() {
        let temp_dir = tempfile::tempdir().unwrap();
        let ue4ss_dir = temp_dir.path().join("ue4ss");
        fs::create_dir_all(&ue4ss_dir).unwrap();
        let settings_path = ue4ss_dir.join("UE4SS-settings.ini");
        fs::write(
            &settings_path,
            "[General]\nConsoleEnabled = 0\n\n[EngineVersionOverride]\nMajorVersion = 4\n\n[Hooks]\nHookProcessInternal = 0\n",
        )
        .unwrap();

        ensure_rogue_core_ue4ss_settings_file(&temp_dir.path().to_path_buf()).unwrap();

        let settings = fs::read_to_string(settings_path).unwrap();
        assert!(settings.contains("ConsoleEnabled = 0"));
        assert!(settings.contains("MajorVersion = 5"));
        assert!(settings.contains("MinorVersion = 6"));
        assert!(settings.contains("HookProcessInternal = 1"));
        assert!(settings.contains("HookProcessLocalScriptFunction = 1"));
    }

    #[test]
    fn ensure_ue4ss_settings_file_does_not_duplicate_existing_keys() {
        let temp_dir = tempfile::tempdir().unwrap();

        ensure_ue4ss_settings_file(
            &temp_dir.path().to_path_buf(),
            &[("Hooks", &[("HookProcessInternal", "1")])],
        )
        .unwrap();
        ensure_ue4ss_settings_file(
            &temp_dir.path().to_path_buf(),
            &[("Hooks", &[("HookProcessInternal", "1")])],
        )
        .unwrap();

        let settings =
            fs::read_to_string(temp_dir.path().join("ue4ss").join("UE4SS-settings.ini")).unwrap();
        assert_eq!(settings.matches("HookProcessInternal").count(), 1);
    }
}

/// Returns true if the zip contains a JS script mod (e.g. path ending with `js/main.js`).
pub fn zip_contains_js_mod(path: &Path) -> bool {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return false,
    };
    let mut archive = match ZipArchive::new(file) {
        Ok(a) => a,
        Err(_) => return false,
    };
    for i in 0..archive.len() {
        let entry = match archive.by_index(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.name().replace('\\', "/").to_lowercase();
        if name.ends_with("js/main.js") {
            return true;
        }
    }
    false
}

/// Install a JS script mod by extracting the entire zip to ue4ss/mods/.
/// Prefer `install_ue4ss_js_mod_from_zip_targeted` for mixed zips (pak + js).
#[allow(dead_code)]
pub fn install_ue4ss_js_mod(install_path: &PathBuf, zip_path: &Path) -> Result<()> {
    let mods_dir = install_path.join("ue4ss").join("mods");
    if !mods_dir.exists() {
        fs::create_dir_all(&mods_dir)
            .with_context(|| format!("Failed to create ue4ss mods directory: {:?}", mods_dir))?;
    }
    let mods_dir_str = mods_dir
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Invalid ue4ss mods path"))?;
    let zip_path_str = zip_path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Invalid zip path"))?;
    log::info!(
        "Installing UE4SS JS mod: extracting {:?} to {:?}",
        zip_path,
        mods_dir
    );
    extract_zip_to_directory(zip_path_str, mods_dir_str, false)
        .map_err(|e| anyhow::anyhow!("Failed to extract JS mod zip to ue4ss/mods: {}", e))?;
    Ok(())
}

/// Install JS mod from a zip, extracting only the js/ content to ue4ss/mods/{name}/js/.
/// Works for both pure JS zips and mixed zips (containing pak + js).
pub fn install_ue4ss_js_mod_from_zip_targeted(
    install_path: &PathBuf,
    mod_name: &str,
    zip_path: &Path,
) -> Result<()> {
    let mods_dir = install_path.join("ue4ss").join("mods");
    let sanitized = sanitize_dir_name(mod_name);
    let mod_dir = mods_dir.join(&sanitized);

    let file =
        File::open(zip_path).with_context(|| format!("Failed to open zip: {:?}", zip_path))?;
    let mut archive = ZipArchive::new(file).context("Failed to parse zip")?;

    let mut js_base = String::new();
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .with_context(|| format!("Failed to read zip entry at index {}", i))?;
        let name = entry.name().replace('\\', "/");
        let lower = name.to_lowercase();
        if lower.ends_with("js/main.js") {
            if let Some(pos) = lower.rfind("js/main.js") {
                js_base = name[..pos].to_string();
            }
            break;
        }
    }

    let js_prefix = format!("{}js/", js_base);
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .with_context(|| format!("Failed to read zip entry at index {}", i))?;
        let name = entry.name().replace('\\', "/");
        if !name.starts_with(&js_prefix) {
            continue;
        }
        let relative = &name[js_base.len()..];
        let target = mod_dir.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(&target)?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
                fs::write(parent.join(LOADER_MARKER), [])?;
            }
            let mut content = Vec::new();
            entry.read_to_end(&mut content)?;
            let mut out = File::create(&target)?;
            out.write_all(&content)?;
        }
    }

    log::info!("Installed JS mod from zip: {:?} -> {:?}", zip_path, mod_dir);
    Ok(())
}

/// Check if a directory contains a JS script mod (js/main.js).
pub fn dir_contains_js_mod(path: &Path) -> bool {
    path.join("js").join("main.js").exists()
}

/// Install JS mod from a directory by copying the js/ subfolder to ue4ss/mods/{name}/js/.
pub fn install_ue4ss_js_mod_from_dir(
    install_path: &PathBuf,
    mod_name: &str,
    mod_dir: &Path,
) -> Result<()> {
    let mods_dir = install_path.join("ue4ss").join("mods");
    let sanitized = sanitize_dir_name(mod_name);
    let target_mod_dir = mods_dir.join(&sanitized);
    let target_js_dir = target_mod_dir.join("js");
    let source_js_dir = mod_dir.join("js");

    fs::create_dir_all(&target_js_dir)
        .with_context(|| format!("Failed to create JS mod directory: {:?}", target_js_dir))?;
    copy_dir_recursive(&source_js_dir, &target_js_dir)
        .with_context(|| format!("Failed to copy JS mod from {:?}", source_js_dir))?;

    log::info!(
        "Installed JS mod from directory: {:?} -> {:?}",
        source_js_dir,
        target_js_dir
    );
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    if !dst.exists() {
        fs::create_dir_all(dst)?;
    }
    fs::write(dst.join(LOADER_MARKER), [])?;
    for entry in
        fs::read_dir(src).with_context(|| format!("Failed to read directory: {:?}", src))?
    {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            fs::copy(&src_path, &dst_path)
                .with_context(|| format!("Failed to copy {:?} to {:?}", src_path, dst_path))?;
        }
    }
    Ok(())
}

pub fn install_ue4ss_mod(
    install_path: &PathBuf,
    mod_name: &String,
    mod_data: &mut Box<dyn ReadSeek>,
) -> Result<()> {
    let mods_home_path = install_path.join("ue4ss").join("mods");

    let sanitized_mod_name = sanitize_dir_name(mod_name);
    let mod_path = mods_home_path.join(&sanitized_mod_name);

    if !mod_path.exists() {
        fs::create_dir_all(&mod_path)
            .with_context(|| format!("Failed to create mod directory {:?}", mod_path))?;
    }

    let dll_path = mod_path.join("main.dll");
    let mut content = Vec::new();
    mod_data
        .read_to_end(&mut content)
        .context("Failed to read mod data")?;

    managed_dll::install(&dll_path, &content)
}

// UE4SS can coexist with local plugins. Only clear directories populated by
// our archive/scripts, and only remove a DLL when its receipt still matches.
fn cleanup_loader_directory(dir: &Path) -> Result<()> {
    if !dir.is_dir() || dir.is_symlink() {
        return Ok(());
    }
    let marker = dir.join(LOADER_MARKER);
    let managed = marker.is_file();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let path = entry.path();
        if kind.is_dir() {
            cleanup_loader_directory(&path)?;
        } else if kind.is_file() && path != marker {
            if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("dll")) {
                managed_dll::uninstall(&path)?;
            } else if managed && !entry.file_name().to_string_lossy().ends_with(".mintcat.sha256") {
                fs::remove_file(&path)?;
            }
        }
    }
    if managed {
        fs::remove_file(marker)?;
    }
    if fs::read_dir(dir)?.next().is_none() {
        fs::remove_dir(dir)?;
    }
    Ok(())
}

pub fn uninstall_ue4ss(install_path: &PathBuf) -> Result<()> {
    for dll in ["UE4SS.dll", "dwmapi.dll"] {
        managed_dll::uninstall(&install_path.join(dll))?;
    }

    cleanup_loader_directory(&install_path.join("ue4ss"))?;
    cleanup_loader_directory(&install_path.join("mods"))
}
