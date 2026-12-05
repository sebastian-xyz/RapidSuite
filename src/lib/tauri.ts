import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open } from '@tauri-apps/plugin-dialog';

import type {
  AppId,
  AppStatus,
  PathValidation,
  RunStateChangedEvent,
  Settings,
  SettingsResponse,
} from '../types/apps';

export type ResizeDirection =
  'East' | 'North' | 'NorthEast' | 'NorthWest' | 'South' | 'SouthEast' | 'SouthWest' | 'West';

const RUN_STATE_EVENT = 'app-run-state-changed';

const DEFAULT_SETTINGS: Settings = {
  language: null,
  minimizeAfterLaunch: true,
  theme: null,
};

/** Returns true when running inside a Tauri WebView runtime. */
export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** Detects all five workflow apps in parallel via the Rust backend. */
export async function detectApps(): Promise<AppStatus[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<AppStatus[]>('detect_apps');
}

/** Validates a manually selected path or Flatpak ID without saving it. */
export async function validateAppPath(id: AppId, path: string): Promise<PathValidation> {
  if (!isTauriRuntime()) {
    return { ok: false, resolvedPath: null, error: 'notFound', warning: null };
  }
  return invoke<PathValidation>('validate_app_path', { id, path });
}

/** Validates and persists a manual executable path or Flatpak ID in `config.json`. */
export async function setAppPath(id: AppId, path: string): Promise<AppStatus> {
  return invoke<AppStatus>('set_app_path', { id, path });
}

/** Clears a manual path override for an app and re-runs auto-detection. */
export async function clearAppPath(id: AppId): Promise<AppStatus> {
  return invoke<AppStatus>('clear_app_path', { id });
}

/** Launches (or brings to front) an ecosystem app by its registry ID. */
export async function launchApp(id: AppId): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke('launch_app', { id });
}

/** Opens the static registry download URL for an app in the default browser. */
export async function openGetUrl(id: AppId): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke('open_get_url', { id });
}

/** Subscribes to backend process-watcher run-state change events. */
export async function listenRunStateChanged(
  handler: (event: RunStateChangedEvent) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<RunStateChangedEvent>(RUN_STATE_EVENT, (event) => {
    handler(event.payload);
  });
}

/** Opens the native OS file picker to choose an executable file or app bundle. */
export async function pickExecutableFile(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const selected = await open({
    multiple: false,
    directory: false,
  });
  return typeof selected === 'string' ? selected : null;
}

/** Loads persisted settings from the Rust backend. */
export async function getSettings(): Promise<SettingsResponse> {
  if (!isTauriRuntime()) {
    return { settings: DEFAULT_SETTINGS, configCorrupted: false };
  }
  return invoke<SettingsResponse>('get_settings');
}

/** Saves updated settings atomically via the Rust backend. */
export async function setSettings(settings: Settings): Promise<Settings> {
  if (!isTauriRuntime()) {
    return settings;
  }
  return invoke<Settings>('set_settings', { settings });
}

/** Reveals the main window after initial UI hydration. */
export async function showMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().show();
}

/** Minimizes the main launcher window. */
export async function minimizeMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().minimize();
}

/** Closes the main launcher window. */
export async function closeMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().close();
}

/** Starts a native window resize drag from a frameless window edge or corner. */
export async function startWindowResizeDragging(direction: ResizeDirection): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().startResizeDragging(direction);
}
