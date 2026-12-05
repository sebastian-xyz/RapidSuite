use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// Current configuration schema version.
pub const CONFIG_VERSION: u32 = 1;
/// Primary configuration file name inside the app config directory.
pub const CONFIG_FILE_NAME: &str = "config.json";
/// Backup file name used when a corrupted or unknown config is replaced.
pub const BACKUP_FILE_NAME: &str = "config.json.bak";
/// Temporary file name used for atomic writes.
pub const TEMP_FILE_NAME: &str = "config.json.tmp";

#[cfg(unix)]
const CONFIG_FILE_MODE: u32 = 0o600;

/// Supported UI languages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    De,
    En,
}

/// Supported UI themes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Light,
    Dark,
}

/// Per-app persisted overrides stored inside `config.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub custom_path: Option<String>,
}

/// Full configuration structure stored in `config.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub version: u32,
    pub language: Option<Language>,
    pub theme: Option<Theme>,
    pub minimize_after_launch: bool,
    #[serde(default)]
    pub apps: BTreeMap<String, AppConfig>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: CONFIG_VERSION,
            language: None,
            theme: None,
            minimize_after_launch: true,
            apps: BTreeMap::new(),
        }
    }
}

/// Subset of configuration exposed to the frontend settings UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub language: Option<Language>,
    pub minimize_after_launch: bool,
    pub theme: Option<Theme>,
}

impl From<&Config> for Settings {
    fn from(config: &Config) -> Self {
        Self {
            language: config.language,
            minimize_after_launch: config.minimize_after_launch,
            theme: config.theme,
        }
    }
}

/// Payload returned by `get_settings` so the UI can warn if a corrupted config was backed up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsResponse {
    pub settings: Settings,
    pub config_corrupted: bool,
}

/// Result of loading `config.json` from disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadOutcome {
    pub config: Config,
    pub corrupted: bool,
}

impl Config {
    /// Applies updated frontend settings without discarding per-app path overrides.
    pub fn apply_settings(&mut self, settings: Settings) {
        self.language = settings.language;
        self.minimize_after_launch = settings.minimize_after_launch;
        self.theme = settings.theme;
    }

    /// Stores a manual executable path or Flatpak ID override for an app.
    pub fn set_custom_path(&mut self, app_id: &str, path: String) {
        self.apps.insert(
            app_id.to_owned(),
            AppConfig {
                custom_path: Some(path),
            },
        );
    }

    /// Removes any manual path override for an app so auto-detection takes over again.
    pub fn clear_custom_path(&mut self, app_id: &str) {
        self.apps.remove(app_id);
    }
}

/// Replaces the user's home directory prefix with `~` before writing a path to logs.
pub fn sanitize_path_for_log(path: &Path, home_dir: Option<&Path>) -> String {
    if let Some(home) = home_dir {
        if let Ok(stripped) = path.strip_prefix(home) {
            if stripped.as_os_str().is_empty() {
                return "~".to_owned();
            }
            return format!("~{}{}", std::path::MAIN_SEPARATOR, stripped.display());
        }
    }
    path.display().to_string()
}

/// Loads `config.json` from `config_dir`, backing up corrupted or incompatible files.
pub fn load_config(config_dir: &Path) -> LoadOutcome {
    let config_path = config_dir.join(CONFIG_FILE_NAME);
    if !config_path.exists() {
        return LoadOutcome {
            config: Config::default(),
            corrupted: false,
        };
    }

    let raw = match fs::read_to_string(&config_path) {
        Ok(content) => content,
        Err(err) => {
            log::warn!(
                "Failed to read {}: {err}",
                sanitize_path_for_log(&config_path, current_home_dir().as_deref())
            );
            backup_corrupted_config(config_dir, &config_path);
            return LoadOutcome {
                config: Config::default(),
                corrupted: true,
            };
        }
    };

    match serde_json::from_str::<Config>(&raw) {
        Ok(config) if config.version == CONFIG_VERSION => LoadOutcome {
            config,
            corrupted: false,
        },
        Ok(config) => {
            log::warn!(
                "Unsupported config version {} in {}; backing up and restoring defaults",
                config.version,
                sanitize_path_for_log(&config_path, current_home_dir().as_deref())
            );
            backup_corrupted_config(config_dir, &config_path);
            LoadOutcome {
                config: Config::default(),
                corrupted: true,
            }
        }
        Err(err) => {
            log::warn!(
                "Corrupted config in {}: {err}; backing up and restoring defaults",
                sanitize_path_for_log(&config_path, current_home_dir().as_deref())
            );
            backup_corrupted_config(config_dir, &config_path);
            LoadOutcome {
                config: Config::default(),
                corrupted: true,
            }
        }
    }
}

/// Atomically writes `config.json` inside `config_dir` with owner-only permissions on Unix.
pub fn save_config(config_dir: &Path, config: &Config) -> Result<(), AppError> {
    fs::create_dir_all(config_dir).map_err(AppError::ConfigWrite)?;

    let serialized = serde_json::to_string_pretty(config).map_err(AppError::ConfigSerialize)?;
    let temp_path = config_dir.join(TEMP_FILE_NAME);
    let target_path = config_dir.join(CONFIG_FILE_NAME);

    write_temp_file(&temp_path, &serialized)?;
    fs::rename(&temp_path, &target_path).map_err(AppError::ConfigWrite)?;
    Ok(())
}

fn write_temp_file(temp_path: &Path, contents: &str) -> Result<(), AppError> {
    let mut file = File::create(temp_path).map_err(AppError::ConfigWrite)?;
    apply_owner_only_permissions(&file)?;
    file.write_all(contents.as_bytes())
        .map_err(AppError::ConfigWrite)?;
    file.write_all(b"\n").map_err(AppError::ConfigWrite)?;
    file.sync_all().map_err(AppError::ConfigWrite)?;
    Ok(())
}

#[cfg(unix)]
fn apply_owner_only_permissions(file: &File) -> Result<(), AppError> {
    use std::os::unix::fs::PermissionsExt;

    let permissions = fs::Permissions::from_mode(CONFIG_FILE_MODE);
    file.set_permissions(permissions)
        .map_err(AppError::ConfigWrite)
}

#[cfg(not(unix))]
fn apply_owner_only_permissions(_file: &File) -> Result<(), AppError> {
    Ok(())
}

fn backup_corrupted_config(config_dir: &Path, config_path: &Path) {
    let backup_path = config_dir.join(BACKUP_FILE_NAME);
    if let Err(err) = fs::rename(config_path, &backup_path) {
        log::warn!(
            "Failed to back up corrupted config to {}: {err}",
            sanitize_path_for_log(&backup_path, current_home_dir().as_deref())
        );
    }
}

fn current_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn returns_defaults_when_config_file_is_missing() {
        let dir = tempdir().unwrap();
        let outcome = load_config(dir.path());
        assert!(!outcome.corrupted);
        assert_eq!(outcome.config, Config::default());
        assert!(outcome.config.minimize_after_launch);
        assert_eq!(outcome.config.language, None);
        assert_eq!(outcome.config.theme, None);
    }

    #[test]
    fn saves_and_reloads_config_preserving_apps() {
        let dir = tempdir().unwrap();
        let mut config = Config {
            language: Some(Language::De),
            theme: Some(Theme::Dark),
            minimize_after_launch: false,
            ..Config::default()
        };
        config.apps.insert(
            "raw".to_owned(),
            AppConfig {
                custom_path: Some("/usr/bin/RapidRAW".to_owned()),
            },
        );

        save_config(dir.path(), &config).unwrap();
        assert!(!dir.path().join(TEMP_FILE_NAME).exists());

        let loaded = load_config(dir.path());
        assert!(!loaded.corrupted);
        assert_eq!(loaded.config, config);
    }

    #[test]
    fn apply_settings_keeps_existing_custom_paths() {
        let mut config = Config::default();
        config.apps.insert(
            "timelapse".to_owned(),
            AppConfig {
                custom_path: Some("/opt/RapidTimelapse".to_owned()),
            },
        );

        config.apply_settings(Settings {
            language: Some(Language::En),
            minimize_after_launch: false,
            theme: Some(Theme::Light),
        });

        assert_eq!(config.language, Some(Language::En));
        assert_eq!(config.theme, Some(Theme::Light));
        assert!(!config.minimize_after_launch);
        assert_eq!(
            config.apps.get("timelapse").unwrap().custom_path.as_deref(),
            Some("/opt/RapidTimelapse")
        );
    }

    #[test]
    fn backs_up_corrupted_json_and_restores_defaults() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(CONFIG_FILE_NAME), "{not valid json").unwrap();

        let outcome = load_config(dir.path());
        assert!(outcome.corrupted);
        assert_eq!(outcome.config, Config::default());
        assert!(dir.path().join(BACKUP_FILE_NAME).exists());
        assert!(!dir.path().join(CONFIG_FILE_NAME).exists());
    }

    #[test]
    fn backs_up_unknown_schema_version_and_restores_defaults() {
        let dir = tempdir().unwrap();
        fs::write(
            dir.path().join(CONFIG_FILE_NAME),
            r#"{"version":99,"language":null,"theme":null,"minimizeAfterLaunch":true}"#,
        )
        .unwrap();

        let outcome = load_config(dir.path());
        assert!(outcome.corrupted);
        assert_eq!(outcome.config, Config::default());
        assert!(dir.path().join(BACKUP_FILE_NAME).exists());
    }

    #[cfg(unix)]
    #[test]
    fn writes_config_with_owner_only_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        save_config(dir.path(), &Config::default()).unwrap();

        let mode = fs::metadata(dir.path().join(CONFIG_FILE_NAME))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, CONFIG_FILE_MODE);
    }

    #[test]
    fn sanitizes_home_prefix_in_log_paths() {
        let home = Path::new("/home/alice");
        let nested = Path::new("/home/alice/.config/rapidsuite/config.json");
        let outside = Path::new("/etc/rapidsuite/config.json");

        assert_eq!(
            sanitize_path_for_log(nested, Some(home)),
            format!(
                "~{}.config/rapidsuite/config.json",
                std::path::MAIN_SEPARATOR
            )
        );
        assert_eq!(sanitize_path_for_log(home, Some(home)), "~");
        assert_eq!(
            sanitize_path_for_log(outside, Some(home)),
            "/etc/rapidsuite/config.json"
        );
        assert_eq!(
            sanitize_path_for_log(outside, None),
            "/etc/rapidsuite/config.json"
        );
    }

    #[test]
    fn handles_unreadable_config_path_and_converts_to_settings() {
        let dir = tempdir().unwrap();
        // A directory at config.json causes read_to_string to fail.
        fs::create_dir_all(dir.path().join(CONFIG_FILE_NAME)).unwrap();

        let outcome = load_config(dir.path());
        assert!(outcome.corrupted);
        assert_eq!(outcome.config, Config::default());

        let settings = Settings::from(&outcome.config);
        assert_eq!(settings.language, None);
        assert_eq!(settings.theme, None);
        assert!(settings.minimize_after_launch);
    }

    #[test]
    fn sets_and_clears_custom_app_path() {
        let mut config = Config::default();
        config.set_custom_path("raw", "/opt/RapidRAW".to_owned());
        assert_eq!(
            config
                .apps
                .get("raw")
                .and_then(|a| a.custom_path.as_deref()),
            Some("/opt/RapidRAW")
        );

        config.clear_custom_path("raw");
        assert!(!config.apps.contains_key("raw"));
    }
}
