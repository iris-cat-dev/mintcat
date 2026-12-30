mod game_pak_patch;
mod installation;
mod pak_integrator;
mod raw_asset;
mod room_sync;

use std::path::PathBuf;

use anyhow::{Context, Result};
use mintcat_game_core::{foreign_paks, GameIntegrator, InstallProgress, InstallRequest};

use installation::{DRGInstallation, DRGInstallationType};
use pak_integrator::PakIntegrator;
pub use room_sync::resource_id as room_sync_resource;

const CONTENT_PREFIX: &str = "FSD";

pub struct Drg;

impl GameIntegrator for Drg {
    fn install(&self, request: &InstallRequest, progress: &dyn InstallProgress) -> Result<u64> {
        let room_sync = room_sync::prepare(request)?;
        if let Some(sync) = room_sync.as_ref() {
            // Stage and inspect every selected PAK before replacing the previous installation.
            if self.check_installed(&request.game_path, 0)? != "no_installed" {
                self.uninstall(&request.game_path, true)?;
            }
            if request.mods.is_empty() {
                return sync.install_receiver_only(progress, request.ue4ss_zip_path.as_deref());
            }
        }
        if request.game_zip_path.is_none()
            && DRGInstallation::from_pak_path(&request.game_path)?.install_type()
                == DRGInstallationType::Xbox
        {
            anyhow::bail!("DRG.zip is required for a WinGDK installation");
        }
        let integrator = PakIntegrator::new(&request.game_path, request.compress_mod_pak)
            .context("Failed to initialize integrator")?;
        integrator.install(request, progress, room_sync)
    }

    fn uninstall(&self, game_path: &str, is_delete_ue4ss: bool) -> Result<()> {
        PakIntegrator::uninstall(game_path, is_delete_ue4ss)
    }

    fn check_installed(&self, game_path: &str, install_time: u64) -> Result<String> {
        PakIntegrator::check_installed(game_path, install_time)
    }

    fn find_game_pak(&self) -> Option<PathBuf> {
        DRGInstallation::find().map(|installation| installation.pak_path)
    }

    fn foreign_paks(&self, game_path: &str) -> Result<Vec<String>> {
        let installation = DRGInstallation::from_pak_path(game_path)?;
        foreign_paks(
            installation.paks_path(),
            [installation.main_pak_name(), installation.mod_pak_name()],
        )
    }

    fn content_prefix(&self) -> &'static str {
        CONTENT_PREFIX
    }
}
