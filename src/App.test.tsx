import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';
import i18n from './i18n';
import * as tauri from './lib/tauri';
import { useAppsStore } from './stores/appsStore';
import { DEFAULT_SETTINGS, useSettingsStore } from './stores/settingsStore';
import type { AppStatus } from './types/apps';

vi.mock('./lib/tauri', () => ({
  detectApps: vi.fn(),
  validateAppPath: vi.fn().mockResolvedValue({
    ok: true,
    resolvedPath: '/usr/local/bin/rapid-ready',
    error: null,
    warning: null,
  }),
  pickExecutableFile: vi.fn().mockResolvedValue(null),
  setAppPath: vi.fn(),
  clearAppPath: vi.fn(),
  getSettings: vi.fn(),
  setSettings: vi.fn(),
  launchApp: vi.fn(),
  openGetUrl: vi.fn(),
  listenRunStateChanged: vi.fn().mockResolvedValue(() => {}),
  showMainWindow: vi.fn().mockResolvedValue(undefined),
  minimizeMainWindow: vi.fn().mockResolvedValue(undefined),
  closeMainWindow: vi.fn().mockResolvedValue(undefined),
  startWindowResizeDragging: vi.fn().mockResolvedValue(true),
  isMacOsPlatform: vi.fn().mockReturnValue(false),
  getWindowBoundsAndScale: vi.fn().mockResolvedValue(null),
  applyWindowBounds: vi.fn().mockResolvedValue(undefined),
}));

const SAMPLE_APPS: AppStatus[] = [
  {
    id: 'ready',
    name: 'RapidReady',
    optional: false,
    getUrl: 'https://rapidready.de/',
    installed: true,
    path: '/usr/local/bin/rapid-ready',
    customPath: null,
    source: 'auto',
    searched: [{ kind: 'envPath' }],
    runState: 'idle',
  },
  {
    id: 'select',
    name: 'RapidSelect',
    optional: false,
    getUrl: null,
    installed: false,
    path: null,
    customPath: null,
    source: null,
    searched: [{ kind: 'envPath' }],
    runState: 'idle',
  },
];

describe('App', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    useSettingsStore.setState({
      settings: DEFAULT_SETTINGS,
      resolvedLanguage: 'en',
      resolvedTheme: 'light',
      initialized: false,
      configCorrupted: false,
      errorCode: null,
    });
    useAppsStore.setState({
      apps: [],
      scanning: false,
      initialized: false,
      errorCode: null,
      openMenu: null,
      pathDialogAppId: null,
    });
  });

  it('loads settings and apps, reveals the window, and shows corrupted-config notice', async () => {
    vi.mocked(tauri.detectApps).mockResolvedValue(SAMPLE_APPS);
    vi.mocked(tauri.getSettings).mockResolvedValue({
      settings: DEFAULT_SETTINGS,
      configCorrupted: true,
    });

    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Settings file was corrupted and backed up. Defaults restored.',
    );
    expect(await screen.findByText('1 of 2 found')).toBeInTheDocument();
    expect(screen.getByText('RapidReady')).toBeInTheDocument();
    expect(screen.getByText('RapidSelect')).toBeInTheDocument();

    await waitFor(() => {
      expect(tauri.showMainWindow).toHaveBeenCalledTimes(1);
    });

    const closeButtons = screen.getAllByRole('button', { name: 'Close' });
    const dismissButton = closeButtons[1];
    expect(dismissButton).toBeDefined();
    if (dismissButton) {
      await user.click(dismissButton);
    }
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('marks background shell inert while PathDialog is open and handles native listener/show IPC failures', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(tauri.detectApps).mockResolvedValue(SAMPLE_APPS);
    vi.mocked(tauri.getSettings).mockResolvedValue({
      settings: DEFAULT_SETTINGS,
      configCorrupted: false,
    });
    vi.mocked(tauri.listenRunStateChanged).mockRejectedValueOnce(new Error('listener failed'));
    vi.mocked(tauri.showMainWindow).mockRejectedValueOnce(new Error('show failed'));

    const user = userEvent.setup();
    const { container } = render(<App />);

    expect(await screen.findByRole('alert')).toHaveTextContent('An unexpected error occurred.');
    await waitFor(() => {
      expect(tauri.showMainWindow).toHaveBeenCalledTimes(1);
    });

    // Open PathDialog for RapidReady and verify background shell becomes inert
    await user.click(screen.getByRole('button', { name: 'More actions for RapidReady' }));
    await user.click(screen.getByRole('menuitem', { name: /Change path…/i }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const shell = container.querySelector('[aria-hidden="true"]');
    expect(shell).toHaveAttribute('inert');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(container.querySelector('[inert]')).toBeNull();

    consoleErrorSpy.mockRestore();
  });
});
