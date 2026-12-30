import { AlertCircle, Check, ExternalLink, Folder, RotateCcw, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { APP_ICONS } from '../lib/appAssets';
import { pickExecutableFile, validateAppPath } from '../lib/tauri';
import type { AppId, AppStatus, PathValidation, SearchedLocation } from '../types/apps';

const VALIDATION_DEBOUNCE_MS = 180;
const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

interface PathDialogProps {
  app: AppStatus;
  onApply: (id: AppId, path: string) => Promise<boolean>;
  onReset: (id: AppId) => Promise<void>;
  onGet: (id: AppId) => void;
  onClose: () => void;
}

function formatSearchedLocation(location: SearchedLocation, t: (key: string) => string): string {
  switch (location.kind) {
    case 'path':
      return location.value;
    case 'envPath':
      return t('searched.envPath');
    case 'windowsRegistry':
      return t('searched.windowsRegistry');
    case 'spotlight':
      return t('searched.spotlight');
    case 'flatpak':
      return t('searched.flatpak');
    case 'desktopFiles':
      return t('searched.desktopFiles');
  }
}

/** Modal dialog for picking, validating, applying, or resetting a manual app executable path. */
export function PathDialog({ app, onApply, onReset, onGet, onClose }: PathDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const inputId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const currentAppIdRef = useRef<AppId>(app.id);

  const initialPath = app.customPath ?? app.path ?? '';
  const [inputState, setInputState] = useState<{ appId: AppId; value: string }>({
    appId: app.id,
    value: initialPath,
  });
  const pathInput = inputState.appId === app.id ? inputState.value : initialPath;
  const setPathInput = (value: string) => setInputState({ appId: app.id, value });

  const [validationState, setValidationState] = useState<{
    appId: AppId;
    input: string;
    result: PathValidation;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    currentAppIdRef.current = app.id;
  }, [app.id]);

  const trimmedInput = pathInput.trim();
  const validation =
    trimmedInput && validationState?.appId === app.id && validationState.input === trimmedInput
      ? validationState.result
      : null;
  const validating = Boolean(trimmedInput) && validation === null;

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    inputRef.current?.select();

    return () => {
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) {
        event.preventDefault();
        onClose();
        return;
      }

      if (event.key !== 'Tab') {
        return;
      }

      const container = dialogRef.current;
      if (!container) {
        return;
      }
      const focusable = Array.from(
        container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter((el) => !el.hasAttribute('disabled') && el.tabIndex !== -1);

      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose, saving]);

  useEffect(() => {
    if (!trimmedInput) {
      return;
    }

    const targetAppId = app.id;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void validateAppPath(targetAppId, trimmedInput)
        .then((result) => {
          if (!cancelled) {
            setValidationState({ appId: targetAppId, input: trimmedInput, result });
          }
        })
        .catch(() => {
          if (!cancelled) {
            setValidationState({
              appId: targetAppId,
              input: trimmedInput,
              result: {
                ok: false,
                resolvedPath: null,
                error: 'notFound',
                warning: null,
              },
            });
          }
        });
    }, VALIDATION_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [app.id, trimmedInput]);

  const handleBrowse = async () => {
    const targetAppId = app.id;
    try {
      const picked = await pickExecutableFile();
      if (picked && currentAppIdRef.current === targetAppId) {
        setInputState({ appId: targetAppId, value: picked });
        inputRef.current?.focus();
      }
    } catch {
      // Ignore file-picker cancellation or native dialog IPC failures.
    }
  };

  const canApply = Boolean(validation?.ok) && !validating && !saving;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canApply) {
      return;
    }
    setSaving(true);
    try {
      await onApply(app.id, pathInput.trim());
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    try {
      await onReset(app.id);
    } finally {
      setSaving(false);
    }
  };

  const isChangeMode = app.installed;
  const applyLabel =
    validation?.warning === 'nameMismatch' ? t('common.applyAnyway') : t('common.apply');

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[calc(100%-16px)] w-full max-w-[520px] flex-col overflow-hidden rounded-2xl border border-[var(--color-line)] bg-[var(--color-tile)] text-[var(--color-text)] shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-3">
          <div className="flex items-center gap-3.5">
            <img
              src={APP_ICONS[app.id]}
              alt=""
              aria-hidden="true"
              className="h-12 w-12 shrink-0 rounded-[11px] object-cover"
            />
            <div>
              <div
                className={`flex items-center gap-1.5 text-[12.5px] font-medium ${
                  app.installed ? 'text-[var(--color-ok)]' : 'text-[var(--color-warn-text)]'
                }`}
              >
                {app.installed ? (
                  <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[var(--color-ok)] text-[var(--color-node-on-text)]">
                    <Check className="h-2.5 w-2.5 stroke-[3]" aria-hidden="true" />
                  </span>
                ) : (
                  <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[var(--color-warn)] text-[var(--color-node-on-text)]">
                    <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                )}
                <span>{app.installed ? t('status.installed') : t('status.notFound')}</span>
              </div>
              <h2
                id={titleId}
                className="mt-0.5 text-[18px] leading-snug font-bold tracking-tight text-[var(--color-text)]"
              >
                {isChangeMode
                  ? t('pathDialog.titleChange', { name: app.name })
                  : t('pathDialog.titleSet', { name: app.name })}
              </h2>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label={t('window.close')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--color-muted)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-text)]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-5">
            <p className="text-[13.5px] leading-relaxed text-[var(--color-muted)]">
              {isChangeMode
                ? t('pathDialog.introChange', { name: app.name })
                : t('pathDialog.introSet', { name: app.name })}
            </p>

            <div className="mt-4">
              <label
                htmlFor={inputId}
                className="block text-[13px] font-semibold text-[var(--color-text)]"
              >
                {t('pathDialog.executable')}
              </label>

              <div className="mt-1.5 flex items-center gap-2.5">
                <input
                  ref={inputRef}
                  id={inputId}
                  type="text"
                  value={pathInput}
                  onChange={(event) => setPathInput(event.target.value)}
                  placeholder={t('pathDialog.placeholder')}
                  spellCheck={false}
                  autoComplete="off"
                  className="font-mono-path h-[42px] min-w-0 flex-1 rounded-[10px] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 text-[13px] text-[var(--color-text)] placeholder:text-[var(--color-subtle)]"
                />
                <button
                  type="button"
                  onClick={() => void handleBrowse()}
                  className="flex h-[42px] shrink-0 items-center gap-2 rounded-[10px] border border-[var(--color-border)] bg-[var(--color-tile)] px-3.5 text-[13px] font-medium text-[var(--color-text)] transition-colors hover:bg-[var(--color-hover)]"
                >
                  <Folder className="h-4 w-4 text-[var(--color-muted)]" aria-hidden="true" />
                  <span>{t('pathDialog.browse')}</span>
                </button>
              </div>

              <div aria-live="polite" className="mt-2 min-h-[20px] text-[12px]">
                {!pathInput.trim() ? (
                  <p className="text-[var(--color-subtle)]">{t('pathDialog.hint')}</p>
                ) : validation?.ok && !validation.warning ? (
                  <p className="flex items-center gap-1.5 font-medium text-[var(--color-ok)]">
                    <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('pathDialog.valid', { name: app.name })}</span>
                  </p>
                ) : validation?.ok && validation.warning === 'nameMismatch' ? (
                  <p className="flex items-center gap-1.5 font-medium text-[var(--color-warn-text)]">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('pathDialog.nameMismatch', { name: app.name })}</span>
                  </p>
                ) : validation?.error === 'notFound' ? (
                  <p className="flex items-center gap-1.5 font-medium text-[var(--color-warn-text)]">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('pathDialog.notFound')}</span>
                  </p>
                ) : validation?.error === 'notExecutable' ? (
                  <p className="flex items-center gap-1.5 font-medium text-[var(--color-warn-text)]">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('pathDialog.notExecutable')}</span>
                  </p>
                ) : (
                  <p className="text-[var(--color-subtle)]">{t('pathDialog.hint')}</p>
                )}
              </div>
            </div>

            {app.searched.length > 0 && (
              <div className="mt-4 rounded-xl border border-[var(--color-line)] bg-[var(--color-bg)] px-4 py-3">
                <p className="text-[11px] font-semibold uppercase tracking-[0.07em] text-[var(--color-subtle)]">
                  {t('pathDialog.searched')}
                </p>
                <ul className="font-mono-path mt-1.5 max-h-[112px] space-y-1 overflow-y-auto text-[12px] text-[var(--color-muted)]">
                  {app.searched.map((location, index) => {
                    const label = formatSearchedLocation(location, t);
                    return (
                      <li key={`${location.kind}-${index}`} className="truncate" title={label}>
                        {label}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 border-t border-[var(--color-line)] px-6 py-4">
            <div className="min-w-0">
              {app.customPath !== null ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleReset()}
                  className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--color-muted)] transition-colors hover:text-[var(--color-text)] disabled:opacity-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('pathDialog.resetPath')}</span>
                </button>
              ) : !app.installed && app.getUrl ? (
                <button
                  type="button"
                  onClick={() => onGet(app.id)}
                  className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--color-text)] transition-opacity hover:opacity-80"
                >
                  <span>{t('pathDialog.getLink')}</span>
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              ) : !app.installed ? (
                <span className="text-[12.5px] text-[var(--color-subtle)]">
                  {t('pathDialog.noRelease')}
                </span>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-2.5">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="min-h-[38px] rounded-[10px] border border-[var(--color-border)] bg-[var(--color-tile)] px-4 text-[13px] font-medium text-[var(--color-text)] transition-colors hover:bg-[var(--color-hover)] disabled:opacity-50"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={!canApply}
                className="min-h-[38px] rounded-[10px] bg-[var(--color-node-on)] px-4 text-[13px] font-semibold text-[var(--color-node-on-text)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {applyLabel}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
