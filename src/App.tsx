import { AlertTriangle, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Footer } from './components/Footer';
import { PathDialog } from './components/PathDialog';
import { ResizeHandles } from './components/ResizeHandles';
import { TitleBar } from './components/TitleBar';
import { WorkflowHeader } from './components/WorkflowHeader';
import { WorkflowList } from './components/WorkflowList';
import { listenRunStateChanged, showMainWindow } from './lib/tauri';
import { useAppsStore } from './stores/appsStore';
import { useSettingsStore } from './stores/settingsStore';
import type { AppStatus } from './types/apps';

/** Root RapidSuite launcher shell. */
export function App() {
  const { t } = useTranslation();
  const [listenerError, setListenerError] = useState(false);
  const loadSettings = useSettingsStore((s) => s.loadSettings);
  const syncSystemTheme = useSettingsStore((s) => s.syncSystemTheme);
  const configCorrupted = useSettingsStore((s) => s.configCorrupted);
  const configReadError = useSettingsStore((s) => s.configReadError);
  const settingsErrorCode = useSettingsStore((s) => s.errorCode);
  const dismissSettingsNotice = useSettingsStore((s) => s.dismissNotice);

  const apps = useAppsStore((s) => s.apps);
  const scanning = useAppsStore((s) => s.scanning);
  const appsErrorCode = useAppsStore((s) => s.errorCode);
  const launchFailedAppName = useAppsStore((s) => s.launchFailedAppName);
  const openMenu = useAppsStore((s) => s.openMenu);
  const pathDialogAppId = useAppsStore((s) => s.pathDialogAppId);
  const detect = useAppsStore((s) => s.detect);
  const saveAppPath = useAppsStore((s) => s.saveAppPath);
  const resetAppPath = useAppsStore((s) => s.resetAppPath);
  const launch = useAppsStore((s) => s.launch);
  const openGet = useAppsStore((s) => s.openGet);
  const applyRunStateEvent = useAppsStore((s) => s.applyRunStateEvent);
  const toggleMenu = useAppsStore((s) => s.toggleMenu);
  const closeMenu = useAppsStore((s) => s.closeMenu);
  const openPathDialog = useAppsStore((s) => s.openPathDialog);
  const closePathDialog = useAppsStore((s) => s.closePathDialog);
  const dismissAppsError = useAppsStore((s) => s.dismissError);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;

    void detect();
    void loadSettings().finally(() => {
      // Call show() directly: on Wayland/WebKitGTK, requestAnimationFrame does not fire while hidden.
      void Promise.resolve(showMainWindow()).catch((error) => {
        console.error('Failed to show main window:', error);
      });
    });
    void Promise.resolve(
      listenRunStateChanged((event) => {
        if (active) {
          applyRunStateEvent(event);
        }
      }),
    )
      .then((dispose) => {
        if (active) {
          unlisten = dispose;
        } else {
          dispose();
        }
      })
      .catch((error) => {
        console.error('Failed to subscribe to run-state events:', error);
        if (active) {
          setListenerError(true);
        }
      });

    const cleanupMedia = (() => {
      if (typeof window.matchMedia !== 'function') {
        return undefined;
      }
      const media = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = (event: MediaQueryListEvent) => syncSystemTheme(event.matches);
      media.addEventListener('change', onChange);
      return () => media.removeEventListener('change', onChange);
    })();

    return () => {
      active = false;
      unlisten?.();
      cleanupMedia?.();
    };
  }, [applyRunStateEvent, detect, loadSettings, syncSystemTheme]);

  const activeErrorCode = settingsErrorCode ?? appsErrorCode ?? (listenerError ? 'unknown' : null);
  const noticeText = launchFailedAppName
    ? t('status.launchFailed', { name: launchFailedAppName })
    : configReadError
      ? t('status.configReadError')
      : configCorrupted
        ? t('status.configCorrupted')
        : activeErrorCode === 'configWrite'
          ? t('errors.configWrite')
          : activeErrorCode
            ? t('errors.unknown')
            : null;

  const dismissNotice = () => {
    setListenerError(false);
    dismissSettingsNotice();
    dismissAppsError();
  };

  const foundCount = apps.filter((app) => app.installed).length;
  const pathDialogApp = pathDialogAppId
    ? (apps.find((app) => app.id === pathDialogAppId) ?? null)
    : null;

  const handleTileClick = (app: AppStatus) => {
    if (!app.installed) {
      toggleMenu(app.id, 'setup');
      return;
    }
    closeMenu();
    void launch(app.id);
  };

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden rounded-xl border border-[var(--color-line)] bg-[var(--color-bg)] text-[var(--color-text)]">
      <div
        inert={Boolean(pathDialogApp)}
        aria-hidden={pathDialogApp ? true : undefined}
        className="flex min-h-0 flex-1 flex-col"
      >
        <ResizeHandles />
        <TitleBar />

        {noticeText && (
          <div
            role="alert"
            className="mx-6 mt-4 flex items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-tile)] px-3.5 py-2.5 text-xs text-[var(--color-warn-text)]"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle
                className="h-4 w-4 shrink-0 text-[var(--color-warn)]"
                aria-hidden="true"
              />
              <span>{noticeText}</span>
            </div>
            <button
              type="button"
              onClick={dismissNotice}
              aria-label={t('window.close')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--color-muted)] hover:bg-[var(--color-hover)] hover:text-[var(--color-text)]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto px-7 pt-5 pb-4">
          <WorkflowHeader
            foundCount={foundCount}
            totalCount={apps.length}
            scanning={scanning}
            onRescan={() => void detect()}
          />
          <WorkflowList
            apps={apps}
            openMenu={openMenu}
            onTileClick={handleTileClick}
            onToggleMoreMenu={(id) => toggleMenu(id, 'more')}
            onGet={(id) => void openGet(id)}
            onSetPath={openPathDialog}
            onResetPath={(id) => void resetAppPath(id)}
            onCloseMenu={closeMenu}
          />
        </main>

        <Footer />
      </div>

      {pathDialogApp && (
        <PathDialog
          key={pathDialogApp.id}
          app={pathDialogApp}
          onApply={saveAppPath}
          onReset={resetAppPath}
          onGet={(id) => void openGet(id)}
          onClose={closePathDialog}
        />
      )}
    </div>
  );
}

export default App;
