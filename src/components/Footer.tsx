import { Moon, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useSettingsStore } from '../stores/settingsStore';
import type { Language } from '../types/apps';

/** Launcher footer with minimize-after-launch toggle, DE/EN language switcher, and theme toggle. */
export function Footer() {
  const { t } = useTranslation();
  const minimizeAfterLaunch = useSettingsStore((s) => s.settings.minimizeAfterLaunch);
  const resolvedLanguage = useSettingsStore((s) => s.resolvedLanguage);
  const resolvedTheme = useSettingsStore((s) => s.resolvedTheme);
  const setLanguage = useSettingsStore((s) => s.setLanguage);
  const toggleTheme = useSettingsStore((s) => s.toggleTheme);
  const setMinimizeAfterLaunch = useSettingsStore((s) => s.setMinimizeAfterLaunch);

  const isDark = resolvedTheme === 'dark';
  const themeLabel = isDark ? t('footer.themeToLight') : t('footer.themeToDark');

  const languageOptions: readonly { code: Language; label: string }[] = [
    { code: 'de', label: t('footer.langDe') },
    { code: 'en', label: t('footer.langEn') },
  ];

  return (
    <footer className="flex min-h-[56px] shrink-0 items-center justify-between border-t border-[var(--color-line)] bg-[var(--color-tile)] px-6 py-2">
      <label className="flex min-h-[44px] cursor-pointer select-none items-center gap-2.5 text-[13px] text-[var(--color-muted)]">
        <input
          type="checkbox"
          checked={minimizeAfterLaunch}
          onChange={(event) => void setMinimizeAfterLaunch(event.target.checked)}
          className="h-4 w-4 cursor-pointer rounded border border-[var(--color-border)] accent-[var(--color-node-on)]"
        />
        <span>{t('footer.minimizeAfterLaunch')}</span>
      </label>

      <div className="flex items-center gap-2">
        <div
          role="group"
          aria-label={t('footer.language')}
          className="flex items-center rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5"
        >
          {languageOptions.map(({ code, label }) => {
            const active = resolvedLanguage === code;
            return (
              <button
                key={code}
                type="button"
                aria-pressed={active}
                onClick={() => void setLanguage(code)}
                className={`min-h-[30px] min-w-[36px] rounded-md px-2.5 text-xs font-semibold transition-colors ${
                  active
                    ? 'bg-[var(--color-node-on)] text-[var(--color-node-on-text)]'
                    : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => void toggleTheme()}
          aria-label={themeLabel}
          title={themeLabel}
          className="flex h-[34px] w-[34px] items-center justify-center rounded-lg border border-[var(--color-border)] bg-[var(--color-tile)] text-[var(--color-muted)] transition-colors hover:bg-[var(--color-hover)] hover:text-[var(--color-text)]"
        >
          {isDark ? (
            <Sun className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Moon className="h-4 w-4" aria-hidden="true" />
          )}
        </button>
      </div>
    </footer>
  );
}
