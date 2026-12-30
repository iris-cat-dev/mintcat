use crate::{ConflictCheckModInfo, ModConflict};
use crate::common::mod_bundle_writer::visit_pak_paths;
use crate::common::zip::ModArchive;
use anyhow::Context;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use walkdir::WalkDir;

fn visit_archive(path: &Path, add: &mut impl FnMut(String)) -> anyhow::Result<()> {
    ModArchive::open(path)?.for_each_pak(|reader| {
        let pak = repak::PakBuilder::new().reader(reader).context("Failed to parse mod PAK")?;
        visit_pak_paths(&pak, |path, _| add(path.to_lowercase()))
    })
}

fn visit_mod_files(
    item: &ConflictCheckModInfo,
    content_prefix: &str,
    mut add: impl FnMut(String),
) -> anyhow::Result<()> {
    let path = Path::new(&item.cache_path);
    if !item.is_unpacked {
        return visit_archive(path, &mut add);
    }

    let content_path = path.join("Content");
    if content_path.is_dir() {
        for entry in WalkDir::new(&content_path).follow_links(true) {
            let entry = entry?;
            if entry.file_type().is_file() {
                let relative = entry.path().strip_prefix(&content_path)?;
                let name = relative.to_string_lossy().replace('\\', "/").to_lowercase();
                add(format!("{content_prefix}/content/{name}"));
            }
        }
    }

    let pak_dir = path.join("pak");
    if pak_dir.is_dir() {
        for entry in fs::read_dir(pak_dir)? {
            let member = entry?.path();
            if member.is_file() && member.extension().is_some_and(|e| e.eq_ignore_ascii_case("pak")) {
                visit_archive(&member, &mut add)
                    .with_context(|| format!("Failed to scan {member:?}"))?;
            }
        }
    }

    Ok(())
}

pub fn check_mod_conflicts(
    mods: &[ConflictCheckModInfo],
    content_prefix: &str,
) -> anyhow::Result<Vec<ModConflict>> {
    let content_prefix = content_prefix.to_ascii_lowercase();
    let mut file_to_mods: HashMap<String, Vec<i64>> = HashMap::new();

    for mod_info in mods {
        visit_mod_files(mod_info, &content_prefix, |file_path| {
            let owners = file_to_mods.entry(file_path).or_default();
            // A file repeated across members of the same ZIP is not a conflict.
            if !owners.contains(&mod_info.mod_id) {
                owners.push(mod_info.mod_id);
            }
        })
        .with_context(|| format!("Failed to scan mod {}: {}", mod_info.mod_id, mod_info.cache_path))?;
    }

    let mut mod_conflicts: HashMap<i64, (Vec<i64>, Vec<String>)> = HashMap::new();

    for (file_path, mod_ids) in file_to_mods {
        if mod_ids.len() > 1 {
            for &mod_id in &mod_ids {
                let entry = mod_conflicts
                    .entry(mod_id)
                    .or_insert_with(|| (Vec::new(), Vec::new()));

                for &other_mod_id in &mod_ids {
                    if other_mod_id != mod_id && !entry.0.contains(&other_mod_id) {
                        entry.0.push(other_mod_id);
                    }
                }

                entry.1.push(file_path.clone());
            }
        }
    }

    Ok(mod_conflicts
        .into_iter()
        .map(
            |(mod_id, (conflicting_mods, conflicting_files))| ModConflict {
                mod_id,
                conflicting_mods,
                conflicting_files,
            },
        )
        .collect())
}
