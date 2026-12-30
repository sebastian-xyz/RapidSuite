use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::registry::{matches_app_name, AppDef};

const EXTERNAL_HELPER_TIMEOUT: Duration = Duration::from_secs(5);
const SUBPROCESS_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Operating system target used by path validation and cross-platform tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetOs {
    Windows,
    MacOs,
    Linux,
}

impl TargetOs {
    /// Returns the OS RapidSuite was compiled for.
    pub const fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::MacOs
        } else {
            Self::Linux
        }
    }
}

/// Validation failure codes translated by the frontend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PathValidationError {
    NotFound,
    NotExecutable,
}

/// Non-blocking validation warnings shown in the path dialog.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PathValidationWarning {
    NameMismatch,
}

/// Result of validating a manually selected path or Flatpak ID.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathValidation {
    pub ok: bool,
    pub resolved_path: Option<String>,
    pub error: Option<PathValidationError>,
    pub warning: Option<PathValidationWarning>,
}

impl PathValidation {
    fn error(code: PathValidationError) -> Self {
        Self {
            ok: false,
            resolved_path: None,
            error: Some(code),
            warning: None,
        }
    }

    fn valid(resolved_path: String, name_matches: bool) -> Self {
        Self {
            ok: true,
            resolved_path: Some(resolved_path),
            error: None,
            warning: if name_matches {
                None
            } else {
                Some(PathValidationWarning::NameMismatch)
            },
        }
    }
}

/// Returns true if `input` looks like a reverse-DNS Flatpak application ID.
pub fn is_flatpak_id(input: &str) -> bool {
    if input.is_empty() || input.contains('/') || input.contains('\\') || input.contains(' ') {
        return false;
    }

    let segments: Vec<&str> = input.split('.').collect();
    if segments.len() < 3 {
        return false;
    }

    segments.iter().all(|segment| {
        let mut chars = segment.chars();
        let Some(first) = chars.next() else {
            return false;
        };
        let valid_first = first.is_ascii_alphabetic() || first == '_';
        let valid_rest = chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-');
        valid_first && valid_rest
    })
}

/// Resolves the inner `Contents/MacOS/<CFBundleExecutable>` binary of a macOS `.app` bundle.
pub fn read_macos_bundle_executable(bundle_path: &Path) -> Option<PathBuf> {
    let info_plist = bundle_path.join("Contents").join("Info.plist");
    let value = plist::Value::from_file(&info_plist).ok()?;
    let dict = value.as_dictionary()?;
    let executable = dict.get("CFBundleExecutable")?.as_string()?.trim();

    if executable.is_empty()
        || executable.contains('/')
        || executable.contains('\\')
        || executable == "."
        || executable == ".."
    {
        return None;
    }

    Some(bundle_path.join("Contents").join("MacOS").join(executable))
}

/// Checks whether a filesystem path is an executable file for the given target OS.
pub fn is_executable_file_for_os(path: &Path, os: TargetOs) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }

    match os {
        TargetOs::Windows => has_extension_ignore_case(path, "exe"),
        TargetOs::MacOs | TargetOs::Linux => has_unix_execute_bit(&metadata),
    }
}

/// Converts a filesystem path into a UTF-8 `String`, rejecting non-UTF-8 paths
/// instead of lossily mangling them with `U+FFFD`.
pub(crate) fn path_to_utf8_string(path: &Path) -> Option<String> {
    path.to_str().map(str::to_owned)
}

/// Resolves a system helper binary from trusted absolute paths before falling back to `PATH`.
pub(crate) fn resolve_helper_binary(
    preferred_paths: &[&str],
    fallback_name: &str,
    os: TargetOs,
) -> PathBuf {
    for candidate in preferred_paths {
        let path = Path::new(candidate);
        if is_executable_file_for_os(path, os) {
            return path.to_path_buf();
        }
    }
    PathBuf::from(fallback_name)
}

/// Runs a subprocess with a wall-clock timeout and bounded stdout capture.
///
/// Kills and reaps the child if it exceeds `timeout`. Returns `None` if spawning
/// fails, waiting fails, or the timeout expires.
pub(crate) fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    max_stdout_bytes: usize,
) -> Option<Output> {
    cmd.stdin(Stdio::null()).stderr(Stdio::null());
    if max_stdout_bytes == 0 {
        cmd.stdout(Stdio::null());
    } else {
        cmd.stdout(Stdio::piped());
    }

    let mut child = cmd.spawn().ok()?;

    let reader_handle = child.stdout.take().map(|mut stdout| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            while buf.len() < max_stdout_bytes {
                let remaining = max_stdout_bytes - buf.len();
                let to_read = remaining.min(chunk.len());
                match stdout.read(&mut chunk[..to_read]) {
                    Ok(0) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            drop(stdout);
            buf
        })
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                let sleep_for = deadline
                    .saturating_duration_since(now)
                    .min(SUBPROCESS_POLL_INTERVAL);
                std::thread::sleep(sleep_for);
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    }?;

    let stdout = match reader_handle {
        Some(handle) => handle.join().unwrap_or_default(),
        None => Vec::new(),
    };

    Some(Output {
        status,
        stdout,
        stderr: Vec::new(),
    })
}

/// Checks whether a Flatpak application ID is installed on the local system.
pub fn is_flatpak_installed(flatpak_id: &str) -> bool {
    if !is_flatpak_id(flatpak_id) {
        return false;
    }
    let flatpak_bin = resolve_helper_binary(&["/usr/bin/flatpak"], "flatpak", TargetOs::Linux);
    let mut cmd = Command::new(flatpak_bin);
    cmd.args(["info", flatpak_id]);
    run_command_with_timeout(&mut cmd, EXTERNAL_HELPER_TIMEOUT, 0)
        .is_some_and(|output| output.status.success())
}

/// Returns the path string that should be stored in `config.json` after validation passes.
///
/// Preserves macOS `.app` bundle paths (canonicalized) while storing the canonicalized
/// binary path or Flatpak ID for all other targets.
pub fn path_to_store(raw_path: &str, validation: &PathValidation) -> Option<String> {
    if !validation.ok {
        return None;
    }

    let trimmed = raw_path.trim();
    let candidate = Path::new(trimmed);
    if candidate.is_dir() && has_extension_ignore_case(candidate, "app") {
        let canonical = canonical_or_original(candidate);
        return path_to_utf8_string(&canonical);
    }

    validation.resolved_path.clone()
}

/// Validates a user-provided path or Flatpak ID for the current OS without persisting it.
pub fn validate_app_path(app: &AppDef, raw_path: &str) -> PathValidation {
    validate_app_path_for_os(app, raw_path, TargetOs::current(), &is_flatpak_installed)
}

/// Validates a path or Flatpak ID for an explicit target OS and injectable Flatpak checker.
pub fn validate_app_path_for_os<F>(
    app: &AppDef,
    raw_path: &str,
    os: TargetOs,
    flatpak_installed: &F,
) -> PathValidation
where
    F: Fn(&str) -> bool,
{
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return PathValidation::error(PathValidationError::NotFound);
    }

    match os {
        TargetOs::Windows => validate_windows_path(app, Path::new(trimmed)),
        TargetOs::MacOs => validate_macos_path(app, Path::new(trimmed)),
        TargetOs::Linux => validate_linux_path(app, trimmed, flatpak_installed),
    }
}

fn validate_windows_path(app: &AppDef, path: &Path) -> PathValidation {
    if !path.exists() {
        return PathValidation::error(PathValidationError::NotFound);
    }
    if !is_executable_file_for_os(path, TargetOs::Windows) {
        return PathValidation::error(PathValidationError::NotExecutable);
    }

    let resolved = canonical_or_original(path);
    let Some(resolved_str) = path_to_utf8_string(&resolved) else {
        return PathValidation::error(PathValidationError::NotExecutable);
    };
    let name_matches = path_matches_app(app, path, &resolved);
    PathValidation::valid(resolved_str, name_matches)
}

fn validate_macos_path(app: &AppDef, path: &Path) -> PathValidation {
    if !path.exists() {
        return PathValidation::error(PathValidationError::NotFound);
    }

    if path.is_dir() && has_extension_ignore_case(path, "app") {
        let Some(inner_bin) = read_macos_bundle_executable(path) else {
            return PathValidation::error(PathValidationError::NotExecutable);
        };
        if !is_executable_file_for_os(&inner_bin, TargetOs::MacOs) {
            return PathValidation::error(PathValidationError::NotExecutable);
        }
        let resolved = canonical_or_original(&inner_bin);
        let Some(resolved_str) = path_to_utf8_string(&resolved) else {
            return PathValidation::error(PathValidationError::NotExecutable);
        };
        let name_matches = path_matches_app(app, path, &resolved);
        return PathValidation::valid(resolved_str, name_matches);
    }

    if !is_executable_file_for_os(path, TargetOs::MacOs) {
        return PathValidation::error(PathValidationError::NotExecutable);
    }

    let resolved = canonical_or_original(path);
    let Some(resolved_str) = path_to_utf8_string(&resolved) else {
        return PathValidation::error(PathValidationError::NotExecutable);
    };
    let name_matches = path_matches_app(app, path, &resolved);
    PathValidation::valid(resolved_str, name_matches)
}

fn validate_linux_path<F>(app: &AppDef, trimmed: &str, flatpak_installed: &F) -> PathValidation
where
    F: Fn(&str) -> bool,
{
    if is_flatpak_id(trimmed) {
        if !flatpak_installed(trimmed) {
            return PathValidation::error(PathValidationError::NotFound);
        }
        let last_segment = trimmed.rsplit('.').next().unwrap_or(trimmed);
        return PathValidation::valid(trimmed.to_owned(), matches_app_name(app, last_segment));
    }

    let path = Path::new(trimmed);
    if !path.exists() {
        return PathValidation::error(PathValidationError::NotFound);
    }
    if !is_executable_file_for_os(path, TargetOs::Linux) {
        return PathValidation::error(PathValidationError::NotExecutable);
    }

    let resolved = canonical_or_original(path);
    let Some(resolved_str) = path_to_utf8_string(&resolved) else {
        return PathValidation::error(PathValidationError::NotExecutable);
    };
    let name_matches = path_matches_app(app, path, &resolved);
    PathValidation::valid(resolved_str, name_matches)
}

fn canonical_or_original(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn path_matches_app(app: &AppDef, original: &Path, resolved: &Path) -> bool {
    let original_match = original
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| matches_app_name(app, name));
    let resolved_match = resolved
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| matches_app_name(app, name));
    original_match || resolved_match
}

fn has_extension_ignore_case(path: &Path, expected: &str) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(expected))
}

#[cfg(unix)]
fn has_unix_execute_bit(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;

    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn has_unix_execute_bit(_metadata: &fs::Metadata) -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::{find_app, AppId};
    use tempfile::tempdir;

    #[cfg(unix)]
    fn make_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(not(unix))]
    fn make_executable(_path: &Path) {}

    fn create_macos_bundle(
        root: &Path,
        bundle_name: &str,
        executable_name: &str,
        exec_bit: bool,
    ) -> PathBuf {
        let bundle = root.join(bundle_name);
        let contents = bundle.join("Contents");
        let macos = contents.join("MacOS");
        fs::create_dir_all(&macos).unwrap();

        let plist_xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>{executable_name}</string>
</dict>
</plist>"#
        );
        fs::write(contents.join("Info.plist"), plist_xml).unwrap();

        let bin = macos.join(executable_name);
        fs::write(&bin, b"#!/bin/sh\n").unwrap();
        if exec_bit {
            make_executable(&bin);
        }
        bundle
    }

    #[test]
    fn recognizes_valid_and_invalid_flatpak_ids() {
        assert!(is_flatpak_id("io.github.CyberTimon.RapidRAW"));
        assert!(is_flatpak_id("com.example.App_Name-1"));
        assert!(!is_flatpak_id(""));
        assert!(!is_flatpak_id("RapidRAW.exe"));
        assert!(!is_flatpak_id(
            "/var/lib/flatpak/exports/bin/io.github.CyberTimon.RapidRAW"
        ));
        assert!(!is_flatpak_id("io.123.App"));
        assert!(!is_flatpak_id("io.github..RapidRAW"));
    }

    #[test]
    fn rejects_empty_and_missing_paths() {
        let raw = find_app(AppId::Raw);
        let no_fp = |_: &str| false;

        let empty = validate_app_path_for_os(raw, "   ", TargetOs::Linux, &no_fp);
        assert!(!empty.ok);
        assert_eq!(empty.error, Some(PathValidationError::NotFound));

        let missing =
            validate_app_path_for_os(raw, "/nonexistent/RapidRAW", TargetOs::Linux, &no_fp);
        assert!(!missing.ok);
        assert_eq!(missing.error, Some(PathValidationError::NotFound));
    }

    #[test]
    fn validates_windows_executables_and_name_mismatch() {
        let dir = tempdir().unwrap();
        let ready = find_app(AppId::Ready);
        let no_fp = |_: &str| false;

        let valid_exe = dir.path().join("rapid-ready.exe");
        fs::write(&valid_exe, b"MZ").unwrap();
        let res = validate_app_path_for_os(
            ready,
            valid_exe.to_str().unwrap(),
            TargetOs::Windows,
            &no_fp,
        );
        assert!(res.ok);
        assert_eq!(res.error, None);
        assert_eq!(res.warning, None);

        let other_exe = dir.path().join("other-tool.EXE");
        fs::write(&other_exe, b"MZ").unwrap();
        let mismatch = validate_app_path_for_os(
            ready,
            other_exe.to_str().unwrap(),
            TargetOs::Windows,
            &no_fp,
        );
        assert!(mismatch.ok);
        assert_eq!(mismatch.warning, Some(PathValidationWarning::NameMismatch));

        let txt = dir.path().join("RapidReady.txt");
        fs::write(&txt, b"hello").unwrap();
        let bad = validate_app_path_for_os(ready, txt.to_str().unwrap(), TargetOs::Windows, &no_fp);
        assert!(!bad.ok);
        assert_eq!(bad.error, Some(PathValidationError::NotExecutable));
    }

    #[test]
    fn validates_macos_app_bundles_and_standalone_binaries() {
        let dir = tempdir().unwrap();
        let raw = find_app(AppId::Raw);
        let no_fp = |_: &str| false;

        let bundle = create_macos_bundle(dir.path(), "RapidRAW.app", "RapidRAW", true);
        let res = validate_app_path_for_os(raw, bundle.to_str().unwrap(), TargetOs::MacOs, &no_fp);
        assert!(res.ok);
        assert_eq!(res.warning, None);
        assert!(Path::new(&res.resolved_path.unwrap())
            .ends_with(Path::new("Contents").join("MacOS").join("RapidRAW")));

        let broken_bundle = dir.path().join("Broken.app");
        fs::create_dir_all(&broken_bundle).unwrap();
        let broken = validate_app_path_for_os(
            raw,
            broken_bundle.to_str().unwrap(),
            TargetOs::MacOs,
            &no_fp,
        );
        assert!(!broken.ok);
        assert_eq!(broken.error, Some(PathValidationError::NotExecutable));

        #[cfg(unix)]
        {
            let non_exec_bundle = create_macos_bundle(dir.path(), "NoExec.app", "RapidRAW", false);
            let non_exec = validate_app_path_for_os(
                raw,
                non_exec_bundle.to_str().unwrap(),
                TargetOs::MacOs,
                &no_fp,
            );
            assert!(!non_exec.ok);
            assert_eq!(non_exec.error, Some(PathValidationError::NotExecutable));
        }

        let plain_dir = dir.path().join("SomeFolder");
        fs::create_dir_all(&plain_dir).unwrap();
        let folder_res =
            validate_app_path_for_os(raw, plain_dir.to_str().unwrap(), TargetOs::MacOs, &no_fp);
        assert!(!folder_res.ok);
        assert_eq!(folder_res.error, Some(PathValidationError::NotExecutable));

        let standalone = dir.path().join("rapidraw-dev");
        fs::write(&standalone, b"#!/bin/sh\n").unwrap();
        make_executable(&standalone);
        let standalone_res =
            validate_app_path_for_os(raw, standalone.to_str().unwrap(), TargetOs::MacOs, &no_fp);
        assert!(standalone_res.ok);
        assert_eq!(standalone_res.warning, None);
    }

    #[test]
    fn validates_linux_binaries_appimages_and_flatpak_ids() {
        let dir = tempdir().unwrap();
        let raw = find_app(AppId::Raw);

        let appimage = dir.path().join("RapidRAW-1.4.2-x86_64.AppImage");
        fs::write(&appimage, b"ELF").unwrap();

        // AppImage without +x must be rejected as notExecutable on Unix (Windows lacks mode bits).
        #[cfg(unix)]
        {
            let no_x =
                validate_app_path_for_os(raw, appimage.to_str().unwrap(), TargetOs::Linux, &|_| {
                    false
                });
            assert!(!no_x.ok);
            assert_eq!(no_x.error, Some(PathValidationError::NotExecutable));
        }

        // With +x it passes without nameMismatch.
        make_executable(&appimage);
        let ok_ai =
            validate_app_path_for_os(raw, appimage.to_str().unwrap(), TargetOs::Linux, &|_| false);
        assert!(ok_ai.ok);
        assert_eq!(ok_ai.warning, None);

        // Flatpak ID installed -> ok; missing -> notFound; different name -> nameMismatch.
        let fp_ok = validate_app_path_for_os(
            raw,
            "io.github.CyberTimon.RapidRAW",
            TargetOs::Linux,
            &|id| id == "io.github.CyberTimon.RapidRAW",
        );
        assert!(fp_ok.ok);
        assert_eq!(
            fp_ok.resolved_path.as_deref(),
            Some("io.github.CyberTimon.RapidRAW")
        );
        assert_eq!(fp_ok.warning, None);

        let fp_mismatch =
            validate_app_path_for_os(raw, "org.other.SomeApp", TargetOs::Linux, &|_| true);
        assert!(fp_mismatch.ok);
        assert_eq!(
            fp_mismatch.warning,
            Some(PathValidationWarning::NameMismatch)
        );

        let fp_missing = validate_app_path_for_os(
            raw,
            "io.github.CyberTimon.RapidRAW",
            TargetOs::Linux,
            &|_| false,
        );
        assert!(!fp_missing.ok);
        assert_eq!(fp_missing.error, Some(PathValidationError::NotFound));
    }

    #[test]
    fn rejects_path_traversal_in_macos_plist() {
        let dir = tempdir().unwrap();
        let bundle = create_macos_bundle(dir.path(), "Evil.app", "../outside", true);
        assert_eq!(read_macos_bundle_executable(&bundle), None);
    }

    #[test]
    fn path_to_store_preserves_macos_bundle_and_rejects_invalid() {
        let dir = tempdir().unwrap();
        let raw = find_app(AppId::Raw);
        let bundle = create_macos_bundle(dir.path(), "RapidRAW.app", "RapidRAW", true);
        let valid =
            validate_app_path_for_os(raw, bundle.to_str().unwrap(), TargetOs::MacOs, &|_| false);
        let stored = path_to_store(bundle.to_str().unwrap(), &valid).unwrap();
        assert!(stored.ends_with("RapidRAW.app"));

        let invalid = PathValidation::error(PathValidationError::NotFound);
        assert_eq!(path_to_store("/missing", &invalid), None);
    }

    #[test]
    fn resolves_preferred_helper_binary_or_falls_back() {
        let dir = tempdir().unwrap();
        let helper = dir.path().join("helper-bin");
        fs::write(&helper, b"#!/bin/sh\n").unwrap();
        make_executable(&helper);
        let helper_str = helper.to_str().unwrap();

        assert_eq!(
            resolve_helper_binary(
                &["/definitely/missing/helper", helper_str],
                "fallback-tool",
                TargetOs::Linux,
            ),
            helper
        );
        assert_eq!(
            resolve_helper_binary(
                &["/definitely/missing/helper"],
                "fallback-tool",
                TargetOs::Linux,
            ),
            PathBuf::from("fallback-tool")
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_non_utf8_paths_cleanly() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;

        let valid = Path::new("/tmp/RapidRAW");
        assert_eq!(path_to_utf8_string(valid).as_deref(), Some("/tmp/RapidRAW"));

        let invalid = Path::new(OsStr::from_bytes(b"/tmp/RapidRAW-\xff"));
        assert_eq!(path_to_utf8_string(invalid), None);
    }

    #[cfg(unix)]
    #[test]
    fn runs_command_with_timeout_and_bounds_stdout() {
        let mut fast = Command::new("/bin/sh");
        fast.args(["-c", "printf hello"]);
        let output = run_command_with_timeout(&mut fast, Duration::from_secs(2), 64).unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"hello");

        let mut bounded = Command::new("/bin/sh");
        bounded.args(["-c", "printf 0123456789"]);
        let bounded_out =
            run_command_with_timeout(&mut bounded, Duration::from_secs(2), 4).unwrap();
        assert_eq!(bounded_out.stdout, b"0123");

        let mut slow = Command::new("/bin/sh");
        slow.args(["-c", "sleep 5"]);
        let start = Instant::now();
        let timed_out = run_command_with_timeout(&mut slow, Duration::from_millis(80), 64);
        assert!(timed_out.is_none());
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}
