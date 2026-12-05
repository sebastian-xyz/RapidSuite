import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as tauri from '../lib/tauri';
import type { AppStatus } from '../types/apps';
import { useAppsStore } from './appsStore';

vi.mock('../lib/tauri', () => ({
  detectApps: vi.fn(),
  setAppPath: vi.fn(),
  clearAppPath: vi.fn(),
  launchApp: vi.fn(),
  openGetUrl: vi.fn(),
}));

function makeApp(overrides: Partial<AppStatus> = {}): AppStatus {
  return {
    id: 'raw',
    name: 'RapidRAW',
    optional: false,
    getUrl: 'https://www.getrapidraw.com',
    installed: true,
    path: '/usr/bin/RapidRAW',
    customPath: null,
    source: 'auto',
    searched: [{ kind: 'envPath' }],
    runState: 'idle',
    ...overrides,
  };
}

describe('appsStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppsStore.setState({
      apps: [],
      scanning: false,
      initialized: false,
      errorCode: null,
      launchFailedAppName: null,
      openMenu: null,
      pathDialogAppId: null,
    });
  });

  it('detects apps and preserves running state across rescans', async () => {
    useAppsStore.setState({
      apps: [
        makeApp({ id: 'raw', runState: 'running' }),
        makeApp({ id: 'ready', runState: 'running' }),
      ],
    });

    vi.mocked(tauri.detectApps).mockResolvedValue([
      makeApp({ id: 'raw', installed: true, runState: 'idle' }),
      makeApp({ id: 'ready', installed: false, path: null, source: null, runState: 'idle' }),
    ]);

    await useAppsStore.getState().detect();

    const state = useAppsStore.getState();
    expect(state.initialized).toBe(true);
    expect(state.scanning).toBe(false);
    expect(state.apps[0]?.runState).toBe('running');
    expect(state.apps[1]?.runState).toBe('idle');
  });

  it('handles detection errors and dismisses them', async () => {
    vi.mocked(tauri.detectApps).mockRejectedValue({ code: 'configWrite' });

    await useAppsStore.getState().detect();
    expect(useAppsStore.getState().errorCode).toBe('configWrite');
    expect(useAppsStore.getState().scanning).toBe(false);

    useAppsStore.getState().dismissError();
    expect(useAppsStore.getState().errorCode).toBeNull();
  });

  it('manages menu state, path dialog, run state, and single-app updates', () => {
    useAppsStore.setState({ apps: [makeApp()] });

    useAppsStore.getState().toggleMenu('raw', 'more');
    expect(useAppsStore.getState().openMenu).toEqual({ id: 'raw', kind: 'more' });

    useAppsStore.getState().toggleMenu('raw', 'more');
    expect(useAppsStore.getState().openMenu).toBeNull();

    useAppsStore.getState().setOpenMenu({ id: 'raw', kind: 'setup' });
    useAppsStore.getState().openPathDialog('raw');
    expect(useAppsStore.getState().openMenu).toBeNull();
    expect(useAppsStore.getState().pathDialogAppId).toBe('raw');

    useAppsStore.getState().closePathDialog();
    expect(useAppsStore.getState().pathDialogAppId).toBeNull();

    useAppsStore.getState().setRunState('raw', 'launching');
    expect(useAppsStore.getState().apps[0]?.runState).toBe('launching');

    useAppsStore.getState().updateAppStatus(makeApp({ path: '/opt/RapidRAW', source: 'manual' }));
    expect(useAppsStore.getState().apps[0]?.path).toBe('/opt/RapidRAW');
    expect(useAppsStore.getState().apps[0]?.source).toBe('manual');
  });

  it('saves and resets manual app paths via backend commands', async () => {
    useAppsStore.setState({ apps: [makeApp()], pathDialogAppId: 'raw' });

    vi.mocked(tauri.setAppPath).mockResolvedValueOnce(
      makeApp({ path: '/custom/RapidRAW', customPath: '/custom/RapidRAW', source: 'manual' }),
    );
    const saved = await useAppsStore.getState().saveAppPath('raw', '/custom/RapidRAW');
    expect(saved).toBe(true);
    expect(useAppsStore.getState().pathDialogAppId).toBeNull();
    expect(useAppsStore.getState().apps[0]?.source).toBe('manual');

    vi.mocked(tauri.clearAppPath).mockResolvedValueOnce(
      makeApp({ path: '/usr/bin/RapidRAW', customPath: null, source: 'auto' }),
    );
    await useAppsStore.getState().resetAppPath('raw');
    expect(useAppsStore.getState().apps[0]?.source).toBe('auto');
    expect(useAppsStore.getState().apps[0]?.customPath).toBeNull();

    vi.mocked(tauri.setAppPath).mockRejectedValueOnce({ code: 'notExecutable' });
    const failed = await useAppsStore.getState().saveAppPath('raw', '/bad');
    expect(failed).toBe(false);
    expect(useAppsStore.getState().errorCode).toBe('notExecutable');
  });

  it('launches apps, handles run-state events, timeouts, and openGet', async () => {
    useAppsStore.setState({ apps: [makeApp()] });

    vi.mocked(tauri.launchApp).mockResolvedValueOnce(undefined);
    await useAppsStore.getState().launch('raw');
    expect(useAppsStore.getState().apps[0]?.runState).toBe('launching');

    useAppsStore.getState().applyRunStateEvent({
      id: 'raw',
      runState: 'running',
      launchFailed: false,
    });
    expect(useAppsStore.getState().apps[0]?.runState).toBe('running');

    useAppsStore.getState().applyRunStateEvent({
      id: 'raw',
      runState: 'idle',
      launchFailed: true,
    });
    expect(useAppsStore.getState().apps[0]?.runState).toBe('idle');
    expect(useAppsStore.getState().launchFailedAppName).toBe('RapidRAW');

    useAppsStore.getState().dismissError();
    expect(useAppsStore.getState().launchFailedAppName).toBeNull();

    vi.mocked(tauri.launchApp).mockRejectedValueOnce({ code: 'launchFailed' });
    await useAppsStore.getState().launch('raw');
    expect(useAppsStore.getState().apps[0]?.runState).toBe('idle');
    expect(useAppsStore.getState().launchFailedAppName).toBe('RapidRAW');

    vi.mocked(tauri.openGetUrl).mockResolvedValueOnce(undefined);
    await useAppsStore.getState().openGet('raw');
    expect(tauri.openGetUrl).toHaveBeenCalledWith('raw');
  });
});
