use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Deserialize)]
pub struct ModInfo {
    pub modio_id: Option<u32>,
    pub name: String,
    pub pak_path: String,
    #[serde(default)]
    pub is_unpacked: bool,
    #[serde(default)]
    pub is_audio_only: bool,
    #[serde(default)]
    pub sync_to_room: bool,
    #[serde(default)]
    pub room_display_name: Option<String>,
}

#[derive(Debug)]
pub struct InstallRequest {
    pub game_path: String,
    pub mods: Vec<ModInfo>,
    pub skip_ue4ss: bool,
    pub compress_mod_pak: bool,
    pub ue4ss_zip_path: Option<PathBuf>,
    pub game_zip_path: Option<PathBuf>,
}

impl InstallRequest {
    /// Preserve profile order and the index of each mod in any staged game resources.
    pub fn process_mods(
        &self,
        progress: &dyn InstallProgress,
        mut process: impl FnMut(usize, &ModInfo) -> Result<()>,
    ) -> Result<()> {
        for (index, item) in self.mods.iter().enumerate() {
            progress.emit(InstallEvent::ModLog {
                key: "backend.install.process_mod_start",
                name: &item.name,
            })?;
            let percent = index as f32 / self.mods.len() as f32 * 70.0 + 10.0;
            progress.emit(InstallEvent::Percent(percent))?;
            process(index, item).with_context(|| ModInstallError(item.name.clone()))?;
            progress.emit(InstallEvent::ModLog {
                key: "backend.install.process_mod_success",
                name: &item.name,
            })?;
        }
        Ok(())
    }
}

/// Context attached to a failed mod, keeping its original error as the cause.
#[derive(Debug)]
pub struct ModInstallError(pub String);

impl std::fmt::Display for ModInstallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Mod install failed: {}", self.0)
    }
}

#[derive(Debug)]
pub enum InstallEvent<'a> {
    StatusLog(&'static str),
    ModLog { key: &'static str, name: &'a str },
    Percent(f32),
}

pub trait InstallProgress: Send + Sync {
    fn emit(&self, event: InstallEvent<'_>) -> Result<()>;
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictCheckModInfo {
    #[serde(alias = "mod_id")]
    pub mod_id: i64,
    #[serde(alias = "cache_path")]
    pub cache_path: String,
    #[serde(alias = "is_unpacked")]
    pub is_unpacked: bool,
}

#[derive(Debug, Serialize)]
pub struct ModConflict {
    pub mod_id: i64,
    pub conflicting_mods: Vec<i64>,
    pub conflicting_files: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::{ConflictCheckModInfo, ModConflict};

    #[test]
    fn conflict_check_mod_info_accepts_snake_case_frontend_payload() {
        let mods: Vec<ConflictCheckModInfo> = serde_json::from_str(
            r#"[{"mod_id":1,"cache_path":"C:/mods/a.pak","is_unpacked":false}]"#,
        )
        .expect("snake_case conflict mod info should parse");

        assert_eq!(mods[0].mod_id, 1);
        assert_eq!(mods[0].cache_path, "C:/mods/a.pak");
        assert!(!mods[0].is_unpacked);
    }

    #[test]
    fn conflict_check_mod_info_still_accepts_camel_case_payload() {
        let mods: Vec<ConflictCheckModInfo> =
            serde_json::from_str(r#"[{"modId":1,"cachePath":"C:/mods/a.pak","isUnpacked":false}]"#)
                .expect("camelCase conflict mod info should parse");

        assert_eq!(mods[0].mod_id, 1);
        assert_eq!(mods[0].cache_path, "C:/mods/a.pak");
        assert!(!mods[0].is_unpacked);
    }

    #[test]
    fn mod_conflict_serializes_for_existing_frontend_contract() {
        let value = serde_json::to_value(ModConflict {
            mod_id: 1,
            conflicting_mods: vec![2],
            conflicting_files: vec!["fsd/content/a.uasset".to_string()],
        })
        .expect("mod conflict should serialize");

        assert!(value.get("mod_id").is_some());
        assert!(value.get("conflicting_mods").is_some());
        assert!(value.get("conflicting_files").is_some());
    }
}
