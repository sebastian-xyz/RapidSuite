export type AppId = 'ready' | 'select' | 'locate' | 'raw' | 'timelapse';
export type RunState = 'idle' | 'launching' | 'running';
export type Language = 'de' | 'en';
export type Theme = 'light' | 'dark';

export type SearchedLocation =
  | { kind: 'path'; value: string }
  | { kind: 'envPath' | 'windowsRegistry' | 'spotlight' | 'flatpak' | 'desktopFiles' };

export interface AppStatus {
  id: AppId;
  name: string;
  optional: boolean;
  getUrl: string | null;
  installed: boolean;
  path: string | null;
  customPath: string | null;
  source: 'manual' | 'auto' | null;
  searched: SearchedLocation[];
  runState: RunState;
}

export interface PathValidation {
  ok: boolean;
  resolvedPath: string | null;
  error: 'notFound' | 'notExecutable' | null;
  warning: 'nameMismatch' | null;
}

export interface Settings {
  language: Language | null;
  minimizeAfterLaunch: boolean;
  theme: Theme | null;
}

export interface SettingsResponse {
  settings: Settings;
  configCorrupted: boolean;
  configReadError?: boolean;
  configBackupFailed?: boolean;
}

export interface AppErrorPayload {
  code: string;
  message: string;
}

export interface RunStateChangedEvent {
  id: AppId;
  runState: RunState;
  launchFailed: boolean;
}
