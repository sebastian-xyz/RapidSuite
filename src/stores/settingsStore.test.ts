import { beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import * as tauri from '../lib/tauri';
import { DEFAULT_SETTINGS, resolveTheme, useSettingsStore } from './settingsStore';

vi.mock('../lib/tauri', () => ({
  getSettings: vi.fn(),
  setSettings: vi.fn(),
}));

describe('settingsStore', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    document.documentElement.dataset.theme = 'light';
    document.documentElement.lang = 'en';
    await i18n.changeLanguage('en');
    useSettingsStore.setState({
      settings: DEFAULT_SETTINGS,
      resolvedLanguage: 'en',
      resolvedTheme: 'light',
      initialized: false,
      configCorrupted: false,
      errorCode: null,
    });
  });

  it('resolves theme from saved override or system preference', () => {
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme(null, true)).toBe('dark');
    expect(resolveTheme(null, false)).toBe('light');
  });

  it('loads settings and applies language and theme', async () => {
    vi.mocked(tauri.getSettings).mockResolvedValue({
      settings: { language: 'de', minimizeAfterLaunch: false, theme: 'dark' },
      configCorrupted: true,
    });

    await useSettingsStore.getState().loadSettings();

    const state = useSettingsStore.getState();
    expect(state.initialized).toBe(true);
    expect(state.resolvedLanguage).toBe('de');
    expect(state.resolvedTheme).toBe('dark');
    expect(state.settings.minimizeAfterLaunch).toBe(false);
    expect(state.configCorrupted).toBe(true);
    expect(i18n.language).toBe('de');
    expect(document.documentElement.lang).toBe('de');
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('switches language, syncs document.documentElement.lang, and reverts on save error', async () => {
    vi.mocked(tauri.setSettings).mockResolvedValueOnce({
      language: 'de',
      minimizeAfterLaunch: true,
      theme: null,
    });

    await useSettingsStore.getState().setLanguage('de');
    expect(useSettingsStore.getState().resolvedLanguage).toBe('de');
    expect(i18n.language).toBe('de');
    expect(document.documentElement.lang).toBe('de');

    vi.mocked(tauri.setSettings).mockRejectedValueOnce({ code: 'configWrite' });
    await useSettingsStore.getState().setLanguage('en');

    const state = useSettingsStore.getState();
    expect(state.resolvedLanguage).toBe('de');
    expect(state.errorCode).toBe('configWrite');
    expect(i18n.language).toBe('de');
    expect(document.documentElement.lang).toBe('de');
  });

  it('toggles theme and persists preference', async () => {
    vi.mocked(tauri.setSettings).mockResolvedValue({
      language: null,
      minimizeAfterLaunch: true,
      theme: 'dark',
    });

    await useSettingsStore.getState().toggleTheme();

    expect(useSettingsStore.getState().resolvedTheme).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(tauri.setSettings).toHaveBeenCalledWith({
      language: null,
      minimizeAfterLaunch: true,
      theme: 'dark',
    });
  });

  it('updates minimizeAfterLaunch and syncs system theme only when unset', async () => {
    vi.mocked(tauri.setSettings).mockResolvedValue({
      language: null,
      minimizeAfterLaunch: false,
      theme: null,
    });

    await useSettingsStore.getState().setMinimizeAfterLaunch(false);
    expect(useSettingsStore.getState().settings.minimizeAfterLaunch).toBe(false);

    useSettingsStore.getState().syncSystemTheme(true);
    expect(useSettingsStore.getState().resolvedTheme).toBe('dark');

    useSettingsStore.setState({
      settings: { language: null, minimizeAfterLaunch: false, theme: 'light' },
      resolvedTheme: 'light',
    });
    useSettingsStore.getState().syncSystemTheme(true);
    expect(useSettingsStore.getState().resolvedTheme).toBe('light');

    useSettingsStore.setState({ configCorrupted: true, errorCode: 'configWrite' });
    useSettingsStore.getState().dismissNotice();
    expect(useSettingsStore.getState().configCorrupted).toBe(false);
    expect(useSettingsStore.getState().errorCode).toBeNull();
  });

  it('serializes overlapping settings writes so earlier failures do not clobber later writes', async () => {
    const resolvers: Array<() => void> = [];
    const callOrder: string[] = [];

    vi.mocked(tauri.setSettings).mockImplementation(
      (settings) =>
        new Promise((resolve, reject) => {
          const idx = callOrder.length;
          callOrder.push(
            `lang=${String(settings.language)},min=${String(settings.minimizeAfterLaunch)},theme=${String(settings.theme)}`,
          );
          resolvers.push(() => {
            if (idx === 0) {
              reject({ code: 'configWrite' });
            } else {
              resolve(settings);
            }
          });
        }),
    );

    const first = useSettingsStore.getState().setLanguage('de');
    const second = useSettingsStore.getState().setMinimizeAfterLaunch(false);
    const third = useSettingsStore.getState().toggleTheme();

    // Wait for first queued write to start; second and third must wait
    await vi.waitFor(() => {
      expect(callOrder).toHaveLength(1);
    });
    expect(callOrder[0]).toBe('lang=de,min=true,theme=null');

    // Reject first write -> rolls back language to null ('en'), then starts second write
    resolvers[0]?.();
    await vi.waitFor(() => {
      expect(callOrder).toHaveLength(2);
    });
    expect(callOrder[1]).toBe('lang=null,min=false,theme=null');

    // Resolve second write -> starts third write with updated minimizeAfterLaunch=false
    resolvers[1]?.();
    await vi.waitFor(() => {
      expect(callOrder).toHaveLength(3);
    });
    expect(callOrder[2]).toBe('lang=null,min=false,theme=dark');

    resolvers[2]?.();
    await Promise.all([first, second, third]);

    const finalState = useSettingsStore.getState();
    expect(finalState.settings).toEqual({
      language: null,
      minimizeAfterLaunch: false,
      theme: 'dark',
    });
    expect(finalState.resolvedLanguage).toBe('en');
    expect(finalState.resolvedTheme).toBe('dark');
    expect(document.documentElement.lang).toBe('en');
    expect(document.documentElement.dataset.theme).toBe('dark');
  });
});
