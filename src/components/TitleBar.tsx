import { Minus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import rapidSuiteLogo from '../assets/rapidsuite-logo.png';
import { closeMainWindow, minimizeMainWindow } from '../lib/tauri';

/** Custom 38px draggable title bar with logo, app title, minimize, and close controls. */
export function TitleBar() {
  const { t } = useTranslation();

  const handleMinimize = async () => {
    try {
      await minimizeMainWindow();
    } catch {
      // Ignore native window minimize IPC failures.
    }
  };

  const handleClose = async () => {
    try {
      await closeMainWindow();
    } catch {
      // Ignore native window close IPC failures.
    }
  };

  return (
    <header
      data-tauri-drag-region
      className="flex h-[38px] shrink-0 select-none items-center justify-between border-b border-[var(--color-line)] bg-[var(--color-tile)] px-3.5"
    >
      <div data-tauri-drag-region className="flex items-center gap-2">
        <img
          src={rapidSuiteLogo}
          alt={t('app.name')}
          className="pointer-events-none h-5 w-5 rounded-[4px]"
        />
        <span
          data-tauri-drag-region
          className="text-[13px] font-semibold tracking-tight text-[var(--color-text)]"
        >
          {t('app.name')}
        </span>
      </div>

      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => void handleMinimize()}
          aria-label={t('window.minimize')}
          title={t('window.minimize')}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--color-muted)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-text)]"
        >
          <Minus className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => void handleClose()}
          aria-label={t('window.close')}
          title={t('window.close')}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--color-muted)] transition-colors hover:bg-[var(--color-close-hover-bg)] hover:text-[var(--color-close-hover-text)]"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
