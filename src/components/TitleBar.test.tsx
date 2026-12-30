import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import * as tauri from '../lib/tauri';
import { TitleBar } from './TitleBar';

vi.mock('../lib/tauri', () => ({
  minimizeMainWindow: vi.fn(),
  closeMainWindow: vi.fn(),
}));

describe('TitleBar', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
  });

  it('renders app name and triggers minimize and close actions', async () => {
    const user = userEvent.setup();
    render(<TitleBar />);

    expect(screen.getByText('RapidSuite')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Minimize' }));
    expect(tauri.minimizeMainWindow).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(tauri.closeMainWindow).toHaveBeenCalledTimes(1);
  });

  it('swallows native IPC rejections from minimize and close controls', async () => {
    vi.mocked(tauri.minimizeMainWindow).mockRejectedValueOnce(new Error('minimize failed'));
    vi.mocked(tauri.closeMainWindow).mockRejectedValueOnce(new Error('close failed'));

    const user = userEvent.setup();
    render(<TitleBar />);

    await user.click(screen.getByRole('button', { name: 'Minimize' }));
    await user.click(screen.getByRole('button', { name: 'Close' }));

    expect(tauri.minimizeMainWindow).toHaveBeenCalledTimes(1);
    expect(tauri.closeMainWindow).toHaveBeenCalledTimes(1);
  });
});
