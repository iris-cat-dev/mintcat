use anyhow::{Context, Result};
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub struct DRGInstallation {
    pub pak_path: PathBuf,
    pub root: PathBuf,
    variant: DRGInstallationType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DRGInstallationType {
    Steam,
    Xbox,
}

const STEAM_APP_ID_DRG: u32 = 548430;
const STEAM_PAK: &str = "FSD-WindowsNoEditor.pak";
const WINGDK_PAK: &str = "FSD-WinGDK.pak";

impl DRGInstallation {
    /// Find DRG (Deep Rock Galactic) installation via Steam
    pub fn find() -> Option<Self> {
        let steam = steamlocate::SteamDir::locate().ok()?;
        let (app, library) = steam.find_app(STEAM_APP_ID_DRG).ok()??;
        let path = library.resolve_app_dir(&app).join("FSD/Content/Paks").join(STEAM_PAK);
        path.is_file().then(|| Self::from_pak_path(path).ok()).flatten()
    }

    pub fn from_pak_path<P: AsRef<Path>>(pak_path: P) -> Result<Self> {
        let pak = pak_path.as_ref();
        let name = pak.file_name().and_then(|n| n.to_str()).context("Missing DRG pak name")?;
        let variant = if name.eq_ignore_ascii_case(STEAM_PAK) {
            DRGInstallationType::Steam
        } else if name.eq_ignore_ascii_case(WINGDK_PAK) {
            DRGInstallationType::Xbox
        } else {
            anyhow::bail!("Unknown DRG main pak: {name}");
        };
        let mut root = pak;
        for expected in ["Paks", "Content", "FSD"] {
            root = root.parent().context("Missing DRG pak parent directory")?;
            let component = root.file_name().and_then(|n| n.to_str());
            anyhow::ensure!(
                component.is_some_and(|n| n.eq_ignore_ascii_case(expected)),
                "Expected DRG main pak in FSD/Content/Paks: {pak:?}"
            );
        }
        Ok(Self {
            pak_path: pak.to_path_buf(),
            root: root.to_path_buf(),
            variant,
        })
    }

    pub fn install_type(&self) -> DRGInstallationType {
        self.variant
    }

    pub fn main_pak_name(&self) -> &'static str {
        match self.variant {
            DRGInstallationType::Steam => STEAM_PAK,
            DRGInstallationType::Xbox => WINGDK_PAK,
        }
    }

    pub fn mod_pak_name(&self) -> &'static str {
        match self.variant {
            DRGInstallationType::Steam => "FSD-WindowsNoEditor_Mods.pak",
            DRGInstallationType::Xbox => "FSD-WinGDK_Mods.pak",
        }
    }

    pub fn mod_pak_path(&self) -> PathBuf {
        self.paks_path().join(self.mod_pak_name())
    }

    pub fn hook_name(&self) -> &'static str {
        match self.variant {
            DRGInstallationType::Steam => "x3daudio1_7.dll",
            DRGInstallationType::Xbox => "d3d9.dll",
        }
    }

    pub fn hook_path(&self) -> PathBuf {
        self.binaries_directory().join(self.hook_name())
    }

    /// Pak 内 AssetRegistry 路径（仅 FSD）
    pub fn asset_registry_pak_path(&self) -> &'static str {
        "FSD/AssetRegistry.bin"
    }

    /// Content 前缀，用于 unpacked mod 路径：FSD/Content/...
    pub fn content_prefix(&self) -> &'static str {
        "FSD"
    }

    /// 用于 strip_prefix 的 content 路径
    pub fn content_prefix_for_path(&self) -> &'static str {
        "FSD/Content"
    }

    pub fn binaries_directory(&self) -> PathBuf {
        self.root.join("Binaries").join(match self.variant {
            DRGInstallationType::Steam => "Win64",
            DRGInstallationType::Xbox => "WinGDK",
        })
    }

    pub fn paks_path(&self) -> PathBuf {
        self.pak_path.parent().unwrap().to_owned()
    }

    #[allow(dead_code)]
    pub fn modio_directory(&self) -> Option<PathBuf> {
        #[cfg(target_os = "windows")]
        {
            Some(PathBuf::from("C:\\Users\\Public\\mod.io\\2475"))
        }
        #[cfg(target_os = "linux")]
        {
            steamlocate::SteamDir::locate()
                .map(|s| {
                    s.path()
                        .join("steamapps/compatdata/548430/pfx/drive_c/users/Public/mod.io/2475")
                })
                .ok()
        }
        #[cfg(not(any(target_os = "windows", target_os = "linux")))]
        {
            None // TODO
        }
    }
}
