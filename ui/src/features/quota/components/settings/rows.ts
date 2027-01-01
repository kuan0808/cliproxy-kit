/**
 * What the page says about an account and about a provider that has stopped. Who serves is decided
 * in accountChoice.ts; here it only gets its words.
 */

import { getTypeLabel } from '@/utils/providers';
import type { CSSProperties } from 'react';
import {
  backAt,
  forClient,
  lentUntil,
  payerRules,
  payingNow,
  displayQueue,
  serving,
  standing,
  stepsTaken,
  takersOf,
  there,
  unable,
  usedUp,
  type AccountFacts,
  type Limit,
  type Policy,
  type Serving,
  type World,
} from '../../accountChoice';
import { figure } from '../../pages/outlook';
import { levelOf } from '../../constants';
import type { Clients } from '../../hooks/usePayerSelectors';
import { orderOf } from '../../settingsDraft';
import { usable } from '../../settingsExtra';
import type { SettingsState } from '../../settingsStore';
import { allPaid, paidText, ruleKey, type Voice } from '../../settingsWords';
import { asTitle, kindLabel, modelName } from '../../usageFormat';

type Asking = NonNullable<SettingsState['asking']>;

/** A style with custom properties in it, which React's type does not know. */
export const styleOf = (style: Record<string, string | number>) => style as CSSProperties;

/** The strongest in colour, in use after it, or left out. */
export type RowState = 'now' | 'next' | 'off';
/** What stands beside a name: where new sessions go, and who is after that. */
export type Tag = 'first' | 'next' | 'only' | 'off';

export interface RowLine {
  key: 'week' | 'five';
  label: string;
  /** The same in a sentence. */
  name: string;
  /** Keep the unrounded percentage for colour thresholds. Null means no reading yet. */
  left: number | null;
  level?: ReturnType<typeof levelOf>;
  stale: boolean;
  /** Null when none is to come, or none is known. */
  resetAt: number | null;
  /** What stands there then: a limit nobody has used yet has no reset to come. */
  unset: '' | 'no_reset' | 'reset_unknown';
}

export interface Row {
  account: AccountFacts;
  state: RowState;
  tag?: Tag;
  status: string;
  /** What it does now, whatever else there is to say. */
  work: string;
  stop: boolean;
  /** Stands in the place of the two lines. */
  gone: 'removed' | 'disabled' | 'login' | null;
  /** The setting can name it and it is there to be used: it has a switch and can be moved. */
  able: boolean;
  lines: RowLine[];
  /** The line that decides now is written large. */
  large: RowLine['key'];
  /** All of it in one sentence, for a screen reader. */
  name: string;
}

const accountWords = (v: Voice) => v.words('quota_accounts');

/** Opaque and the same for the whole visit: an account's own id can hold an email. */
const keys = new Map<string, string>();
export function keyOf({ id }: AccountFacts) {
  if (!keys.has(id)) keys.set(id, `a${keys.size + 1}`);
  return keys.get(id)!;
}

export const tagText = (v: Voice, tag: Tag) =>
  tag === 'first' ? v.say('tag_first') : accountWords(v)(`tag_${tag}`);

/** The time a limit starts anew, when that is known and lies ahead. */
export const resetOf = (a: AccountFacts, kind: '5h' | '7d', now: number) => {
  const at = a.limits.find((limit) => limit.kind === kind)?.resetAt ?? null;
  return at !== null && at > now ? at : null;
};

const UNITS: Record<string, number> = { d: 86_400, h: 3600, m: 60, s: 1 };
const secondsOf = (kind: string) => {
  const [, count, unit] = /^(\d+)([dhms])/.exec(kind) ?? [];
  return unit ? Number(count) * UNITS[unit] : 0;
};
const empty = (limit?: Limit) => !!limit && limit.left <= 0 && !limit.stale;

/** Another limit of the whole account than its week and its 5 hours, when that one is used up. */
function otherSpent(a: AccountFacts) {
  const [week, five] = ['7d', '5h'].map((kind) => a.limits.find((l) => l.kind === kind));
  if (a.cannot?.why !== '7d' || empty(week)) return undefined;
  return a.limits.find((limit) => limit !== week && limit !== five && empty(limit));
}

function linesOf(v: Voice, a: AccountFacts, now: number): RowLine[] {
  const say = accountWords(v);
  const find = (kind: string) => a.limits.find((limit) => limit.kind === kind);
  const line = (key: RowLine['key'], label: string, name: string, limit?: Limit): RowLine => {
    const left = limit ? limit.left : null;
    const resetAt = limit?.resetAt ?? null;
    return {
      key,
      label,
      name,
      left,
      level: left === null ? undefined : levelOf(left),
      stale: !!limit?.stale,
      resetAt: resetAt !== null && resetAt > now ? resetAt : null,
      // As the Ledger: a stale reading without a reset is one whose reset has passed.
      unset:
        !limit || (resetAt !== null && resetAt > now)
          ? ''
          : resetAt === null && !limit.stale
            ? 'no_reset'
            : 'reset_unknown',
    };
  };
  const [longest] = a.limits
    .filter(({ kind }) => kind !== '7d' && kind !== '5h')
    .sort((x, y) => secondsOf(y.kind) - secondsOf(x.kind));
  const other = otherSpent(a) ?? (find('7d') || !a.absent.includes('7d') ? undefined : longest);
  const label = other ? kindLabel(v.t, other.kind, v.locale) : '';
  const five = a.absent.includes('5h') && !find('5h') ? null : find('5h');
  const lines = [
    ...(five === null ? [] : [line('five', say('line_five'), say('five'), five)]),
    ...(other
      ? [line('week', label, label, other)]
      : a.absent.includes('7d') && !find('7d') && five !== null
        ? []
        : [line('week', say('line_week'), say('week'), find('7d'))]),
  ];
  return lines;
}

/** Everything a row says, for the eye and for a screen reader. */
export function rowOf(v: Voice, w: World, p: Policy, a: AccountFacts, now: number): Row {
  const say = accountWords(v);
  const { t, short, rowTime } = v;
  const s = serving(w, p, a.provider, now);
  const is = (one?: AccountFacts) => one?.id === a.id;
  const fills = s.filling.some(is);
  const use = standing(p, a, now);
  const back = use === 'off' && !fills ? backAt(p, a, now) : null;
  const [first, next] = takersOf(s);
  const state = is(first) ? 'now' : s.using.some(is) ? 'next' : 'off';
  const why = a.cannot && (unable(a, now) || a.cannot.why === 'rest') ? a.cannot.why : null;

  const { sessions } = a;
  const work = sessions ? t('quota_ledger.serving_count', { count: sessions }) : say('idle');
  const until = lentUntil(p, a, now) ?? (fills ? (s.spent?.until ?? null) : null);
  const [status, stop] = ((): [string, boolean?] => {
    if (why === 'removed' || why === 'disabled') return [say(`cannot_${why}`), true];
    if (why === 'login') return [say('cannot_login_short'), true];
    if (why === '5h' && back === null) return [say('five_spent'), true];
    if (why === '7d' && back === null) {
      const other = otherSpent(a);
      if (!other) return [say('week_spent'), true];
      const window = kindLabel(t, other.kind, v.locale);
      return [asTitle(t('quota_ledger.reason_window_used', { window })), true];
    }
    if (why === 'cooling') return [t('quota_ledger.reason_cooling'), true];
    if (use === 'new') return [a.reference ? v.say('fresh') : say('unnamed')];
    if (use === 'lent' || fills)
      return [until === null ? work : say('fill_row', { count: sessions, when: short(until) })];
    if (use === 'off') {
      if (back !== null) return [say('back', { when: short(back) })];
      return [sessions ? say('off_leaving', { count: sessions }) : say('bench')];
    }
    const { cannot } = a;
    if (why === 'rest' && (cannot!.until === null || cannot!.until > now))
      return [
        cannot!.until === null
          ? work
          : t('quota_ledger.resting', { when: short(cannot!.until), count: cannot!.failures ?? 1 }),
      ];
    return [work];
  })();

  const alone = s.using.length === 1 && s.rest.length > 0;
  const lines = linesOf(v, a, now);
  const large = lines.length === 1 ? lines[0].key : a.cannot?.why === '5h' && why ? 'five' : 'week';
  const place = displayQueue(s, orderOf(p, a.provider).by).findIndex(is) + 1;
  const card = { now: alone ? 'card_only' : 'card_first', next: 'card_on', off: 'card_off' }[state];
  const gone = why === 'removed' || why === 'disabled' || why === 'login' ? why : null;
  const said = gone
    ? []
    : lines.flatMap(({ name, left, stale, resetAt, unset }) => [
        `${name} ${left === null ? t('quota_ledger.reason_unknown') : `${figure(left)}%`}`,
        stale ? t('quota_ledger.stale') : '',
        resetAt !== null
          ? say('resets', { when: rowTime(resetAt) })
          : unset && t(`quota_ledger.${unset}`),
      ]);
  return {
    account: a,
    state,
    // Alone, it needs no word that says it comes first.
    tag: isSolo(s)
      ? undefined
      : is(first)
        ? alone
          ? 'only'
          : 'first'
        : is(next)
          ? 'next'
          : undefined,
    status,
    work,
    stop: !!stop,
    gone,
    able: !!a.reference && there(a),
    lines,
    large,
    name: [say(card, { account: v.label(a), place }), ...said, status]
      .filter(Boolean)
      .join(t('quota_usage.list_separator')),
  };
}

/** Why a provider has stopped although accounts are in use, and when it goes on. */
export function stopText(v: Voice, { spent }: Serving, now: number) {
  if (!spent) return '';
  const say = accountWords(v);
  const { account, until } = spent;
  const name = v.label(account);
  const why = account.cannot!.why;
  if (why === 'login') return say('stop_login', { account: name });
  if (until !== null && (why === 'cooling' || !(why === '7d' && otherSpent(account)))) {
    const key = why === '5h' ? 'stop_5h' : why === '7d' ? 'stop_7d' : 'stop_cooling';
    return say(key, {
      account: name,
      when: why === 'cooling' ? v.when(until) : v.rowTime(until),
    });
  }
  // No sentence promises a time nobody knows.
  const reason =
    why === 'cooling'
      ? v.t('quota_ledger.reason_cooling')
      : why === '5h'
        ? say('five_spent')
        : otherSpent(account)
          ? v.t('quota_ledger.reason_window_used', {
              window: kindLabel(v.t, otherSpent(account)!.kind, v.locale),
            })
          : say('week_spent');
  const reset =
    why === 'cooling'
      ? ''
      : until !== null && until > now
        ? say('resets', { when: v.rowTime(until) })
        : v.t('quota_ledger.reset_unknown');
  return [name, reason, reset].filter(Boolean).join(v.t('quota_usage.list_separator'));
}

/** The first of the ones left out that comes back by itself. */
export function soonBack(p: Policy, accounts: AccountFacts[], now: number) {
  const [first] = accounts
    .flatMap((account) => {
      const at = backAt(p, account, now);
      return at === null || !there(account) ? [] : [{ account, at }];
    })
    .sort((x, y) => x.at - y.at);
  return first ?? null;
}

/** Two are named, more are counted. */
export const whoText = (v: Voice, accounts: AccountFacts[]) =>
  accounts.length > 2
    ? accountWords(v)('others_count', { count: accounts.length })
    : v.list(accounts.map(v.label));

/** There is an account that stays off, or takes over, when all in use have run out. */
export const someOut = (p: Policy, { state, using, rest }: Serving, now: number) =>
  rest.some(there) || state === 'filling' || using.some((a) => standing(p, a, now) === 'lent');

/** What the question before a stop says, wherever it is said. */
export function askWords(v: Voice, w: World, asking: Asking, clients: Clients, now: number) {
  const say = accountWords(v);
  const { next, provider, elsewhere } = asking;
  const live = usable(next, null, clients);
  const s = serving(w, next, provider, now);
  /** All off: who comes back by itself first. */
  const soon = s.state === 'none' ? soonBack(next, s.rest, now) : null;
  /** Paying that starts with this change is the news, and what the yes says. */
  const paid =
    provider === 'claude' ? paidText(v, w, live, now, 'quota_accounts.ask_title_paid') : [];
  const what = paid.length
    ? say('ask_spent') + (allPaid(w, live, now) ? '' : say('ask_paid'))
    : say(s.state === 'none' ? 'ask_none' : 'ask_out');
  const back = soon && say('ask_soon', { account: v.label(soon.account), when: v.when(soon.at) });
  const keys =
    clients.status === 'read'
      ? clients.rows.map((row) => row.selector)
      : payerRules(live).map((rule) => rule.payer_scope);
  const bought = [...new Set(keys)].map((key) =>
    payingNow(w, forClient(live, key), now).map((rule) => rule.model)
  );
  const ready =
    provider === 'claude' &&
    usedUp(s) &&
    takersOf(serving(w, next, 'codex', now)).some((a) => a.limits.some((limit) => !limit.stale));
  /** Those the plugin asks about Codex for. A session that is paid for is not asked. */
  const asks = (ready ? w.models.claude : []).filter((model) => {
    const from = ruleKey(next, `claude:${model}`);
    return (
      !(bought.length && bought.every((models) => models.includes(model))) &&
      stepsTaken(w, next, from, now, [null]).some(
        (step) => step.provider === 'codex' && w.models.codex.includes(step.model)
      )
    );
  });
  const others = asks.filter((model) => bought.some((models) => models.includes(model)));
  const asked = (key: string, models: string[]) =>
    models.length
      ? [v.words('quota_rules')(key, { models: v.list([...new Set(models.map(modelName))]) })]
      : [];
  return {
    title: paid.length ? v.list(paid) : say('ask_title', { provider: getTypeLabel(v.t, provider) }),
    lines: [
      ...(elsewhere ? [v.say('ask_elsewhere')] : []),
      what + (back ?? ''),
      ...asked(
        'ask_codex',
        asks.filter((model) => !others.includes(model))
      ),
      ...asked('ask_codex_other', others),
    ],
    pays: paid.length > 0,
  };
}

/** With one account there is nothing to choose between. */
export const isSolo = ({ using, rest }: Serving) => using.length + rest.length === 1;
