import { afterEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
const listenMock = vi.fn();
const showMock = vi.fn();
const minimizeMock = vi.fn();
const closeMock = vi.fn();
const startResizeDraggingMock = vi.fn();
const openDialogMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    show: showMock,
    minimize: minimizeMock,
    close: closeMock,
    startResizeDragging: startResizeDraggingMock,
  }),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: (...args: unknown[]) => openDialogMock(...args),
}));

import {
  clearAppPath,
  closeMainWindow,
  detectApps,
  getSettings,
  isTauriRuntime,
  launchApp,
  listenRunStateChanged,
  minimizeMainWindow,
  openGetUrl,
  pickExecutableFile,
  setAppPath,
  setSettings,
  showMainWindow,
  startWindowResizeDragging,
  validateAppPath,
} from './tauri';

describe('tauri wrappers', () => {
  afterEach(() => {
    vi.clearAllMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('returns safe defaults outside the Tauri runtime', async () => {
    expect(isTauriRuntime()).toBe(false);
    const res = await getSettings();
    expect(res.configCorrupted).toBe(false);
    expect(res.settings.minimizeAfterLaunch).toBe(true);

    const saved = await setSettings({
      language: 'de',
      minimizeAfterLaunch: false,
      theme: 'dark',
    });
    expect(saved.language).toBe('de');

    await showMainWindow();
    await minimizeMainWindow();
    await closeMainWindow();
    await startWindowResizeDragging('East');
    expect(await detectApps()).toEqual([]);
    expect(await validateAppPath('raw', '/missing')).toEqual({
      ok: false,
      resolvedPath: null,
      error: 'notFound',
      warning: null,
    });
    expect(await pickExecutableFile()).toBeNull();
    await launchApp('raw');
    await openGetUrl('raw');
    const noopUnlisten = await listenRunStateChanged(vi.fn());
    noopUnlisten();

    expect(invokeMock).not.toHaveBeenCalled();
    expect(showMock).not.toHaveBeenCalled();
  });

  it('delegates to Tauri invoke and window APIs inside the Tauri runtime', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(isTauriRuntime()).toBe(true);

    invokeMock.mockResolvedValueOnce([]);
    await detectApps();
    expect(invokeMock).toHaveBeenCalledWith('detect_apps');

    invokeMock.mockResolvedValueOnce({
      ok: true,
      resolvedPath: '/usr/bin/RapidRAW',
      error: null,
      warning: null,
    });
    const validation = await validateAppPath('raw', '/usr/bin/RapidRAW');
    expect(invokeMock).toHaveBeenCalledWith('validate_app_path', {
      id: 'raw',
      path: '/usr/bin/RapidRAW',
    });
    expect(validation.ok).toBe(true);

    invokeMock.mockResolvedValueOnce({ id: 'raw', installed: true });
    await setAppPath('raw', '/opt/RapidRAW');
    expect(invokeMock).toHaveBeenCalledWith('set_app_path', { id: 'raw', path: '/opt/RapidRAW' });

    invokeMock.mockResolvedValueOnce({ id: 'raw', installed: false });
    await clearAppPath('raw');
    expect(invokeMock).toHaveBeenCalledWith('clear_app_path', { id: 'raw' });

    openDialogMock.mockResolvedValueOnce('/usr/bin/RapidRAW');
    expect(await pickExecutableFile()).toBe('/usr/bin/RapidRAW');

    invokeMock.mockResolvedValueOnce(undefined);
    await launchApp('raw');
    expect(invokeMock).toHaveBeenCalledWith('launch_app', { id: 'raw' });

    invokeMock.mockResolvedValueOnce(undefined);
    await openGetUrl('raw');
    expect(invokeMock).toHaveBeenCalledWith('open_get_url', { id: 'raw' });

    const unlistenMock = vi.fn();
    listenMock.mockImplementationOnce(
      (_eventName: string, cb: (e: { payload: unknown }) => void) => {
        cb({ payload: { id: 'raw', runState: 'running', launchFailed: false } });
        return Promise.resolve(unlistenMock);
      },
    );
    const handler = vi.fn();
    const dispose = await listenRunStateChanged(handler);
    expect(handler).toHaveBeenCalledWith({ id: 'raw', runState: 'running', launchFailed: false });
    dispose();
    expect(unlistenMock).toHaveBeenCalledTimes(1);

    invokeMock.mockResolvedValueOnce({
      settings: { language: 'en', minimizeAfterLaunch: true, theme: 'light' },
      configCorrupted: false,
    });
    const res = await getSettings();
    expect(invokeMock).toHaveBeenCalledWith('get_settings');
    expect(res.settings.language).toBe('en');

    const payload = { language: 'de' as const, minimizeAfterLaunch: false, theme: 'dark' as const };
    invokeMock.mockResolvedValueOnce(payload);
    await setSettings(payload);
    expect(invokeMock).toHaveBeenCalledWith('set_settings', { settings: payload });

    await showMainWindow();
    await minimizeMainWindow();
    await closeMainWindow();
    await startWindowResizeDragging('SouthEast');

    expect(showMock).toHaveBeenCalledTimes(1);
    expect(minimizeMock).toHaveBeenCalledTimes(1);
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(startResizeDraggingMock).toHaveBeenCalledWith('SouthEast');
  });
});
