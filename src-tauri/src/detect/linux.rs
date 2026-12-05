use std::fs;
use std::path::{Path, PathBuf};

use crate::detect::{AutoDetectResult, SearchedLocation};
use crate::registry::{matches_app_name, AppDef};
use crate::validate::{is_executable_file_for_os, is_flatpak_id, is_flatpak_installed, TargetOs};

/// Injectable filesystem roots for Linux application discovery.
#[derive(Debug, Clone)]
pub struct LinuxEnv {
    pub path_dirs: Vec<PathBuf>,
    pub usr_bin: PathBuf,
    pub opt_dir: PathBuf,
    pub system_flatpak_exports: PathBuf,
    pub user_flatpak_exports: Option<PathBuf>,
    pub appimage_dirs: Vec<PathBuf>,
    pub desktop_dirs: Vec<PathBuf>,
}

impl LinuxEnv {
    /// Collects standard Linux search locations from environment variables and FHS paths.
    pub fn from_system() -> Self {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let path_dirs = std::env::var_os("PATH")
            .map(|val| std::env::split_paths(&val).collect())
            .unwrap_or_default();

        let mut appimage_dirs = Vec::new();
        let mut desktop_dirs = vec![PathBuf::from("/usr/share/applications")];
        let mut user_flatpak_exports = None;

        if let Some(ref home_dir) = home {
            appimage_dirs.push(home_dir.join("Applications"));
            appimage_dirs.push(home_dir.join(".local/bin"));
            desktop_dirs.push(home_dir.join(".local/share/applications"));
            user_flatpak_exports = Some(home_dir.join(".local/share/flatpak/exports/bin"));
        }

        Self {
            path_dirs,
            usr_bin: PathBuf::from("/usr/bin"),
            opt_dir: PathBuf::from("/opt"),
            system_flatpak_exports: PathBuf::from("/var/lib/flatpak/exports/bin"),
            user_flatpak_exports,
            appimage_dirs,
            desktop_dirs,
        }
    }
}

/// Returns the canonical list of Linux locations inspected for an app.
pub fn searched_locations(app: &AppDef, env: &LinuxEnv) -> Vec<SearchedLocation> {
    let mut locations = vec![
        SearchedLocation::EnvPath,
        SearchedLocation::Path {
            value: env.usr_bin.display().to_string(),
        },
        SearchedLocation::Path {
            value: env.opt_dir.join(app.name).display().to_string(),
        },
    ];
    if app.flatpak_id.is_some() {
        locations.push(SearchedLocation::Flatpak);
    }
    for dir in &env.appimage_dirs {
        locations.push(SearchedLocation::Path {
            value: dir.display().to_string(),
        });
    }
    locations.push(SearchedLocation::DesktopFiles);
    locations
}

/// Detects a Linux app across `PATH`, `/usr/bin`, `/opt`, Flatpak, AppImages, and `.desktop` files.
pub fn detect_app(app: &AppDef, env: &LinuxEnv) -> AutoDetectResult {
    detect_app_with_flatpak(app, env, &is_flatpak_installed)
}

/// Testable Linux detection with an injectable `flatpak info` checker.
pub fn detect_app_with_flatpak<F>(
    app: &AppDef,
    env: &LinuxEnv,
    flatpak_installed: &F,
) -> AutoDetectResult
where
    F: Fn(&str) -> bool,
{
    let mut searched = vec![SearchedLocation::EnvPath];
    for dir in &env.path_dirs {
        if let Some(found) = find_binary_in_dir(dir, app.exe_names) {
            return AutoDetectResult {
                path: Some(found.display().to_string()),
                searched,
            };
        }
    }

    searched.push(SearchedLocation::Path {
        value: env.usr_bin.display().to_string(),
    });
    if let Some(found) = find_binary_in_dir(&env.usr_bin, app.exe_names) {
        return AutoDetectResult {
            path: Some(found.display().to_string()),
            searched,
        };
    }

    let opt_app_dir = env.opt_dir.join(app.name);
    searched.push(SearchedLocation::Path {
        value: opt_app_dir.display().to_string(),
    });
    if let Some(found) = find_binary_in_dir(&opt_app_dir, app.exe_names) {
        return AutoDetectResult {
            path: Some(found.display().to_string()),
            searched,
        };
    }

    if let Some(flatpak_id) = app.flatpak_id {
        searched.push(SearchedLocation::Flatpak);
        if let Some(found) = find_flatpak(flatpak_id, env, flatpak_installed) {
            return AutoDetectResult {
                path: Some(found),
                searched,
            };
        }
    }

    for dir in &env.appimage_dirs {
        searched.push(SearchedLocation::Path {
            value: dir.display().to_string(),
        });
        if let Some(found) = find_appimage_in_dir(dir, app) {
            return AutoDetectResult {
                path: Some(found.display().to_string()),
                searched,
            };
        }
    }

    searched.push(SearchedLocation::DesktopFiles);
    if let Some(found) = find_in_desktop_entries(app, env, flatpak_installed) {
        return AutoDetectResult {
            path: Some(found),
            searched,
        };
    }

    AutoDetectResult {
        path: None,
        searched,
    }
}

fn find_binary_in_dir(dir: &Path, exe_names: &[&str]) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }

    // Exact match first (respects case-sensitive names such as Debian's `RapidRAW`).
    for exe in exe_names {
        let exact = dir.join(exe);
        if is_executable_file_for_os(&exact, TargetOs::Linux) {
            return Some(exact);
        }
    }

    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !is_executable_file_for_os(&path, TargetOs::Linux) {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if exe_names.iter().any(|exe| name.eq_ignore_ascii_case(exe)) {
            return Some(path);
        }
    }

    None
}

fn find_flatpak<F>(flatpak_id: &str, env: &LinuxEnv, flatpak_installed: &F) -> Option<String>
where
    F: Fn(&str) -> bool,
{
    let sys_export = env.system_flatpak_exports.join(flatpak_id);
    if is_executable_file_for_os(&sys_export, TargetOs::Linux) {
        return Some(sys_export.display().to_string());
    }

    if let Some(ref user_exports) = env.user_flatpak_exports {
        let user_export = user_exports.join(flatpak_id);
        if is_executable_file_for_os(&user_export, TargetOs::Linux) {
            return Some(user_export.display().to_string());
        }
    }

    if flatpak_installed(flatpak_id) {
        return Some(flatpak_id.to_owned());
    }

    None
}

fn find_appimage_in_dir(dir: &Path, app: &AppDef) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    let mut matches: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            let is_appimage = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("appimage"));
            if !is_appimage || !is_executable_file_for_os(path, TargetOs::Linux) {
                return false;
            }
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| matches_app_name(app, name))
        })
        .collect();

    matches.sort();
    matches.pop()
}

fn find_in_desktop_entries<F>(app: &AppDef, env: &LinuxEnv, flatpak_installed: &F) -> Option<String>
where
    F: Fn(&str) -> bool,
{
    for dir in &env.desktop_dirs {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let is_desktop = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("desktop"));
            if !is_desktop {
                continue;
            }
            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            if let Some(exec_value) = parse_matching_desktop_exec(&content, app.name) {
                if let Some(resolved) = resolve_desktop_exec(&exec_value, env, flatpak_installed) {
                    return Some(resolved);
                }
            }
        }
    }
    None
}

/// Extracts the `Exec=` value from a `.desktop` file if its `[Desktop Entry]` `Name=` matches.
pub fn parse_matching_desktop_exec(content: &str, app_name: &str) -> Option<String> {
    let mut in_desktop_entry = false;
    let mut name_matches = false;
    let mut exec_line: Option<String> = None;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_desktop_entry = line == "[Desktop Entry]";
            continue;
        }
        if !in_desktop_entry {
            continue;
        }

        if let Some(value) = line.strip_prefix("Name=") {
            if value.trim().eq_ignore_ascii_case(app_name) {
                name_matches = true;
            }
        } else if let Some(value) = line.strip_prefix("Exec=") {
            exec_line = Some(value.trim().to_owned());
        }
    }

    if name_matches {
        exec_line
    } else {
        None
    }
}

fn resolve_desktop_exec<F>(
    exec_value: &str,
    env: &LinuxEnv,
    flatpak_installed: &F,
) -> Option<String>
where
    F: Fn(&str) -> bool,
{
    let tokens = split_exec_tokens(exec_value);
    let first = tokens.first()?;

    if first == "flatpak" || first.ends_with("/flatpak") {
        if let Some(fp_id) = tokens.iter().skip(1).find(|tok| is_flatpak_id(tok)) {
            if flatpak_installed(fp_id) {
                return Some(fp_id.clone());
            }
        }
        return None;
    }

    let candidate = Path::new(first);
    if candidate.is_absolute() {
        if is_executable_file_for_os(candidate, TargetOs::Linux) {
            return Some(candidate.display().to_string());
        }
        return None;
    }

    for dir in &env.path_dirs {
        let resolved = dir.join(first);
        if is_executable_file_for_os(&resolved, TargetOs::Linux) {
            return Some(resolved.display().to_string());
        }
    }
    None
}

fn split_exec_tokens(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;

    for ch in input.chars() {
        match (quote, ch) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => current.push(c),
            (None, '"' | '\'') => quote = Some(ch),
            (None, c) if c.is_whitespace() => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            (None, c) => current.push(c),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;
    use crate::registry::{find_app, AppId};

    #[cfg(unix)]
    fn write_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(not(unix))]
    fn write_executable(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, b"").unwrap();
    }

    fn empty_env(root: &Path) -> LinuxEnv {
        LinuxEnv {
            path_dirs: vec![root.join("path_bin")],
            usr_bin: root.join("usr_bin"),
            opt_dir: root.join("opt"),
            system_flatpak_exports: root.join("sys_flatpak"),
            user_flatpak_exports: Some(root.join("user_flatpak")),
            appimage_dirs: vec![root.join("Applications"), root.join("local_bin")],
            desktop_dirs: vec![root.join("desktop")],
        }
    }

    #[test]
    fn finds_binary_in_path_usr_bin_and_opt() {
        let dir = tempdir().unwrap();
        let env = empty_env(dir.path());

        let ready_bin = dir.path().join("path_bin").join("rapid-ready");
        write_executable(&ready_bin);
        let ready_res = detect_app_with_flatpak(find_app(AppId::Ready), &env, &|_| false);
        assert_eq!(ready_res.path.as_deref(), Some(ready_bin.to_str().unwrap()));

        let raw_bin = dir.path().join("usr_bin").join("RapidRAW");
        write_executable(&raw_bin);
        let raw_res = detect_app_with_flatpak(find_app(AppId::Raw), &env, &|_| false);
        assert_eq!(raw_res.path.as_deref(), Some(raw_bin.to_str().unwrap()));

        let tl_bin = dir
            .path()
            .join("opt")
            .join("RapidTimelapse")
            .join("rrtimelapse");
        write_executable(&tl_bin);
        let tl_res = detect_app_with_flatpak(find_app(AppId::Timelapse), &env, &|_| false);
        assert_eq!(tl_res.path.as_deref(), Some(tl_bin.to_str().unwrap()));
    }

    #[test]
    fn finds_flatpak_export_and_flatpak_info_fallback() {
        let dir = tempdir().unwrap();
        let env = empty_env(dir.path());
        let raw = find_app(AppId::Raw);

        // Fallback via flatpak info when no export wrapper exists
        let info_res =
            detect_app_with_flatpak(raw, &env, &|id| id == "io.github.CyberTimon.RapidRAW");
        assert_eq!(
            info_res.path.as_deref(),
            Some("io.github.CyberTimon.RapidRAW")
        );
        assert!(info_res.searched.contains(&SearchedLocation::Flatpak));

        // Export binary takes priority over flatpak info
        let export = dir
            .path()
            .join("user_flatpak")
            .join("io.github.CyberTimon.RapidRAW");
        write_executable(&export);
        let export_res = detect_app_with_flatpak(raw, &env, &|_| false);
        assert_eq!(export_res.path.as_deref(), Some(export.to_str().unwrap()));
    }

    #[test]
    fn finds_executable_appimage_in_applications() {
        let dir = tempdir().unwrap();
        let env = empty_env(dir.path());
        let ai = dir
            .path()
            .join("Applications")
            .join("RapidRAW-1.4.2-x86_64.AppImage");
        write_executable(&ai);

        let res = detect_app_with_flatpak(find_app(AppId::Raw), &env, &|_| false);
        assert_eq!(res.path.as_deref(), Some(ai.to_str().unwrap()));
    }

    #[test]
    fn finds_app_from_desktop_entry_with_quoted_exec_and_flatpak() {
        let dir = tempdir().unwrap();
        let env = empty_env(dir.path());
        fs::create_dir_all(dir.path().join("desktop")).unwrap();

        let custom_bin = dir.path().join("custom dir").join("rapidselect-bin");
        write_executable(&custom_bin);
        let desktop_file = dir.path().join("desktop").join("rapidselect.desktop");
        fs::write(
            &desktop_file,
            format!(
                "[Desktop Entry]\nType=Application\nName=RapidSelect\nExec=\"{}\" %U\n",
                custom_bin.display()
            ),
        )
        .unwrap();

        let res = detect_app_with_flatpak(find_app(AppId::Select), &env, &|_| false);
        assert_eq!(res.path.as_deref(), Some(custom_bin.to_str().unwrap()));
        assert!(res.searched.contains(&SearchedLocation::DesktopFiles));

        // Flatpak desktop entry
        let fp_desktop = dir.path().join("desktop").join("rapidraw.desktop");
        fs::write(
            &fp_desktop,
            "[Desktop Entry]\nName=RapidRAW\nExec=/usr/bin/flatpak run io.github.CyberTimon.RapidRAW %F\n",
        )
        .unwrap();
        let raw_res = detect_app_with_flatpak(find_app(AppId::Raw), &env, &|id| {
            id == "io.github.CyberTimon.RapidRAW"
        });
        assert_eq!(
            raw_res.path.as_deref(),
            Some("io.github.CyberTimon.RapidRAW")
        );
    }

    #[test]
    fn records_all_searched_locations_when_app_is_missing() {
        let dir = tempdir().unwrap();
        let env = empty_env(dir.path());
        let res = detect_app_with_flatpak(find_app(AppId::Locate), &env, &|_| false);
        assert_eq!(res.path, None);
        assert_eq!(
            res.searched,
            searched_locations(find_app(AppId::Locate), &env)
        );
    }

    #[test]
    fn handles_case_insensitive_path_system_flatpak_and_desktop_bare_exec() {
        let dir = tempdir().unwrap();
        let env = empty_env(dir.path());

        // Case-insensitive binary name in PATH
        let ci_bin = dir.path().join("path_bin").join("RAPIDSELECT");
        write_executable(&ci_bin);
        let ci_res = detect_app_with_flatpak(find_app(AppId::Select), &env, &|_| false);
        assert_eq!(ci_res.path.as_deref(), Some(ci_bin.to_str().unwrap()));

        // System-wide Flatpak export takes precedence
        let sys_export = dir
            .path()
            .join("sys_flatpak")
            .join("io.github.CyberTimon.RapidRAW");
        write_executable(&sys_export);
        let fp_res = detect_app_with_flatpak(find_app(AppId::Raw), &env, &|_| false);
        assert_eq!(fp_res.path.as_deref(), Some(sys_export.to_str().unwrap()));

        // Bare Exec= command resolved via PATH + ignores comments and other desktop sections
        let bare_bin = dir.path().join("path_bin").join("custom-locate-runner");
        write_executable(&bare_bin);
        fs::create_dir_all(dir.path().join("desktop")).unwrap();
        fs::write(
            dir.path().join("desktop").join("locate.desktop"),
            "# comment\n[Desktop Entry]\nName=RapidLocate\nExec=custom-locate-runner %f\n[Desktop Action Extra]\nExec=/invalid\n",
        )
        .unwrap();
        let bare_res = detect_app_with_flatpak(find_app(AppId::Locate), &env, &|_| false);
        assert_eq!(bare_res.path.as_deref(), Some(bare_bin.to_str().unwrap()));
    }
}
