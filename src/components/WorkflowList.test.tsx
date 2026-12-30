import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import type { OpenMenu } from '../stores/appsStore';
import type { AppId, AppStatus } from '../types/apps';
import { WorkflowList } from './WorkflowList';

const FIXTURE_APPS: AppStatus[] = [
  {
    id: 'ready',
    name: 'RapidReady',
    optional: false,
    getUrl: 'https://rapidready.de/',
    installed: true,
    path: '/usr/local/bin/rapid-ready',
    customPath: '/usr/local/bin/rapid-ready',
    source: 'manual',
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
  {
    id: 'locate',
    name: 'RapidLocate',
    optional: true,
    getUrl: null,
    installed: true,
    path: '/home/user/.local/bin/rapidlocate-app',
    customPath: null,
    source: 'auto',
    searched: [{ kind: 'envPath' }],
    runState: 'launching',
  },
  {
    id: 'raw',
    name: 'RapidRAW',
    optional: false,
    getUrl: 'https://www.getrapidraw.com',
    installed: true,
    path: 'io.github.CyberTimon.RapidRAW',
    customPath: null,
    source: 'auto',
    searched: [{ kind: 'flatpak' }],
    runState: 'running',
  },
  {
    id: 'timelapse',
    name: 'RapidTimelapse',
    optional: true,
    getUrl: 'https://github.com/crispin81/RapidTimelapse/releases',
    installed: false,
    path: null,
    customPath: null,
    source: null,
    searched: [{ kind: 'envPath' }],
    runState: 'idle',
  },
];

function Harness({
  onLaunch,
  onGet,
  onSetPath,
  onResetPath,
}: {
  onLaunch: (app: AppStatus) => void;
  onGet: (id: AppId) => void;
  onSetPath: (id: AppId) => void;
  onResetPath: (id: AppId) => void;
}) {
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
  return (
    <div>
      <button type="button">Outside target</button>
      <WorkflowList
        apps={FIXTURE_APPS}
        openMenu={openMenu}
        onTileClick={(app) => {
          if (!app.installed) {
            setOpenMenu((prev) =>
              prev?.id === app.id && prev.kind === 'setup' ? null : { id: app.id, kind: 'setup' },
            );
          } else {
            onLaunch(app);
          }
        }}
        onToggleMoreMenu={(id) =>
          setOpenMenu((prev) =>
            prev?.id === id && prev.kind === 'more' ? null : { id, kind: 'more' },
          )
        }
        onGet={onGet}
        onSetPath={onSetPath}
        onResetPath={onResetPath}
        onCloseMenu={() => setOpenMenu(null)}
      />
    </div>
  );
}

describe('WorkflowList', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('renders status aria-labels, optional badges, and handles installed tile clicks', async () => {
    const onLaunch = vi.fn();
    const user = userEvent.setup();
    render(
      <Harness onLaunch={onLaunch} onGet={vi.fn()} onSetPath={vi.fn()} onResetPath={vi.fn()} />,
    );

    expect(screen.getByRole('img', { name: 'Installed' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Launching' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Running' })).toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: 'Not found' })).toHaveLength(2);
    expect(screen.getAllByText('optional')).toHaveLength(2);

    // Launching tile is disabled and includes app name in accessible label
    expect(screen.getByRole('button', { name: 'Launching RapidLocate' })).toBeDisabled();

    // Installed idle tile launches
    await user.click(screen.getByRole('button', { name: 'Launch RapidReady' }));
    expect(onLaunch).toHaveBeenCalledWith(expect.objectContaining({ id: 'ready' }));

    // Running tile switches
    await user.click(screen.getByRole('button', { name: 'Switch to RapidRAW' }));
    expect(onLaunch).toHaveBeenCalledWith(expect.objectContaining({ id: 'raw' }));
  });

  it('opens setup menu with disabled Get for unreleased apps and active Get for released apps', async () => {
    const onGet = vi.fn();
    const onSetPath = vi.fn();
    const user = userEvent.setup();
    render(
      <Harness onLaunch={vi.fn()} onGet={onGet} onSetPath={onSetPath} onResetPath={vi.fn()} />,
    );

    // Unreleased app (RapidSelect): Get is disabled and menu has accessible name
    await user.click(
      screen.getByRole('button', { name: 'RapidSelect not found – get it or set its path' }),
    );
    expect(screen.getByRole('menu', { name: 'Setup options for RapidSelect' })).toBeInTheDocument();
    const disabledGet = screen.getByRole('menuitem', { name: /Get/i });
    expect(disabledGet).toBeDisabled();
    expect(screen.getByText('Release coming soon')).toBeInTheDocument();

    // Escape closes menu
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    // Released missing app (RapidTimelapse): Get is enabled and shows URL host
    await user.click(
      screen.getByRole('button', { name: 'RapidTimelapse not found – get it or set its path' }),
    );
    const getItem = screen.getByRole('menuitem', { name: /Get/i });
    expect(getItem).toBeEnabled();
    expect(screen.getByText('github.com/crispin81/RapidTimelapse/releases')).toBeInTheDocument();

    // Keyboard navigation moves to Set path… and triggers it
    await user.keyboard('{ArrowDown}');
    const setPathItem = screen.getByRole('menuitem', { name: /Set path…/i });
    expect(setPathItem).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSetPath).toHaveBeenCalledWith('timelapse');

    // Clicking Get calls onGet
    await user.click(
      screen.getByRole('button', { name: 'RapidTimelapse not found – get it or set its path' }),
    );
    await user.click(screen.getByRole('menuitem', { name: /Get/i }));
    expect(onGet).toHaveBeenCalledWith('timelapse');
  });

  it('opens more menu with reset option for manual paths and closes on outside click', async () => {
    const onResetPath = vi.fn();
    const user = userEvent.setup();
    render(
      <Harness onLaunch={vi.fn()} onGet={vi.fn()} onSetPath={vi.fn()} onResetPath={onResetPath} />,
    );

    const firstMore = screen.getByRole('button', { name: 'More actions for RapidReady' });
    await user.click(firstMore);

    expect(screen.getByRole('menu', { name: 'More actions for RapidReady' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Change path…/i })).toBeInTheDocument();
    const resetItem = screen.getByRole('menuitem', { name: 'Reset to auto-detect' });
    await user.click(resetItem);
    expect(onResetPath).toHaveBeenCalledWith('ready');

    // Re-open and close via outside click
    await user.click(firstMore);
    expect(screen.getByRole('menu', { name: 'More actions for RapidReady' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Outside target' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    // Re-open and close via Tab key
    await user.click(firstMore);
    expect(screen.getByRole('menu', { name: 'More actions for RapidReady' })).toBeInTheDocument();
    await user.tab();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    // Re-open and close when focus moves outside menu
    await user.click(firstMore);
    expect(screen.getByRole('menu', { name: 'More actions for RapidReady' })).toBeInTheDocument();
    act(() => {
      screen.getByRole('button', { name: 'Outside target' }).focus();
    });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});
