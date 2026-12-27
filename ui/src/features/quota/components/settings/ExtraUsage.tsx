/**
 * "Extra usage": whether anybody pays when the included quota has run out, who, and for what.
 * Only a yes in the panel here, or in the question after an undo, ever allows it.
 */
import { useRef, useState } from 'react';
import type { PayerRule } from '@/types/policy.gen';
import {
  accountOf,
  accountsOf,
  payersOf,
  payMode,
  pays,
  sameRule,
  turnOn,
  type Policy,
  type World,
} from '../../accountChoice';
import type { Clients } from '../../hooks/usePayerSelectors';
import { useQuotaPilotPick } from '../../hooks/useQuotaPilotPick';
import { modelChoice } from '../../pickModel';
import {
  allowed,
  clientGone,
  clientTimes,
  extraIsOld,
  extraText,
  inPayOrder,
  judge,
  MOST_RULES,
  payable,
  payableModels,
  stopPaying,
  type PayWhen,
  type Serves,
  type Verdict,
  type Wish,
} from '../../settingsExtra';
import { useSettingsState, type SettingsState } from '../../settingsStore';
import {
  amountsText,
  elseText,
  turnText,
  unpaidText,
  useSay,
  type Voice,
} from '../../settingsWords';
import { modelName } from '../../usageFormat';
import { Layer } from '../Layer';
import { show, useArrival, type PartProps } from './goto';
import { Choice, Plus } from './pieces';
import { Switch } from './Switch';
import page from './settings.module.scss';
import styles from './rules.module.scss';

type Props = PartProps & { clients: Clients };

export function ExtraUsage(props: Props) {
  const { store, snapshot, clients, now, goto, onArrive } = props;
  const state = useSettingsState(store);
  const { schema, policy, world } = state;
  const v = useSay(now);
  const { t } = v;
  const say = (key: string, params: Record<string, unknown> = {}) =>
    t(`quota_rules.${key}`, params);
  const box = useRef<HTMLElement>(null);
  const [asking, setAsking] = useState<HTMLElement | null>(null);
  /** What he stopped a moment ago stands ready, so allowing it again is one yes. */
  const [last, setLast] = useState<PayerRule[]>([]);
  useArrival(
    goto,
    goto?.part === 'extra' && !!policy && !!schema?.options.claude_extra_usage,
    () => show(box.current?.querySelector<HTMLElement>('h2')),
    onArrive
  );
  if (!policy || !schema?.options.claude_extra_usage) return null;

  const rules = world ? inPayOrder(world, policy) : allowed(policy);
  const can = (rule: PayerRule) =>
    !!world && !clientGone(clients, rule) && pays(world, policy, rule, now);
  const claude = !world || accountsOf(world, policy, 'claude').length > 0;
  const times = clientTimes(v, clients);
  const scopes = new Set(rules.map((rule) => rule.payer_scope));
  const scope = (rule: PayerRule) =>
    clients.status === 'read' && !clientGone(clients, rule)
      ? say('extra_scope', { when: times.get(rule.payer_scope) })
      : '';

  const stop = (which: PayerRule[]) => {
    setLast(which);
    // The focus goes first: the button that was pressed goes with its row.
    box.current?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
    store.change(stopPaying(store.get().policy!, which));
  };
  const ask = (el: HTMLElement) => {
    const { note } = store.get();
    if (note?.kind === 'done' || note?.kind === 'undone') store.hush(note.id);
    setAsking(el);
  };
  const again = last.find((rule) => !rules.some((other) => sameRule(other, rule)));

  return (
    <section
      ref={box}
      className={`${page.tray} ${styles.part}`}
      data-part="extra"
      aria-labelledby="extra"
    >
      <header className={styles.cap}>
        <h2 id="extra" tabIndex={-1}>
          {say('extra')}
        </h2>
        <p>{extraText(v, { ...state, policy }, clients, now)}</p>
        {(rules.length > 0 || (claude && world)) && (
          <Switch
            on={rules.length > 0}
            pending={!!asking}
            label={say('extra')}
            onPress={(event) => (rules.length ? stop(rules) : ask(event.currentTarget))}
          />
        )}
      </header>
      {rules.length > 0 && (
        <ul className={page.sheet}>
          {rules.map((rule) => {
            const gone = clientGone(clients, rule);
            const account = world && accountOf(world, policy, rule.account_reference);
            const [why] =
              world && !can(rule)
                ? unpaidText(v, world, policy, [rule.account_reference], now)
                : [];
            const off = account?.extra && !account.extra.on;
            const amounts =
              world && !off ? amountsText(v, world, policy, rule.account_reference) : '';
            const old = account && extraIsOld(snapshot, account);
            return (
              <li
                key={`${rule.account_reference} ${rule.model} ${rule.payer_scope}`}
                className={`${page.setting} ${styles.payer}`}
              >
                <span>
                  <strong>{account ? v.label(account) : t('quota_settings.unread_account')}</strong>
                  <small>{modelName(rule.model)}</small>
                </span>
                <span>
                  {gone
                    ? t('quota_settings.payer_inactive')
                    : (why ??
                      say(payMode(rule) === 'manual' ? 'extra_row_manual' : 'extra_automatic'))}
                  {amounts && (
                    <small>{old ? `${t('quota_ledger.extra_last')} · ${amounts}` : amounts}</small>
                  )}
                  {scopes.size > 1 && scope(rule) && <small>{scope(rule)}</small>}
                </span>
                <button type="button" className={styles.quiet} onClick={() => stop([rule])}>
                  {say('extra_stop')}
                </button>
              </li>
            );
          })}
          <li className={`${page.setting} ${styles.payer}`}>
            {world && (policy.claude_extra_usage?.length ?? 0) < MOST_RULES && (
              <button
                type="button"
                className={styles.quiet}
                onClick={(event) => ask(event.currentTarget)}
              >
                <Plus />
                {say('extra_more')}
              </button>
            )}
            {clients.status === 'unread' ? (
              <Unread clients={clients} />
            ) : (
              scopes.size === 1 && scope(rules[0]) && <small>{scope(rules[0])}</small>
            )}
          </li>
        </ul>
      )}
      {asking && world && (
        <Layer
          key="pay"
          kind="sheet"
          label={say('extra')}
          closeLabel={v.say('close')}
          anchor={asking}
          onClose={() => setAsking(null)}
        >
          {(shut) => (
            <Panel {...props} state={{ ...state, policy, world }} last={again} onDone={shut} />
          )}
        </Layer>
      )}
    </section>
  );
}

function Unread({ clients }: { clients: Clients }) {
  const { t } = useSay(0);
  return (
    <small>
      {t('quota_settings.payer_selectors_unread')}{' '}
      <button type="button" className={page.link} onClick={clients.retry}>
        {t('quota_settings.retry')}
      </button>
    </small>
  );
}

function Panel({
  store,
  snapshot,
  clients,
  now,
  state,
  last,
  onDone,
}: Props & {
  state: SettingsState & { policy: Policy; world: World };
  last: PayerRule | undefined;
  onDone: () => void;
}) {
  const { policy, world } = state;
  const v = useSay(now);
  const { t } = v;
  const say = (key: string, params: Record<string, unknown> = {}) =>
    t(`quota_rules.${key}`, params);
  const accounts = payable(world, policy, now);
  const [picked, setPicked] = useState<Partial<Wish>>({
    ...(accounts.some((a) => a.reference === last?.account_reference) && {
      account: last?.account_reference,
    }),
    model: last?.model,
    when: (last && payMode(last)) ?? undefined,
    client: last?.payer_scope,
  });
  const pick = (more: Partial<Wish>) => setPicked((was) => ({ ...was, ...more }));
  const known = clients.status === 'read' ? clients.rows : [];
  const [only] = known;
  const wish: Wish = {
    account: picked.account ?? (accounts.length === 1 ? accounts[0].reference : ''),
    model: picked.model ?? '',
    when: picked.when ?? 'manual',
    // With several nobody but him can tell which one is meant.
    client:
      known.length === 1
        ? only.selector
        : (known.find((row) => row.selector === picked.client)?.selector ?? ''),
  };
  const view = useQuotaPilotPick(
    wish.model ? modelChoice('claude', wish.model) : '',
    '',
    snapshot?.generatedAtMs ?? null
  );
  const serves: Serves =
    view.status === 'live' && !view.failure
      ? view.pick.references.some((row) => row.reference === wish.account)
        ? 'yes'
        : 'no'
      : view.status === 'unavailable' || view.status === 'live'
        ? 'unread'
        : 'loading';
  const verdict = judge(world, policy, wish, clients, serves, now);
  const end = useRef<HTMLDivElement>(null);
  const times = clientTimes(v, clients);
  const account = wish.account ? accountOf(world, policy, wish.account) : null;
  const name = account ? v.label(account) : '';
  const ready = verdict.kind === 'ready' ? verdict : null;
  const old = !!account && extraIsOld(snapshot, account);
  return (
    <>
      <p className={styles.lead}>{say('extra_sub')}</p>
      <Choice
        name="account"
        label={say('extra_who')}
        value={wish.account}
        options={accounts.map((a) => [a.reference, v.label(a)] as const)}
        onChange={(next) => pick({ account: next })}
      />
      <Choice
        name="model"
        label={say('extra_which')}
        value={wish.model}
        options={payableModels(world).map((model) => [model, modelName(model)] as const)}
        onChange={(model) => pick({ model })}
      />
      <Choice<PayWhen>
        name="when"
        label={say('extra_when')}
        value={wish.when}
        options={(['manual', 'automatic'] as const).map((w) => [w, say(`extra_${w}`)] as const)}
        onChange={(when) => pick({ when })}
      />
      {known.length > 1 && (
        <Choice
          name="client"
          label={say('extra_client')}
          value={wish.client}
          options={known.map(
            ({ selector }) =>
              [selector, say('extra_client_last', { when: times.get(selector) })] as const
          )}
          onChange={(client) => pick({ client })}
        />
      )}
      <div
        ref={end}
        tabIndex={-1}
        className={styles.preview}
        data-ready={ready ? '' : undefined}
        aria-live="polite"
      >
        {verdict.kind === 'clients_unread' ? (
          <p>
            <Unread clients={clients} />
          </p>
        ) : (
          <p>
            {verdictText(v, world, policy, wish, verdict, now)}
            {ready?.atOnce && <strong>{say('extra_now')}</strong>}
          </p>
        )}
        {verdict.kind === 'unpaid' && (verdict.why === 'off' || verdict.why === 'lent') && (
          <button
            type="button"
            className={styles.quiet}
            onClick={() => {
              end.current?.focus({ preventScroll: true });
              store.change(turnOn(world, store.get().policy!, wish.account, now));
            }}
          >
            {say(`unpaid_${verdict.why}_do`, { account: name })}
          </button>
        )}
        {ready && <Amounts v={v} account={account!} old={old} />}
        {ready && <small>{say('extra_owner', { account: name })}</small>}
        {wish.client && <small>{say('extra_scope', { when: times.get(wish.client) })}</small>}
        <button
          type="button"
          className={page.strong}
          disabled={!ready}
          onClick={() => {
            // Judged again on the settings as they are at this moment.
            const p = store.get().policy!;
            const now_ = judge(world, p, wish, clients, serves, now);
            if (now_.kind !== 'ready') return;
            store.change(now_.next);
            onDone();
          }}
        >
          {ready?.was ? say('extra_change', { mode: say(`extra_${wish.when}`) }) : say('extra_yes')}
        </button>
      </div>
    </>
  );
}

/** What Claude said last. An old reading is marked, and no reading is said to be none. */
function Amounts({
  v,
  account: { extra },
  old,
}: {
  v: Voice;
  account: ReturnType<typeof accountOf>;
  old: boolean;
}) {
  const { t } = v;
  if (!extra || extra.limit === null || extra.used === null)
    return (
      <small>{t(extra ? 'quota_ledger.extra_left_unknown' : 'quota_ledger.extra_unread')}</small>
    );
  const { limit, used, currency } = extra;
  const figures = { monthlyLimit: limit, used, left: Math.max(0, limit - used) };
  return (
    <>
      {old && <small>{t('quota_ledger.extra_last')}</small>}
      <dl>
        {Object.entries(figures).map(([key, value]) => (
          <div key={key}>
            <dt>{t(`quota_ledger.extra_${key}`)}</dt>
            <dd>{v.money(value, currency)}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function verdictText(
  v: Voice,
  w: World,
  p: Policy,
  { account, model, when }: Wish,
  verdict: Verdict,
  now: number
): string {
  const { t } = v;
  const say = (key: string, params: Record<string, unknown> = {}) =>
    t(`quota_rules.${key}`, params);
  const name = v.label(accountOf(w, p, account));
  switch (verdict.kind) {
    case 'clients_loading':
    case 'serves_loading':
      return t('quota_settings.loading');
    case 'no_client':
      return t('quota_settings.payer_hint');
    case 'choose':
      return say('extra_choose');
    case 'choose_client':
      return t('quota_settings.payer_inactive');
    case 'twice':
      return say('extra_twice');
    case 'not_on':
      return say('extra_not_on', { account: name });
    case 'serves_unread':
      return t('quota_settings.payer_accounts_unread');
    case 'no_account':
      return t('quota_settings.payer_no_account');
    case 'full':
      return t('quota_settings.reason_array_size');
    case 'unpaid': {
      const [why] = unpaidText(v, w, p, [account], now);
      const then =
        verdict.why === 'off' || verdict.why === 'lent' ? say(`unpaid_${verdict.why}_then`) : '';
      return `${why}${v.say('stop')}${then}`;
    }
    case 'ready': {
      const { own, was } = verdict;
      const payer = when === 'automatic' ? payersOf(w, own, model, now)[0] : null;
      const before = was
        ? say('extra_was', { account: name, model: modelName(model), mode: say(`extra_${was}`) })
        : '';
      const will = say(`extra_say_${when}`, {
        account: payer ? v.label(accountOf(w, own, payer.account_reference)) : name,
        model: modelName(model),
        else: elseText(v, w, own, model, now),
      });
      return `${before}${will}${when === 'automatic' ? turnText(v, w, own, model, now) : ''}`;
    }
  }
  return '';
}
