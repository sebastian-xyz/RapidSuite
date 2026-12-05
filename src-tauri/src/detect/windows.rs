use std::path::{Path, PathBuf};

use crate::detect::{AutoDetectResult, SearchedLocation};
use crate::registry::AppDef;
use crate::validate::{is_executable_file_for_os, TargetOs};

/// Subset of a Windows Uninstall registry entry used for app discovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistryUninstallEntry {
    pub display_name: String,
    pub display_icon: Option<String>,
    pub install_location: Option<String>,
}

/// Injectable filesystem and registry roots for Windows app detection.
#[derive(Debug, Clone, Default)]
pub struct WindowsEnv {
    pub local_app_data: Option<PathBuf>,
    pub program_files: Option<PathBuf>,
    pub program_files_x86: Option<PathBuf>,
    pub path_dirs: Vec<PathBuf>,
    pub uninstall_entries: Vec<RegistryUninstallEntry>,
}

impl WindowsEnv {
    /// Collects Windows environment roots and uninstall registry entries from the host OS.
    pub fn from_system() -> Self {
        let path_dirs = std::env::var_os("PATH")
            .map(|val| std::env::split_paths(&val).collect())
            .unwrap_or_default();

        Self {
            local_app_data: std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
            program_files: std::env::var_os("ProgramFiles").map(PathBuf::from),
            program_files_x86: std::env::var_os("ProgramFiles(x86)").map(PathBuf::from),
            path_dirs,
            uninstall_entries: read_system_uninstall_entries(),
        }
    }
}

/// Returns the canonical list of Windows locations inspected for an app.
pub fn searched_locations(app: &AppDef, env: &WindowsEnv) -> Vec<SearchedLocation> {
    let mut locations = vec![SearchedLocation::WindowsRegistry];
    for dir in known_install_dirs(app, env) {
        locations.push(SearchedLocation::Path {
            value: dir.display().to_string(),
        });
    }
    locations.push(SearchedLocation::EnvPath);
    locations
}

/// Searches Windows uninstall registry entries, well-known install folders, and `PATH`.
pub fn detect_app(app: &AppDef, env: &WindowsEnv) -> AutoDetectResult {
    let mut searched = vec![SearchedLocation::WindowsRegistry];

    if let Some(found) = find_in_uninstall_registry(app, &env.uninstall_entries) {
        return AutoDetectResult {
            path: Some(found.display().to_string()),
            searched,
        };
    }

    for dir in known_install_dirs(app, env) {
        searched.push(SearchedLocation::Path {
            value: dir.display().to_string(),
        });
        if let Some(found) = find_exe_in_dir(&dir, app.exe_names) {
            return AutoDetectResult {
                path: Some(found.display().to_string()),
                searched,
            };
        }
    }

    searched.push(SearchedLocation::EnvPath);
    for dir in &env.path_dirs {
        if let Some(found) = find_exe_in_dir(dir, app.exe_names) {
            return AutoDetectResult {
                path: Some(found.display().to_string()),
                searched,
            };
        }
    }

    AutoDetectResult {
        path: None,
        searched,
    }
}

fn known_install_dirs(app: &AppDef, env: &WindowsEnv) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(ref local) = env.local_app_data {
        dirs.push(local.join("Programs").join(app.name));
        dirs.push(local.join(app.name));
    }
    if let Some(ref pf) = env.program_files {
        dirs.push(pf.join(app.name));
    }
    if let Some(ref pf86) = env.program_files_x86 {
        dirs.push(pf86.join(app.name));
    }
    dirs
}

fn find_in_uninstall_registry(app: &AppDef, entries: &[RegistryUninstallEntry]) -> Option<PathBuf> {
    for entry in entries {
        if !entry.display_name.trim().eq_ignore_ascii_case(app.name) {
            continue;
        }

        if let Some(ref raw_icon) = entry.display_icon {
            if let Some(icon_path) = clean_display_icon(raw_icon) {
                if is_executable_file_for_os(&icon_path, TargetOs::Windows) {
                    return Some(icon_path);
                }
            }
        }

        if let Some(ref raw_location) = entry.install_location {
            let trimmed = raw_location.trim().trim_matches('"');
            if !trimmed.is_empty() {
                if let Some(found) = find_exe_in_dir(Path::new(trimmed), app.exe_names) {
                    return Some(found);
                }
            }
        }
    }
    None
}

/// Strips quotes and trailing icon index suffixes (e.g. `,0`) from a Windows `DisplayIcon` value.
pub fn clean_display_icon(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let without_index = match trimmed.rsplit_once(',') {
        Some((before, index)) if index.trim().parse::<i32>().is_ok() => before.trim(),
        _ => trimmed,
    };

    let unquoted = without_index.trim_matches('"').trim();
    if unquoted.is_empty() {
        None
    } else {
        Some(PathBuf::from(unquoted))
    }
}

fn find_exe_in_dir(dir: &Path, exe_names: &[&str]) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }

    for exe in exe_names {
        let candidate = dir.join(format!("{exe}.exe"));
        if is_executable_file_for_os(&candidate, TargetOs::Windows) {
            return Some(candidate);
        }
    }

    // Case-insensitive fallback so tests on case-sensitive Unix filesystems behave like Windows.
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !is_executable_file_for_os(&path, TargetOs::Windows) {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if exe_names.iter().any(|exe| stem.eq_ignore_ascii_case(exe)) {
            return Some(path);
        }
    }

    None
}

#[cfg(windows)]
fn read_system_uninstall_entries() -> Vec<RegistryUninstallEntry> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::RegKey;

    const UNINSTALL_PATHS: &[&str] = &[
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
        r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
    ];

    let roots = [
        RegKey::predef(HKEY_CURRENT_USER),
        RegKey::predef(HKEY_LOCAL_MACHINE),
    ];

    let mut entries = Vec::new();
    for root in &roots {
        for subkey_path in UNINSTALL_PATHS {
            let Ok(uninstall_key) = root.open_subkey_with_flags(subkey_path, KEY_READ) else {
                continue;
            };
            for name in uninstall_key.enum_keys().flatten() {
                let Ok(app_key) = uninstall_key.open_subkey_with_flags(&name, KEY_READ) else {
                    continue;
                };
                let Ok(display_name) = app_key.get_value::<String, _>("DisplayName") else {
                    continue;
                };
                let display_icon = app_key.get_value::<String, _>("DisplayIcon").ok();
                let install_location = app_key.get_value::<String, _>("InstallLocation").ok();
                entries.push(RegistryUninstallEntry {
                    display_name,
                    display_icon,
                    install_location,
                });
            }
        }
    }
    entries
}

#[cfg(not(windows))]
fn read_system_uninstall_entries() -> Vec<RegistryUninstallEntry> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use super::*;
    use crate::registry::{find_app, AppId};

    #[test]
    fn cleans_display_icon_quotes_and_index() {
        assert_eq!(
            clean_display_icon(r#""C:\Program Files\RapidRAW\RapidRAW.exe",0"#),
            Some(PathBuf::from(r"C:\Program Files\RapidRAW\RapidRAW.exe"))
        );
        assert_eq!(
            clean_display_icon(r"C:\Tools\RapidReady.exe,-101"),
            Some(PathBuf::from(r"C:\Tools\RapidReady.exe"))
        );
        assert_eq!(clean_display_icon("   "), None);
    }

    #[test]
    fn finds_app_via_uninstall_registry_display_icon_and_install_location() {
        let dir = tempdir().unwrap();
        let raw = find_app(AppId::Raw);

        let icon_exe = dir.path().join("RapidRAW.exe");
        fs::write(&icon_exe, b"MZ").unwrap();

        let env_icon = WindowsEnv {
            uninstall_entries: vec![RegistryUninstallEntry {
                display_name: "RapidRAW".to_owned(),
                display_icon: Some(format!("\"{}\",0", icon_exe.display())),
                install_location: None,
            }],
            ..WindowsEnv::default()
        };
        let res = detect_app(raw, &env_icon);
        assert_eq!(res.path.as_deref(), Some(icon_exe.to_str().unwrap()));
        assert_eq!(res.searched, vec![SearchedLocation::WindowsRegistry]);

        let install_dir = dir.path().join("installed");
        fs::create_dir_all(&install_dir).unwrap();
        let ready = find_app(AppId::Ready);
        let ready_exe = install_dir.join("rapid-ready.exe");
        fs::write(&ready_exe, b"MZ").unwrap();

        let env_loc = WindowsEnv {
            uninstall_entries: vec![RegistryUninstallEntry {
                display_name: "RapidReady".to_owned(),
                display_icon: Some(dir.path().join("icon.ico").display().to_string()),
                install_location: Some(install_dir.display().to_string()),
            }],
            ..WindowsEnv::default()
        };
        let loc_res = detect_app(ready, &env_loc);
        assert_eq!(loc_res.path.as_deref(), Some(ready_exe.to_str().unwrap()));
    }

    #[test]
    fn finds_app_in_known_folders_and_path() {
        let dir = tempdir().unwrap();
        let local = dir.path().join("LocalAppData");
        let programs = local.join("Programs").join("RapidReady");
        fs::create_dir_all(&programs).unwrap();
        let exe = programs.join("RapidReady.exe");
        fs::write(&exe, b"MZ").unwrap();

        let env = WindowsEnv {
            local_app_data: Some(local),
            program_files: Some(dir.path().join("ProgramFiles")),
            program_files_x86: Some(dir.path().join("ProgramFilesX86")),
            ..WindowsEnv::default()
        };
        let res = detect_app(find_app(AppId::Ready), &env);
        assert_eq!(res.path.as_deref(), Some(exe.to_str().unwrap()));

        // PATH fallback for another app
        let path_bin = dir.path().join("bin");
        fs::create_dir_all(&path_bin).unwrap();
        let tl_exe = path_bin.join("rrtimelapse.EXE");
        fs::write(&tl_exe, b"MZ").unwrap();

        let env_path = WindowsEnv {
            path_dirs: vec![path_bin],
            ..WindowsEnv::default()
        };
        let tl_res = detect_app(find_app(AppId::Timelapse), &env_path);
        assert_eq!(tl_res.path.as_deref(), Some(tl_exe.to_str().unwrap()));
        assert!(tl_res.searched.contains(&SearchedLocation::EnvPath));
    }

    #[test]
    fn records_all_searched_locations_when_missing() {
        let dir = tempdir().unwrap();
        let env = WindowsEnv {
            local_app_data: Some(dir.path().join("Local")),
            program_files: Some(dir.path().join("PF")),
            program_files_x86: Some(dir.path().join("PF86")),
            ..WindowsEnv::default()
        };
        let res = detect_app(find_app(AppId::Locate), &env);
        assert_eq!(res.path, None);
        assert_eq!(
            res.searched,
            searched_locations(find_app(AppId::Locate), &env)
        );
        assert_eq!(res.searched.len(), 6);
    }

    #[test]
    fn ignores_unrelated_registry_entries_and_builds_system_env() {
        let dir = tempdir().unwrap();
        let env = WindowsEnv {
            uninstall_entries: vec![
                RegistryUninstallEntry {
                    display_name: "OtherApp".to_owned(),
                    display_icon: Some(r"C:\Other\Other.exe".to_owned()),
                    install_location: None,
                },
                RegistryUninstallEntry {
                    display_name: "RapidRAW".to_owned(),
                    display_icon: Some(r"C:\Missing\RapidRAW.exe".to_owned()),
                    install_location: Some("   ".to_owned()),
                },
            ],
            local_app_data: Some(dir.path().join("Local")),
            ..WindowsEnv::default()
        };
        assert_eq!(detect_app(find_app(AppId::Raw), &env).path, None);
        assert_eq!(
            clean_display_icon(r"C:\Plain\App.exe"),
            Some(PathBuf::from(r"C:\Plain\App.exe"))
        );

        let sys = WindowsEnv::from_system();
        let _ = searched_locations(find_app(AppId::Raw), &sys);
    }
}
