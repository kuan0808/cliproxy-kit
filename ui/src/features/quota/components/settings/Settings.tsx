/**
 * The settings page. Its parts stand in the order they matter in; every change on it counts at once,
 * and the message at the bottom says what it did.
 */

import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { accountsOf, PROVIDERS } from '../../accountChoice';
import { useClients } from '../../hooks/usePayerSelectors';
import { useQuotaPilotPick } from '../../hooks/useQuotaPilotPick';
import { parseModelChoice, previewedSession } from '../../pickModel';
import { unshown, useSettingsState } from '../../settingsStore';
import { useSay } from '../../settingsWords';
import { bumpUsageVersion } from '../../usageRefresh';
import { failureText } from '../../usageFormat';
import { Navigation, useVisitState, type Destination } from '../../visit';
import type { ReadFailure } from '@/services/api';
import type { QuotaPilotSnapshot, ResolvedTheme } from '@/types';
import { QuotaLedgerView } from '../QuotaLedger';
import { ReadProblem } from '../QuotaReadState';
import { PickPanel } from '../QuotaPick';
import { Accounts, ToAccounts } from './Accounts';
import { Ask, PayAgain } from './Ask';
import { useDesk } from './context';
import { ExtraUsage } from './ExtraUsage';
import { findsBelow } from './finds';
import { Flow } from './Flow';
import { useHandOver } from './focus';
import { Found } from './Found';
import { HELP_BUTTON, show, useArrival, type Goto, type Hit } from './goto';
import { Help } from './Help';
import { accountHits } from './hits';
import { Numbers } from './Numbers';
import { Pill } from './Pill';
import { Repair } from './Repair';
import { Switch } from './Switch';
import { keyOf } from './rows';
import styles from './settings.module.scss';

/** Where a link of another view leads. */
function asked(target: Destination | undefined): Goto | null {
  const provider = PROVIDERS.find((name) => name === target?.provider);
  if (provider && target?.account) return { part: provider };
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
  resolvedTheme: ResolvedTheme;
  showEmails: boolean;
  onShowEmailsChange: (value: boolean) => void;
  search: string;
  onSearch: (text: string) => void;
}

export function Settings({
  snapshot,
  failure,
  search,
  onSearch,
  resolvedTheme,
  showEmails,
  onShowEmailsChange,
}: SettingsProps) {
  const { store, now, leaveFor } = useDesk();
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
  const providers = Object.values(snapshot?.providers ?? {});
  const hasModels = providers.some((p) => p.models.length > 0);
  const hasEmails = showEmails || providers.some((p) => p.credentials.some((row) => row.email));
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
      const target = visit?.target;
      const selected = world?.accounts.find(
        (a) => a.id === target?.account && a.provider === goto?.part
      );
      if (selected && !visit?.choices.has('openedAccount')) {
        const button = at?.querySelector<HTMLButtonElement>(
          '[data-flip="' + keyOf(selected) + '"] > button[aria-haspopup="dialog"]'
        );
        if (button) {
          visit?.choices.set('openedAccount', true);
          show(button, 'center');
          // Like Numbers, let the scroll event reach the page before Layer starts listening.
          // Do not take focus back if the reader has already moved on.
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              if (button.isConnected && document.activeElement === button) button.click();
            })
          );
          return;
        }
      }
      at?.scrollIntoView?.({ block: 'start', behavior: 'instant' });
      const focus = goto && 'focus' in goto ? goto.focus : undefined;
      const to = focus && at?.querySelector<HTMLElement>(focus);
      (to || at?.querySelector<HTMLElement>('h2'))?.focus({ preventScroll: true });
    },
    part.onArrive
  );
  useArrival(
    goto,
    !searching && (goto?.part === 'pick' || goto?.part === 'emails' || goto?.part === 'plugins'),
    () => {
      const at = box.current?.querySelector<HTMLElement>(`[data-part="${goto?.part}"]`);
      show(at?.querySelector<HTMLElement>('summary, button') ?? at, 'center');
    },
    part.onArrive
  );
  const hits = searching
    ? [
        ...(world ? accountHits(v, world, policy, now) : []),
        ...findsBelow(v, state, clients, now),
        ...(['pick', 'emails', 'plugins'] as const)
          .filter((key) => key === 'plugins' || (key === 'pick' ? hasModels : hasEmails))
          .map((key) => ({
            to: { part: key },
            label: t(`quota_rules.${key}`),
            place: key === 'pick' ? '' : t('quota_rules.rest'),
            more: '',
          })),
      ]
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
    if (listed) return <Accounts world={world} policy={policy} clients={clients} snapshot={snapshot} />;
    return (
      <Block>
        <h2>{v.words('quota_accounts')('empty_title')}</h2>
        <p>{v.words('quota_accounts')('empty_text')}</p>
        <ToAccounts route="/oauth" />
      </Block>
    );
  };
  const browserSettings = (
    <>
      {hasEmails && (
        <li data-part="emails" className={styles.setting}>
          <span><strong>{t('quota_rules.emails')}</strong></span>
          <Switch
            label={t('quota_rules.emails')}
            on={showEmails}
            onPress={() => onShowEmailsChange(!showEmails)}
          />
        </li>
      )}
      <li data-part="plugins">
        <button type="button" className={styles.setting} onClick={() => leaveFor('/plugins')}>
          <span><strong>{t('quota_rules.plugins')}</strong></span>
          <span aria-hidden="true">↗</span>
        </button>
      </li>
    </>
  );
  return (
    <>
      <section ref={box} className={styles.settings} aria-label={t('quota_settings.title')}>
        {alone && <Repair />}
        {world && policy && failure && <ReadProblem failure={failure} retained />}
        {(!searching || !world) && accounts()}
        {searching && <Found search={search} hits={hits} complete={!!world} onGo={go} />}
        {snapshot && hasModels && !searching && (
          <NextAccount
            snapshot={snapshot}
            showEmails={showEmails}
            resolvedTheme={resolvedTheme}
            onGo={setGoto}
          />
        )}
        {!searching && !policy && status === 'unavailable' && (
          <ul className={styles.sheet}>{browserSettings}</ul>
        )}
        {policy && !searching && (
          <>
            <Flow {...part} clients={clients} />
            <ExtraUsage {...part} clients={clients} />
            <Numbers {...part}>{browserSettings}</Numbers>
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

function NextAccount({
  snapshot,
  showEmails,
  resolvedTheme,
  onGo,
}: Pick<SettingsProps, 'resolvedTheme' | 'showEmails'> & {
  snapshot: QuotaPilotSnapshot;
  onGo: (to: Goto) => void;
}) {
  const { now } = useDesk();
  const { t } = useSay(now);
  const [open, setOpen] = useVisitState('pickOpen', false);
  const [choice, setChoice] = useVisitState('choice', '');
  const [chosenSession, setSession] = useVisitState('session', '');
  const session = previewedSession(snapshot.sessions, choice, chosenSession);
  const state = useQuotaPilotPick(open ? choice : '', session, snapshot.generatedAtMs);
  const model = parseModelChoice(choice);
  const nameOf = (id: string, label: string) => {
    const row = model && snapshot.providers[model.provider]?.credentials.find((c) => c.id === id);
    return row && showEmails ? row.email || row.id : row?.label || label || '•••';
  };
  return (
    <details
      className={`${styles.sheet} ${styles.preview}`}
      data-part="pick"
      data-note
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{t('quota_rules.pick')}</summary>
      <PickPanel
        snapshot={snapshot}
        choice={choice}
        onChoice={setChoice}
        session={session}
        onSession={setSession}
        state={state}
        nameOf={nameOf}
        now={now}
        onOpenSettings={model ? () => onGo({
          part: 'models',
          model: `${model.provider}:${model.model}`,
        }) : undefined}
      />
      {state.status === 'live' && (
        <details data-note>
          <summary>{t('quota_rules.pick_order')}</summary>
          <QuotaLedgerView
            tab={state.pick.provider}
            snapshot={{ status: 'live', snapshot, failure: null }}
            showEmails={showEmails}
            resolvedTheme={resolvedTheme}
            search=""
            now={now}
            pick={state}
          />
        </details>
      )}
    </details>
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
