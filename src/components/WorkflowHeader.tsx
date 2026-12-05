import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface WorkflowHeaderProps {
  foundCount: number;
  totalCount: number;
  scanning: boolean;
  onRescan: () => void;
}

/** Top header showing ecosystem title, subtitle, discovered app counter, and rescan button. */
export function WorkflowHeader({
  foundCount,
  totalCount,
  scanning,
  onRescan,
}: WorkflowHeaderProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--color-subtle)]">
          {t('header.eyebrow')}
        </p>
        <h1 className="mt-1 text-[24px] leading-tight font-bold tracking-tight text-[var(--color-text)]">
          {t('header.title')}
        </h1>
        <p className="mt-1 text-[13.5px] text-[var(--color-muted)]">{t('header.subtitle')}</p>
      </div>

      <div className="flex shrink-0 items-center gap-3">
        <span className="text-[13px] whitespace-nowrap text-[var(--color-muted)]">
          {t('header.foundCount', { count: foundCount, total: totalCount })}
        </span>
        <button
          type="button"
          onClick={onRescan}
          disabled={scanning}
          className="flex min-h-[38px] items-center gap-2 rounded-[10px] border border-[var(--color-border)] bg-[var(--color-tile)] px-3.5 text-[13px] font-medium whitespace-nowrap text-[var(--color-text)] transition-colors hover:bg-[var(--color-hover)] disabled:cursor-wait disabled:opacity-65"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 text-[var(--color-muted)] ${scanning ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>{scanning ? t('header.scanning') : t('header.rescan')}</span>
        </button>
      </div>
    </div>
  );
}
