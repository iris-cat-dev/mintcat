use std::fs;

use anyhow::Context;

use crate::common::audio_pak::is_mintcat_audio_pak;
use crate::drg::installation::{DRGInstallation, DRGInstallationType};
use crate::drg::pak_integrator::PakIntegrator;
use crate::drgrc::installation::RcInstallation;
use crate::drgrc::pak_integrator::RcPakIntegrator;
use crate::progress::{text, InstallEvent, InstallProgress};
use crate::{GameKind, InstallRequest};

pub fn install_mods_with_progress(
    progress: &dyn InstallProgress,
    mut request: InstallRequest,
) -> anyhow::Result<()> {
    progress.emit(InstallEvent::StatusLog(text("backend.install.start")))?;
    progress.emit(InstallEvent::Percent(5.0))?;
    progress.emit(InstallEvent::StatusLog(text("backend.install.load_mods")))?;
    progress.emit(InstallEvent::Percent(10.0))?;

    match request.game_kind {
        GameKind::RogueCore => {
            anyhow::ensure!(
                !request.mods.iter().any(|item| item.sync_to_room),
                "Room Pak Sync requires DRG Steam"
            );
            let integrator = RcPakIntegrator::new(&request.game_path)
                .context("Failed to initialize RC integrator")?;
            integrator.install(
                progress,
                &mut request.mods,
                request.skip_ue4ss,
                request.ue4ss_zip_path.as_deref(),
                request.rc_zip_path.as_deref(),
            )?;
        }
        GameKind::Drg => {
            let room_sync = crate::room_sync::prepare(&request)?;
            if let Some(sync) = room_sync.as_ref() {
                // Stage and inspect every selected PAK before replacing the previous installation.
                if PakIntegrator::check_installed(request.game_path.clone(), 0)? != "no_installed" {
                    PakIntegrator::uninstall(request.game_path.clone(), true)?;
                }
                if request.mods.is_empty() {
                    return sync.install_receiver_only(progress, request.ue4ss_zip_path.as_deref());
                }
            }
            if request.drg_zip_path.is_none()
                && DRGInstallation::from_pak_path(&request.game_path)?.install_type() == DRGInstallationType::Xbox
            {
                anyhow::bail!("DRG.zip is required for a WinGDK installation");
            }
            let integrator = PakIntegrator::new(&request.game_path)
                .context("Failed to initialize integrator")?;
            integrator.install(
                progress,
                &mut request.mods,
                request.skip_ue4ss,
                request.ue4ss_zip_path.as_deref(),
                request.drg_zip_path.as_deref(),
                room_sync,
            )?;
        }
    }

    Ok(())
}

pub fn uninstall_mods_by_game_path(
    game_path: String,
    is_delete_ue4ss: bool,
) -> anyhow::Result<bool> {
    match GameKind::from_game_pak_path(&game_path) {
        GameKind::RogueCore => RcPakIntegrator::uninstall(game_path, is_delete_ue4ss).map(|_| true),
        GameKind::Drg => PakIntegrator::uninstall(game_path, is_delete_ue4ss).map(|_| true),
    }
}

pub fn check_installed_by_game_path(
    game_path: String,
    install_time: u64,
) -> anyhow::Result<String> {
    match GameKind::from_game_pak_path(&game_path) {
        GameKind::RogueCore => RcPakIntegrator::check_installed(game_path, install_time),
        GameKind::Drg => PakIntegrator::check_installed(game_path, install_time),
    }
}

pub fn find_game_pak_by_name(game_name: Option<&str>) -> String {
    let path = match game_name {
        Some("rc") => RcInstallation::find_rc().and_then(|i| i.pak_path.to_str().map(String::from)),
        _ => DRGInstallation::find().and_then(|i| i.pak_path.to_str().map(String::from)),
    };
    path.unwrap_or_default()
}

pub fn check_foreign_paks_by_game_path(game_path: &str) -> anyhow::Result<Vec<String>> {
    let (allowed, allowed_names) = match GameKind::from_game_pak_path(game_path) {
        GameKind::RogueCore => (
            RcInstallation::from_pak_path(game_path)?.paks_path(),
            ["RogueCore-Windows.pak", "RogueCore-Windows_Mods.pak"],
        ),
        GameKind::Drg => {
            let installation = DRGInstallation::from_pak_path(game_path)?;
            (
                installation.paks_path(),
                [installation.main_pak_name(), installation.mod_pak_name()],
            )
        }
    };

    let entries = fs::read_dir(&allowed)?;
    let mut foreign = Vec::new();
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if path.is_file() {
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("pak"))
                    && !allowed_names.iter().any(|allowed| name.eq_ignore_ascii_case(allowed))
                    && !is_mintcat_audio_pak(name)
                {
                    foreign.push(name.to_string());
                }
            }
        }
    }
    foreign.sort();
    Ok(foreign)
}
