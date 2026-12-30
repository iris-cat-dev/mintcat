use anyhow::Result;
use std::io::{Read, Seek};
use std::path::PathBuf;

pub mod common;
mod conflict;
mod types;
pub mod uasset_utils;
mod validation;

pub use conflict::check_mod_conflicts;
pub use types::{
    ConflictCheckModInfo, InstallEvent, InstallProgress, InstallRequest, ModConflict, ModInfo,
    ModInstallError,
};
pub use validation::{foreign_paks, is_valid_mod_directory};

pub trait GameIntegrator {
    /// Report progress while working; return the installed timestamp (Unix seconds) on success.
    fn install(&self, request: &InstallRequest, progress: &dyn InstallProgress) -> Result<u64>;
    fn uninstall(&self, game_path: &str, is_delete_ue4ss: bool) -> Result<()>;
    fn check_installed(&self, game_path: &str, install_time: u64) -> Result<String>;
    fn find_game_pak(&self) -> Option<PathBuf>;
    fn foreign_paks(&self, game_path: &str) -> Result<Vec<String>>;
    fn content_prefix(&self) -> &'static str;
}

pub trait ReadSeek: Read + Seek + Send {}

impl<T: Seek + Read + Send> ReadSeek for T {}
