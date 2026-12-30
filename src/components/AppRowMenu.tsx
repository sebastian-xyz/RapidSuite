import { Download, Folder, RotateCcw } from 'lucide-react';
import { useEffect, useRef, type FocusEvent, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { formatGetUrlDisplay } from '../lib/appAssets';
import type { AppStatus } from '../types/apps';

interface AppRowMenuProps {
  app: AppStatus;
  kind: 'setup' | 'more';
  openUpward: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onGet: () => void;
  onSetPath: () => void;
  onResetPath: () => void;
  onClose: (restoreFocus?: boolean) => void;
}

/** Context dropdown for missing apps ("Get" / "Set path…") and installed apps ("Change path…"). */
export function AppRowMenu({
  app,
  kind,
  openUpward,
  triggerRef,
  onGet,
  onSetPath,
  onResetPath,
  onClose,
}: AppRowMenuProps) {
  const { t } = useTranslation();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const firstEnabled = menuRef.current?.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled)',
    );
    firstEnabled?.focus();
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
      return;
    }

    if (event.key === 'Tab') {
      triggerRef?.current?.focus();
      onClose(false);
      return;
    }

    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return;
    }

    event.preventDefault();
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      ) ?? [],
    );
    if (items.length === 0) {
      return;
    }
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const nextIndex = (currentIndex + delta + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (
      nextTarget &&
      (menuRef.current?.contains(nextTarget) || triggerRef?.current?.contains(nextTarget))
    ) {
      return;
    }
    onClose(false);
  };

  const positionClass = openUpward ? 'bottom-full mb-1.5' : 'top-full mt-1.5';
  const alignClass = kind === 'more' ? 'right-0' : 'right-9';
  const menuAriaLabel =
    kind === 'setup'
      ? t('menu.setupMenuLabel', { name: app.name })
      : t('menu.moreLabel', { name: app.name });

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={menuAriaLabel}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
      className={`absolute ${positionClass} ${alignClass} z-40 w-[264px] rounded-[14px] border border-[var(--color-line)] bg-[var(--color-tile)] p-1.5 shadow-lg`}
    >
      {kind === 'setup' ? (
        <>
          <button
            type="button"
            role="menuitem"
            disabled={!app.getUrl}
            title={!app.getUrl ? t('status.notReleased') : undefined}
            onClick={() => {
              onGet();
              onClose();
            }}
            className="flex min-h-[48px] w-full items-start gap-3 rounded-[10px] px-3 py-2 text-left transition-colors hover:bg-[var(--color-hover)] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
          >
            <Download
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-muted)]"
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-semibold text-[var(--color-text)]">
                {t('menu.get')}
              </span>
              <span className="block truncate text-[12px] text-[var(--color-subtle)]">
                {app.getUrl ? formatGetUrlDisplay(app.getUrl) : t('status.notReleased')}
              </span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onSetPath();
              onClose();
            }}
            className="flex min-h-[48px] w-full items-start gap-3 rounded-[10px] px-3 py-2 text-left transition-colors hover:bg-[var(--color-hover)]"
          >
            <Folder
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-muted)]"
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-semibold text-[var(--color-text)]">
                {t('menu.setPath')}
              </span>
              <span className="block truncate text-[12px] text-[var(--color-subtle)]">
                {t('menu.setPathHint')}
              </span>
            </span>
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onSetPath();
              onClose();
            }}
            className="flex min-h-[48px] w-full items-start gap-3 rounded-[10px] px-3 py-2 text-left transition-colors hover:bg-[var(--color-hover)]"
          >
            <Folder
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-muted)]"
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-semibold text-[var(--color-text)]">
                {t('menu.changePath')}
              </span>
              <span className="block truncate text-[12px] text-[var(--color-subtle)]">
                {t('menu.changePathHint')}
              </span>
            </span>
          </button>

          {app.source === 'manual' && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onResetPath();
                onClose();
              }}
              className="flex min-h-[44px] w-full items-center gap-3 rounded-[10px] px-3 py-2 text-left transition-colors hover:bg-[var(--color-hover)]"
            >
              <RotateCcw
                className="h-4 w-4 shrink-0 text-[var(--color-muted)]"
                aria-hidden="true"
              />
              <span className="text-[13.5px] font-medium text-[var(--color-text)]">
                {t('menu.resetPath')}
              </span>
            </button>
          )}
        </>
      )}
    </div>
  );
}
