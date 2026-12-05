//! Demand-driven process monitoring via `sysinfo` with automatic launch timeout and minimization.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::{AppHandle, Emitter, Manager};

use crate::detect::{AppStatus, RunState};
use crate::registry::{matches_app_name, AppDef, AppId};
use crate::validate::{is_flatpak_id, read_macos_bundle_executable};

/// Polling interval while the launcher window is visible or an app is launching.
pub const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// Maximum time an app may remain in `launching` before reverting to `idle` with an error.
pub const LAUNCH_TIMEOUT: Duration = Duration::from_secs(10);
/// Tauri event name emitted whenever an app's run state changes.
pub const RUN_STATE_EVENT: &str = "app-run-state-changed";

/// Event payload emitted to the frontend on `app-run-state-changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStateChangedEvent {
    pub id: AppId,
    pub run_state: RunState,
    pub launch_failed: bool,
}

/// Lightweight snapshot of a running OS process for testable matching.
#[derive(Debug, Clone)]
pub struct ProcessSnapshot {
    pub pid: u32,
    pub name: String,
    pub exe: Option<PathBuf>,
    pub cmd: Vec<String>,
}

/// Resolved process-matching metadata for one installed workflow app.
#[derive(Debug, Clone)]
pub struct WatchTarget {
    pub app: &'static AppDef,
    pub stored_path: String,
    pub resolved_exe: Option<PathBuf>,
    pub is_sandboxed: bool,
}

impl WatchTarget {
    /// Builds a `WatchTarget` from an app definition and its detected/manual stored path.
    pub fn new(app: &'static AppDef, stored_path: String) -> Self {
        let is_flatpak =
            is_flatpak_id(&stored_path) || stored_path.contains("/flatpak/exports/bin/");
        let is_appimage = Path::new(&stored_path)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("appimage"));

        let resolved_exe = if is_flatpak_id(&stored_path) {
            None
        } else {
            let path = Path::new(&stored_path);
            let binary_path = if path.is_dir()
                && path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
            {
                read_macos_bundle_executable(path)
            } else {
                Some(path.to_path_buf())
            };
            binary_path.map(|p| std::fs::canonicalize(&p).unwrap_or(p))
        };

        Self {
            app,
            stored_path,
            resolved_exe,
            is_sandboxed: is_flatpak || is_appimage,
        }
    }
}

/// Pure transition outcome for one monitored app on a polling tick.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StateTransition {
    pub next_state: RunState,
    pub next_launching_since: Option<Instant>,
    pub changed: bool,
    pub launch_failed: bool,
    pub became_running_from_launch: bool,
}

/// Evaluates the next `RunState` from the current state, launch timer, and process check.
pub fn evaluate_transition(
    current: RunState,
    launching_since: Option<Instant>,
    is_running: bool,
    now: Instant,
    timeout: Duration,
) -> StateTransition {
    match current {
        RunState::Idle => StateTransition {
            next_state: if is_running {
                RunState::Running
            } else {
                RunState::Idle
            },
            next_launching_since: None,
            changed: is_running,
            launch_failed: false,
            became_running_from_launch: false,
        },
        RunState::Launching => {
            if is_running {
                StateTransition {
                    next_state: RunState::Running,
                    next_launching_since: None,
                    changed: true,
                    launch_failed: false,
                    became_running_from_launch: true,
                }
            } else if launching_since.is_some_and(|started| now.duration_since(started) >= timeout)
            {
                StateTransition {
                    next_state: RunState::Idle,
                    next_launching_since: None,
                    changed: true,
                    launch_failed: true,
                    became_running_from_launch: false,
                }
            } else {
                StateTransition {
                    next_state: RunState::Launching,
                    next_launching_since: launching_since,
                    changed: false,
                    launch_failed: false,
                    became_running_from_launch: false,
                }
            }
        }
        RunState::Running => StateTransition {
            next_state: if is_running {
                RunState::Running
            } else {
                RunState::Idle
            },
            next_launching_since: None,
            changed: !is_running,
            launch_failed: false,
            became_running_from_launch: false,
        },
    }
}

/// Checks whether any process in `snapshots` corresponds to `target`, skipping `own_pid`.
pub fn is_target_running(
    target: &WatchTarget,
    own_pid: u32,
    snapshots: &[ProcessSnapshot],
) -> bool {
    snapshots.iter().any(|proc_info| {
        if proc_info.pid == own_pid {
            return false;
        }
        process_matches_target(target, proc_info)
    })
}

fn process_matches_target(target: &WatchTarget, proc_info: &ProcessSnapshot) -> bool {
    if let (Some(ref target_exe), Some(ref proc_exe)) = (&target.resolved_exe, &proc_info.exe) {
        if paths_equal(target_exe, proc_exe) {
            return true;
        }
    }

    if target.is_sandboxed {
        if matches_app_name(target.app, &proc_info.name) {
            return true;
        }
        if let Some(exe_name) = proc_info
            .exe
            .as_ref()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
        {
            if matches_app_name(target.app, exe_name) {
                return true;
            }
        }
        if proc_info
            .cmd
            .iter()
            .any(|arg| arg.contains(&target.stored_path))
        {
            return true;
        }
    }

    false
}

fn paths_equal(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        a.to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

#[derive(Debug, Default)]
struct TrackedEntry {
    target: Option<WatchTarget>,
    state: RunState,
    launching_since: Option<Instant>,
}

#[derive(Debug, Default)]
struct WatcherInner {
    entries: HashMap<AppId, TrackedEntry>,
    window_minimized: bool,
    stopped: bool,
}

impl WatcherInner {
    fn should_sleep_indefinitely(&self) -> bool {
        let has_targets = self.entries.values().any(|entry| entry.target.is_some());
        let any_launching = self
            .entries
            .values()
            .any(|entry| entry.state == RunState::Launching);
        !has_targets || (self.window_minimized && !any_launching)
    }

    fn update_single(&mut self, mut status: AppStatus) -> AppStatus {
        let entry = self.entries.entry(status.id).or_default();
        if status.installed {
            if let Some(ref path) = status.path {
                entry.target = Some(WatchTarget::new(status.id.definition(), path.clone()));
            }
            status.run_state = entry.state;
        } else {
            entry.target = None;
            entry.state = RunState::Idle;
            entry.launching_since = None;
            status.run_state = RunState::Idle;
        }
        status
    }

    fn sync_all(&mut self, statuses: Vec<AppStatus>) -> Vec<AppStatus> {
        statuses
            .into_iter()
            .map(|status| self.update_single(status))
            .collect()
    }

    fn mark_launching(
        &mut self,
        id: AppId,
        stored_path: String,
        now: Instant,
    ) -> Option<RunStateChangedEvent> {
        let entry = self.entries.entry(id).or_default();
        entry.target = Some(WatchTarget::new(id.definition(), stored_path));
        if entry.state == RunState::Idle {
            entry.state = RunState::Launching;
            entry.launching_since = Some(now);
            return Some(RunStateChangedEvent {
                id,
                run_state: RunState::Launching,
                launch_failed: false,
            });
        }
        None
    }

    fn apply_tick(
        &mut self,
        own_pid: u32,
        snapshots: &[ProcessSnapshot],
        now: Instant,
    ) -> (Vec<RunStateChangedEvent>, bool) {
        let mut events = Vec::new();
        let mut became_running = false;

        for (&id, entry) in &mut self.entries {
            let Some(ref target) = entry.target else {
                continue;
            };
            let running = is_target_running(target, own_pid, snapshots);
            let transition = evaluate_transition(
                entry.state,
                entry.launching_since,
                running,
                now,
                LAUNCH_TIMEOUT,
            );
            entry.state = transition.next_state;
            entry.launching_since = transition.next_launching_since;
            if transition.changed {
                events.push(RunStateChangedEvent {
                    id,
                    run_state: transition.next_state,
                    launch_failed: transition.launch_failed,
                });
            }
            if transition.became_running_from_launch {
                became_running = true;
            }
        }

        (events, became_running)
    }

    fn set_minimized(&mut self, minimized: bool) -> bool {
        let woke = self.window_minimized && !minimized;
        self.window_minimized = minimized;
        woke
    }
}

/// Coordinates background process monitoring and emits `app-run-state-changed` events.
#[derive(Clone)]
pub struct ProcessWatcher {
    shared: Arc<(Mutex<WatcherInner>, Condvar)>,
}

impl ProcessWatcher {
    /// Starts the demand-driven watcher thread attached to `app_handle`.
    pub fn start<F>(app_handle: AppHandle, should_minimize_after_launch: F) -> Self
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        let shared = Arc::new((Mutex::new(WatcherInner::default()), Condvar::new()));
        let thread_shared = Arc::clone(&shared);
        std::thread::spawn(move || {
            run_watch_loop(thread_shared, app_handle, should_minimize_after_launch);
        });
        Self { shared }
    }

    /// Synchronizes watched targets with a fresh detection pass and injects live `RunState`.
    pub fn sync_targets(&self, statuses: Vec<AppStatus>) -> Vec<AppStatus> {
        let (lock, cvar) = &*self.shared;
        let Ok(mut inner) = lock.lock() else {
            return statuses;
        };
        let updated = inner.sync_all(statuses);
        cvar.notify_all();
        updated
    }

    /// Updates the watched target for a single app after path changes.
    pub fn update_target(&self, status: AppStatus) -> AppStatus {
        let (lock, cvar) = &*self.shared;
        let Ok(mut inner) = lock.lock() else {
            return status;
        };
        let updated = inner.update_single(status);
        cvar.notify_all();
        updated
    }

    /// Marks an app as `launching` (unless already `running`), wakes polling, and emits an event.
    pub fn mark_launching(&self, app_handle: &AppHandle, id: AppId, stored_path: String) {
        let (lock, cvar) = &*self.shared;
        let emit_event = lock.lock().ok().and_then(|mut inner| {
            let ev = inner.mark_launching(id, stored_path, Instant::now());
            cvar.notify_all();
            ev
        });
        if let Some(payload) = emit_event {
            let _ = app_handle.emit(RUN_STATE_EVENT, payload);
        }
    }

    /// Updates whether the launcher window is minimized and wakes polling immediately on restore.
    pub fn set_window_minimized(&self, minimized: bool) {
        let (lock, cvar) = &*self.shared;
        if let Ok(mut inner) = lock.lock() {
            if inner.set_minimized(minimized) {
                cvar.notify_all();
            }
        }
    }
}

fn run_watch_loop<F>(
    shared: Arc<(Mutex<WatcherInner>, Condvar)>,
    app_handle: AppHandle,
    should_minimize_after_launch: F,
) where
    F: Fn() -> bool + Send + Sync + 'static,
{
    let mut system = match System::new() {
        Ok(sys) => sys,
        Err(err) => {
            log::error!("Failed to initialize sysinfo process watcher: {err}");
            return;
        }
    };
    let own_pid = std::process::id();

    loop {
        {
            let (lock, cvar) = &*shared;
            let Ok(mut guard) = lock.lock() else {
                return;
            };
            while !guard.stopped && guard.should_sleep_indefinitely() {
                let Ok(next_guard) = cvar.wait(guard) else {
                    return;
                };
                guard = next_guard;
            }
            if guard.stopped {
                return;
            }
        }

        let snapshots = collect_process_snapshots(&mut system);
        let (events, trigger_minimize) = {
            let (lock, _) = &*shared;
            let Ok(mut guard) = lock.lock() else {
                return;
            };
            guard.apply_tick(own_pid, &snapshots, Instant::now())
        };

        for event in events {
            let _ = app_handle.emit(RUN_STATE_EVENT, event);
        }

        if trigger_minimize && should_minimize_after_launch() {
            if let Some(main_window) = app_handle.get_webview_window("main") {
                let _ = main_window.minimize();
            }
            if let Ok(mut guard) = shared.0.lock() {
                guard.set_minimized(true);
            }
        }

        let (lock, cvar) = &*shared;
        let Ok(guard) = lock.lock() else {
            return;
        };
        if guard.stopped {
            return;
        }
        let _ = cvar.wait_timeout(guard, POLL_INTERVAL);
    }
}

fn collect_process_snapshots(system: &mut System) -> Vec<ProcessSnapshot> {
    let refresh = ProcessRefreshKind::nothing()
        .with_exe(UpdateKind::OnlyIfNotSet)
        .with_cmd(UpdateKind::OnlyIfNotSet);
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, refresh);

    system
        .processes()
        .iter()
        .map(|(pid, proc_info)| ProcessSnapshot {
            pid: pid.as_u32(),
            name: proc_info.name().to_string_lossy().into_owned(),
            exe: proc_info.exe().map(Path::to_path_buf),
            cmd: proc_info
                .cmd()
                .iter()
                .map(|part| part.to_string_lossy().into_owned())
                .collect(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::detect::PathSource;
    use crate::registry::find_app;

    fn sample_status(id: AppId, path: Option<&str>) -> AppStatus {
        let app = find_app(id);
        AppStatus {
            id,
            name: app.name.to_owned(),
            optional: app.optional,
            get_url: app.get_url.map(str::to_owned),
            installed: path.is_some(),
            path: path.map(str::to_owned),
            custom_path: None,
            source: path.map(|_| PathSource::Auto),
            searched: Vec::new(),
            run_state: RunState::Idle,
        }
    }

    #[test]
    fn transitions_through_idle_launching_running_and_timeout() {
        let t0 = Instant::now();

        let to_running = evaluate_transition(
            RunState::Launching,
            Some(t0),
            true,
            t0 + Duration::from_secs(2),
            LAUNCH_TIMEOUT,
        );
        assert_eq!(to_running.next_state, RunState::Running);
        assert!(to_running.changed);
        assert!(!to_running.launch_failed);
        assert!(to_running.became_running_from_launch);

        let still_launching = evaluate_transition(
            RunState::Launching,
            Some(t0),
            false,
            t0 + Duration::from_secs(4),
            LAUNCH_TIMEOUT,
        );
        assert_eq!(still_launching.next_state, RunState::Launching);
        assert!(!still_launching.changed);

        let timed_out = evaluate_transition(
            RunState::Launching,
            Some(t0),
            false,
            t0 + Duration::from_secs(11),
            LAUNCH_TIMEOUT,
        );
        assert_eq!(timed_out.next_state, RunState::Idle);
        assert!(timed_out.changed);
        assert!(timed_out.launch_failed);

        let exited = evaluate_transition(
            RunState::Running,
            None,
            false,
            t0 + Duration::from_secs(20),
            LAUNCH_TIMEOUT,
        );
        assert_eq!(exited.next_state, RunState::Idle);
        assert!(exited.changed);
        assert!(!exited.launch_failed);

        let external = evaluate_transition(RunState::Idle, None, true, t0, LAUNCH_TIMEOUT);
        assert_eq!(external.next_state, RunState::Running);
        assert!(external.changed);
        assert!(!external.became_running_from_launch);
    }

    #[test]
    fn matches_regular_binary_appimage_and_flatpak_while_ignoring_self_pid() {
        let raw = find_app(AppId::Raw);

        let bin_target = WatchTarget::new(raw, "/usr/bin/RapidRAW".to_owned());
        let snapshots = vec![ProcessSnapshot {
            pid: 42,
            name: "RapidRAW".to_owned(),
            exe: Some(PathBuf::from("/usr/bin/RapidRAW")),
            cmd: vec!["/usr/bin/RapidRAW".to_owned()],
        }];
        assert!(is_target_running(&bin_target, 999, &snapshots));
        assert!(!is_target_running(&bin_target, 42, &snapshots));

        let ai_target = WatchTarget::new(
            raw,
            "/home/user/Applications/RapidRAW-1.4.AppImage".to_owned(),
        );
        let ai_snapshots = vec![ProcessSnapshot {
            pid: 100,
            name: "RapidRAW".to_owned(),
            exe: Some(PathBuf::from("/tmp/.mount_RapidR12345/usr/bin/RapidRAW")),
            cmd: vec!["/tmp/.mount_RapidR12345/usr/bin/RapidRAW".to_owned()],
        }];
        assert!(is_target_running(&ai_target, 999, &ai_snapshots));

        let fp_target = WatchTarget::new(raw, "io.github.CyberTimon.RapidRAW".to_owned());
        let fp_snapshots = vec![ProcessSnapshot {
            pid: 200,
            name: "bwrap".to_owned(),
            exe: Some(PathBuf::from("/usr/bin/bwrap")),
            cmd: vec![
                "flatpak".to_owned(),
                "run".to_owned(),
                "io.github.CyberTimon.RapidRAW".to_owned(),
            ],
        }];
        assert!(is_target_running(&fp_target, 999, &fp_snapshots));
    }

    #[test]
    fn watcher_inner_tracks_targets_minimized_sleep_and_ticks() {
        let mut inner = WatcherInner::default();
        assert!(inner.should_sleep_indefinitely());

        let synced = inner.sync_all(vec![
            sample_status(AppId::Raw, Some("/usr/bin/RapidRAW")),
            sample_status(AppId::Timelapse, None),
        ]);
        assert_eq!(synced.len(), 2);
        assert!(!inner.should_sleep_indefinitely());

        // Minimizing stops polling when nothing is launching
        assert!(!inner.set_minimized(true));
        assert!(inner.should_sleep_indefinitely());

        // Launching wakes polling even while minimized
        let t0 = Instant::now();
        let ev = inner.mark_launching(AppId::Raw, "/usr/bin/RapidRAW".to_owned(), t0);
        assert_eq!(
            ev,
            Some(RunStateChangedEvent {
                id: AppId::Raw,
                run_state: RunState::Launching,
                launch_failed: false,
            })
        );
        assert!(!inner.should_sleep_indefinitely());

        // Process appears -> Running + triggers minimize flag
        let snaps = vec![ProcessSnapshot {
            pid: 77,
            name: "RapidRAW".to_owned(),
            exe: Some(PathBuf::from("/usr/bin/RapidRAW")),
            cmd: vec![],
        }];
        let (events, became_running) = inner.apply_tick(999, &snaps, t0 + Duration::from_secs(1));
        assert!(became_running);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].run_state, RunState::Running);

        // Restoring window signals wakeup
        assert!(inner.set_minimized(false));
        assert!(!inner.should_sleep_indefinitely());

        // Clearing an app resets its run state to Idle
        let cleared = inner.update_single(sample_status(AppId::Raw, None));
        assert_eq!(cleared.run_state, RunState::Idle);
    }

    #[test]
    fn collects_live_process_snapshots_from_sysinfo() {
        let mut system = System::new().unwrap();
        let snaps = collect_process_snapshots(&mut system);
        assert!(!snaps.is_empty());
        assert!(snaps.iter().any(|p| p.pid == std::process::id()));
    }
}
