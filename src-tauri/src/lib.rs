pub mod app;
mod cache_cleanup;
mod cloud_backup;
pub mod download;
mod download_receipt;
pub mod frontend;
pub mod integrator;
mod library_db;
mod library_import;
pub mod network;
mod nexus_download;
mod profile_tree;
pub mod steam;
mod store_game;

pub fn run() {
    app::run()
}
