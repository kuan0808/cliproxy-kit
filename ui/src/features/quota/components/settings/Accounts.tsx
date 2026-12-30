/**
 * The accounts of both providers on one line of time. Those in use lie on the plate in the order
 * they are tried; those not used for now lie below it. A row is dragged, switched, or pressed for
 * its choices.
 */

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import type { QuotaPilotCredential, QuotaPilotSnapshot } from '@/types';
import { windowStop } from '../../ledgerModel';
import { figure } from '../../pages/outlook';
import { IconChevronDown } from '@/components/ui/icons';
import { getAuthFileIcon, getTypeLabel } from '@/utils/providers';
import {
  accountsOf,
  backAt,
  comeBack,
  displayQueue,
  everyOne,
  forget,
  laidOut,
  leave,
  lend,
  lentUntil,
  onlyThis,
  orderBy,
  PROVIDERS,
  queueOf,
  ranked,
  serving,
  setWhenUsedUp,
  standing,
  takersOf,
  there,
  turnOn,
  whenUsedUp,
  type AccountFacts,
  type Policy,
  type Provider,
  type World,
} from '../../accountChoice';
import { useDeck } from '../../hooks/useDeck';
import type { Clients } from '../../hooks/usePayerSelectors';
import { orderOf, type OrderMethod } from '../../settingsDraft';
import { usable } from '../../settingsExtra';
import { unshown, useSettingsState } from '../../settingsStore';
import { allPaid, paidText, useSay } from '../../settingsWords';
import { kindLabel, planLabel, providerTitle, windowStopText } from '../../usageFormat';
import { Group, Item, Layer } from '../Layer';
import { useDesk } from './context';
import { useHandOver } from './focus';
import { Axis, Days, Lane } from './lane';
import {
  isSolo,
  keyOf,
  resetOf,
  rowOf,
  someOut,
  soonBack,
  stopText,
  styleOf,
  tagText,
  whoText,
  type RowLine,
  type Tag,
} from './rows';
import { Grip } from './pieces';
import { Repair } from './Repair';
import { Switch } from './Switch';
import styles from './settings.module.scss';

/** More rows than this are drawn a little lower. */
const MANY = 6;
/** A second press this soon and this near was meant for the row that was there before. */
const DOUBLE_MS = 700;
const DOUBLE_PX = 14;
/** Readings of one reset differ by moments. */
const SAME_TIME_MS = 60_000;
const ORDERS: OrderMethod[] = ['reset_first', 'most_left', 'listed'];

const refsOf = (accounts: AccountFacts[]) => accounts.map((a) => a.reference).filter(Boolean);

/** The way to the panel's own page of accounts. */
export function ToAccounts({ quiet, route = '/auth-files' }: { quiet?: boolean; route?: string }) {
  const { leaveFor } = useDesk();
  const { words } = useSay(0);
  return (
    <button
      type="button"
      className={quiet ? styles.link : styles.strong}
      onClick={() => leaveFor(route)}
    >
      {words('quota_accounts')('to_accounts')}
    </button>
  );
}

interface AccountsProps {
  snapshot?: QuotaPilotSnapshot | null;
  world: World;
  policy: Policy;
  clients: Clients;
}

export function Accounts({ world, policy, clients, snapshot }: AccountsProps) {
  const { store, now } = useDesk();
  const { schema } = useSettingsState(store);
  const { say, words } = useSay(now);
  const box = useRef<HTMLElement>(null);
  const [week, setWeek] = useState(0);
  useEffect(() => {
    const el = box.current!;
    // The seven days take what the band of five hours leaves (`--zone`, `--week`).
    const watch = new ResizeObserver(() => {
      const axis = el.querySelector<HTMLElement>('[data-axis]');
      setWeek((axis?.offsetWidth ?? 0) * 0.7 - 8);
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const counts = PROVIDERS.map((provider) => accountsOf(world, policy, provider).length);
  const shown = PROVIDERS.filter((_, i) => counts[i] > 0);
  const total = counts.reduce((sum, count) => sum + count, 0);
  return (
    <section
      ref={box}
      className={`${styles.tray} ${styles.accounts}`}
      data-many={total > MANY || undefined}
      aria-label={say('open_accounts')}
    >
      {unshown(schema) ? (
        <Repair />
      ) : (
        world.unread && (
          <div className={styles.trouble} role="status">
            <p>
              <strong>{words('quota_accounts')('unread')}</strong>
              {words('quota_accounts')('unread_do')}
            </p>
          </div>
        )
      )}
      {shown.map((provider, i) => (
        <Queue
          key={provider}
          snapshot={snapshot}
          provider={provider}
          world={world}
          policy={policy}
          live={usable(policy, schema, clients)}
          axis={i === 0 ? week : null}
        />
      ))}
    </section>
  );
}

type Opened =
  | null
  | { what: 'account'; key: string; el: HTMLElement; x?: number }
  | { what: 'out' | 'order'; el: HTMLElement };

interface QueueProps {
  snapshot?: QuotaPilotSnapshot | null;
  provider: Provider;
  world: World;
  policy: Policy;
  /** The same with only the permissions to pay that count. */
  live: Policy;
  /** How wide its seven days are, for the queue that shows the scale. */
  axis: number | null;
}

function Queue({ provider, world, policy, live, axis, snapshot }: QueueProps) {
  const { store, now } = useDesk();
  const v = useSay(now);
  const { t, when, short, list } = v;
  const say = v.words('quota_accounts');
  const s = serving(world, policy, provider, now);
  const { by } = orderOf(policy, provider);
  const rowVoice = { ...v, when: v.rowTime };
  const queue = displayQueue(s, by);
  const id = useId();
  const section = useHandOver<HTMLElement>();
  const [open, setOpen] = useState<Opened>(null);
  const solo = isSolo(s);
  const name = providerTitle(provider);

  const all = new Map([...s.using, ...s.rest].map((a) => [keyOf(a), a]));
  const place = ranked(world, policy, provider, now).map(keyOf);
  const shelves = { on: queue.map(keyOf), off: s.rest.map(keyOf) };
  const refs = (keys: string[]) => refsOf(keys.flatMap((key) => all.get(key) ?? []));
  const able = (key: string) => {
    const a = all.get(key);
    return !!a?.reference && there(a);
  };
  const { box, plate, over, view, held, lifted, order, down, keys, nudge } =
    useDeck<HTMLDivElement>({
      shelves,
      lay: 'rows',
      sortOff: (keys) => [...keys].sort((x, y) => place.indexOf(x) - place.indexOf(y)),
      fixed: (key) => !able(key),
      onDrop: ({ on, off }, only) => {
        if (only) {
          store.change(onlyThis(world, policy, all.get(only)!.reference, now));
          return;
        }
        const gone = refs(off.filter((key) => !shelves.off.includes(key)));
        const next = laidOut(world, policy, provider, refs(on), refs(off), now);
        store.change(next, gone.length === 1 ? gone[0] : undefined);
      },
    });
  const { on, off } = view;
  /** In the hand, what letting go would make of it. */
  const proposed =
    lifted && over !== 'only'
      ? laidOut(world, policy, provider, refs(on), refs(off), now)
      : policy;
  const shownBy = orderOf(proposed, provider).by;

  const rule = whenUsedUp(policy, provider);
  const free = s.rest.filter(there);
  const foot = !solo && s.state !== 'none' && someOut(policy, s, now);
  /** While somebody pays, that is the news, not the standstill of the rest. */
  const paid = s.state === 'out' && provider === 'claude' ? paidText(v, world, live, now) : [];
  const soon = soonBack(policy, s.rest, now);
  const who = whoText(v, s.others);
  const until = s.spent?.until ?? null;

  const toTitle = useCallback(
    () => document.getElementById(`${id}-title`)?.focus({ preventScroll: true }),
    [id]
  );
  /** A button that goes away with its press hands the focus to the provider's name. */
  const then = (run: () => void) => () => {
    toTitle();
    run();
  };
  const useAll = then(() => store.change(everyOne(policy, provider)));
  const close = () => {
    setOpen(null);
    // The layer gives the focus back first. Where its row has gone meanwhile, this one takes it.
    setTimeout(() =>
      setTimeout(() => {
        if (document.activeElement === document.body) toTitle();
      })
    );
  };

  /** The switch shows what he set: one that is lent or fills in was not turned on by him. */
  const isOn = (a: AccountFacts) => standing(policy, a, now) === 'on';
  /** A row can move away under the hand that switched it. */
  const last = useRef({ key: '', t: -Infinity, x: 0, y: 0 });
  const flip = (key: string) => (event: ReactMouseEvent) => {
    const was = last.current;
    last.current = { key, t: event.timeStamp, x: event.clientX, y: event.clientY };
    const near = Math.hypot(event.clientX - was.x, event.clientY - was.y) < DOUBLE_PX;
    if (event.detail > 0 && was.key !== key && event.timeStamp - was.t < DOUBLE_MS && near) return;
    const account = all.get(key)!;
    const { reference } = account;
    if (isOn(account)) store.change(leave(world, policy, reference, null, now), reference);
    else store.change(turnOn(world, policy, reference, now));
  };
  const press = (key: string) => (event: ReactMouseEvent<HTMLElement>) => {
    const row = event.currentTarget.parentElement!;
    const dots = row.querySelector<HTMLElement>('[data-dots]')!;
    // The choices hang under the dots, or where the row was pressed.
    const atDots = event.detail === 0 || event.clientX > dots.getBoundingClientRect().left - 40;
    const el = atDots ? dots : row.querySelector<HTMLElement>('[data-who]')!;
    setOpen({ what: 'account', key, el, x: atDots ? undefined : event.clientX });
  };

  /** The row in the hand covers the words around it, so it says itself what pulling on would do. */
  const handText = (i: number, account: AccountFacts) => {
    if (over === 'only') return say('hand_only');
    if (over === 'off' && s.using.includes(account)) {
      const { sessions } = account;
      const after = serving(world, proposed, provider, now);
      const moves = sessions > 0 && takersOf(after).length > 0 && !after.using.includes(account);
      return moves ? say('hand_moves', { count: sessions }) : say('hand_off');
    }
    if (over || i < 0) return undefined;
    if (i === 0 && on.length > 1) return say('hand_more');
    return i === on.length - 1 ? say('hand_less') : undefined;
  };

  const openAccount = open?.what === 'account' ? all.get(open.key) : undefined;
  /** Its account has left the list, and the menu with it. */
  const orphaned = open?.what === 'account' && !openAccount;
  useEffect(() => {
    if (!orphaned) return;
    setOpen(null);
    toTitle();
  }, [orphaned, toTitle]);
  const orderText = t(`quota_settings.order_${shownBy}`);
  return (
    <section
      ref={section}
      className={styles.queue}
      data-part={provider}
      aria-labelledby={`${id}-title`}
    >
      <header className={styles.head} data-row="">
        <div className={styles.name}>
          <h2 id={`${id}-title`} tabIndex={-1}>
            <img src={getAuthFileIcon(provider, 'light') ?? ''} alt="" width="18" height="18" />
            {getTypeLabel(t, provider)}
          </h2>
          {!solo && (
            <button
              type="button"
              className={styles.pick}
              aria-haspopup="dialog"
              aria-label={say('order_name', { provider: name, order: orderText })}
              onClick={(event) => setOpen({ what: 'order', el: event.currentTarget })}
            >
              <span>{orderText}</span>
              <IconChevronDown size={13} aria-hidden="true" />
            </button>
          )}
        </div>
        {axis !== null && (
          <div className={styles.axis} aria-hidden="true">
            <span>{say('axis_now')}</span>
            <Axis now={now} week={axis} />
            <span>{say('axis_when')}</span>
          </div>
        )}
        {!solo && <Drop up open={lifted} over={over === 'only'} text={say('drop_only')} />}
      </header>
      {s.state === 'out' && (
        <div
          className={styles.trouble}
          data-tone={paid.length > 0 ? 'pay' : undefined}
          role="status"
        >
          <p>
            <strong>{paid.length > 0 ? list(paid) : say('stopped', { provider: name })}</strong>
            {paid.length > 0 && !allPaid(world, live, now) && say('others_stopped')}
            {stopText(v, s, now)}
          </p>
          {s.others.length > 0 && (
            <button
              type="button"
              className={styles.strong}
              onClick={then(() => store.change(lend(world, policy, refsOf(s.others), until, now)))}
            >
              {until !== null
                ? say('use_until', { who, when: short(until) })
                : say(s.spent?.account.cannot?.why === 'cooling' ? 'use_stays' : 'use_others', {
                    who,
                  })}
            </button>
          )}
        </div>
      )}
      <div
        ref={box}
        role="list"
        className={styles.deck}
        data-lifted={lifted || undefined}
        data-aim={over ?? undefined}
        aria-labelledby={`${id}-title`}
      >
        <div
          ref={plate}
          className={styles.plate}
          role="presentation"
          data-empty={on.length === 0 || undefined}
        />
        {on.length === 0 && (
          <div className={styles.none} data-on="" role="status" style={styleOf({ gridRow: 1 })}>
            <p>
              <strong>{say('stopped', { provider: name })}</strong>
              {lifted
                ? say('queue_empty')
                : soon
                  ? say('stop_none_until', { account: v.label(soon.account), when: when(soon.at) })
                  : say('stop_none')}
            </p>
            {free.length > 0 && (
              <button type="button" className={styles.strong} onClick={useAll}>
                {v.say('all_on')}
              </button>
            )}
          </div>
        )}
        {order.map((key) => {
          const account = all.get(key);
          if (!account) return null;
          const row = rowOf(rowVoice, world, policy, account, now);
          const i = on.indexOf(key);
          const inHand = held === key;
          const lies = !lifted ? row.state : i < 0 ? 'off' : i === 0 ? 'now' : 'next';
          const inPlace: Tag | undefined =
            i === 0 ? (on.length === 1 ? 'only' : 'first') : i === 1 ? 'next' : undefined;
          const tag = !lifted ? row.tag : row.stop ? undefined : inHand && over ? over : inPlace;
          const status = !lifted
            ? row.status
            : inHand
              ? (handText(i, account) ?? (row.status === say('bench') ? row.work : row.status))
              : lies === 'off' && row.state !== 'off'
                ? say('bench')
                : row.status;
          const opened = open?.what === 'account' && open.key === key;
          const pressable = row.able || row.gone !== null;
          // The same words for both lines stand there once.
          const [one, two] = row.lines;
          const twice = !!two && one.unset === two.unset;
          return (
            <div
              key={key}
              role="listitem"
              data-flip={key}
              data-on={i >= 0 ? '' : undefined}
              data-state={lies}
              data-first={i === 0 || off[0] === key || undefined}
              data-held={inHand ? (lifted ? 'up' : 'drop') : undefined}
              data-fixed={solo || !row.able || undefined}
              data-nameless={!account.label || undefined}
              data-open={opened || undefined}
              className={styles.row}
              data-row=""
              style={styleOf({
                gridRow: i >= 0 ? i + 1 : Math.max(1, on.length) + 1 + off.indexOf(key),
              })}
            >
              {pressable ? (
                <button
                  type="button"
                  className={styles.cover}
                  aria-haspopup="dialog"
                  aria-expanded={opened}
                  aria-label={row.name}
                  aria-describedby={solo || !row.able ? undefined : `${id}-hint`}
                  onPointerDown={down(key)}
                  onKeyDown={keys(key)}
                  onClick={press(key)}
                >
                  <span data-grip="" aria-hidden="true" />
                </button>
              ) : (
                <span className={styles.srOnly}>{row.name}</span>
              )}
              <Grip />
              <span className={styles.who} data-who="" aria-hidden="true">
                <span>
                  <strong>{v.label(account)}</strong>
                  {tag && (
                    <em className={styles.tag} data-tag={tag}>
                      {tagText(v, tag)}
                    </em>
                  )}
                </span>
                <small data-tone={row.stop ? 'stop' : undefined} title={status}>
                  {status}
                </small>
              </span>
              {row.gone ? (
                <span className={styles.gone}>
                  <span>{say(GONE[row.gone])}</span>
                  {row.gone === 'removed' ? (
                    <button
                      type="button"
                      className={styles.link}
                      onClick={then(() =>
                        store.change(forget(world, policy, account.reference, now))
                      )}
                    >
                      {say('m_forget')}
                    </button>
                  ) : (
                    <ToAccounts quiet />
                  )}
                </span>
              ) : (
                <span className={styles.lines} aria-hidden="true">
                  <Days now={now} />
                  {row.lines.map((line) => (
                    <Line
                      key={line.key}
                      line={line}
                      remaining={line.left === null ? '' : t('quota_ledger.left_value', { value: figure(line.left) })}
                      minor={line.key !== row.large}
                      now={now}
                      stale={t('quota_ledger.stale')}
                      text={
                        line.resetAt !== null
                          ? say('row_reset', { when: v.rowTime(line.resetAt) })
                          : line.unset && !(twice && line.key !== row.large)
                            ? t(`quota_ledger.${line.unset}`)
                            : ''
                      }
                    />
                  ))}
                </span>
              )}
              <svg
                data-dots=""
                className={styles.dots}
                data-none={!pressable || undefined}
                viewBox="0 0 16 16"
                width="16"
                height="16"
                aria-hidden="true"
              >
                {[3, 8, 13].map((x) => (
                  <circle key={x} cx={x} cy="8" r="1.4" />
                ))}
              </svg>
              {row.able ? (
                <Switch
                  on={isOn(account)}
                  label={say('switch_name', { account: v.label(account) })}
                  onPress={flip(key)}
                />
              ) : (
                <span className={styles.noSwitch} />
              )}
            </div>
          );
        })}
      </div>
      <div
        className={styles.foot}
        data-open={foot || lifted || undefined}
        data-lifted={lifted || undefined}
        data-foot=""
        inert={!foot}
      >
        <div>
          <Drop open={lifted} over={over === 'off'} text={say('drop_off')} />
          <button
            type="button"
            data-out=""
            className={styles.out}
            aria-haspopup="dialog"
            onClick={(event) =>
              setOpen({ what: 'out', el: event.currentTarget.querySelector('span')! })
            }
          >
            {v.say('when_out')}
            <span>
              {say(`out_${rule}_short`)}
              <IconChevronDown size={13} aria-hidden="true" />
            </span>
          </button>
          <button type="button" className={styles.link} onClick={useAll}>
            {v.say('all_on')}
          </button>
        </div>
      </div>
      {solo && (
        <p className={styles.solo}>
          {say('solo', { provider: name })}
          <ToAccounts quiet />
        </p>
      )}
      <span id={`${id}-hint`} className={styles.srOnly}>
        {v.say('hint')}
      </span>

      {openAccount && open?.what === 'account' && (
        <AccountMenu
          key={open.key}
          account={openAccount}
          credential={snapshot?.providers[provider]?.credentials.find((c) => c.id === openAccount.id)}
          world={world}
          policy={policy}
          anchor={open.el}
          x={open.x}
          nudge={(step) => nudge(open.key, step)}
          onClose={close}
        />
      )}
      {open?.what === 'out' && (
        <Layer
          key="out"
          kind="menu"
          plain
          label={v.say('when_out')}
          closeLabel={v.say('close')}
          anchor={open.el}
          onClose={close}
        >
          {(shut) =>
            (['stop', 'others'] as const).map((next) => (
              <Item
                key={next}
                on={rule === next}
                onPress={() => {
                  store.change(setWhenUsedUp(world, policy, provider, next, now));
                  shut();
                }}
              >
                {say(`out_${next}`)}
              </Item>
            ))
          }
        </Layer>
      )}
      {open?.what === 'order' && (
        <Layer
          key="order"
          kind="menu"
          plain
          label={say('order_name', { provider: name, order: '' }).replace(/\s*[：:]\s*$/, '')}
          closeLabel={v.say('close')}
          anchor={open.el}
          onClose={close}
        >
          {(shut) =>
            ORDERS.map((next) => (
              <Item
                key={next}
                on={by === next}
                onPress={() => {
                  if (next !== by)
                    store.change(orderBy(policy, provider, next, refs([...on, ...off])));
                  shut();
                }}
              >
                {t(`quota_settings.order_${next}`)}
              </Item>
            ))
          }
        </Layer>
      )}
    </section>
  );
}

const GONE = { removed: 'gone_removed', disabled: 'm_disabled', login: 'cannot_login' } as const;

interface LineProps {
  line: RowLine;
  remaining: string;
  minor: boolean;
  now: number;
  /** The word for a figure that is not from now. */
  stale: string;
  text: string;
}

/** One limit. The one that decides now is written large. */
const Line = ({ line, remaining, minor, now, stale, text }: LineProps) => (
  <span
    className={styles.line}
    data-kind={line.key}
    data-minor={minor || undefined}
    data-level={line.level}
    data-out={line.left === 0 || undefined}
  >
    <span className={styles.kind}>{line.label}</span>
    <b>{line.left === null ? '—' : remaining}</b>
    <span className={styles.bar}>
      {line.stale && <small>{stale}</small>}
      <span className={styles.pill} style={styleOf({ '--left': (line.left ?? 0) / 100 })}>
        <i />
      </span>
    </span>
    <Lane at={line.resetAt} now={now} text={text} />
  </span>
);

interface DropProps {
  up?: boolean;
  open: boolean;
  over: boolean;
  text: string;
}

/** While one is in the hand: what lies above the first, and what lies below the last. */
const Drop = ({ up, open, over, text }: DropProps) => (
  <span
    className={styles.drop}
    data-up={up || undefined}
    data-open={open || undefined}
    data-over={over || undefined}
    aria-hidden="true"
  >
    <svg viewBox="0 0 14 14" width="14" height="14">
      <path
        d={up ? 'M7 12V2.5M2.8 6.5L7 2.3l4.2 4.2' : 'M7 2v9.5M2.8 7.5L7 11.7l4.2-4.2'}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
    {text}
  </span>
);

interface MenuProps {
  credential?: QuotaPilotCredential;
  account: AccountFacts;
  world: World;
  policy: Policy;
  anchor: HTMLElement;
  x?: number;
  nudge: (by: number) => void;
  onClose: () => void;
}

/** All an account can do, in one place and in one press each. */
function AccountMenu({ account, world, policy, anchor, x, nudge, onClose, credential }: MenuProps) {
  const windows = credential?.windows ?? [];
  const credits = credential?.credits;
  const { store, now } = useDesk();
  const v = useSay(now);
  const { short, label } = v;
  const say = v.words('quota_accounts');
  const { provider, reference, cannot } = account;
  const s = serving(world, policy, provider, now);
  const queue = displayQueue(s, orderOf(policy, provider).by).map((a) => a.id);
  const at = queue.indexOf(account.id);
  const on = at >= 0;
  const alone = on && queue.length === 1;
  const back = backAt(policy, account, now);
  const off = !on && standing(policy, account, now) === 'off';
  const fills = s.filling.some((a) => a.id === account.id);
  const lent = fills || (on && standing(policy, account, now) === 'lent');
  const until = lentUntil(policy, account, now) ?? (fills ? (s.spent?.until ?? null) : null);
  const times = (['5h', '7d'] as const).flatMap((kind) => {
    const time = resetOf(account, kind, now);
    return time === null ? [] : [{ kind, time }];
  });

  const items = (shut: () => void): ReactNode => {
    /** What the press means is worked out when it counts, on what is so by then. */
    const act = (make: (w: World, p: Policy) => Policy) => () => {
      shut();
      setTimeout(() => {
        const { world: w, policy: p } = store.get();
        if (w && p) store.change(make(w, p));
      });
    };
    if (cannot?.why === 'removed')
      return <Item onPress={act((w, p) => forget(w, p, reference, now))}>{say('m_forget')}</Item>;
    if (cannot?.why === 'disabled')
      return (
        <div className={styles.menuNote}>
          <p>{say('m_disabled')}</p>
          <ToAccounts quiet />
        </div>
      );
    const first = (w: World, p: Policy) => {
      const is = serving(w, p, provider, now);
      const others = (accounts: AccountFacts[]) =>
        refsOf(accounts).filter((ref) => ref !== reference);
      const lined = others(queueOf(is, orderOf(p, provider).by));
      return laidOut(w, p, provider, [reference, ...lined], others(is.rest), now);
    };
    const outUntil = (time: number | null) => (w: World, p: Policy) =>
      (on ? leave : comeBack)(w, p, reference, time, now);
    const chosen = (time: number | null) => {
      if (on) return undefined;
      if (time === null || back === null) return off && time === back;
      return Math.abs(time - back) < SAME_TIME_MS;
    };
    const turn = act((w, p) => turnOn(w, p, reference, now));
    return (
      <>
        {credits && (
          <p className={styles.menuNote}>
            {v.t('quota_ledger.credits')} ·{' '}
            {credits.state === 'unlimited'
              ? v.t('quota_ledger.unlimited')
              : credits.balance === null
                ? v.t('quota_ledger.unknown')
                : v.t('quota_ledger.credits_left', {
                    value: credits.balance.toLocaleString(v.locale),
                  })}
            {credits.stale && ` · ${v.t('quota_ledger.stale_status')}`}
            {credits.readAtMs && ` · ${short(credits.readAtMs)}`}
          </p>
        )}
        {windows.map(({ kind, remaining, stale }) => {
          if (stale || !(kind.startsWith('7d_') || kind.includes('@'))) return null;
          const stop = windowStop(windows, kind, now);
          return stop && (
            <p key={kind} className={styles.menuNote}>
              {kindLabel(v.t, kind, v.locale)} · {v.t('quota_ledger.left_value', { value: figure(remaining * 100) })}
              <br />
              {windowStopText(v.t, stop, kind, now, v.locale)}
            </p>
          );
        })}
        <Group>
          {(!on || (lent && until === null)) && (
            <Item first onPress={turn}>
              {say('m_on')}
            </Item>
          )}
          {lent && until !== null && (
            <Item first onPress={turn}>
              {say('m_keep', { when: short(until) })}
            </Item>
          )}
          {at !== 0 && !isSolo(s) && <Item onPress={act(first)}>{say('m_first')}</Item>}
          {alone && s.rest.some(there) && (
            <Item onPress={act((_, p) => everyOne(p, provider))}>{v.say('all_on')}</Item>
          )}
          {!alone && !isSolo(s) && (
            <Item onPress={act((w, p) => onlyThis(w, p, reference, now))}>{say('m_only')}</Item>
          )}
          {on && !alone && (
            <div className={styles.place}>
              <span>
                {v.say('m_place')} <b>{at + 1}</b> / {queue.length}
              </span>
              {/* Not `disabled`, which would drop the focus of the press that got it to the end. */}
              <button type="button" aria-disabled={at === 0 || undefined} onClick={() => nudge(-1)}>
                {v.say('m_earlier')}
              </button>
              <button
                type="button"
                aria-disabled={at === queue.length - 1 || undefined}
                onClick={() => nudge(1)}
              >
                {v.say('m_later')}
              </button>
            </div>
          )}
        </Group>
        <Group title={say(on ? 'm_off' : 'm_until')}>
          {times.map(({ kind, time }) => (
            <Item key={kind} on={chosen(time)} detail={v.rowTime(time)} onPress={act(outUntil(time))}>
              {say(`${on ? 'until' : 'at'}_${kind}`)}
            </Item>
          ))}
          <Item on={chosen(null)} onPress={act(outUntil(null))}>
            {say(on ? 'until_open' : 'at_open')}
          </Item>
        </Group>
      </>
    );
  };
  const plan = planLabel(provider, account.plan);
  return (
    <Layer
      kind="menu"
      side={x === undefined ? 'end' : 'below'}
      x={x}
      label={label(account)}
      closeLabel={v.say('close')}
      anchor={anchor}
      onClose={onClose}
      title={
        <h2>
          {label(account)} {plan && <span className={styles.plan}>{plan}</span>}
        </h2>
      }
    >
      {items}
    </Layer>
  );
}
