import { create } from 'zustand';

import { clearAppPath, detectApps, launchApp, openGetUrl, setAppPath } from '../lib/tauri';
import type {
  AppErrorPayload,
  AppId,
  AppStatus,
  RunState,
  RunStateChangedEvent,
} from '../types/apps';

export type OpenMenu = {
  id: AppId;
  kind: 'setup' | 'more';
};

function extractErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as Partial<AppErrorPayload>).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return 'unknown';
}

interface AppsState {
  apps: AppStatus[];
  scanning: boolean;
  initialized: boolean;
  errorCode: string | null;
  launchFailedAppName: string | null;
  openMenu: OpenMenu | null;
  pathDialogAppId: AppId | null;
  detect: () => Promise<void>;
  saveAppPath: (id: AppId, path: string) => Promise<boolean>;
  resetAppPath: (id: AppId) => Promise<void>;
  launch: (id: AppId) => Promise<void>;
  openGet: (id: AppId) => Promise<void>;
  applyRunStateEvent: (event: RunStateChangedEvent) => void;
  setOpenMenu: (menu: OpenMenu | null) => void;
  toggleMenu: (id: AppId, kind: 'setup' | 'more') => void;
  closeMenu: () => void;
  openPathDialog: (id: AppId) => void;
  closePathDialog: () => void;
  setRunState: (id: AppId, runState: RunState) => void;
  updateAppStatus: (status: AppStatus) => void;
  dismissError: () => void;
}

export const useAppsStore = create<AppsState>((set, get) => ({
  apps: [],
  scanning: false,
  initialized: false,
  errorCode: null,
  launchFailedAppName: null,
  openMenu: null,
  pathDialogAppId: null,

  detect: async () => {
    if (get().scanning) {
      return;
    }
    set({ scanning: true, errorCode: null });
    try {
      const detected = await detectApps();
      const previousStates = new Map(get().apps.map((app) => [app.id, app.runState]));
      const merged = detected.map((app) => ({
        ...app,
        runState: app.installed
          ? app.runState !== 'idle'
            ? app.runState
            : (previousStates.get(app.id) ?? 'idle')
          : 'idle',
      }));
      set({ apps: merged, scanning: false, initialized: true });
    } catch (error) {
      set({
        scanning: false,
        initialized: true,
        errorCode: extractErrorCode(error),
      });
    }
  },

  saveAppPath: async (id, path) => {
    set({ errorCode: null });
    try {
      const updated = await setAppPath(id, path);
      set((state) => ({
        apps: state.apps.map((app) => (app.id === updated.id ? updated : app)),
        pathDialogAppId: null,
      }));
      return true;
    } catch (error) {
      set({ errorCode: extractErrorCode(error) });
      return false;
    }
  },

  resetAppPath: async (id) => {
    set({ errorCode: null });
    try {
      const updated = await clearAppPath(id);
      set((state) => ({
        apps: state.apps.map((app) => (app.id === updated.id ? updated : app)),
        openMenu: null,
        pathDialogAppId: null,
      }));
    } catch (error) {
      set({ errorCode: extractErrorCode(error) });
    }
  },

  launch: async (id) => {
    const target = get().apps.find((app) => app.id === id);
    if (!target || !target.installed || target.runState === 'launching') {
      return;
    }

    const wasIdle = target.runState === 'idle';
    set((state) => ({
      openMenu: null,
      errorCode: null,
      launchFailedAppName: null,
      apps: wasIdle
        ? state.apps.map((app) => (app.id === id ? { ...app, runState: 'launching' } : app))
        : state.apps,
    }));

    try {
      await launchApp(id);
    } catch {
      set((state) => ({
        launchFailedAppName: target.name,
        apps: wasIdle
          ? state.apps.map((app) => (app.id === id ? { ...app, runState: 'idle' } : app))
          : state.apps,
      }));
    }
  },

  openGet: async (id) => {
    set({ errorCode: null });
    try {
      await openGetUrl(id);
    } catch (error) {
      set({ errorCode: extractErrorCode(error) });
    }
  },

  applyRunStateEvent: (event) =>
    set((state) => {
      const failedName = event.launchFailed
        ? (state.apps.find((app) => app.id === event.id)?.name ?? state.launchFailedAppName)
        : state.launchFailedAppName;
      return {
        launchFailedAppName: failedName,
        apps: state.apps.map((app) =>
          app.id === event.id ? { ...app, runState: event.runState } : app,
        ),
      };
    }),

  setOpenMenu: (menu) => set({ openMenu: menu }),

  toggleMenu: (id, kind) => {
    const current = get().openMenu;
    if (current && current.id === id && current.kind === kind) {
      set({ openMenu: null });
    } else {
      set({ openMenu: { id, kind } });
    }
  },

  closeMenu: () => set({ openMenu: null }),

  openPathDialog: (id) => set({ openMenu: null, pathDialogAppId: id }),

  closePathDialog: () => set({ pathDialogAppId: null }),

  setRunState: (id, runState) =>
    set((state) => ({
      apps: state.apps.map((app) => (app.id === id ? { ...app, runState } : app)),
    })),

  updateAppStatus: (status) =>
    set((state) => ({
      apps: state.apps.map((app) => (app.id === status.id ? status : app)),
    })),

  dismissError: () => set({ errorCode: null, launchFailedAppName: null }),
}));
