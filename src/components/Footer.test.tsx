import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import * as tauri from '../lib/tauri';
import { DEFAULT_SETTINGS, useSettingsStore } from '../stores/settingsStore';
import { Footer } from './Footer';

vi.mock('../lib/tauri', () => ({
  getSettings: vi.fn(),
  setSettings: vi.fn(),
}));

describe('Footer', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    document.documentElement.dataset.theme = 'light';
    await i18n.changeLanguage('en');
    useSettingsStore.setState({
      settings: DEFAULT_SETTINGS,
      resolvedLanguage: 'en',
      resolvedTheme: 'light',
      initialized: true,
      configCorrupted: false,
      errorCode: null,
    });
    vi.mocked(tauri.setSettings).mockImplementation(async (s) => s);
  });

  it('toggles language, theme, and minimize-after-launch checkbox', async () => {
    const user = userEvent.setup();
    render(<Footer />);

    const checkbox = screen.getByRole('checkbox', { name: 'Minimize after launching an app' });
    expect(checkbox).toBeChecked();

    await user.click(checkbox);
    expect(checkbox).not.toBeChecked();

    await user.click(screen.getByRole('button', { name: 'DE' }));
    expect(i18n.language).toBe('de');
    expect(screen.getByText('Nach App-Start minimieren')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Dunkles Design' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(screen.getByRole('button', { name: 'Helles Design' })).toBeInTheDocument();
  });
});
