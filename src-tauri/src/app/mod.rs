pub mod devtools;
mod library;

use crate::{download, frontend, integrator, network, nexus_download, steam};
use tauri::{ipc::Invoke, Emitter, Manager, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_sentry::{minidump, sentry};

// Only the two application webviews may invoke native commands, never an external download window.
fn local_commands(handler: impl Fn(Invoke) -> bool) -> impl Fn(Invoke) -> bool {
    move |invoke| {
        matches!(invoke.message.webview_ref().label(), "main" | "add-mod-dialog") && handler(invoke)
    }
}

pub fn run() {
    let client = sentry::init((
        None::<&str>,
        sentry::ClientOptions {
            release: sentry::release_name!(),
            auto_session_tracking: true,
            ..Default::default()
        },
    ));

    // Caution! Everything before here runs in both app and crash reporter processes.
    #[cfg(not(target_os = "ios"))]
    let _guard = minidump::init(&client);
    // Everything after here runs in only the app process.

    tauri::Builder::default()
        .register_uri_scheme_protocol("mintcathot", |context, request| {
            frontend::handle_protocol(context.app_handle(), request)
        })
        .register_uri_scheme_protocol("mintcat-hot", |context, request| {
            frontend::handle_protocol(context.app_handle(), request)
        })
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // 当第二个实例尝试启动时，聚焦到已有窗口
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }

            // The single-instance plugin has no deep-link feature enabled. Forward
            // once, only to the main UI; protocol URLs can contain credentials.
            for arg in args {
                if tauri::Url::parse(&arg)
                    .is_ok_and(|url| matches!(url.scheme(), "mintcat" | "nxm"))
                {
                    let _ = app.emit_to("main", "single-instance-deep-link", &arg);
                }
            }
        }))
        .setup(|app| {
            if let Err(error) = frontend::rollback_unconfirmed_pending(app.handle()) {
                log::warn!("[FrontendUpdate] rollback check failed: {}", error);
            }

            app.manage(network::NetworkService::default());
            app.manage(download::init_download_manager());
            app.manage(nexus_download::NexusDownloads::default());

            let mut main_window_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .cloned()
                .ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::NotFound, "main window config missing")
                })?;
            main_window_config.url = frontend::startup_webview_url(app.handle());
            WebviewWindowBuilder::from_config(app.handle(), &main_window_config)?.build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    // 主窗口关闭时一并退出，不让添加 Mod 等子窗口单独常驻。
                    api.prevent_close();
                    window.app_handle().exit(0);
                }
            }
        })
        //.plugin(tauri_plugin_sentry::init(&client))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Webview),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("mintcat".to_string()),
                    }),
                ])
                .max_file_size(50_000_000 /* 50MB */)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepAll)
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .build(),
        )
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_task_queue::init().build())
        //         .plugin(tauri_plugin_mcp::init_with_config(
        //             tauri_plugin_mcp::PluginConfig::new("MintCat".parse().unwrap())
        //                 .start_socket_server(true)
        //                 .tcp("127.0.0.1".parse().unwrap(), 9999),
        //         ))
        .invoke_handler(local_commands(tauri::generate_handler![
            crate::library_db::prepare_library,
            library::append_profile_mod,
            library::move_profile_node,
            library::move_profile_mods,
            library::sort_profile_tree,
            library::delete_profile_group,
            library::copy_profile,
            library::commit_mod_download,
            library::clean_cache,
            crate::cache_cleanup::migrate_mod_cache,
            library::import_library,
            integrator::commands::integrator_capabilities,
            integrator::commands::install_mods,
            integrator::commands::room_sync_resource,
            integrator::commands::uninstall_mods,
            integrator::commands::check_installed,
            integrator::commands::find_game_pak,
            integrator::commands::check_foreign_paks_in_paks_dir,
            integrator::commands::is_valid_unpacked_mod,
            integrator::commands::install_manifest_stats,
            integrator::commands::check_mod_conflicts,
            integrator::commands::validate_zip_file,
            steam::launch_steam_game,
            crate::store_game::launch_drg_microsoft_store,
            steam::check_steam_game,
            download::download_file,
            download::cancel_download,
            nexus_download::request_nexus_download,
            nexus_download::accept_nexus_callback,
            network::set_network_proxy,
            network::set_network_route,
            network::updater_options,
            network::request::network_request,
            network::fetch_update_manifest,
            crate::cloud_backup::export_cloud_snapshot,
            crate::cloud_backup::fetch_signed_cloud_snapshot,
            crate::cloud_backup::stage_cloud_snapshot,
            crate::cloud_backup::save_cloud_snapshot,
            frontend::update::install_frontend_update_from_manifest,
            frontend::update::activate_frontend_update,
            frontend::update::get_frontend_entry_path,
            frontend::update::mark_frontend_update_ok,
            frontend::update::rollback_frontend_update,
            frontend::update::get_frontend_update_status,
            devtools::open_devtools
        ]))
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
