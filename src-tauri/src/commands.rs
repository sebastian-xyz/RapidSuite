use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::config::{load_config, save_config, Config, Settings, SettingsResponse};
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
    pub config_read_error: AtomicBool,
    pub config_backup_failed: AtomicBool,
    pub watcher: ProcessWatcher,
}

impl AppState {
    /// Creates a new state container from the loaded configuration and process watcher.
    pub fn new(
        config_dir: PathBuf,
        config: Arc<Mutex<Config>>,
        config_corrupted: bool,
        config_read_error: bool,
        config_backup_failed: bool,
        watcher: ProcessWatcher,
    ) -> Self {
        Self {
            config_dir,
            config,
            config_corrupted: AtomicBool::new(config_corrupted),
            config_read_error: AtomicBool::new(config_read_error),
            config_backup_failed: AtomicBool::new(config_backup_failed),
            watcher,
        }
    }
}

/// Persists a mutation to `config.json` without ever silently overwriting an unreadable file,
/// running `after_commit` while still holding the config mutex so watcher generations stay atomic.
fn mutate_and_save_config<T>(
    config_dir: &std::path::Path,
    config_mutex: &Mutex<Config>,
    config_read_error: &AtomicBool,
    config_corrupted: &AtomicBool,
    config_backup_failed: &AtomicBool,
    mutate: impl FnOnce(&mut Config),
    after_commit: impl FnOnce() -> T,
) -> Result<T, AppError> {
    let mut config = config_mutex.lock().map_err(|_| AppError::StatePoisoned)?;

    if config_read_error.load(Ordering::SeqCst) {
        let reloaded = load_config(config_dir);
        if reloaded.read_error {
            return Err(AppError::ConfigWrite(std::io::Error::other(
                "refusing to overwrite unreadable config.json",
            )));
        }
        *config = reloaded.config;
        config_read_error.store(false, Ordering::SeqCst);
        if reloaded.corrupted {
            config_corrupted.store(true, Ordering::SeqCst);
        }
        if reloaded.backup_failed {
            config_backup_failed.store(true, Ordering::SeqCst);
        }
    }

    let mut next_config = config.clone();
    mutate(&mut next_config);
    save_config(config_dir, &next_config)?;
    *config = next_config;
    Ok(after_commit())
}

fn map_task_error(operation: &str, err: impl std::fmt::Display) -> AppError {
    let message = err.to_string();
    log::error!("Blocking task '{operation}' failed: {message}");
    AppError::TaskFailed(message)
}

/// Detects all five workflow apps in parallel on blocking worker threads.
#[tauri::command]
pub async fn detect_apps(state: State<'_, AppState>) -> Result<Vec<AppStatus>, AppError> {
    let (config_snapshot, snapshot_gens) = {
        let config = state.config.lock().map_err(|_| AppError::StatePoisoned)?;
        let gens = state.watcher.snapshot_generations();
        (config.clone(), gens)
    };

    let statuses = tauri::async_runtime::spawn_blocking(move || detect_all_apps(&config_snapshot))
        .await
        .map_err(|err| map_task_error("detect_apps", err))?;

    Ok(state
        .watcher
        .sync_targets_if_current(statuses, &snapshot_gens))
}

/// Validates a user-selected path or Flatpak ID without saving it to `config.json`.
#[tauri::command]
pub async fn validate_app_path(id: AppId, path: String) -> Result<PathValidation, AppError> {
    let app = id.definition();
    tauri::async_runtime::spawn_blocking(move || validate_path_sync(app, &path))
        .await
        .map_err(|err| map_task_error("validate_app_path", err))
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
            .map_err(|err| map_task_error("validate_app_path", err))?;

    let Some(stored_path) = path_to_store(&path, &validation) else {
        return Err(AppError::InvalidPath(
            validation.error.unwrap_or(PathValidationError::NotFound),
        ));
    };

    let stored_for_config = stored_path.clone();
    let generation = mutate_and_save_config(
        &state.config_dir,
        &state.config,
        &state.config_read_error,
        &state.config_corrupted,
        &state.config_backup_failed,
        |next_config| next_config.set_custom_path(id.as_str(), stored_for_config),
        || state.watcher.advance_generation(id),
    )?;

    let status =
        tauri::async_runtime::spawn_blocking(move || detect_single_app(app, Some(&stored_path)))
            .await
            .map_err(|err| map_task_error("set_app_path", err))?;

    Ok(state.watcher.update_target_if_current(status, generation))
}

/// Clears a saved manual path override for an app and re-runs auto-detection.
#[tauri::command]
pub async fn clear_app_path(state: State<'_, AppState>, id: AppId) -> Result<AppStatus, AppError> {
    let app = id.definition();
    let generation = mutate_and_save_config(
        &state.config_dir,
        &state.config,
        &state.config_read_error,
        &state.config_corrupted,
        &state.config_backup_failed,
        |next_config| next_config.clear_custom_path(id.as_str()),
        || state.watcher.advance_generation(id),
    )?;

    let status = tauri::async_runtime::spawn_blocking(move || detect_single_app(app, None))
        .await
        .map_err(|err| map_task_error("clear_app_path", err))?;

    Ok(state.watcher.update_target_if_current(status, generation))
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
        status
            .path
            .ok_or(AppError::InvalidPath(PathValidationError::NotFound))
    })
    .await
    .map_err(|err| map_task_error("launch_app_detect", err))??;

    let marked_launching = state
        .watcher
        .mark_launching(&app_handle, id, target_path.clone());

    let path_for_spawn = target_path.clone();
    let spawn_result =
        tauri::async_runtime::spawn_blocking(move || launch_app_target(app_def, &path_for_spawn))
            .await
            .map_err(|err| map_task_error("launch_app_spawn", err));

    match spawn_result {
        Ok(Ok(spawned_pid)) => {
            state
                .watcher
                .record_spawned_pid(id, &target_path, spawned_pid);
            Ok(())
        }
        Ok(Err(err)) => {
            if marked_launching {
                state
                    .watcher
                    .cancel_launching(&app_handle, id, &target_path);
            }
            Err(err)
        }
        Err(err) => {
            if marked_launching {
                state
                    .watcher
                    .cancel_launching(&app_handle, id, &target_path);
            }
            Err(err)
        }
    }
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

/// Returns the current launcher settings and any config load/backup notices.
#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Result<SettingsResponse, AppError> {
    let config = state.config.lock().map_err(|_| AppError::StatePoisoned)?;
    let config_corrupted = state.config_corrupted.swap(false, Ordering::SeqCst);
    let config_read_error = state.config_read_error.load(Ordering::SeqCst);
    let config_backup_failed = state.config_backup_failed.swap(false, Ordering::SeqCst);
    Ok(SettingsResponse {
        settings: Settings::from(&*config),
        config_corrupted,
        config_read_error,
        config_backup_failed,
    })
}

/// Updates launcher settings and persists them atomically to `config.json`.
#[tauri::command]
pub fn set_settings(state: State<'_, AppState>, settings: Settings) -> Result<Settings, AppError> {
    let next = settings.clone();
    mutate_and_save_config(
        &state.config_dir,
        &state.config,
        &state.config_read_error,
        &state.config_corrupted,
        &state.config_backup_failed,
        |next_config| next_config.apply_settings(next),
        || (),
    )?;
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;
    use crate::config::{Language, CONFIG_FILE_NAME};

    #[test]
    fn maps_blocking_task_error_to_task_failed_variant() {
        let err = map_task_error("detect_apps", "worker panicked");
        assert_eq!(err.code(), "taskFailed");
        assert!(err.to_string().contains("worker panicked"));
    }

    #[test]
    fn refuses_to_overwrite_unreadable_config_and_recovers_when_readable_again() {
        let dir = tempdir().unwrap();
        let cfg_path = dir.path().join(CONFIG_FILE_NAME);
        // Simulate an unreadable config path by placing a directory there.
        std::fs::create_dir_all(&cfg_path).unwrap();

        let loaded = load_config(dir.path());
        assert!(loaded.read_error);
        assert!(!loaded.corrupted);

        let config_mutex = Mutex::new(loaded.config);
        let read_err = AtomicBool::new(loaded.read_error);
        let corrupted = AtomicBool::new(loaded.corrupted);
        let backup_failed = AtomicBool::new(loaded.backup_failed);

        let err = mutate_and_save_config(
            dir.path(),
            &config_mutex,
            &read_err,
            &corrupted,
            &backup_failed,
            |cfg| cfg.language = Some(Language::De),
            || (),
        )
        .unwrap_err();
        assert_eq!(err.code(), "configWrite");
        assert!(cfg_path.is_dir());
        assert!(read_err.load(Ordering::SeqCst));

        // Now restore a valid readable config with an existing custom app path and retry.
        std::fs::remove_dir(&cfg_path).unwrap();
        let mut original = Config::default();
        original.set_custom_path("raw", "/opt/RapidRAW".to_owned());
        save_config(dir.path(), &original).unwrap();

        mutate_and_save_config(
            dir.path(),
            &config_mutex,
            &read_err,
            &corrupted,
            &backup_failed,
            |cfg| cfg.language = Some(Language::De),
            || (),
        )
        .unwrap();

        assert!(!read_err.load(Ordering::SeqCst));
        let reloaded = load_config(dir.path());
        assert!(!reloaded.read_error);
        assert_eq!(reloaded.config.language, Some(Language::De));
        assert_eq!(
            reloaded
                .config
                .apps
                .get("raw")
                .and_then(|a| a.custom_path.as_deref()),
            Some("/opt/RapidRAW")
        );
    }
}
