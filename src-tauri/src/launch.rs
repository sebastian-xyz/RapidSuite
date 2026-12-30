//! Detached cross-platform application launching without invoking a shell.
//!
//! Linux AppImage environment cleanup (`LD_LIBRARY_PATH`, `LD_PRELOAD`) follows
//! the pattern used in RapidReady (MIT license, <https://github.com/on370/rapidready>).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::error::AppError;
use crate::registry::AppDef;
use crate::validate::{
    is_flatpak_id, path_to_store, resolve_helper_binary, validate_app_path, PathValidationError,
    TargetOs,
};

#[cfg(windows)]
const DETACHED_PROCESS: u32 = 0x0000_0008;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

const TRUSTED_MACOS_OPEN: &str = "/usr/bin/open";
const TRUSTED_LINUX_FLATPAK: &str = "/usr/bin/flatpak";

/// Platform-specific command specification built from a validated target path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchPlan {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub working_dir: Option<PathBuf>,
    pub strip_appimage_env: bool,
    pub direct_spawn: bool,
}

fn resolve_trusted_helper(trusted_path: &str, fallback_name: &str, os: TargetOs) -> PathBuf {
    resolve_helper_binary(&[trusted_path], fallback_name, os)
}

/// Builds a detached `Command` plan for a validated executable path or Flatpak ID.
pub fn build_launch_plan(target: &str, os: TargetOs, running_as_appimage: bool) -> LaunchPlan {
    match os {
        TargetOs::Windows => {
            let exe = PathBuf::from(target);
            let working_dir = exe.parent().map(Path::to_path_buf);
            LaunchPlan {
                program: exe,
                args: Vec::new(),
                working_dir,
                strip_appimage_env: false,
                direct_spawn: true,
            }
        }
        TargetOs::MacOs => {
            let path = Path::new(target);
            let is_bundle = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
                && path.is_dir();

            if is_bundle {
                LaunchPlan {
                    program: resolve_trusted_helper(TRUSTED_MACOS_OPEN, "open", TargetOs::MacOs),
                    args: vec!["-a".to_owned(), target.to_owned()],
                    working_dir: None,
                    strip_appimage_env: false,
                    direct_spawn: false,
                }
            } else {
                let exe = PathBuf::from(target);
                let working_dir = exe.parent().map(Path::to_path_buf);
                LaunchPlan {
                    program: exe,
                    args: Vec::new(),
                    working_dir,
                    strip_appimage_env: false,
                    direct_spawn: true,
                }
            }
        }
        TargetOs::Linux => {
            if is_flatpak_id(target) {
                LaunchPlan {
                    program: resolve_trusted_helper(
                        TRUSTED_LINUX_FLATPAK,
                        "flatpak",
                        TargetOs::Linux,
                    ),
                    args: vec!["run".to_owned(), target.to_owned()],
                    working_dir: None,
                    strip_appimage_env: running_as_appimage,
                    direct_spawn: false,
                }
            } else {
                let exe = PathBuf::from(target);
                let working_dir = exe.parent().map(Path::to_path_buf);
                LaunchPlan {
                    program: exe,
                    args: Vec::new(),
                    working_dir,
                    strip_appimage_env: running_as_appimage,
                    direct_spawn: true,
                }
            }
        }
    }
}

/// Validates and spawns an ecosystem app detached from RapidSuite.
///
/// Returns `Ok(Some(pid))` for direct binary spawns and `Ok(None)` for helper-launched
/// targets (such as macOS `open -a` or Linux `flatpak run`).
pub fn launch_app_target(app: &AppDef, stored_path: &str) -> Result<Option<u32>, AppError> {
    let validation = validate_app_path(app, stored_path);
    let Some(canonical_target) = path_to_store(stored_path, &validation) else {
        return Err(AppError::InvalidPath(
            validation.error.unwrap_or(PathValidationError::NotFound),
        ));
    };

    let in_appimage = std::env::var_os("APPIMAGE").is_some();
    let plan = build_launch_plan(&canonical_target, TargetOs::current(), in_appimage);
    spawn_detached(&plan)
}

/// Spawns a `LaunchPlan` detached from stdin/stdout/stderr and reaps Unix children asynchronously.
///
/// Returns `Ok(Some(pid))` when `plan.direct_spawn` is true, or `Ok(None)` for wrapper helpers.
pub fn spawn_detached(plan: &LaunchPlan) -> Result<Option<u32>, AppError> {
    let mut command = Command::new(&plan.program);
    command
        .args(&plan.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    if let Some(ref dir) = plan.working_dir {
        if dir.is_dir() {
            command.current_dir(dir);
        }
    }

    if plan.strip_appimage_env {
        command.env_remove("LD_LIBRARY_PATH");
        command.env_remove("LD_PRELOAD");
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }

    let mut child = command
        .spawn()
        .map_err(|err| AppError::LaunchFailed(err.to_string()))?;

    let spawned_pid = if plan.direct_spawn {
        Some(child.id())
    } else {
        None
    };

    #[cfg(not(windows))]
    {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }

    #[cfg(windows)]
    let _ = &mut child;

    Ok(spawned_pid)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use tempfile::tempdir;

    use super::*;
    use crate::registry::{find_app, AppId};

    #[test]
    fn builds_windows_launch_plan_with_working_dir() {
        let plan = build_launch_plan(
            r"C:\Program Files\RapidRAW\RapidRAW.exe",
            TargetOs::Windows,
            false,
        );
        assert_eq!(
            plan.program,
            PathBuf::from(r"C:\Program Files\RapidRAW\RapidRAW.exe")
        );
        assert!(plan.args.is_empty());
        assert!(!plan.strip_appimage_env);
        assert!(plan.direct_spawn);
    }

    #[test]
    fn builds_macos_open_plan_for_bundle_and_direct_plan_for_binary() {
        let dir = tempdir().unwrap();
        let bundle = dir.path().join("RapidRAW.app");
        fs::create_dir_all(&bundle).unwrap();

        let expected_open = resolve_trusted_helper(TRUSTED_MACOS_OPEN, "open", TargetOs::MacOs);
        let bundle_plan = build_launch_plan(bundle.to_str().unwrap(), TargetOs::MacOs, false);
        assert_eq!(bundle_plan.program, expected_open);
        assert_eq!(bundle_plan.args, vec!["-a", bundle.to_str().unwrap()]);
        assert!(!bundle_plan.direct_spawn);

        let bin = dir.path().join("rapidraw");
        fs::write(&bin, b"bin").unwrap();
        let direct_plan = build_launch_plan(bin.to_str().unwrap(), TargetOs::MacOs, false);
        assert_eq!(direct_plan.program, bin);
        assert!(direct_plan.args.is_empty());
        assert!(direct_plan.direct_spawn);
    }

    #[test]
    fn builds_linux_plans_for_flatpak_and_appimage_env_cleanup() {
        let expected_flatpak =
            resolve_trusted_helper(TRUSTED_LINUX_FLATPAK, "flatpak", TargetOs::Linux);
        let fp_plan = build_launch_plan("io.github.CyberTimon.RapidRAW", TargetOs::Linux, true);
        assert_eq!(fp_plan.program, expected_flatpak);
        assert_eq!(fp_plan.args, vec!["run", "io.github.CyberTimon.RapidRAW"]);
        assert!(fp_plan.strip_appimage_env);
        assert!(!fp_plan.direct_spawn);

        let bin_plan = build_launch_plan("/usr/bin/RapidRAW", TargetOs::Linux, false);
        assert_eq!(bin_plan.program, PathBuf::from("/usr/bin/RapidRAW"));
        assert_eq!(bin_plan.working_dir, Some(PathBuf::from("/usr/bin")));
        assert!(!bin_plan.strip_appimage_env);
        assert!(bin_plan.direct_spawn);
    }

    #[test]
    fn resolves_trusted_helper_path_when_present_else_falls_back() {
        let dir = tempdir().unwrap();
        let helper = dir.path().join("flatpak");
        fs::write(&helper, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&helper, fs::Permissions::from_mode(0o755)).unwrap();
        }

        assert_eq!(
            resolve_trusted_helper(helper.to_str().unwrap(), "flatpak", TargetOs::Linux),
            helper
        );
        assert_eq!(
            resolve_trusted_helper("/nonexistent/trusted/helper", "flatpak", TargetOs::Linux),
            PathBuf::from("flatpak")
        );
    }

    #[test]
    fn rejects_launching_nonexistent_path() {
        let err = launch_app_target(find_app(AppId::Raw), "/nonexistent/RapidRAW").unwrap_err();
        assert_eq!(err.code(), "notFound");
    }

    #[cfg(unix)]
    #[test]
    fn launches_self_exiting_fixture_program() {
        use std::os::unix::fs::PermissionsExt;

        let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join("self_exit.sh");
        fs::set_permissions(&fixture, fs::Permissions::from_mode(0o755)).unwrap();

        let pid = launch_app_target(find_app(AppId::Raw), fixture.to_str().unwrap()).unwrap();
        assert!(pid.is_some());
    }
}
