import { create } from 'zustand';

import i18n, { resolveLanguage } from '../i18n';
import { getSettings, setSettings } from '../lib/tauri';
import type { AppErrorPayload, Language, Settings, Theme } from '../types/apps';

export const DEFAULT_SETTINGS: Settings = {
  language: null,
  minimizeAfterLaunch: true,
  theme: null,
};

/** Resolves the effective theme from a saved override or the OS color scheme. */
export function resolveTheme(saved: Theme | null, prefersDark: boolean): Theme {
  if (saved === 'light' || saved === 'dark') {
    return saved;
  }
  return prefersDark ? 'dark' : 'light';
}

/** Detects whether the OS currently prefers a dark color scheme. */
export function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** Applies the active theme token set to the root HTML element. */
export function applyThemeToDocument(theme: Theme): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme;
  }
}

function extractErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as Partial<AppErrorPayload>).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return 'unknown';
}

interface SettingsState {
  settings: Settings;
  resolvedLanguage: Language;
  resolvedTheme: Theme;
  initialized: boolean;
  configCorrupted: boolean;
  errorCode: string | null;
  loadSettings: () => Promise<void>;
  setLanguage: (language: Language) => Promise<void>;
  toggleTheme: () => Promise<void>;
  setMinimizeAfterLaunch: (enabled: boolean) => Promise<void>;
  syncSystemTheme: (prefersDark: boolean) => void;
  dismissNotice: () => void;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  resolvedLanguage: resolveLanguage(null),
  resolvedTheme: resolveTheme(null, systemPrefersDark()),
  initialized: false,
  configCorrupted: false,
  errorCode: null,

  loadSettings: async () => {
    try {
      const response = await getSettings();
      const nextLanguage = resolveLanguage(response.settings.language);
      const nextTheme = resolveTheme(response.settings.theme, systemPrefersDark());

      applyThemeToDocument(nextTheme);
      await i18n.changeLanguage(nextLanguage);

      set({
        settings: response.settings,
        resolvedLanguage: nextLanguage,
        resolvedTheme: nextTheme,
        initialized: true,
        configCorrupted: response.configCorrupted,
        errorCode: null,
      });
    } catch (error) {
      const fallbackTheme = resolveTheme(null, systemPrefersDark());
      applyThemeToDocument(fallbackTheme);
      set({
        initialized: true,
        resolvedTheme: fallbackTheme,
        errorCode: extractErrorCode(error),
      });
    }
  },

  setLanguage: async (language) => {
    const previous = get().settings;
    const previousResolved = get().resolvedLanguage;
    const nextSettings: Settings = { ...previous, language };

    set({ settings: nextSettings, resolvedLanguage: language, errorCode: null });
    await i18n.changeLanguage(language);

    try {
      const saved = await setSettings(nextSettings);
      set({ settings: saved });
    } catch (error) {
      await i18n.changeLanguage(previousResolved);
      set({
        settings: previous,
        resolvedLanguage: previousResolved,
        errorCode: extractErrorCode(error),
      });
    }
  },

  toggleTheme: async () => {
    const previous = get().settings;
    const previousResolved = get().resolvedTheme;
    const nextTheme: Theme = previousResolved === 'dark' ? 'light' : 'dark';
    const nextSettings: Settings = { ...previous, theme: nextTheme };

    applyThemeToDocument(nextTheme);
    set({ settings: nextSettings, resolvedTheme: nextTheme, errorCode: null });

    try {
      const saved = await setSettings(nextSettings);
      set({ settings: saved });
    } catch (error) {
      applyThemeToDocument(previousResolved);
      set({
        settings: previous,
        resolvedTheme: previousResolved,
        errorCode: extractErrorCode(error),
      });
    }
  },

  setMinimizeAfterLaunch: async (enabled) => {
    const previous = get().settings;
    const nextSettings: Settings = { ...previous, minimizeAfterLaunch: enabled };

    set({ settings: nextSettings, errorCode: null });

    try {
      const saved = await setSettings(nextSettings);
      set({ settings: saved });
    } catch (error) {
      set({
        settings: previous,
        errorCode: extractErrorCode(error),
      });
    }
  },

  syncSystemTheme: (prefersDark) => {
    if (get().settings.theme !== null) {
      return;
    }
    const nextTheme = resolveTheme(null, prefersDark);
    applyThemeToDocument(nextTheme);
    set({ resolvedTheme: nextTheme });
  },

  dismissNotice: () => {
    set({ configCorrupted: false, errorCode: null });
  },
}));
