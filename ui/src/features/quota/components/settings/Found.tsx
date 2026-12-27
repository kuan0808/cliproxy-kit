/** The one search over all settings. Each part of the page adds its own to the list. */

import { useTranslation } from 'react-i18next';
import { searchText } from '../../searchText';
import type { Hit } from './goto';
import styles from './settings.module.scss';

const MOST = 8;

interface FoundProps {
  search: string;
  hits: Hit[];
  /** Whether every part has added its own. Without that, nothing can be said to be missing. */
  complete: boolean;
  onGo: (hit: Hit) => void;
}

export function Found({ search, hits, complete, onGo }: FoundProps) {
  const { t } = useTranslation();
  const query = searchText(search);
  const found = hits
    .filter(({ label, place, more }) =>
      searchText(`${label} ${place ?? ''} ${more}`).includes(query)
    )
    .slice(0, MOST);
  if (!found.length)
    return (
      complete && (
        <p className={styles.muted} role="status">
          {t('quota_settings.find_none', { query: search.trim() })}
        </p>
      )
    );
  return (
    <div className={styles.tray}>
      <ul className={styles.sheet} aria-label={t('quota_settings.find_label')}>
        {found.map((hit) => (
          <li key={`${hit.place} ${hit.label}`}>
            <button type="button" className={styles.setting} onClick={() => onGo(hit)}>
              <span>
                <strong>{hit.label}</strong>
                {hit.place && <small>{hit.place}</small>}
              </span>
              {hit.value && <span data-value="">{hit.value}</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
