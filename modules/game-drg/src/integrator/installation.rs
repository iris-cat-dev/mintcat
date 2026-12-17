use crate::{descriptor::PAKS_PATH, validate_main_pak_path, DrgVariant};
use anyhow::Result;
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub struct DRGInstallation {
    pub pak_path: PathBuf,
    root: PathBuf,
    pub variant: DrgVariant,
}

impl DRGInstallation {
    pub fn from_pak_path<P: AsRef<Path>>(pak_path: P) -> Result<Self> {
        let pak = pak_path.as_ref();
        let (root, variant) = validate_main_pak_path(pak)?;
        Ok(Self {
            pak_path: pak.to_path_buf(),
            root,
            variant,
        })
    }

    pub fn mod_pak_path(&self) -> PathBuf {
        self.root.join(self.variant.mod_pak())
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
        self.root.join(self.variant.binaries_path())
    }

    pub fn paks_path(&self) -> PathBuf {
        self.root.join(PAKS_PATH)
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
