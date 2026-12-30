import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import * as tauri from '../lib/tauri';
import type { AppStatus } from '../types/apps';
import { PathDialog } from './PathDialog';

vi.mock('../lib/tauri', () => ({
  validateAppPath: vi.fn(),
  pickExecutableFile: vi.fn(),
}));

const MISSING_APP: AppStatus = {
  id: 'timelapse',
  name: 'RapidTimelapse',
  optional: true,
  getUrl: 'https://github.com/crispin81/RapidTimelapse/releases',
  installed: false,
  path: null,
  customPath: null,
  source: null,
  searched: [{ kind: 'envPath' }, { kind: 'path', value: '/usr/bin' }, { kind: 'desktopFiles' }],
  runState: 'idle',
};

describe('PathDialog', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
  });

  it('validates typed and browsed paths, supports Apply anyway on nameMismatch, and rejects invalid files', async () => {
    const onApply = vi.fn().mockResolvedValue(true);
    const onGet = vi.fn();
    const user = userEvent.setup();

    vi.mocked(tauri.validateAppPath).mockImplementation(async (_id, path) => {
      if (path === '/missing') {
        return { ok: false, resolvedPath: null, error: 'notFound', warning: null };
      }
      if (path === '/readme.txt') {
        return { ok: false, resolvedPath: null, error: 'notExecutable', warning: null };
      }
      if (path === '/opt/dev-build') {
        return {
          ok: true,
          resolvedPath: '/opt/dev-build',
          error: null,
          warning: 'nameMismatch',
        };
      }
      return { ok: true, resolvedPath: path, error: null, warning: null };
    });

    render(
      <PathDialog
        app={MISSING_APP}
        onApply={onApply}
        onReset={vi.fn()}
        onGet={onGet}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Set path for RapidTimelapse')).toBeInTheDocument();
    expect(screen.getByText('PATH environment variable')).toBeInTheDocument();
    expect(screen.getByText('/usr/bin')).toBeInTheDocument();
    expect(screen.getByText('Desktop entries (.desktop)')).toBeInTheDocument();

    const applyButton = screen.getByRole('button', { name: 'Apply' });
    expect(applyButton).toBeDisabled();

    // Missing file rejected
    const input = screen.getByLabelText('Executable');
    await user.type(input, '/missing');
    expect(await screen.findByText('File not found.')).toBeInTheDocument();
    expect(applyButton).toBeDisabled();

    // Non-executable file rejected
    await user.clear(input);
    await user.type(input, '/readme.txt');
    expect(await screen.findByText('Not an executable.')).toBeInTheDocument();
    expect(applyButton).toBeDisabled();

    // Browse picks a dev build with nameMismatch -> "Apply anyway"
    vi.mocked(tauri.pickExecutableFile).mockResolvedValue('/opt/dev-build');
    await user.click(screen.getByRole('button', { name: 'Browse…' }));
    expect(await screen.findByText('This doesn’t look like RapidTimelapse.')).toBeInTheDocument();

    const applyAnywayButton = screen.getByRole('button', { name: 'Apply anyway' });
    expect(applyAnywayButton).toBeEnabled();
    await user.click(applyAnywayButton);
    expect(onApply).toHaveBeenCalledWith('timelapse', '/opt/dev-build');

    // Get link works
    await user.click(screen.getByRole('button', { name: 'Not installed yet? Get it' }));
    expect(onGet).toHaveBeenCalledWith('timelapse');
  });

  it('prefills customPath, resets manual path, and closes on Escape', async () => {
    const onReset = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const user = userEvent.setup();

    vi.mocked(tauri.validateAppPath).mockResolvedValue({
      ok: true,
      resolvedPath: '/custom/RapidRAW',
      error: null,
      warning: null,
    });

    const manualApp: AppStatus = {
      ...MISSING_APP,
      id: 'raw',
      name: 'RapidRAW',
      installed: true,
      path: '/custom/RapidRAW',
      customPath: '/custom/RapidRAW',
      source: 'manual',
    };

    render(
      <PathDialog
        app={manualApp}
        onApply={vi.fn()}
        onReset={onReset}
        onGet={vi.fn()}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('Change path for RapidRAW')).toBeInTheDocument();
    expect(screen.getByLabelText('Executable')).toHaveValue('/custom/RapidRAW');

    await waitFor(() => {
      expect(screen.getByText('RapidRAW detected – ready to apply.')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Reset manual path' }));
    expect(onReset).toHaveBeenCalledWith('raw');

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('discards stale input and validation when rerendered for a different app', async () => {
    const onApply = vi.fn().mockResolvedValue(true);
    const user = userEvent.setup();

    vi.mocked(tauri.validateAppPath).mockImplementation(async (id, path) => {
      if (id === 'ready' && path === '/opt/RapidReady') {
        return { ok: true, resolvedPath: path, error: null, warning: null };
      }
      return { ok: false, resolvedPath: null, error: 'notFound', warning: null };
    });

    const appA: AppStatus = {
      ...MISSING_APP,
      id: 'ready',
      name: 'RapidReady',
    };
    const appB: AppStatus = {
      ...MISSING_APP,
      id: 'select',
      name: 'RapidSelect',
    };

    const { rerender } = render(
      <PathDialog
        app={appA}
        onApply={onApply}
        onReset={vi.fn()}
        onGet={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByLabelText('Executable');
    await user.type(input, '/opt/RapidReady');
    expect(await screen.findByText('RapidReady detected – ready to apply.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();

    // Rerender same instance with a different app (without unmounting)
    rerender(
      <PathDialog
        app={appB}
        onApply={onApply}
        onReset={vi.fn()}
        onGet={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('Set path for RapidSelect')).toBeInTheDocument();
    expect(screen.getByLabelText('Executable')).toHaveValue('');
    expect(screen.queryByText('RapidReady detected – ready to apply.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('traps Tab focus inside the dialog, restores focus on unmount, and handles browse IPC rejection', async () => {
    const user = userEvent.setup();
    vi.mocked(tauri.pickExecutableFile).mockRejectedValueOnce(new Error('dialog failed'));

    const trigger = document.createElement('button');
    trigger.textContent = 'Trigger';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(trigger).toHaveFocus();

    const { unmount } = render(
      <PathDialog
        app={MISSING_APP}
        onApply={vi.fn()}
        onReset={vi.fn()}
        onGet={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Clicking Browse when pickExecutableFile rejects does not throw
    await user.click(screen.getByRole('button', { name: 'Browse…' }));

    const closeBtn = screen.getByRole('button', { name: 'Close' });
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });

    // Shift+Tab from first focusable element wraps to last focusable element (Cancel, since Apply is disabled)
    closeBtn.focus();
    await user.tab({ shift: true });
    expect(cancelBtn).toHaveFocus();

    // Tab from last focusable element wraps back to first focusable element
    await user.tab();
    expect(closeBtn).toHaveFocus();

    // Unmounting restores focus to the trigger button
    unmount();
    expect(trigger).toHaveFocus();
    trigger.remove();
  });
});
