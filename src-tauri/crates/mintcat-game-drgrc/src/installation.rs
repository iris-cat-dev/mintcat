//! Rogue Core (UE 5.6) 安装路径与 pak 路径常量

use crate::MAIN_PAK;
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};

const STEAM_APP_ID_RC: u32 = 2605790;
const STEAM_APP_ID_RC_PLAYTEST: u32 = 2860770;

/// Rogue Core 安装目录信息
#[derive(Debug, Default)]
pub struct RcInstallation {
    pub pak_path: PathBuf,
    pub root: PathBuf,
}

impl RcInstallation {
    /// 通过 Steam 查找 Rogue Core 安装路径，优先正式版，其次 Playtest
    /// Path: .../Deep Rock Galactic Rogue Core Playtest/RogueCore/Content/Paks/RogueCore-Windows.pak
    pub fn find_rc() -> Option<Self> {
        steamlocate::SteamDir::locate()
            .ok()
            .and_then(|steam_dir| {
                [STEAM_APP_ID_RC, STEAM_APP_ID_RC_PLAYTEST]
                    .into_iter()
                    .find_map(|app_id| {
                        steam_dir
                            .find_app(app_id)
                            .ok()
                            .flatten()
                            .map(|(app, library)| {
                                library
                                    .resolve_app_dir(&app)
                                    .join("RogueCore/Content/Paks")
                                    .join(MAIN_PAK)
                            })
                    })
            })
            .and_then(|path| Self::from_pak_path(path).ok())
    }

    /// 从主 pak 路径解析安装目录，仅接受 RogueCore-Windows.pak
    pub fn from_pak_path<P: AsRef<Path>>(pak_path: P) -> Result<Self> {
        let pak = pak_path.as_ref();
        let name = pak
            .file_name()
            .and_then(|n| n.to_str())
            .with_context(|| format!("Invalid pak path: {:?}", pak))?;
        if name != MAIN_PAK {
            anyhow::bail!("Not a Rogue Core pak path (expected {MAIN_PAK}): {:?}", pak);
        }
        let root = pak
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .with_context(|| format!("Failed to get pak parent directory: {:?}", pak))?
            .to_path_buf();
        Ok(Self {
            pak_path: pak.to_path_buf(),
            root,
        })
    }

    pub fn asset_registry_pak_path(&self) -> &'static str {
        "RogueCore/AssetRegistry.bin"
    }

    pub fn binaries_directory(&self) -> PathBuf {
        self.root.join("Binaries").join("Win64")
    }

    pub fn paks_path(&self) -> PathBuf {
        self.root.join("Content").join("Paks")
    }
}
