import { AlertCircle, Check, ChevronDown, MoreVertical, Play } from 'lucide-react';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { APP_ICONS } from '../lib/appAssets';
import type { OpenMenu } from '../stores/appsStore';
import type { AppId, AppStatus } from '../types/apps';
import { AppRowMenu } from './AppRowMenu';

interface AppRowProps {
  stepNumber: number;
  isFirst: boolean;
  isLast: boolean;
  openMenuUpward: boolean;
  app: AppStatus;
  openMenu: OpenMenu | null;
  onTileClick: (app: AppStatus) => void;
  onToggleMoreMenu: (id: AppId) => void;
  onGet: (id: AppId) => void;
  onSetPath: (id: AppId) => void;
  onResetPath: (id: AppId) => void;
  onCloseMenu: () => void;
}

function StatusSymbol({ app }: { app: AppStatus }) {
  const { t } = useTranslation();

  if (!app.installed) {
    const label = t('status.notFound');
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--color-warn)] text-[var(--color-node-on-text)]"
      >
        <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
    );
  }

  if (app.runState === 'launching') {
    const label = t('status.launching');
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        className="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-[var(--color-active)] border-t-transparent"
      />
    );
  }

  if (app.runState === 'running') {
    const label = t('status.running');
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--color-active)]"
      />
    );
  }

  const label = t('status.installed');
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--color-ok)] text-[var(--color-node-on-text)]"
    >
      <Check className="h-2.5 w-2.5 stroke-[3]" aria-hidden="true" />
    </span>
  );
}

/** Single row in the workflow timeline: step indicator, tagline, clickable app tile, and action menu. */
export function AppRow({
  stepNumber,
  isFirst,
  isLast,
  openMenuUpward,
  app,
  openMenu,
  onTileClick,
  onToggleMoreMenu,
  onGet,
  onSetPath,
  onResetPath,
  onCloseMenu,
}: AppRowProps) {
  const { t } = useTranslation();
  const tileButtonRef = useRef<HTMLButtonElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);

  const activeMenuKind = openMenu?.id === app.id ? openMenu.kind : null;
  const isSetupOpen = activeMenuKind === 'setup';
  const isMoreOpen = activeMenuKind === 'more';

  const tileAriaLabel = !app.installed
    ? t('tile.setupLabel', { name: app.name })
    : app.runState === 'running'
      ? t('tile.switchLabel', { name: app.name })
      : app.runState === 'launching'
        ? t('tile.launchingLabel', { name: app.name })
        : t('tile.launchLabel', { name: app.name });

  const handleCloseMenu = (restoreFocus = true) => {
    const trigger = isMoreOpen ? moreButtonRef.current : tileButtonRef.current;
    onCloseMenu();
    if (restoreFocus) {
      trigger?.focus();
    }
  };

  return (
    <li className="relative flex flex-1 items-center gap-4 py-1.5">
      {/* Left column: timeline node + tagline */}
      <div className="relative flex w-[206px] shrink-0 items-center gap-3.5 self-stretch">
        <div className="relative flex h-full w-[26px] shrink-0 items-center justify-center">
          {!isFirst && (
            <span
              aria-hidden="true"
              className="absolute top-0 bottom-1/2 left-1/2 w-px -translate-x-1/2 bg-[var(--color-line)]"
            />
          )}
          {!isLast && (
            <span
              aria-hidden="true"
              className="absolute top-1/2 bottom-0 left-1/2 w-px -translate-x-1/2 bg-[var(--color-line)]"
            />
          )}
          <span
            aria-hidden="true"
            className={`relative z-10 flex h-[26px] w-[26px] items-center justify-center rounded-full text-xs font-semibold ${
              app.installed
                ? 'bg-[var(--color-node-on)] text-[var(--color-node-on-text)]'
                : 'border border-dashed border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-subtle)]'
            }`}
          >
            {stepNumber}
          </span>
        </div>

        <div className="min-w-0 py-1">
          <p className="text-[14.5px] leading-snug font-semibold text-[var(--color-text)]">
            {t(`tagline.${app.id}`)}
          </p>
          {app.optional && (
            <span className="mt-1 inline-block rounded-full border border-[var(--color-line)] bg-[var(--color-tile)] px-2 py-0.5 text-[11px] leading-none text-[var(--color-subtle)]">
              {t('badge.optional')}
            </span>
          )}
        </div>
      </div>

      {/* Middle: clickable app tile */}
      <div className="relative flex min-w-0 flex-1 items-center gap-2">
        <button
          ref={tileButtonRef}
          type="button"
          disabled={app.installed && app.runState === 'launching'}
          aria-label={tileAriaLabel}
          aria-haspopup={!app.installed ? 'menu' : undefined}
          aria-expanded={!app.installed ? isSetupOpen : undefined}
          onClick={() => onTileClick(app)}
          className={`flex min-h-[74px] min-w-0 flex-1 items-center justify-between gap-3.5 rounded-[14px] px-3.5 py-2.5 text-left transition-colors ${
            app.installed
              ? 'border border-[var(--color-line)] bg-[var(--color-tile)] hover:border-[var(--color-border)] hover:bg-[var(--color-hover)] disabled:cursor-wait'
              : 'border border-dashed border-[var(--color-border)] bg-transparent hover:bg-[var(--color-tile)]'
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-3.5">
            <img
              src={APP_ICONS[app.id]}
              alt=""
              aria-hidden="true"
              className={`h-12 w-12 shrink-0 rounded-[11px] object-cover ${
                app.installed ? 'opacity-100' : 'opacity-45'
              }`}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-[15px] font-semibold text-[var(--color-text)]">
                  {app.name}
                </span>
                <StatusSymbol app={app} />
              </div>
              {app.installed && app.path && (
                <p
                  title={app.path}
                  className="font-mono-path mt-0.5 truncate text-[12px] text-[var(--color-subtle)]"
                >
                  {app.path}
                </p>
              )}
            </div>
          </div>

          <span
            aria-hidden="true"
            className={`flex shrink-0 items-center gap-1.5 text-[13px] font-medium whitespace-nowrap ${
              app.runState === 'launching' || app.runState === 'running'
                ? 'text-[var(--color-active)]'
                : 'text-[var(--color-muted)]'
            }`}
          >
            {!app.installed ? (
              <>
                <span>{t('tile.setup')}</span>
                <ChevronDown className="h-3.5 w-3.5" />
              </>
            ) : app.runState === 'launching' ? (
              <span>{t('tile.starting')}</span>
            ) : app.runState === 'running' ? (
              <span>{t('tile.switchTo')}</span>
            ) : (
              <>
                <Play className="h-2.5 w-2.5 fill-current" />
                <span>{t('tile.launch')}</span>
              </>
            )}
          </span>
        </button>

        {/* Right gutter: overflow menu trigger for installed apps, spacer for missing apps */}
        <div className="flex w-8 shrink-0 items-center justify-center">
          {app.installed && (
            <button
              ref={moreButtonRef}
              type="button"
              aria-label={t('menu.moreLabel', { name: app.name })}
              title={t('menu.moreLabel', { name: app.name })}
              aria-haspopup="menu"
              aria-expanded={isMoreOpen}
              onClick={() => onToggleMoreMenu(app.id)}
              className="flex h-9 w-8 items-center justify-center rounded-lg text-[var(--color-muted)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-text)]"
            >
              <MoreVertical className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>

        {activeMenuKind && (
          <AppRowMenu
            app={app}
            kind={activeMenuKind}
            openUpward={openMenuUpward}
            triggerRef={isMoreOpen ? moreButtonRef : tileButtonRef}
            onGet={() => onGet(app.id)}
            onSetPath={() => onSetPath(app.id)}
            onResetPath={() => onResetPath(app.id)}
            onClose={handleCloseMenu}
          />
        )}
      </div>
    </li>
  );
}
