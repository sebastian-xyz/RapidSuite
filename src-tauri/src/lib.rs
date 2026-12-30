#![forbid(unsafe_code)]
#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

pub mod commands;
pub mod config;
pub mod detect;
pub mod error;
pub mod launch;
pub mod process_watch;
pub mod registry;
pub mod validate;
pub mod window;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use log::LevelFilter;
use tauri::{Manager, WindowEvent};

use crate::commands::AppState;
use crate::config::load_config;
use crate::process_watch::ProcessWatcher;
use crate::window::fit_window_to_monitor;

const WINDOW_SHOW_FALLBACK_DELAY: Duration = Duration::from_millis(600);

/// Configures and launches the RapidSuite Tauri application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() -> Result<(), tauri::Error> {
    let log_level = if cfg!(debug_assertions) {
        LevelFilter::Debug
    } else {
        LevelFilter::Info
    };

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_log::Builder::new().level(log_level).build())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(main_window) = app.get_webview_window("main") {
                let _ = main_window.unminimize();
                let _ = main_window.show();
                let _ = main_window.set_focus();
                if let Some(state) = app.try_state::<AppState>() {
                    state.watcher.set_window_minimized(false);
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let loaded = load_config(&config_dir);
            let shared_config = Arc::new(Mutex::new(loaded.config));

            let config_for_watcher = Arc::clone(&shared_config);
            let watcher = ProcessWatcher::start(app.handle().clone(), move || {
                config_for_watcher
                    .lock()
                    .map(|cfg| cfg.minimize_after_launch)
                    .unwrap_or(false)
            });

            app.manage(AppState::new(
                config_dir,
                shared_config,
                loaded.corrupted,
                loaded.read_error,
                loaded.backup_failed,
                watcher,
            ));

            if let Some(main_window) = app.get_webview_window("main") {
                fit_window_to_monitor(&main_window);
                let fallback_window = main_window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(WINDOW_SHOW_FALLBACK_DELAY);
                    if matches!(fallback_window.is_visible(), Ok(false)) {
                        let _ = fallback_window.show();
                    }
                });
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if matches!(event, WindowEvent::Focused(_) | WindowEvent::Resized(_)) {
                if let Some(state) = window.try_state::<AppState>() {
                    let minimized = window.is_minimized().unwrap_or(false);
                    state.watcher.set_window_minimized(minimized);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::detect_apps,
            commands::validate_app_path,
            commands::set_app_path,
            commands::clear_app_path,
            commands::launch_app,
            commands::open_get_url,
            commands::get_settings,
            commands::set_settings,
        ]);

    if let Err(err) = builder.run(tauri::generate_context!()) {
        log::error!("Error while running RapidSuite: {err}");
        return Err(err);
    }

    Ok(())
}
