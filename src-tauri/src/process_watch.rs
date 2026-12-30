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
    pub flatpak_id: Option<String>,
    pub is_sandboxed: bool,
    pub spawned_pid: Option<u32>,
}

impl WatchTarget {
    /// Builds a `WatchTarget` from an app definition and its detected/manual stored path.
    pub fn new(app: &'static AppDef, stored_path: String) -> Self {
        let flatpak_id = extract_flatpak_id(&stored_path);
        let is_flatpak = flatpak_id.is_some() || stored_path.contains("/flatpak/exports/bin/");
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
            flatpak_id,
            is_sandboxed: is_flatpak || is_appimage,
            spawned_pid: None,
        }
    }
}

fn extract_flatpak_id(stored_path: &str) -> Option<String> {
    if is_flatpak_id(stored_path) {
        return Some(stored_path.to_owned());
    }
    if stored_path.contains("/flatpak/exports/bin/") {
        let file_name = Path::new(stored_path)
            .file_name()
            .and_then(|name| name.to_str())?;
        if is_flatpak_id(file_name) {
            return Some(file_name.to_owned());
        }
    }
    None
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
    if let Some(expected_pid) = target.spawned_pid {
        if proc_info.pid == expected_pid {
            return true;
        }
    }

    if let (Some(ref target_exe), Some(ref proc_exe)) = (&target.resolved_exe, &proc_info.exe) {
        if paths_equal(target_exe, proc_exe) {
            return true;
        }
    }

    if target.flatpak_id.is_some() && !is_flatpak_id(&target.stored_path) {
        if let Some(ref proc_exe) = proc_info.exe {
            if paths_equal(Path::new(&target.stored_path), proc_exe) {
                return true;
            }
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
        if let Some(ref flatpak_id) = target.flatpak_id {
            if flatpak_cmd_matches(proc_info, flatpak_id) {
                return true;
            }
        } else if proc_info
            .cmd
            .first()
            .is_some_and(|arg| arg == &target.stored_path)
        {
            return true;
        }
    }

    false
}

fn flatpak_cmd_matches(proc_info: &ProcessSnapshot, flatpak_id: &str) -> bool {
    if !is_flatpak_runtime_process(proc_info, flatpak_id) {
        return false;
    }

    if proc_info
        .cmd
        .iter()
        .any(|arg| arg.strip_prefix("--app-id=") == Some(flatpak_id))
    {
        return true;
    }

    let first_is_flatpak = proc_info
        .cmd
        .first()
        .and_then(|arg| Path::new(arg).file_name())
        .and_then(|name| name.to_str())
        .is_some_and(|name| name == "flatpak");

    if first_is_flatpak {
        let Some(run_idx) = proc_info.cmd.iter().position(|arg| arg == "run") else {
            return false;
        };
        return proc_info.cmd[run_idx + 1..]
            .iter()
            .any(|arg| arg == flatpak_id);
    }

    proc_info.cmd.iter().any(|arg| arg == flatpak_id)
}

fn is_flatpak_runtime_process(proc_info: &ProcessSnapshot, flatpak_id: &str) -> bool {
    let matches_runtime_name = |name: &str| {
        matches!(
            name,
            "flatpak" | "bwrap" | "xdg-dbus-proxy" | "flatpak-session-helper" | "flatpak-portal"
        ) || name == flatpak_id
    };

    if matches_runtime_name(&proc_info.name) {
        return true;
    }

    if proc_info
        .exe
        .as_ref()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .is_some_and(matches_runtime_name)
    {
        return true;
    }

    proc_info
        .cmd
        .first()
        .and_then(|arg| Path::new(arg).file_name())
        .and_then(|n| n.to_str())
        .is_some_and(matches_runtime_name)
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
    generation: u64,
    last_status: Option<AppStatus>,
}

#[derive(Debug)]
struct WatcherInner {
    entries: HashMap<AppId, TrackedEntry>,
    window_minimized: bool,
    stopped: bool,
    healthy: bool,
}

impl Default for WatcherInner {
    fn default() -> Self {
        Self::new(true)
    }
}

impl WatcherInner {
    fn new(healthy: bool) -> Self {
        Self {
            entries: HashMap::new(),
            window_minimized: false,
            stopped: false,
            healthy,
        }
    }

    fn should_sleep_indefinitely(&self) -> bool {
        let has_targets = self.entries.values().any(|entry| entry.target.is_some());
        let any_launching = self
            .entries
            .values()
            .any(|entry| entry.state == RunState::Launching);
        !has_targets || (self.window_minimized && !any_launching)
    }

    fn snapshot_generations(&self) -> HashMap<AppId, u64> {
        self.entries
            .iter()
            .map(|(&id, entry)| (id, entry.generation))
            .collect()
    }

    fn advance_generation(&mut self, id: AppId) -> u64 {
        let entry = self.entries.entry(id).or_default();
        entry.generation = entry.generation.saturating_add(1);
        entry.generation
    }

    fn update_single(&mut self, mut status: AppStatus) -> AppStatus {
        let entry = self.entries.entry(status.id).or_default();
        if status.installed {
            if let Some(ref path) = status.path {
                let path_changed = entry
                    .target
                    .as_ref()
                    .is_some_and(|existing| existing.stored_path != *path);
                if path_changed {
                    entry.state = RunState::Idle;
                    entry.launching_since = None;
                    entry.target = Some(WatchTarget::new(status.id.definition(), path.clone()));
                } else if entry.target.is_none() {
                    entry.target = Some(WatchTarget::new(status.id.definition(), path.clone()));
                }
                status.run_state = entry.state;
            } else {
                entry.target = None;
                entry.state = RunState::Idle;
                entry.launching_since = None;
                status.run_state = RunState::Idle;
            }
        } else {
            entry.target = None;
            entry.state = RunState::Idle;
            entry.launching_since = None;
            status.run_state = RunState::Idle;
        }
        entry.last_status = Some(status.clone());
        status
    }

    fn update_single_if_current(
        &mut self,
        mut status: AppStatus,
        expected_generation: u64,
    ) -> AppStatus {
        let current_generation = self
            .entries
            .get(&status.id)
            .map_or(0, |entry| entry.generation);
        if expected_generation < current_generation {
            if let Some(entry) = self.entries.get(&status.id) {
                if let Some(mut newer) = entry.last_status.clone() {
                    newer.run_state = entry.state;
                    return newer;
                }
                status.run_state = entry.state;
            }
            return status;
        }
        self.update_single(status)
    }

    fn sync_all(&mut self, statuses: Vec<AppStatus>) -> Vec<AppStatus> {
        statuses
            .into_iter()
            .map(|status| self.update_single(status))
            .collect()
    }

    fn sync_all_if_current(
        &mut self,
        statuses: Vec<AppStatus>,
        snapshot_generations: &HashMap<AppId, u64>,
    ) -> Vec<AppStatus> {
        statuses
            .into_iter()
            .map(|status| {
                let expected = snapshot_generations.get(&status.id).copied().unwrap_or(0);
                self.update_single_if_current(status, expected)
            })
            .collect()
    }

    fn mark_launching(
        &mut self,
        id: AppId,
        stored_path: String,
        now: Instant,
    ) -> Option<RunStateChangedEvent> {
        if !self.healthy {
            return None;
        }
        let entry = self.entries.entry(id).or_default();
        let path_changed = entry
            .target
            .as_ref()
            .is_some_and(|existing| existing.stored_path != stored_path);
        if path_changed || entry.target.is_none() {
            if path_changed {
                entry.state = RunState::Idle;
                entry.launching_since = None;
            }
            entry.target = Some(WatchTarget::new(id.definition(), stored_path));
        }
        if entry.state == RunState::Idle {
            if let Some(ref mut target) = entry.target {
                target.spawned_pid = None;
            }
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

    fn record_spawned_pid(&mut self, id: AppId, expected_path: &str, pid: Option<u32>) {
        if let Some(entry) = self.entries.get_mut(&id) {
            if let Some(ref mut target) = entry.target {
                if target.stored_path == expected_path && entry.state != RunState::Idle {
                    target.spawned_pid = pid;
                }
            }
        }
    }

    fn cancel_launching(&mut self, id: AppId, expected_path: &str) -> Option<RunStateChangedEvent> {
        let entry = self.entries.get_mut(&id)?;
        if entry.state != RunState::Launching {
            return None;
        }
        if entry
            .target
            .as_ref()
            .is_some_and(|target| target.stored_path != expected_path)
        {
            return None;
        }
        entry.state = RunState::Idle;
        entry.launching_since = None;
        if let Some(ref mut target) = entry.target {
            target.spawned_pid = None;
        }
        Some(RunStateChangedEvent {
            id,
            run_state: RunState::Idle,
            launch_failed: false,
        })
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
            let Some(ref mut target) = entry.target else {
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
            if transition.next_state == RunState::Idle {
                target.spawned_pid = None;
            }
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
    ///
    /// Initializes `sysinfo::System` synchronously before spawning the background loop so
    /// initialization failures mark the watcher unhealthy instead of leaving launches stuck.
    pub fn start<F>(app_handle: AppHandle, should_minimize_after_launch: F) -> Self
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        match System::new() {
            Ok(system) => {
                let shared = Arc::new((Mutex::new(WatcherInner::new(true)), Condvar::new()));
                let thread_shared = Arc::clone(&shared);
                let spawn_res = std::thread::Builder::new()
                    .name("process-watcher".to_owned())
                    .spawn(move || {
                        run_watch_loop(
                            system,
                            thread_shared,
                            app_handle,
                            should_minimize_after_launch,
                        );
                    });
                if let Err(err) = spawn_res {
                    log::error!("Failed to spawn process watcher thread: {err}");
                    if let Ok(mut inner) = shared.0.lock() {
                        inner.healthy = false;
                    }
                }
                Self { shared }
            }
            Err(err) => {
                log::error!("Failed to initialize sysinfo process watcher: {err}");
                let shared = Arc::new((Mutex::new(WatcherInner::new(false)), Condvar::new()));
                Self { shared }
            }
        }
    }

    /// Returns true if the background process watcher initialized and is active.
    pub fn is_healthy(&self) -> bool {
        self.shared
            .0
            .lock()
            .map(|inner| inner.healthy)
            .unwrap_or(false)
    }

    /// Snapshots current per-app generation counters before starting an async detection pass.
    pub fn snapshot_generations(&self) -> HashMap<AppId, u64> {
        self.shared
            .0
            .lock()
            .map(|inner| inner.snapshot_generations())
            .unwrap_or_default()
    }

    /// Advances the generation counter for `id` when its configured path changes.
    pub fn advance_generation(&self, id: AppId) -> u64 {
        self.shared
            .0
            .lock()
            .map(|mut inner| inner.advance_generation(id))
            .unwrap_or(0)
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

    /// Synchronizes watched targets only for apps whose generation has not advanced since `snapshot_generations`.
    pub fn sync_targets_if_current(
        &self,
        statuses: Vec<AppStatus>,
        snapshot_generations: &HashMap<AppId, u64>,
    ) -> Vec<AppStatus> {
        let (lock, cvar) = &*self.shared;
        let Ok(mut inner) = lock.lock() else {
            return statuses;
        };
        let updated = inner.sync_all_if_current(statuses, snapshot_generations);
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

    /// Updates the watched target for a single app only if `expected_generation` is still current.
    pub fn update_target_if_current(
        &self,
        status: AppStatus,
        expected_generation: u64,
    ) -> AppStatus {
        let (lock, cvar) = &*self.shared;
        let Ok(mut inner) = lock.lock() else {
            return status;
        };
        let updated = inner.update_single_if_current(status, expected_generation);
        cvar.notify_all();
        updated
    }

    /// Marks an app as `launching` (unless already `running` or watcher unhealthy), wakes polling,
    /// and emits an event. Returns `true` if this call transitioned the app into `launching`.
    pub fn mark_launching(&self, app_handle: &AppHandle, id: AppId, stored_path: String) -> bool {
        let (lock, cvar) = &*self.shared;
        let emit_event = lock.lock().ok().and_then(|mut inner| {
            let ev = inner.mark_launching(id, stored_path, Instant::now());
            if ev.is_some() {
                cvar.notify_all();
            }
            ev
        });
        if let Some(payload) = emit_event {
            let _ = app_handle.emit(RUN_STATE_EVENT, payload);
            return true;
        }
        false
    }

    /// Associates a direct-spawned child PID with the watched target and wakes polling.
    pub fn record_spawned_pid(&self, id: AppId, expected_path: &str, pid: Option<u32>) {
        let (lock, cvar) = &*self.shared;
        if let Ok(mut inner) = lock.lock() {
            inner.record_spawned_pid(id, expected_path, pid);
            cvar.notify_all();
        }
    }

    /// Rolls back a `launching` state to `idle` if spawning failed and emits the reset event.
    pub fn cancel_launching(&self, app_handle: &AppHandle, id: AppId, expected_path: &str) {
        let (lock, cvar) = &*self.shared;
        let emit_event = lock.lock().ok().and_then(|mut inner| {
            let ev = inner.cancel_launching(id, expected_path);
            if ev.is_some() {
                cvar.notify_all();
            }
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
    mut system: System,
    shared: Arc<(Mutex<WatcherInner>, Condvar)>,
    app_handle: AppHandle,
    should_minimize_after_launch: F,
) where
    F: Fn() -> bool + Send + Sync + 'static,
{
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
                match main_window.minimize() {
                    Ok(()) => {
                        if let Ok(mut guard) = shared.0.lock() {
                            guard.set_minimized(true);
                        }
                    }
                    Err(err) => {
                        log::warn!("Failed to minimize main window after launch: {err}");
                    }
                }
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

    #[test]
    fn generation_tracking_prevents_stale_detection_from_overwriting_newer_path() {
        let mut inner = WatcherInner::default();

        // detect_apps snapshots generations (all 0) before spawning blocking detection
        let snapshot_gens = inner.snapshot_generations();

        // While detect_apps is in flight, set_app_path updates Raw to a newer path
        let newer_gen = inner.advance_generation(AppId::Raw);
        assert_eq!(newer_gen, 1);
        let newer_status = sample_status(AppId::Raw, Some("/opt/new/RapidRAW"));
        let applied = inner.update_single_if_current(newer_status.clone(), newer_gen);
        assert_eq!(applied.path.as_deref(), Some("/opt/new/RapidRAW"));

        // Stale detect_apps finishes later with the old path for Raw and fresh path for Ready
        let stale_results = vec![
            sample_status(AppId::Ready, Some("/usr/bin/RapidReady")),
            sample_status(AppId::Raw, Some("/usr/bin/old-RapidRAW")),
        ];
        let synced = inner.sync_all_if_current(stale_results, &snapshot_gens);

        // Ready (unchanged generation) is updated, while Raw keeps its newer path
        assert_eq!(synced[0].path.as_deref(), Some("/usr/bin/RapidReady"));
        assert_eq!(synced[1].path.as_deref(), Some("/opt/new/RapidRAW"));
        assert_eq!(
            inner
                .entries
                .get(&AppId::Raw)
                .and_then(|e| e.target.as_ref())
                .map(|t| t.stored_path.as_str()),
            Some("/opt/new/RapidRAW")
        );

        // An even older update_single_if_current also does not overwrite the newer target
        let stale_single = inner
            .update_single_if_current(sample_status(AppId::Raw, Some("/usr/bin/even-older")), 0);
        assert_eq!(stale_single.path.as_deref(), Some("/opt/new/RapidRAW"));
    }

    #[test]
    fn changing_target_path_resets_stale_running_and_launching_state() {
        let mut inner = WatcherInner::default();
        let t0 = Instant::now();
        inner.update_single(sample_status(AppId::Raw, Some("/usr/bin/RapidRAW")));
        inner.mark_launching(AppId::Raw, "/usr/bin/RapidRAW".to_owned(), t0);

        let running_snaps = vec![ProcessSnapshot {
            pid: 55,
            name: "RapidRAW".to_owned(),
            exe: Some(PathBuf::from("/usr/bin/RapidRAW")),
            cmd: vec!["/usr/bin/RapidRAW".to_owned()],
        }];
        let (events, _) = inner.apply_tick(999, &running_snaps, t0 + Duration::from_secs(1));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].run_state, RunState::Running);

        // Re-detecting the SAME path keeps Running state
        let same_path = inner.update_single(sample_status(AppId::Raw, Some("/usr/bin/RapidRAW")));
        assert_eq!(same_path.run_state, RunState::Running);

        // Changing to a DIFFERENT path resets state to Idle
        let changed = inner.update_single(sample_status(AppId::Raw, Some("/opt/alt/RapidRAW")));
        assert_eq!(changed.run_state, RunState::Idle);
    }

    #[test]
    fn launch_rollback_and_spawned_pid_matching_work_cleanly() {
        let mut inner = WatcherInner::default();
        let t0 = Instant::now();

        // Mark launching before spawn, then roll back when spawn fails
        let launch_ev = inner.mark_launching(AppId::Raw, "/usr/bin/RapidRAW".to_owned(), t0);
        assert_eq!(
            launch_ev,
            Some(RunStateChangedEvent {
                id: AppId::Raw,
                run_state: RunState::Launching,
                launch_failed: false,
            })
        );
        let cancel_ev = inner.cancel_launching(AppId::Raw, "/usr/bin/RapidRAW");
        assert_eq!(
            cancel_ev,
            Some(RunStateChangedEvent {
                id: AppId::Raw,
                run_state: RunState::Idle,
                launch_failed: false,
            })
        );
        assert_eq!(inner.entries[&AppId::Raw].state, RunState::Idle);

        // Second launch succeeds with direct child PID -> matches by exact PID even without exe path
        inner.mark_launching(AppId::Raw, "/usr/bin/RapidRAW".to_owned(), t0);
        inner.record_spawned_pid(AppId::Raw, "/usr/bin/RapidRAW", Some(4242));

        let pid_only_snap = vec![ProcessSnapshot {
            pid: 4242,
            name: "other-wrapper-name".to_owned(),
            exe: None,
            cmd: vec![],
        }];
        let (events, became_running) =
            inner.apply_tick(999, &pid_only_snap, t0 + Duration::from_secs(1));
        assert!(became_running);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].run_state, RunState::Running);

        // Once exited, spawned_pid is cleared so PID reuse does not false-match
        let (exit_events, _) = inner.apply_tick(999, &[], t0 + Duration::from_secs(5));
        assert_eq!(exit_events.len(), 1);
        assert_eq!(exit_events[0].run_state, RunState::Idle);
        assert_eq!(
            inner.entries[&AppId::Raw]
                .target
                .as_ref()
                .and_then(|t| t.spawned_pid),
            None
        );
        let (reuse_events, _) = inner.apply_tick(999, &pid_only_snap, t0 + Duration::from_secs(6));
        assert!(reuse_events.is_empty());
    }

    #[test]
    fn unhealthy_watcher_does_not_enter_launching_state() {
        let mut inner = WatcherInner::new(false);
        let ev = inner.mark_launching(AppId::Raw, "/usr/bin/RapidRAW".to_owned(), Instant::now());
        assert_eq!(ev, None);
        assert!(!inner.entries.contains_key(&AppId::Raw));
    }

    #[test]
    fn flatpak_matching_requires_exact_argument_and_rejects_substring_false_positives() {
        let raw = find_app(AppId::Raw);
        let fp_target = WatchTarget::new(raw, "io.github.CyberTimon.RapidRAW".to_owned());
        let export_target = WatchTarget::new(
            raw,
            "/var/lib/flatpak/exports/bin/io.github.CyberTimon.RapidRAW".to_owned(),
        );

        // Exact flatpak run argument matches both ID and export targets
        let flatpak_run = vec![ProcessSnapshot {
            pid: 201,
            name: "flatpak".to_owned(),
            exe: Some(PathBuf::from("/usr/bin/flatpak")),
            cmd: vec![
                "/usr/bin/flatpak".to_owned(),
                "run".to_owned(),
                "io.github.CyberTimon.RapidRAW".to_owned(),
            ],
        }];
        assert!(is_target_running(&fp_target, 999, &flatpak_run));
        assert!(is_target_running(&export_target, 999, &flatpak_run));

        // Exact --app-id= argument on bwrap matches
        let bwrap_app_id = vec![ProcessSnapshot {
            pid: 202,
            name: "bwrap".to_owned(),
            exe: Some(PathBuf::from("/usr/bin/bwrap")),
            cmd: vec![
                "bwrap".to_owned(),
                "--app-id=io.github.CyberTimon.RapidRAW".to_owned(),
            ],
        }];
        assert!(is_target_running(&fp_target, 999, &bwrap_app_id));

        // Export binary exe path matches
        let export_exe = vec![ProcessSnapshot {
            pid: 203,
            name: "sh".to_owned(),
            exe: Some(PathBuf::from(
                "/var/lib/flatpak/exports/bin/io.github.CyberTimon.RapidRAW",
            )),
            cmd: vec![],
        }];
        assert!(is_target_running(&export_target, 999, &export_exe));

        // Unrelated grep with the Flatpak ID as argument must NOT match
        let grep_proc = vec![ProcessSnapshot {
            pid: 204,
            name: "grep".to_owned(),
            exe: Some(PathBuf::from("/usr/bin/grep")),
            cmd: vec![
                "grep".to_owned(),
                "io.github.CyberTimon.RapidRAW".to_owned(),
            ],
        }];
        assert!(!is_target_running(&fp_target, 999, &grep_proc));
        assert!(!is_target_running(&export_target, 999, &grep_proc));

        // Substring suffix like RapidRAW2 must NOT match
        let suffix_proc = vec![ProcessSnapshot {
            pid: 205,
            name: "flatpak".to_owned(),
            exe: Some(PathBuf::from("/usr/bin/flatpak")),
            cmd: vec![
                "flatpak".to_owned(),
                "run".to_owned(),
                "io.github.CyberTimon.RapidRAW2".to_owned(),
            ],
        }];
        assert!(!is_target_running(&fp_target, 999, &suffix_proc));

        // `flatpak info <id>` (used by detection) must NOT count as running
        let info_proc = vec![ProcessSnapshot {
            pid: 206,
            name: "flatpak".to_owned(),
            exe: Some(PathBuf::from("/usr/bin/flatpak")),
            cmd: vec![
                "flatpak".to_owned(),
                "info".to_owned(),
                "io.github.CyberTimon.RapidRAW".to_owned(),
            ],
        }];
        assert!(!is_target_running(&fp_target, 999, &info_proc));
    }
}
