/**
 * The settings page. Its parts stand in the order they matter in; every change on it counts at once,
 * and the message at the bottom says what it did.
 */

import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { accountsOf, PROVIDERS } from '../../accountChoice';
import { useClients } from '../../hooks/usePayerSelectors';
import { parseModelChoice } from '../../pickModel';
import { unshown, useSettingsState } from '../../settingsStore';
import { useSay } from '../../settingsWords';
import { bumpUsageVersion } from '../../usageRefresh';
import { failureText } from '../../usageFormat';
import { Navigation, type Destination } from '../../visit';
import type { ReadFailure } from '@/services/api';
import type { QuotaPilotSnapshot } from '@/types';
import { Accounts, ToAccounts } from './Accounts';
import { Ask, PayAgain } from './Ask';
import { useDesk } from './context';
import { ExtraUsage } from './ExtraUsage';
import { findsBelow } from './finds';
import { Flow } from './Flow';
import { useHandOver } from './focus';
import { Found } from './Found';
import { HELP_BUTTON, useArrival, type Goto, type Hit } from './goto';
import { Help } from './Help';
import { accountHits } from './hits';
import { Numbers } from './Numbers';
import { Pill } from './Pill';
import { Repair } from './Repair';
import styles from './settings.module.scss';

/** Where a link of another view leads. */
function asked(target: Destination | undefined): Goto | null {
  if (target?.permissions) return { part: 'extra' };
  // The first one's accounts stand at the top already, under what the page has to say.
  const accounts = PROVIDERS.slice(1).find((provider) => provider === target?.accounts);
  if (accounts) return { part: accounts };
  const model = parseModelChoice(target?.choice ?? '');
  return model && { part: 'models', model: `${model.provider}:${model.model}` };
}

interface SettingsProps {
  /** Null while none that tells about extra usage could be read. */
  snapshot: QuotaPilotSnapshot | null;
  /** Why the accounts could not be read. */
  failure: ReadFailure | null;
  search: string;
  onSearch: (text: string) => void;
}

export function Settings({ snapshot, failure, search, onSearch }: SettingsProps) {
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

  const listed =
    !!world &&
    !!policy &&
    PROVIDERS.some((provider) => accountsOf(world, policy, provider).length > 0);
  const searching = !!policy && !!search.trim();
  /** The accounts say it above themselves. Without them it stands alone. */
  const alone = !listed && !searching && !!unshown(schema) && (!!world || !!failure);

  const visit = useContext(Navigation)?.visit;
  const [goto, setGoto] = useState<Goto | null>(() => asked(visit?.target));
  /** The button that opens Help, once a hit has opened it. */
  const [help, setHelp] = useState<HTMLElement | null>(null);
  const clients = useClients(
    !!schema?.options.claude_extra_usage,
    schema?.bootId ?? '',
    snapshot?.generatedAtMs ?? null
  );
  const part = { store, snapshot, now, goto, onArrive: () => setGoto(null), onGo: setGoto };
  const go = ({ to }: Hit) => {
    onSearch('');
    if (to === 'help') setHelp(document.getElementById(HELP_BUTTON));
    else setGoto(to);
  };
  useArrival(
    goto,
    !searching && listed && PROVIDERS.some((provider) => provider === goto?.part),
    () => {
      const at = box.current?.querySelector<HTMLElement>(`[data-part="${goto?.part}"]`);
      at?.scrollIntoView?.({ block: 'start', behavior: 'instant' });
      const focus = goto && 'focus' in goto ? goto.focus : undefined;
      const to = focus && at?.querySelector<HTMLElement>(focus);
      (to || at?.querySelector<HTMLElement>('h2'))?.focus({ preventScroll: true });
    },
    part.onArrive
  );
  const hits = searching
    ? [...(world ? accountHits(v, world, policy, now) : []), ...findsBelow(v, state, clients, now)]
    : [];
  /** What stands first: the accounts, or why there are none yet. */
  const accounts = () => {
    const [why, retry] = policy
      ? [failure, bumpUsageVersion]
      : [status === 'unavailable' ? unread : null, () => void store.load()];
    if (!world || !policy)
      return why ? (
        <Unread failure={why} onRetry={retry} />
      ) : (
        <p className={styles.muted}>{t('quota_settings.loading')}</p>
      );
    if (listed) return <Accounts world={world} policy={policy} clients={clients} />;
    return (
      <Block>
        <h2>{v.words('quota_accounts')('empty_title')}</h2>
        <p>{v.words('quota_accounts')('empty_text')}</p>
        <ToAccounts route="/oauth" />
      </Block>
    );
  };
  return (
    <>
      <section ref={box} className={styles.settings} aria-label={t('quota_settings.title')}>
        {alone && <Repair />}
        {(!searching || !world) && accounts()}
        {searching && <Found search={search} hits={hits} complete={!!world} onGo={go} />}
        {policy && !searching && (
          <>
            <Flow {...part} clients={clients} />
            <ExtraUsage {...part} clients={clients} />
            <Numbers {...part} />
          </>
        )}
      </section>
      <Pill clients={clients} />
      {help && <Help anchor={help} onClose={() => setHelp(null)} />}
      {asking && <Ask key={`ask-${asking.provider}`} asking={asking} clients={clients} />}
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
