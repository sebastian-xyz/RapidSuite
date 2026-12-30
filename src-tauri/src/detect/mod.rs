//! Application discovery across Windows, macOS, and Linux.
//!
//! Generalizes the platform detection approach originally used for RapidRAW in
//! RapidReady (MIT license, <https://github.com/on370/rapidready>).

pub mod linux;
pub mod macos;
pub mod windows;

use serde::{Deserialize, Serialize};

use crate::config::Config;
use crate::registry::{AppDef, AppId, APPS};
use crate::validate::{validate_app_path, PathValidation};

/// Structured search location displayed in the path dialog via frontend i18n.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SearchedLocation {
    Path { value: String },
    EnvPath,
    WindowsRegistry,
    Spotlight,
    Flatpak,
    DesktopFiles,
}

/// Indicates whether a detected executable path came from manual config or auto-detection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PathSource {
    Manual,
    Auto,
}

/// Live execution state of an ecosystem application.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunState {
    #[default]
    Idle,
    Launching,
    Running,
}

/// Full detection and runtime status of a single workflow app returned to the frontend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStatus {
    pub id: AppId,
    pub name: String,
    pub optional: bool,
    pub get_url: Option<String>,
    pub installed: bool,
    pub path: Option<String>,
    pub custom_path: Option<String>,
    pub source: Option<PathSource>,
    pub searched: Vec<SearchedLocation>,
    pub run_state: RunState,
}

/// Output of an OS-specific auto-detection pass for one app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoDetectResult {
    pub path: Option<String>,
    pub searched: Vec<SearchedLocation>,
}

/// Detects all registered apps in parallel while preserving workflow order.
pub fn detect_all_apps(config: &Config) -> Vec<AppStatus> {
    std::thread::scope(|scope| {
        let handles: Vec<_> = APPS
            .iter()
            .map(|app| {
                let custom = config
                    .apps
                    .get(app.id.as_str())
                    .and_then(|entry| entry.custom_path.as_deref());
                scope.spawn(move || detect_single_app(app, custom))
            })
            .collect();

        handles
            .into_iter()
            .enumerate()
            .map(|(idx, handle)| match handle.join() {
                Ok(status) => status,
                Err(_) => {
                    let app = &APPS[idx];
                    log::error!("Detection thread panicked for {}", app.name);
                    empty_status(app, None, Vec::new())
                }
            })
            .collect()
    })
}

/// Detects one app on the current OS, giving valid manual overrides precedence.
pub fn detect_single_app(app: &AppDef, custom_path: Option<&str>) -> AppStatus {
    detect_single_app_with(app, custom_path, validate_app_path, detect_for_current_os)
}

/// Testable detection core allowing custom validation and OS auto-detection closures.
pub fn detect_single_app_with<V, D>(
    app: &AppDef,
    custom_path: Option<&str>,
    validate_fn: V,
    auto_detect_fn: D,
) -> AppStatus
where
    V: Fn(&AppDef, &str) -> PathValidation,
    D: Fn(&AppDef) -> AutoDetectResult,
{
    let cleaned_custom = custom_path
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);

    if let Some(ref manual) = cleaned_custom {
        let validation = validate_fn(app, manual);
        if validation.ok {
            return AppStatus {
                id: app.id,
                name: app.name.to_owned(),
                optional: app.optional,
                get_url: app.get_url.map(str::to_owned),
                installed: true,
                path: Some(manual.clone()),
                custom_path: Some(manual.clone()),
                source: Some(PathSource::Manual),
                searched: default_searched_locations(app),
                run_state: RunState::Idle,
            };
        }
    }

    let auto = auto_detect_fn(app);
    match auto.path {
        Some(found_path) => AppStatus {
            id: app.id,
            name: app.name.to_owned(),
            optional: app.optional,
            get_url: app.get_url.map(str::to_owned),
            installed: true,
            path: Some(found_path),
            custom_path: cleaned_custom,
            source: Some(PathSource::Auto),
            searched: auto.searched,
            run_state: RunState::Idle,
        },
        None => empty_status(app, cleaned_custom, auto.searched),
    }
}

fn empty_status(
    app: &AppDef,
    custom_path: Option<String>,
    searched: Vec<SearchedLocation>,
) -> AppStatus {
    AppStatus {
        id: app.id,
        name: app.name.to_owned(),
        optional: app.optional,
        get_url: app.get_url.map(str::to_owned),
        installed: false,
        path: None,
        custom_path,
        source: None,
        searched,
        run_state: RunState::Idle,
    }
}

fn detect_for_current_os(app: &AppDef) -> AutoDetectResult {
    #[cfg(target_os = "windows")]
    {
        let env = windows::WindowsEnv::from_system();
        windows::detect_app(app, &env)
    }

    #[cfg(target_os = "macos")]
    {
        let env = macos::MacosEnv::from_system();
        macos::detect_app(app, &env)
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let env = linux::LinuxEnv::from_system();
        linux::detect_app(app, &env)
    }
}

fn default_searched_locations(app: &AppDef) -> Vec<SearchedLocation> {
    #[cfg(target_os = "windows")]
    {
        let env = windows::WindowsEnv::from_system();
        windows::searched_locations(app, &env)
    }

    #[cfg(target_os = "macos")]
    {
        let env = macos::MacosEnv::from_system();
        macos::searched_locations(app, &env)
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let env = linux::LinuxEnv::from_system();
        linux::searched_locations(app, &env)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::find_app;
    use crate::validate::PathValidationError;

    #[test]
    fn prefers_valid_manual_path_over_auto_detection() {
        let raw = find_app(AppId::Raw);
        let status = detect_single_app_with(
            raw,
            Some("/custom/RapidRAW"),
            |_, path| PathValidation {
                ok: true,
                resolved_path: Some(path.to_owned()),
                error: None,
                warning: None,
            },
            |_| AutoDetectResult {
                path: Some("/usr/bin/RapidRAW".to_owned()),
                searched: vec![SearchedLocation::EnvPath],
            },
        );

        assert!(status.installed);
        assert_eq!(status.source, Some(PathSource::Manual));
        assert_eq!(status.path.as_deref(), Some("/custom/RapidRAW"));
        assert_eq!(status.custom_path.as_deref(), Some("/custom/RapidRAW"));
        assert_eq!(status.name, "RapidRAW");
        assert!(!status.optional);
        assert_eq!(
            status.get_url.as_deref(),
            Some("https://www.getrapidraw.com")
        );
    }

    #[test]
    fn preserves_broken_manual_path_when_not_found_anywhere() {
        let timelapse = find_app(AppId::Timelapse);
        let status = detect_single_app_with(
            timelapse,
            Some("/missing/RapidTimelapse"),
            |_, _| PathValidation {
                ok: false,
                resolved_path: None,
                error: Some(PathValidationError::NotFound),
                warning: None,
            },
            |_| AutoDetectResult {
                path: None,
                searched: vec![SearchedLocation::EnvPath],
            },
        );

        assert!(!status.installed);
        assert_eq!(status.source, None);
        assert_eq!(status.path, None);
        assert_eq!(
            status.custom_path.as_deref(),
            Some("/missing/RapidTimelapse")
        );
        assert_eq!(status.searched, vec![SearchedLocation::EnvPath]);
        assert!(status.optional);
    }

    #[test]
    fn falls_back_to_auto_detection_when_manual_path_disappears() {
        let ready = find_app(AppId::Ready);
        let status = detect_single_app_with(
            ready,
            Some("/old/rapid-ready"),
            |_, _| PathValidation {
                ok: false,
                resolved_path: None,
                error: Some(PathValidationError::NotFound),
                warning: None,
            },
            |_| AutoDetectResult {
                path: Some("/usr/local/bin/rapid-ready".to_owned()),
                searched: vec![SearchedLocation::EnvPath],
            },
        );

        assert!(status.installed);
        assert_eq!(status.source, Some(PathSource::Auto));
        assert_eq!(status.path.as_deref(), Some("/usr/local/bin/rapid-ready"));
        assert_eq!(status.custom_path.as_deref(), Some("/old/rapid-ready"));
    }

    #[test]
    fn detect_all_apps_returns_all_five_in_workflow_order() {
        let statuses = detect_all_apps(&Config::default());
        let ids: Vec<AppId> = statuses.iter().map(|s| s.id).collect();
        assert_eq!(
            ids,
            vec![
                AppId::Ready,
                AppId::Select,
                AppId::Locate,
                AppId::Raw,
                AppId::Timelapse,
            ]
        );
    }

    #[test]
    fn detect_single_app_uses_valid_manual_executable_on_host_os() {
        let dir = tempfile::tempdir().unwrap();
        let bin_name = if cfg!(target_os = "windows") {
            "RapidRAW.exe"
        } else {
            "RapidRAW"
        };
        let bin = dir.path().join(bin_name);
        std::fs::write(&bin, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let status = detect_single_app(find_app(AppId::Raw), Some(bin.to_str().unwrap()));
        assert!(status.installed);
        assert_eq!(status.source, Some(PathSource::Manual));
        assert!(!status.searched.is_empty());
    }
}
