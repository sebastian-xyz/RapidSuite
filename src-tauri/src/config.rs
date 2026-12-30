use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// Current configuration schema version.
pub const CONFIG_VERSION: u32 = 1;
/// Primary configuration file name inside the app config directory.
pub const CONFIG_FILE_NAME: &str = "config.json";
/// Backup file name used when a corrupted or unknown config is replaced.
pub const BACKUP_FILE_NAME: &str = "config.json.bak";
/// Legacy temporary file name retained as a constant for compatibility.
pub const TEMP_FILE_NAME: &str = "config.json.tmp";

const MAX_BACKUP_ATTEMPTS: usize = 1000;
static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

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

/// Payload returned by `get_settings` so the UI can warn if config loading encountered errors.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsResponse {
    pub settings: Settings,
    pub config_corrupted: bool,
    #[serde(default)]
    pub config_read_error: bool,
    #[serde(default)]
    pub config_backup_failed: bool,
}

/// Result of loading `config.json` from disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadOutcome {
    pub config: Config,
    pub corrupted: bool,
    pub read_error: bool,
    pub backup_failed: bool,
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
///
/// Read I/O or permission errors leave the file untouched and report `read_error = true`
/// without moving or renaming the config file.
pub fn load_config(config_dir: &Path) -> LoadOutcome {
    let config_path = config_dir.join(CONFIG_FILE_NAME);
    let raw = match fs::read_to_string(&config_path) {
        Ok(content) => content,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return LoadOutcome {
                config: Config::default(),
                corrupted: false,
                read_error: false,
                backup_failed: false,
            };
        }
        Err(err) => {
            log::warn!(
                "Failed to read {} (leaving file untouched): {err}",
                sanitize_path_for_log(&config_path, current_home_dir().as_deref())
            );
            return LoadOutcome {
                config: Config::default(),
                corrupted: false,
                read_error: true,
                backup_failed: false,
            };
        }
    };

    match serde_json::from_str::<Config>(&raw) {
        Ok(config) if config.version == CONFIG_VERSION => LoadOutcome {
            config,
            corrupted: false,
            read_error: false,
            backup_failed: false,
        },
        Ok(config) => {
            log::warn!(
                "Unsupported config version {} in {}; backing up and restoring defaults",
                config.version,
                sanitize_path_for_log(&config_path, current_home_dir().as_deref())
            );
            let backup_failed = backup_and_log(config_dir, &config_path);
            LoadOutcome {
                config: Config::default(),
                corrupted: true,
                read_error: false,
                backup_failed,
            }
        }
        Err(err) => {
            log::warn!(
                "Corrupted config in {}: {err}; backing up and restoring defaults",
                sanitize_path_for_log(&config_path, current_home_dir().as_deref())
            );
            let backup_failed = backup_and_log(config_dir, &config_path);
            LoadOutcome {
                config: Config::default(),
                corrupted: true,
                read_error: false,
                backup_failed,
            }
        }
    }
}

/// Atomically writes `config.json` inside `config_dir` with owner-only permissions on Unix.
pub fn save_config(config_dir: &Path, config: &Config) -> Result<(), AppError> {
    fs::create_dir_all(config_dir).map_err(AppError::ConfigWrite)?;

    let serialized = serde_json::to_string_pretty(config).map_err(AppError::ConfigSerialize)?;
    let temp_path = next_temp_path(config_dir);
    let target_path = config_dir.join(CONFIG_FILE_NAME);

    write_temp_file(&temp_path, &serialized)?;
    if let Err(err) = fs::rename(&temp_path, &target_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(AppError::ConfigWrite(err));
    }
    Ok(())
}

fn next_temp_path(config_dir: &Path) -> PathBuf {
    let pid = std::process::id();
    let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    config_dir.join(format!("{CONFIG_FILE_NAME}.{pid}.{seq}.tmp"))
}

fn write_temp_file(temp_path: &Path, contents: &str) -> Result<(), AppError> {
    let mut file = create_temp_file(temp_path)?;
    let write_result = (|| -> Result<(), std::io::Error> {
        file.write_all(contents.as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_result {
        drop(file);
        let _ = fs::remove_file(temp_path);
        return Err(AppError::ConfigWrite(err));
    }

    Ok(())
}

fn create_temp_file(temp_path: &Path) -> Result<File, AppError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(CONFIG_FILE_MODE);
    }

    options.open(temp_path).map_err(AppError::ConfigWrite)
}

fn backup_candidate_path(config_dir: &Path, attempt: usize) -> PathBuf {
    if attempt == 0 {
        config_dir.join(BACKUP_FILE_NAME)
    } else {
        config_dir.join(format!("{BACKUP_FILE_NAME}.{attempt}"))
    }
}

fn backup_corrupted_config(
    config_dir: &Path,
    config_path: &Path,
) -> Result<PathBuf, std::io::Error> {
    for attempt in 0..MAX_BACKUP_ATTEMPTS {
        let backup_path = backup_candidate_path(config_dir, attempt);
        match fs::hard_link(config_path, &backup_path) {
            Ok(()) => {
                fs::remove_file(config_path)?;
                return Ok(backup_path);
            }
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => {
                // Fallback for filesystems that do not support hard links (e.g., FAT32/FUSE).
                if fs::symlink_metadata(&backup_path).is_ok() {
                    continue;
                }
                fs::rename(config_path, &backup_path)?;
                return Ok(backup_path);
            }
        }
    }

    Err(std::io::Error::new(
        ErrorKind::AlreadyExists,
        "exhausted non-clobbering config backup paths",
    ))
}

fn backup_and_log(config_dir: &Path, config_path: &Path) -> bool {
    match backup_corrupted_config(config_dir, config_path) {
        Ok(backup_path) => {
            log::info!(
                "Backed up corrupted config to {}",
                sanitize_path_for_log(&backup_path, current_home_dir().as_deref())
            );
            false
        }
        Err(err) => {
            log::warn!(
                "Failed to back up corrupted config {}: {err}",
                sanitize_path_for_log(config_path, current_home_dir().as_deref())
            );
            true
        }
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
        assert!(!outcome.read_error);
        assert!(!outcome.backup_failed);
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
        let has_leftover_tmp = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.path().extension().and_then(|e| e.to_str()) == Some("tmp"));
        assert!(!has_leftover_tmp);

        let loaded = load_config(dir.path());
        assert!(!loaded.corrupted);
        assert!(!loaded.read_error);
        assert!(!loaded.backup_failed);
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
        // A directory at config.json causes read_to_string to fail with a non-NotFound I/O error.
        let config_path = dir.path().join(CONFIG_FILE_NAME);
        fs::create_dir_all(&config_path).unwrap();
        let existing_backup = dir.path().join(BACKUP_FILE_NAME);
        fs::write(&existing_backup, "previous-backup").unwrap();

        let outcome = load_config(dir.path());
        assert!(!outcome.corrupted);
        assert!(outcome.read_error);
        assert!(!outcome.backup_failed);
        assert_eq!(outcome.config, Config::default());

        // The unreadable path must NOT be renamed away and existing backups must be untouched.
        assert!(config_path.is_dir());
        assert_eq!(
            fs::read_to_string(&existing_backup).unwrap(),
            "previous-backup"
        );
        assert!(!dir.path().join(format!("{BACKUP_FILE_NAME}.1")).exists());

        let settings = Settings::from(&outcome.config);
        assert_eq!(settings.language, None);
        assert_eq!(settings.theme, None);
        assert!(settings.minimize_after_launch);
    }

    #[test]
    fn creates_collision_free_backups_without_overwriting_existing_backups() {
        let dir = tempdir().unwrap();
        let config_path = dir.path().join(CONFIG_FILE_NAME);

        // First corruption creates config.json.bak
        fs::write(&config_path, "{first-corrupted").unwrap();
        let first = load_config(dir.path());
        assert!(first.corrupted);
        assert!(!first.read_error);
        assert!(!first.backup_failed);
        assert!(!config_path.exists());
        assert_eq!(
            fs::read_to_string(dir.path().join(BACKUP_FILE_NAME)).unwrap(),
            "{first-corrupted"
        );

        // Second corruption must NOT overwrite config.json.bak; it creates config.json.bak.1
        fs::write(&config_path, "{second-corrupted").unwrap();
        let second = load_config(dir.path());
        assert!(second.corrupted);
        assert!(!second.read_error);
        assert!(!second.backup_failed);
        assert!(!config_path.exists());
        assert_eq!(
            fs::read_to_string(dir.path().join(BACKUP_FILE_NAME)).unwrap(),
            "{first-corrupted"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join(format!("{BACKUP_FILE_NAME}.1"))).unwrap(),
            "{second-corrupted"
        );

        // Third corruption creates config.json.bak.2
        fs::write(&config_path, "{third-corrupted").unwrap();
        let third = load_config(dir.path());
        assert!(third.corrupted);
        assert!(!third.backup_failed);
        assert_eq!(
            fs::read_to_string(dir.path().join(format!("{BACKUP_FILE_NAME}.2"))).unwrap(),
            "{third-corrupted"
        );
    }

    #[cfg(unix)]
    #[test]
    fn temp_file_rejects_preexisting_symlink_and_uses_owner_only_mode() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = tempdir().unwrap();
        let victim = dir.path().join("victim.txt");
        fs::write(&victim, "keep-me").unwrap();

        let pre_existing_link = dir.path().join("preexisting.tmp");
        symlink(&victim, &pre_existing_link).unwrap();

        let err = write_temp_file(&pre_existing_link, "{}").unwrap_err();
        assert_eq!(err.code(), "configWrite");
        assert_eq!(fs::read_to_string(&victim).unwrap(), "keep-me");

        let pre_existing_file = dir.path().join("occupied.tmp");
        fs::write(&pre_existing_file, "already-here").unwrap();
        let err = write_temp_file(&pre_existing_file, "{}").unwrap_err();
        assert_eq!(err.code(), "configWrite");
        assert_eq!(
            fs::read_to_string(&pre_existing_file).unwrap(),
            "already-here"
        );

        let fresh_tmp = dir.path().join("fresh.tmp");
        write_temp_file(&fresh_tmp, r#"{"version":1}"#).unwrap();
        let mode = fs::metadata(&fresh_tmp).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, CONFIG_FILE_MODE);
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
