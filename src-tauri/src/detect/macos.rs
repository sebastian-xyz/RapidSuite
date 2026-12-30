use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::detect::{AutoDetectResult, SearchedLocation};
use crate::registry::AppDef;
use crate::validate::{
    is_executable_file_for_os, path_to_utf8_string, read_macos_bundle_executable,
    resolve_helper_binary, run_command_with_timeout, TargetOs,
};

const SPOTLIGHT_TIMEOUT: Duration = Duration::from_secs(5);
const SPOTLIGHT_MAX_STDOUT_BYTES: usize = 1024 * 1024;

/// Injectable directory roots for macOS `.app` bundle detection.
#[derive(Debug, Clone)]
pub struct MacosEnv {
    pub system_applications: PathBuf,
    pub user_applications: Option<PathBuf>,
}

impl MacosEnv {
    /// Collects standard macOS Applications folders from the host OS.
    pub fn from_system() -> Self {
        let user_applications = std::env::var_os("HOME")
            .map(PathBuf::from)
            .map(|home| home.join("Applications"));

        Self {
            system_applications: PathBuf::from("/Applications"),
            user_applications,
        }
    }
}

/// Returns the canonical list of macOS locations inspected for an app.
pub fn searched_locations(app: &AppDef, env: &MacosEnv) -> Vec<SearchedLocation> {
    let mut locations = vec![SearchedLocation::Path {
        value: env.system_applications.display().to_string(),
    }];
    if let Some(ref user_apps) = env.user_applications {
        locations.push(SearchedLocation::Path {
            value: user_apps.display().to_string(),
        });
    }
    if app.bundle_id.is_some() {
        locations.push(SearchedLocation::Spotlight);
    }
    locations
}

/// Detects a macOS `.app` bundle using standard Applications directories and Spotlight.
pub fn detect_app(app: &AppDef, env: &MacosEnv) -> AutoDetectResult {
    detect_app_with_spotlight(app, env, &query_spotlight_bundle_id)
}

/// Testable macOS detection allowing an injectable Spotlight lookup function.
pub fn detect_app_with_spotlight<F>(app: &AppDef, env: &MacosEnv, spotlight: &F) -> AutoDetectResult
where
    F: Fn(&str) -> Vec<PathBuf>,
{
    let bundle_name = format!("{}.app", app.name);
    let mut searched = Vec::new();

    searched.push(SearchedLocation::Path {
        value: env.system_applications.display().to_string(),
    });
    let sys_candidate = env.system_applications.join(&bundle_name);
    if is_valid_macos_bundle(&sys_candidate) {
        if let Some(path) = path_to_utf8_string(&sys_candidate) {
            return AutoDetectResult {
                path: Some(path),
                searched,
            };
        }
    }

    if let Some(ref user_apps) = env.user_applications {
        searched.push(SearchedLocation::Path {
            value: user_apps.display().to_string(),
        });
        let user_candidate = user_apps.join(&bundle_name);
        if is_valid_macos_bundle(&user_candidate) {
            if let Some(path) = path_to_utf8_string(&user_candidate) {
                return AutoDetectResult {
                    path: Some(path),
                    searched,
                };
            }
        }
    }

    if let Some(bundle_id) = app.bundle_id {
        searched.push(SearchedLocation::Spotlight);
        for candidate in spotlight(bundle_id) {
            if is_valid_macos_bundle(&candidate) {
                if let Some(path) = path_to_utf8_string(&candidate) {
                    return AutoDetectResult {
                        path: Some(path),
                        searched,
                    };
                }
            }
        }
    }

    AutoDetectResult {
        path: None,
        searched,
    }
}

/// Checks that a `.app` directory contains a valid `Info.plist` pointing to an executable binary.
pub fn is_valid_macos_bundle(bundle_path: &Path) -> bool {
    if !bundle_path.is_dir() {
        return false;
    }
    let Some(inner_bin) = read_macos_bundle_executable(bundle_path) else {
        return false;
    };
    is_executable_file_for_os(&inner_bin, TargetOs::MacOs)
}

fn query_spotlight_bundle_id(bundle_id: &str) -> Vec<PathBuf> {
    let query = format!("kMDItemCFBundleIdentifier == '{bundle_id}'");
    let mdfind_bin = resolve_helper_binary(&["/usr/bin/mdfind"], "mdfind", TargetOs::MacOs);
    let mut cmd = Command::new(mdfind_bin);
    cmd.arg(query);

    let Some(output) =
        run_command_with_timeout(&mut cmd, SPOTLIGHT_TIMEOUT, SPOTLIGHT_MAX_STDOUT_BYTES)
    else {
        return Vec::new();
    };

    if !output.status.success() {
        return Vec::new();
    }

    parse_spotlight_output(&output.stdout)
}

fn parse_spotlight_output(stdout: &[u8]) -> Vec<PathBuf> {
    stdout
        .split(|&byte| byte == b'\n')
        .filter_map(|line| {
            let line = line.strip_suffix(b"\r").unwrap_or(line);
            let text = std::str::from_utf8(line).ok()?.trim();
            if text.is_empty() {
                None
            } else {
                Some(PathBuf::from(text))
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use super::*;
    use crate::registry::{find_app, AppId};

    #[cfg(unix)]
    fn make_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(not(unix))]
    fn make_executable(_path: &Path) {}

    fn create_bundle(dir: &Path, name: &str, executable: &str) -> PathBuf {
        let bundle = dir.join(format!("{name}.app"));
        let macos_dir = bundle.join("Contents").join("MacOS");
        fs::create_dir_all(&macos_dir).unwrap();
        let plist_xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>{executable}</string></dict></plist>"#
        );
        fs::write(bundle.join("Contents").join("Info.plist"), plist_xml).unwrap();
        let bin = macos_dir.join(executable);
        fs::write(&bin, b"#!/bin/sh\n").unwrap();
        make_executable(&bin);
        bundle
    }

    #[test]
    fn finds_bundle_in_system_and_user_applications() {
        let dir = tempdir().unwrap();
        let sys_apps = dir.path().join("Applications");
        let user_apps = dir.path().join("UserApps");
        fs::create_dir_all(&sys_apps).unwrap();
        fs::create_dir_all(&user_apps).unwrap();

        let raw_bundle = create_bundle(&sys_apps, "RapidRAW", "RapidRAW");
        let ready_bundle = create_bundle(&user_apps, "RapidReady", "rapid-ready");

        let env = MacosEnv {
            system_applications: sys_apps,
            user_applications: Some(user_apps),
        };

        let raw_res = detect_app_with_spotlight(find_app(AppId::Raw), &env, &|_| Vec::new());
        assert_eq!(raw_res.path.as_deref(), Some(raw_bundle.to_str().unwrap()));

        let ready_res = detect_app_with_spotlight(find_app(AppId::Ready), &env, &|_| Vec::new());
        assert_eq!(
            ready_res.path.as_deref(),
            Some(ready_bundle.to_str().unwrap())
        );
    }

    #[test]
    fn falls_back_to_spotlight_when_bundle_is_in_custom_location() {
        let dir = tempdir().unwrap();
        let custom_dir = dir.path().join("Tools");
        fs::create_dir_all(&custom_dir).unwrap();
        let tl_bundle = create_bundle(&custom_dir, "RapidTimelapse", "rrtimelapse");

        let env = MacosEnv {
            system_applications: dir.path().join("Applications"),
            user_applications: Some(dir.path().join("UserApps")),
        };

        let res = detect_app_with_spotlight(find_app(AppId::Timelapse), &env, &|bundle_id| {
            assert_eq!(bundle_id, "com.chriscork.rrtimelapse");
            vec![dir.path().join("Invalid.app"), tl_bundle.clone()]
        });

        assert_eq!(res.path.as_deref(), Some(tl_bundle.to_str().unwrap()));
        assert!(res.searched.contains(&SearchedLocation::Spotlight));
    }

    #[test]
    fn skips_spotlight_when_app_has_no_bundle_id() {
        let dir = tempdir().unwrap();
        let env = MacosEnv {
            system_applications: dir.path().join("Applications"),
            user_applications: Some(dir.path().join("UserApps")),
        };
        let res = detect_app_with_spotlight(find_app(AppId::Select), &env, &|_| {
            panic!("spotlight should not run without bundle_id")
        });
        assert_eq!(res.path, None);
        assert_eq!(
            res.searched,
            searched_locations(find_app(AppId::Select), &env)
        );
    }

    #[test]
    fn handles_invalid_bundles_spotlight_output_and_system_env() {
        let dir = tempdir().unwrap();
        assert!(!is_valid_macos_bundle(&dir.path().join("Missing.app")));

        let empty_bundle = dir.path().join("Empty.app");
        fs::create_dir_all(&empty_bundle).unwrap();
        assert!(!is_valid_macos_bundle(&empty_bundle));

        assert_eq!(
            parse_spotlight_output(
                b" /Applications/RapidRAW.app \n\n/invalid/\xff/RapidRAW.app\n/Users/a/RapidRAW.app\r\n"
            ),
            vec![
                PathBuf::from("/Applications/RapidRAW.app"),
                PathBuf::from("/Users/a/RapidRAW.app"),
            ]
        );

        let env = MacosEnv::from_system();
        assert_eq!(env.system_applications, PathBuf::from("/Applications"));

        let missing_env = MacosEnv {
            system_applications: dir.path().join("NoSysApps"),
            user_applications: Some(dir.path().join("NoUserApps")),
        };
        let res = detect_app(find_app(AppId::Raw), &missing_env);
        assert_eq!(res.path, None);
        assert!(res.searched.contains(&SearchedLocation::Spotlight));
    }
}
