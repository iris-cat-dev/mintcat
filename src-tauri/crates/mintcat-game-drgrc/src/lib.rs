mod installation;
mod pak_integrator;
mod ue4ss;

use anyhow::{Context, Result};
use installation::RcInstallation;
use mintcat_game_core::{foreign_paks, GameIntegrator, InstallProgress, InstallRequest};
use pak_integrator::RcPakIntegrator;
use std::path::PathBuf;

pub const MAIN_PAK: &str = "RogueCore-Windows.pak";
const MOD_PAK: &str = "RogueCore-Windows_Mods.pak";
const CONTENT_PREFIX: &str = "RogueCore";

pub struct RogueCore;

impl GameIntegrator for RogueCore {
    fn install(&self, request: &InstallRequest, progress: &dyn InstallProgress) -> Result<u64> {
        anyhow::ensure!(
            !request.mods.iter().any(|item| item.sync_to_room),
            "Room Pak Sync requires DRG Steam"
        );
        let integrator = RcPakIntegrator::new(&request.game_path, request.compress_mod_pak)
            .context("Failed to initialize RC integrator")?;
        integrator.install(request, progress)
    }

    fn uninstall(&self, game_path: &str, is_delete_ue4ss: bool) -> Result<()> {
        RcPakIntegrator::uninstall(game_path, is_delete_ue4ss)
    }

    fn check_installed(&self, game_path: &str, install_time: u64) -> Result<String> {
        RcPakIntegrator::check_installed(game_path, install_time)
    }

    fn find_game_pak(&self) -> Option<PathBuf> {
        RcInstallation::find_rc().map(|installation| installation.pak_path)
    }

    fn foreign_paks(&self, game_path: &str) -> Result<Vec<String>> {
        let dir = RcInstallation::from_pak_path(game_path)?.paks_path();
        foreign_paks(&dir, [MAIN_PAK, MOD_PAK])
    }

    fn content_prefix(&self) -> &'static str {
        CONTENT_PREFIX
    }
}
