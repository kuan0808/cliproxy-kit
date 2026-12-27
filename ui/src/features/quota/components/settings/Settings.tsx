/**
 * The settings page. Its parts stand in the order they matter in; every change on it counts at once,
 * and the message at the bottom says what it did.
 */

import { useEffect, useRef, type ReactNode } from 'react';
import { accountsOf, PROVIDERS } from '../../accountChoice';
import { unshown, useSettingsState } from '../../settingsStore';
import { useSay } from '../../settingsWords';
import { bumpUsageVersion } from '../../usageRefresh';
import { failureText } from '../../usageFormat';
import type { ReadFailure } from '@/services/api';
import { Accounts, ToAccounts } from './Accounts';
import { Ask, PayAgain } from './Ask';
import { useDesk } from './context';
import { useHandOver } from './focus';
import { Found } from './Found';
import { accountHits, type Hit } from './hits';
import { Pill } from './Pill';
import { Repair } from './Repair';
import styles from './settings.module.scss';

interface SettingsProps {
  /** Why the accounts could not be read. */
  failure: ReadFailure | null;
  search: string;
  onSearch: (text: string) => void;
}

export function Settings({ failure, search, onSearch }: SettingsProps) {
  const { store, now } = useDesk();
  const state = useSettingsState(store);
  const { status, failure: unread, schema, policy, world, asking, consent } = state;
  const v = useSay(now);
  const { t } = v;
  const box = useRef<HTMLElement>(null);

  // It takes back the last change, as everywhere else. In a field it belongs to the field, and an
  // open question or menu is answered first.
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      const { target } = event;
      if (event.key.toLowerCase() !== 'z' || !(event.metaKey || event.ctrlKey)) return;
      if (event.shiftKey || event.altKey || !store.get().before) return;
      if (target instanceof Element && target.closest('input, textarea, select')) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      store.undo();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [store]);

  const go = ({ part, focus }: Hit) => {
    onSearch('');
    // The parts are there again once the search is gone.
    setTimeout(() => {
      const at = box.current?.querySelector<HTMLElement>(`[data-part="${part}"]`);
      at?.scrollIntoView?.({ block: 'start', behavior: 'instant' });
      const to = focus && at?.querySelector<HTMLElement>(focus);
      (to || at?.querySelector<HTMLElement>('h2'))?.focus({ preventScroll: true });
    });
  };

  const listed =
    !!world &&
    !!policy &&
    PROVIDERS.some((provider) => accountsOf(world, policy, provider).length > 0);
  /** The accounts say it above themselves. Without them it stands alone. */
  const alone = !listed && !!unshown(schema) && (world ? !search.trim() : !!failure);
  const accounts = () => {
    if (!world || !policy)
      return failure ? (
        <Unread failure={failure} onRetry={bumpUsageVersion} />
      ) : (
        <p className={styles.muted}>{t('quota_settings.loading')}</p>
      );
    if (listed) return <Accounts world={world} policy={policy} />;
    return (
      <Block>
        <h2>{v.words('quota_accounts')('empty_title')}</h2>
        <p>{v.words('quota_accounts')('empty_text')}</p>
        <ToAccounts route="/oauth" />
      </Block>
    );
  };
  const parts = () => {
    if (!policy)
      return status === 'unavailable' && unread ? (
        <Unread failure={unread} onRetry={() => void store.load()} />
      ) : (
        <p className={styles.muted}>{t('quota_settings.loading')}</p>
      );
    if (search.trim() && world) {
      const hits = accountHits(v, world, policy, now);
      return <Found search={search} hits={hits} onGo={go} />;
    }
    return accounts();
  };
  return (
    <>
      <section ref={box} className={styles.settings} aria-label={t('quota_settings.title')}>
        {alone && <Repair />}
        {parts()}
      </section>
      <Pill />
      {asking && <Ask key={`ask-${asking.provider}`} asking={asking} />}
      {consent && policy && <PayAgain key="pay" rules={consent} policy={policy} />}
    </>
  );
}

/** Stands in the place of the settings. */
function Block({ role, children }: { role?: 'alert'; children: ReactNode }) {
  const block = useHandOver<HTMLDivElement>();
  return (
    <div ref={block} className={styles.empty} role={role}>
      {children}
    </div>
  );
}

function Unread({ failure, onRetry }: { failure: ReadFailure; onRetry: () => void }) {
  const { t } = useSay(0);
  return (
    <Block role="alert">
      <h2>{t('quota_settings.unavailable')}</h2>
      <p>{failureText(t, failure)}</p>
      <button type="button" className={styles.strong} onClick={onRetry}>
        {t('quota_settings.retry')}
      </button>
    </Block>
  );
}
