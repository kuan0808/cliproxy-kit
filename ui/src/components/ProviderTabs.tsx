import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getAuthFileIcon, getTypeLabel } from '@/utils/providers';
import styles from './ProviderTabs.module.scss';

export type ProviderTabsProps = {
  types: string[];
  counts: Record<string, number>;
  active: string;
  observed: string[];
  onChange: (type: string) => void;
};

/** Ends a list that is too long for its menu between two rows, where it opens. */
function endBetweenRows(menu: HTMLElement | null | undefined) {
  if (!menu) return;
  const at = menu.scrollTop;
  menu.style.maxHeight = '';
  if (menu.scrollHeight > menu.clientHeight) {
    const top = menu.getBoundingClientRect().top;
    const room = menu.clientTop + menu.clientHeight;
    const ends = [...menu.querySelectorAll('button')]
      .map((row) => row.getBoundingClientRect().bottom + at - top)
      .filter((end) => end <= room);
    if (ends.length) menu.style.maxHeight = `${Math.max(...ends) + menu.clientTop}px`;
  }
  menu.scrollTop = at;
}

/** The current filter stays visible, even for a long product name in a narrow frame. */
export function ProviderTabs({ types, counts, active, observed, onChange }: ProviderTabsProps) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const menu = useRef<HTMLDetailsElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const few = types.length <= 3 && !observed.length;
  const fit = () => {
    if (menu.current?.open) endBetweenRows(input.current?.parentElement);
  };
  // After every render: a search and a new answer of the proxy change the rows.
  useLayoutEffect(fit);
  useEffect(() => {
    if (few) return;
    // The search field gets its size as the menu opens, before that is painted.
    const watch = new ResizeObserver(fit);
    watch.observe(input.current!);
    window.addEventListener('resize', fit);
    return () => {
      watch.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, [few]);
  const label = (type: string) =>
    type === 'all' ? t('auth_files.filter_all') : getTypeLabel(t, type);
  const matches = types.filter((type) =>
    label(type).toLowerCase().includes(search.trim().toLowerCase())
  );
  const close = () => {
    if (menu.current) {
      menu.current.open = false;
      menu.current.querySelector('summary')?.focus();
    }
    setSearch('');
  };
  const option = (type: string) => (
    <button
      key={type}
      type="button"
      aria-pressed={active === type}
      onClick={() => {
        onChange(type);
        close();
      }}
    >
      {(type === 'claude' || type === 'codex') && (
        <img width="14" height="14" alt="" src={getAuthFileIcon(type, 'light') ?? undefined} />
      )}
      {label(type)} <span>({counts[type]})</span>
    </button>
  );

  if (few) {
    return (
      <div className={styles.tabs} role="group" aria-label={t('quota_pilot.provider_label')}>
        {types.map(option)}
      </div>
    );
  }

  return (
    <details
      ref={menu}
      className={styles.filter}
      onToggle={(event) => {
        if (event.currentTarget.open) input.current?.focus();
        else setSearch('');
      }}
      onMouseDown={(event) => {
        if (event.target !== input.current) event.preventDefault();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') close();
      }}
    >
      <summary>
        <span>{t('quota_pilot.provider_label')}</span>
        {label(active)} · {counts[active]}
      </summary>
      <div className={styles.menu}>
        <input
          id="provider-search"
          className="input"
          type="search"
          aria-label={t('quota_pilot.provider_find')}
          placeholder={t('quota_pilot.provider_find')}
          ref={input}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && matches.length === 1) {
              onChange(matches[0]);
              close();
            }
          }}
        />
        {matches.filter((type) => !observed.includes(type)).map(option)}
        {matches.some((type) => observed.includes(type)) && (
          <div className={styles.observed}>
            {matches.filter((type) => observed.includes(type)).map(option)}
          </div>
        )}
        {!matches.length && <p role="status">{t('quota_pilot.provider_none')}</p>}
      </div>
    </details>
  );
}
