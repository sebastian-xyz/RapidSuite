use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::config::{save_config, Config, Settings, SettingsResponse};
use crate::detect::{detect_all_apps, detect_single_app, AppStatus};
use crate::error::AppError;
use crate::launch::launch_app_target;
use crate::process_watch::ProcessWatcher;
use crate::registry::AppId;
use crate::validate::{
    path_to_store, validate_app_path as validate_path_sync, PathValidation, PathValidationError,
};

/// Shared application state managed by Tauri.
pub struct AppState {
    pub config_dir: PathBuf,
    pub config: Arc<Mutex<Config>>,
    pub config_corrupted: AtomicBool,
    pub watcher: ProcessWatcher,
}

impl AppState {
    /// Creates a new state container from the loaded configuration and process watcher.
    pub fn new(
        config_dir: PathBuf,
        config: Arc<Mutex<Config>>,
        config_corrupted: bool,
        watcher: ProcessWatcher,
    ) -> Self {
        Self {
            config_dir,
            config,
            config_corrupted: AtomicBool::new(config_corrupted),
            watcher,
        }
    }
}

/// Detects all five workflow apps in parallel on blocking worker threads.
#[tauri::command]
pub async fn detect_apps(state: State<'_, AppState>) -> Result<Vec<AppStatus>, AppError> {
    let config_snapshot = {
        let config = state.config.lock().map_err(|_| AppError::StatePoisoned)?;
        config.clone()
    };

    let statuses = tauri::async_runtime::spawn_blocking(move || detect_all_apps(&config_snapshot))
        .await
        .map_err(|_| AppError::StatePoisoned)?;

    Ok(state.watcher.sync_targets(statuses))
}

/// Validates a user-selected path or Flatpak ID without saving it to `config.json`.
#[tauri::command]
pub async fn validate_app_path(id: AppId, path: String) -> Result<PathValidation, AppError> {
    let app = id.definition();
    tauri::async_runtime::spawn_blocking(move || validate_path_sync(app, &path))
        .await
        .map_err(|_| AppError::StatePoisoned)
}

/// Validates and persists a manual executable path (or Flatpak ID) in `config.json`.
#[tauri::command]
pub async fn set_app_path(
    state: State<'_, AppState>,
    id: AppId,
    path: String,
) -> Result<AppStatus, AppError> {
    let app = id.definition();
    let raw_for_validation = path.clone();
    let validation =
        tauri::async_runtime::spawn_blocking(move || validate_path_sync(app, &raw_for_validation))
            .await
            .map_err(|_| AppError::StatePoisoned)?;

    let Some(stored_path) = path_to_store(&path, &validation) else {
        return Err(AppError::InvalidPath(
            validation.error.unwrap_or(PathValidationError::NotFound),
        ));
    };

    {
        let mut config = state.config.lock().map_err(|_| AppError::StatePoisoned)?;
        let mut next_config = config.clone();
        next_config.set_custom_path(id.as_str(), stored_path.clone());
        save_config(&state.config_dir, &next_config)?;
        *config = next_config;
    }

    let status =
        tauri::async_runtime::spawn_blocking(move || detect_single_app(app, Some(&stored_path)))
            .await
            .map_err(|_| AppError::StatePoisoned)?;

    Ok(state.watcher.update_target(status))
}

/// Clears a saved manual path override for an app and re-runs auto-detection.
#[tauri::command]
pub async fn clear_app_path(state: State<'_, AppState>, id: AppId) -> Result<AppStatus, AppError> {
    let app = id.definition();
    {
        let mut config = state.config.lock().map_err(|_| AppError::StatePoisoned)?;
        let mut next_config = config.clone();
        next_config.clear_custom_path(id.as_str());
        save_config(&state.config_dir, &next_config)?;
        *config = next_config;
    }

    let status = tauri::async_runtime::spawn_blocking(move || detect_single_app(app, None))
        .await
        .map_err(|_| AppError::StatePoisoned)?;

    Ok(state.watcher.update_target(status))
}

/// Launches (or brings to front) an ecosystem app by its registry ID.
#[tauri::command]
pub async fn launch_app(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    id: AppId,
) -> Result<(), AppError> {
    let app_def = id.definition();
    let custom_path = {
        let config = state.config.lock().map_err(|_| AppError::StatePoisoned)?;
        config
            .apps
            .get(id.as_str())
            .and_then(|entry| entry.custom_path.clone())
    };

    let target_path = tauri::async_runtime::spawn_blocking(move || {
        let status = detect_single_app(app_def, custom_path.as_deref());
        let Some(path) = status.path else {
            return Err(AppError::InvalidPath(PathValidationError::NotFound));
        };
        launch_app_target(app_def, &path)?;
        Ok(path)
    })
    .await
    .map_err(|_| AppError::StatePoisoned)??;

    state.watcher.mark_launching(&app_handle, id, target_path);
    Ok(())
}

/// Opens the static download URL from `registry.rs` in the system's default browser.
#[tauri::command]
pub fn open_get_url(app_handle: AppHandle, id: AppId) -> Result<(), AppError> {
    let Some(url) = id.definition().get_url else {
        return Err(AppError::NoReleaseUrl);
    };
    app_handle
        .opener()
        .open_url(url, None::<&str>)
        .map_err(|err| AppError::OpenUrlFailed(err.to_string()))
}

/// Returns the current launcher settings and whether a corrupted config file had to be backed up.
#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Result<SettingsResponse, AppError> {
    let config = state.config.lock().map_err(|_| AppError::StatePoisoned)?;
    let config_corrupted = state.config_corrupted.swap(false, Ordering::SeqCst);
    Ok(SettingsResponse {
        settings: Settings::from(&*config),
        config_corrupted,
    })
}

/// Updates launcher settings and persists them atomically to `config.json`.
#[tauri::command]
pub fn set_settings(state: State<'_, AppState>, settings: Settings) -> Result<Settings, AppError> {
    let mut config = state.config.lock().map_err(|_| AppError::StatePoisoned)?;
    let mut next_config = config.clone();
    next_config.apply_settings(settings.clone());

    save_config(&state.config_dir, &next_config)?;
    *config = next_config;
    Ok(settings)
}
