/**
 * Which accounts are used, and what a press makes of the policy. The rules of the plugin, for the
 * moment between a press and the plugin's own answer: who serves, who fills in, who pays.
 *
 * Pure: no React, no request and no clock of its own (`now` is passed in).
 */

import type { QuotaPilotCredential, QuotaPilotSnapshot, QuotaPilotWindow } from '@/types';
import type {
  AccountsInUse,
  AccountUse,
  Effective,
  Order,
  PayerRule,
  Target,
} from '@/types/policy.gen';
import type { PolicyInput } from '@/types/quotaPilot';
import { orderOf, sameValue, samePolicy, submission, type OrderMethod } from './settingsDraft';

export type Provider = 'claude' | 'codex';
export const PROVIDERS: Provider[] = ['claude', 'codex'];

export type WhenUsedUp = AccountsInUse['when_used_up'];
/** The whole policy. A provider its `accounts_in_use` leaves out uses every account. */
export type Policy = Effective;

/** One limit as it was last read. */
export interface Limit {
  kind: string;
  /** Percent, not rounded. */
  left: number;
  resetAt: number | null;
  stale: boolean;
}

/** What the page knows about one account, once per account however often it is signed in. */
export interface AccountFacts {
  /** The credential it is counted under. Never shown: it can hold an email. */
  id: string;
  /** '' when the proxy cannot prove who it is: no setting can name it. */
  reference: string;
  /** Masked; '' for an account the settings name and nobody knows any more. */
  label: string;
  provider: Provider;
  /**
   * Why it cannot serve, and until when that is known to last. One that rests after failures is
   * tried when nothing else is there, so `rest` never stops anything. Any other used-up limit of
   * the whole account counts as `7d`.
   */
  cannot: null | {
    why: '5h' | '7d' | 'login' | 'rest' | 'cooling' | 'disabled' | 'removed';
    until: number | null;
    /** How many failures in a row made it rest. */
    failures?: number;
  };
  sessions: number;
  /** Percent, not rounded. */
  fiveLeft: number | null;
  fiveResetAt: number | null;
  /** The week as a current reading gives it, in percent; null without one. */
  week: null | { left: number; resetAt: number | null };
  /** Every limit of the whole account as last read, a stale one too: for the eye, not for a rule. */
  limits: Limit[];
  /** The limits its provider says it does not have, as Codex without a 5-hour one. */
  absent: string[];
  /** Subscription plan, '' when not read yet. */
  plan: string;
  /** Extra usage as Claude reports it, amounts in hundredths; null while nothing is known. */
  extra: null | {
    on: boolean;
    limit: number | null;
    used: number | null;
    currency: string;
    /** The monthly limit is reached. */
    spent: boolean;
    /** It could pay now: a current reading shows some of the limit left, and it does not rest. */
    ready: boolean;
  };
}

/** The accounts and models of one snapshot. */
export interface World {
  /** In the plugin's order. */
  accounts: AccountFacts[];
  models: Record<Provider, string[]>;
  /** The built-in context sizes by model. Undefined while the plugin has told none. */
  sizes?: Record<string, number>;
  /** The policy that order was made under. Null when that is not known. */
  ran: Policy | null;
  /** The choice in the file could not be read, so the proxy uses every account. */
  unread: boolean;
}

// ---------- what the snapshot says ----------

const COOLING = 'cooling down on some model';

/** The limits of the whole account; a model's own week or a family's limit stops that model alone. */
const ofAccount = (window: QuotaPilotWindow, provider: Provider) =>
  window.kind === '5h' ||
  window.kind === '7d' ||
  (provider === 'codex' && !window.kind.startsWith('7d_') && !window.kind.includes('@'));

export function accessOf(cred: QuotaPilotCredential, now = 0): AccountFacts['cannot'] {
  if (cred.reason === 'disabled') return { why: 'disabled', until: null };
  if (cred.readFailure === 'refused' && cred.readStatus === 401)
    return { why: 'login', until: null };
  if (cred.reason === COOLING && (cred.heldUntilMs === null || cred.heldUntilMs > now))
    return { why: 'cooling', until: cred.heldUntilMs };
  if (!cred.rest || cred.rest.untilMs <= now) return null;
  return { why: 'rest', until: cred.rest.untilMs, failures: cred.rest.moments };
}

export const canReturn = (access: AccountFacts['cannot']) => access?.until !== null;

function cannotOf(cred: QuotaPilotCredential, provider: Provider): AccountFacts['cannot'] {
  const access = accessOf(cred);
  if (access?.why === 'disabled' || access?.why === 'login') return access;
  const spent = cred.windows.filter(
    (window) => window.remaining <= 0 && !window.stale && ofAccount(window, provider)
  );
  if (spent.length) {
    // Every used-up limit has to reset, so the last one decides, and an unknown one leaves it open.
    const last = spent.reduce((a, b) =>
      (b.resetAtMs ?? Infinity) > (a.resetAtMs ?? Infinity) ? b : a
    );
    return { why: last.kind === '5h' ? '5h' : '7d', until: last.resetAtMs };
  }
  return access;
}

function extraOf(cred: QuotaPilotCredential): AccountFacts['extra'] {
  const said = cred.extraUsage;
  const off = said?.reasonCode === 'extra_usage_absent' || said?.enabled === 'off';
  if (!said || (said.enabled !== 'on' && !off)) return null;
  return {
    on: !off,
    limit: said.amounts?.monthlyLimit ?? null,
    used: said.amounts?.used ?? null,
    currency: said.amounts?.currency ?? '',
    spent: said.reasonCode === 'extra_usage_used_up' && !said.stale,
    ready: said.reasonCode === 'extra_usage_some_left' && !said.stale && !cred.rest,
  };
}

/** The built-in sizes by model. Undefined when the plugin tells none, as an older one does. */
export function builtInSizes(snapshot: QuotaPilotSnapshot | null) {
  const sizes: Record<string, number> = {
    ...snapshot?.providers.claude?.contextBuiltIn,
    ...snapshot?.providers.codex?.contextBuiltIn,
  };
  return Object.keys(sizes).length ? sizes : undefined;
}

/** The one place that reads accounts out of a snapshot. */
export function worldOf(snapshot: QuotaPilotSnapshot, ran: Policy | null): World {
  const accounts = PROVIDERS.flatMap((provider) => {
    const groups = new Map<string, QuotaPilotCredential[]>();
    for (const cred of snapshot.providers[provider]?.credentials ?? []) {
      const id = cred.sameAs || cred.id;
      groups.set(id, [...(groups.get(id) ?? []), cred]);
    }
    const here = [...groups].map(([id, group]): AccountFacts => {
      const cred = group.find((one) => one.id === id) ?? group[0];
      const reasons = group.map((one) => cannotOf(one, provider));
      const five = cred.windows.find((window) => window.kind === '5h');
      const week = cred.windows.find((window) => window.kind === '7d' && !window.stale);
      return {
        id: cred.id,
        reference: group.map((one) => one.reference).find(Boolean) ?? '',
        label: cred.label,
        provider,
        // One of its sign-ins is enough to serve.
        cannot: reasons.includes(null) ? null : reasons[group.indexOf(cred)],
        sessions: group.reduce((sum, one) => sum + one.sessions, 0),
        fiveLeft: five ? five.remaining * 100 : null,
        fiveResetAt: five?.resetAtMs ?? null,
        week: week ? { left: week.remaining * 100, resetAt: week.resetAtMs } : null,
        limits: cred.windows
          .filter(({ kind }) => !kind.startsWith('7d_') && !kind.includes('@'))
          .map(({ kind, remaining, resetAtMs, stale }) => ({
            kind,
            left: remaining * 100,
            resetAt: resetAtMs,
            stale,
          })),
        absent: cred.absent,
        plan: cred.plan,
        extra: extraOf(cred),
      };
    });
    const gone = snapshot.providers[provider]?.choice?.removed ?? [];
    return [...here, ...gone.map((one) => removed(one.reference, provider, one.label))];
  });
  const models = (provider: Provider) => snapshot.providers[provider]?.models ?? [];
  return {
    accounts,
    models: { claude: models('claude'), codex: models('codex') },
    sizes: builtInSizes(snapshot),
    ran,
    unread: snapshot.accountsUnread,
  };
}

// ---------- the accounts the settings name ----------

const entryOf = (p: Policy, provider: Provider): AccountsInUse | undefined =>
  p.accounts_in_use?.[provider];
const namedIn = (p: Policy, provider: Provider) =>
  Object.keys(entryOf(p, provider)?.accounts ?? {});
export const whenUsedUp = (p: Policy, provider: Provider): WhenUsedUp =>
  entryOf(p, provider)?.when_used_up ?? 'stop';
const listOf = (p: Policy, provider: Provider) => {
  const order = orderOf(p, provider);
  return order.by === 'listed' ? order.accounts : [];
};

/**
 * Every account of a provider, in the plugin's order, then those the settings still name although
 * they are gone from the proxy. That is the plugin's to say: a name it cannot match may belong to a
 * sign-in it has not identified, so it is no account here, and every write keeps it.
 */
export function accountsOf(w: World, p: Policy, provider: Provider): AccountFacts[] {
  const known = w.accounts.filter((a) => a.provider === provider);
  const named = [...namedIn(p, provider), ...listOf(p, provider)];
  return known.filter((a) => a.cannot?.why !== 'removed' || named.includes(a.reference));
}

const removed = (reference: string, provider: Provider, label = ''): AccountFacts => ({
  id: reference,
  reference,
  label,
  provider,
  cannot: { why: 'removed', until: null },
  sessions: 0,
  fiveLeft: null,
  fiveResetAt: null,
  week: null,
  limits: [],
  absent: [],
  plan: '',
  extra: null,
});

export const providerOf = (w: World, p: Policy, reference: string): Provider =>
  PROVIDERS.find((provider) => accountsOf(w, p, provider).some((a) => a.reference === reference)) ??
  'claude';
export const accountOf = (w: World, p: Policy, reference: string): AccountFacts =>
  PROVIDERS.flatMap((provider) => accountsOf(w, p, provider)).find(
    (a) => a.reference === reference
  ) ?? removed(reference, 'claude');

// ---------- who is in use ----------

const past = (time: string | undefined, now: number) => !!time && Date.parse(time) <= now;
const usedAt = (use: AccountUse, now: number) =>
  use.in_use || past(use.back_at, now) || (!!use.used_until && !past(use.used_until, now));
/**
 * While an entry leaves an account out, one the choice does not name is new and waits, also after the
 * other's time has come: a time brings back only the account it names.
 */
const newcomersWait = (p: Policy, provider: Provider) =>
  Object.values(entryOf(p, provider)?.accounts ?? {}).some((use) => !use.in_use);

/** A new account waits under `from`, and under `to` it does not: it would start. */
export const opens = (from: Policy, to: Policy) =>
  PROVIDERS.some((provider) => newcomersWait(from, provider) && !newcomersWait(to, provider));

/** `lent`: off, but in use until a time all the same. */
export type Use = 'on' | 'lent' | 'off' | 'new';
export function standing(p: Policy, a: AccountFacts, now: number): Use {
  const use = a.reference ? entryOf(p, a.provider)?.accounts[a.reference] : undefined;
  if (!use) return newcomersWait(p, a.provider) ? 'new' : 'on';
  if (use.in_use || past(use.back_at, now)) return 'on';
  return usedAt(use, now) ? 'lent' : 'off';
}
/** The references of those that wait as new. */
export const waitingIn = (w: World, p: Policy, now: number): string[] =>
  w.accounts
    .filter((a) => a.reference && a.cannot?.why !== 'removed' && standing(p, a, now) === 'new')
    .map((a) => a.reference);
const timeOf = (p: Policy, a: AccountFacts, key: 'back_at' | 'used_until', now: number) => {
  const use = a.reference ? entryOf(p, a.provider)?.accounts[a.reference] : undefined;
  const time = use && !use.in_use && !past(use.back_at, now) ? use[key] : undefined;
  return time && !past(time, now) ? Date.parse(time) : null;
};
/** When an account that is off comes back by itself. */
export const backAt = (p: Policy, a: AccountFacts, now: number) => timeOf(p, a, 'back_at', now);
/** Until when an account that is off is in use all the same. */
export const lentUntil = (p: Policy, a: AccountFacts, now: number) =>
  timeOf(p, a, 'used_until', now);

/** Nothing sent to it can be answered now. One that rests is still tried, and a passed reset ends it. */
export const unable = ({ cannot }: AccountFacts, now: number) =>
  !!cannot && cannot.why !== 'rest' && !(cannot.until !== null && cannot.until <= now);

/** What decides the order of a provider's accounts. The order of a snapshot holds while it is the same. */
const rankedBy = (p: Policy, provider: Provider) => [
  orderOf(p, provider),
  entryOf(p, provider) ?? null,
  p.min_five_hour_left_percent,
  p.switching.refill_soon_minutes,
];
/** The plugin itself has ordered the accounts under this policy. */
export const settled = (w: World, p: Policy, provider: Provider) =>
  !!w.ran && sameValue(rankedBy(w.ran, provider), rankedBy(p, provider));

/** As the plugin ranks: ready, then not read, then low in its 5 hours, then resting. */
function level(p: Policy, a: AccountFacts, now: number) {
  if (a.cannot?.why === 'rest' && (a.cannot.until ?? Infinity) > now) return 3;
  if (!a.week) return 1;
  const soon = p.switching.refill_soon_minutes * 60_000;
  const refills = a.fiveResetAt !== null && a.fiveResetAt - now <= soon;
  return a.fiveLeft !== null && a.fiveLeft < p.min_five_hour_left_percent && !refills ? 2 : 0;
}

/** The order the accounts are tried in: the plugin's, or right after a press the page's own. */
function tried(w: World, p: Policy, provider: Provider, now: number): AccountFacts[] {
  const all = accountsOf(w, p, provider);
  if (settled(w, p, provider)) return all;
  const { by } = orderOf(p, provider);
  const list = listOf(p, provider);
  const keys = (a: AccountFacts) => {
    const at = level(p, a, now);
    const place = list.indexOf(a.reference);
    const left = Math.min(a.week?.left ?? -1, a.fiveLeft ?? Infinity);
    const own = by === 'listed' ? (place < 0 ? Infinity : place) : by === 'most_left' ? -left : 0;
    return at ? [at] : [at, own, a.week?.resetAt ?? Infinity];
  };
  return all
    .map((a) => ({ a, key: keys(a) }))
    .sort((x, y) => {
      const at = x.key.findIndex((value, i) => value !== y.key[i]);
      return at >= 0 ? x.key[at] - y.key[at] : x.a.id < y.a.id ? -1 : 1;
    })
    .map(({ a }) => a);
}

/** Every account as the page lines them up: his own list as he made it, else as they are tried. */
export function ranked(w: World, p: Policy, provider: Provider, now: number): AccountFacts[] {
  const all = tried(w, p, provider, now);
  const list = listOf(p, provider);
  const place = (a: AccountFacts) => {
    const at = list.indexOf(a.reference);
    return at < 0 ? list.length + all.indexOf(a) : at;
  };
  return list.length ? [...all].sort((x, y) => place(x) - place(y)) : all;
}

export interface Serving {
  /** In use by choice or lent. */
  on: AccountFacts[];
  /** Of these, the ones that can take a request, in the order they are tried. */
  able: AccountFacts[];
  off: AccountFacts[];
  /** Off, and taking over by the rule because none in use can serve. */
  filling: AccountFacts[];
  /** All that count now, and those that do not. */
  using: AccountFacts[];
  rest: AccountFacts[];
  /** Left out, and able to take over. */
  others: AccountFacts[];
  state: 'ok' | 'none' | 'out' | 'filling' | 'empty';
  /** The one in use that cannot serve and is back first. */
  spent: { account: AccountFacts; until: number | null } | null;
}

/** Neither gone from the proxy nor disabled on it: only such a one can be in use. */
export const there = ({ cannot }: AccountFacts) =>
  cannot?.why !== 'disabled' && cannot?.why !== 'removed';

/** Who serves a provider now. */
export function serving(w: World, p: Policy, provider: Provider, now: number): Serving {
  const all = ranked(w, p, provider, now);
  const on = all.filter((a) => there(a) && ['on', 'lent'].includes(standing(p, a, now)));
  const off = all.filter((a) => !on.includes(a));
  const order = tried(w, p, provider, now).filter((a) => !unable(a, now));
  const able = order.filter((a) => on.includes(a));
  const others = order.filter((a) => standing(p, a, now) === 'off');
  const filling = !able.length && whenUsedUp(p, provider) === 'others' ? others : [];
  const using = all.filter((a) => on.includes(a) || filling.includes(a));
  const [spent] = on
    .filter((a) => unable(a, now))
    .map((account) => ({ account, until: account.cannot!.until }))
    .sort((x, y) => (x.until ?? Infinity) - (y.until ?? Infinity) || 0);
  const state = !all.length
    ? 'empty'
    : able.length
      ? 'ok'
      : filling.length
        ? 'filling'
        : on.length
          ? 'out'
          : 'none';
  const rest = all.filter((a) => !using.includes(a));
  return { on, able, off, filling, using, rest, others, state, spent: spent ?? null };
}
/** The quota of every account in use is read as used up. Only then does the plugin pay or ask about Codex. */
export const usedUp = ({ state, on }: Serving) =>
  state === 'out' && on.every((a) => a.cannot?.why === '5h' || a.cannot?.why === '7d');
/** What serves now, in order. */
export const takersOf = (s: Serving) => (s.state === 'filling' ? s.filling : s.able);
/** The accounts in use as the page lines them up: an automatic order puts those that cannot serve last. */
export const queueOf = (s: Serving, by: OrderMethod) =>
  by === 'listed' ? s.using : [...takersOf(s), ...s.using.filter((a) => !takersOf(s).includes(a))];

/** Use the same positions in the list, the account menu and the accessible row names. */
export function displayQueue(s: Serving, by: OrderMethod) {
  const queue = queueOf(s, by);
  if (by !== 'listed') {
    const able = new Set([...s.able, ...s.filling]);
    const returns = (a: AccountFacts) => (able.has(a) ? 0 : (a.cannot?.until ?? Infinity));
    queue.sort((a, b) => returns(a) - returns(b));
  }
  return queue;
}

// ---------- who pays ----------

export const payerRules = (p: Policy): PayerRule[] => p.claude_extra_usage ?? [];
/** A rule that has both permissions pays by itself. */
export const payMode = (rule: PayerRule) =>
  rule.automatic ? 'automatic' : rule.manual ? 'manual' : null;
/** The same permission: one account, one model, one client. */
export const sameRule = (a: PayerRule, b: PayerRule) =>
  a.account_reference === b.account_reference &&
  a.model === b.model &&
  a.mode === b.mode &&
  a.payer_scope === b.payer_scope;

/** The settings as one client key meets them: a rule for another key never pays for it. */
export const forClient = (p: Policy, client: string): Policy => ({
  ...p,
  claude_extra_usage: payerRules(p).filter((rule) => rule.payer_scope === client),
});
/** The settings once for each client key that a rule names. */
export const eachClient = (p: Policy): Policy[] =>
  [...new Set(payerRules(p).map((rule) => rule.payer_scope))].map((key) => forClient(p, key));

/** Why an account does not pay, whatever was allowed before. */
export type Unpaid = 'off' | 'lent' | 'disabled' | 'login' | 'gone' | 'spent';
export function unpaidOf(w: World, p: Policy, reference: string, now: number): Unpaid | null {
  const a = accountOf(w, p, reference);
  const why = a.cannot?.why;
  if (why === 'disabled' || why === 'login') return why;
  if (why === 'removed') return 'off';
  const s = serving(w, p, a.provider, now);
  if (standing(p, a, now) === 'lent' || s.filling.includes(a)) return 'lent';
  if (!s.on.includes(a)) return 'off';
  return a.extra && !a.extra.on ? 'gone' : a.extra?.spent ? 'spent' : null;
}
export const pays = (w: World, p: Policy, rule: PayerRule, now: number) =>
  payMode(rule) !== null && !unpaidOf(w, p, rule.account_reference, now);

/**
 * The order accounts pay in: the account order itself, whoever can serve. In his own list the ones
 * not listed follow by credential.
 */
export function payOrder(w: World, p: Policy): AccountFacts[] {
  const { by } = orderOf(p, 'claude');
  const list = listOf(p, 'claude');
  const place = (a: AccountFacts) => {
    const at = list.indexOf(a.reference);
    if (by === 'listed') return at < 0 ? Infinity : at;
    return by === 'most_left' ? -(a.week?.left ?? -1) : (a.week?.resetAt ?? Infinity);
  };
  return accountsOf(w, p, 'claude').sort((x, y) => {
    const [a, b] = [place(x), place(y)];
    return a !== b ? a - b : x.id < y.id ? -1 : 1;
  });
}

/** Who may pay for a model by itself: the next one pays when the first may not any more. */
export const payersOf = (w: World, p: Policy, model: string, now: number): PayerRule[] =>
  payOrder(w, p).flatMap((a) =>
    payerRules(p)
      .filter((r) => a.reference && r.account_reference === a.reference && r.model === model)
      .filter((r) => r.automatic && pays(w, p, r, now))
      .slice(0, 1)
  );

/** Who pays right now, the first per client key and model. */
export function payingNow(w: World, p: Policy, now: number): PayerRule[] {
  if (!usedUp(serving(w, p, 'claude', now))) return [];
  return eachClient(p).flatMap((own) =>
    [...new Set(payerRules(own).map((r) => r.model))].flatMap((model) =>
      payersOf(w, own, model, now)
        .filter((r) => accountOf(w, p, r.account_reference).extra?.ready)
        .slice(0, 1)
    )
  );
}

// ---------- the replacement models ----------

const providerOfKey = (key: string) => key.slice(0, key.indexOf(':'));
const isProvider = (name: string): name is Provider => PROVIDERS.includes(name as Provider);
/** Why a step is passed over: no switching to another provider, nobody there, all off, all used up. */
export type Skip = 'mode' | 'none' | 'off' | 'spent' | null;
/** `from` is the model or pattern the step stands under, as the settings file writes it. */
export function skipOf(w: World, p: Policy, from: string, step: Target, now: number): Skip {
  if (!isProvider(step.provider)) return 'none';
  if (step.provider !== providerOfKey(from) && p.transfer.mode !== 'suggest') return 'mode';
  const s = serving(w, p, step.provider, now);
  return takersOf(s).length ? null : s.on.length ? 'spent' : s.off.length ? 'off' : 'none';
}
/**
 * A served model whose context size nobody knows, neither the settings nor the plugin, which stops
 * at such a step. The settings are read as `ContextLimit` does (plugin/core/route.go).
 */
function sizeUnknown({ models, sizes }: World, p: Policy, { provider, model }: Target) {
  if (!sizes || !isProvider(provider) || !models[provider].includes(model)) return false;
  const plain = model.split(/[[(]/)[0].trim().toLowerCase();
  return !(p.context_lengths[model] || p.context_lengths[plain] || sizes[model]);
}
/**
 * The steps a rule stands for, up to one the plugin stops at. One that has to wait for a reset is
 * still a step, unless `takes` leaves only those that can run now.
 */
export function stepsTaken(
  w: World,
  p: Policy,
  from: string,
  now: number,
  takes: Skip[] = [null, 'spent']
): Target[] {
  const steps = (p.fallback_map[from] ?? []).filter((step) =>
    takes.includes(skipOf(w, p, from, step, now))
  );
  const stop = steps.findIndex((step) => sizeUnknown(w, p, step));
  return stop < 0 ? steps : steps.slice(0, stop);
}

// ---------- a press ----------

const ON: AccountUse = { in_use: true };
/** Whole seconds, never earlier than asked. */
const instant = (ms: number) =>
  new Date(Math.ceil(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
const offUntil = (back: number | null): AccountUse =>
  back === null ? { in_use: false } : { in_use: false, back_at: instant(back) };

/** Times that have passed say nothing any more. */
function tidyUse(use: AccountUse, now: number): AccountUse {
  if (use.in_use || past(use.back_at, now)) return ON;
  if (!past(use.used_until, now)) return use;
  return use.back_at ? { in_use: false, back_at: use.back_at } : { in_use: false };
}

/**
 * A provider's entry, whole: every account named as it is used now, so that one signed in later is
 * new. One that already waits as new stays unnamed, or a press on another account would settle it.
 */
function entry(w: World, p: Policy, provider: Provider, now: number): AccountsInUse {
  const accounts = Object.fromEntries(
    Object.entries(entryOf(p, provider)?.accounts ?? {}).map(([ref, use]) => [
      ref,
      tidyUse(use, now),
    ])
  );
  if (!newcomersWait(p, provider))
    for (const a of accountsOf(w, p, provider))
      if (a.reference && a.cannot?.why !== 'removed') accounts[a.reference] ??= ON;
  return { accounts, when_used_up: whenUsedUp(p, provider) };
}

/** Puts an entry into the policy. With every account in use and nobody to take over it says nothing. */
function put(p: Policy, provider: Provider, next: AccountsInUse | null): Policy {
  const { accounts_in_use: entries, ...rest } = p;
  const silent =
    !next || (next.when_used_up === 'stop' && Object.values(next.accounts).every((u) => u.in_use));
  const all = { ...entries };
  if (silent) delete all[provider];
  else all[provider] = next;
  return Object.keys(all).length ? { ...rest, accounts_in_use: all } : rest;
}

/**
 * As `put`, for every write but "use all": it never starts an account that waits as new and that
 * `next` does not name. When it would leave nobody off, those are named, and are plainly off.
 */
function putUses(
  w: World,
  p: Policy,
  provider: Provider,
  next: AccountsInUse,
  now: number,
  waits = (a: AccountFacts) => standing(p, a, now) === 'new'
): Policy {
  const after = put(p, provider, next);
  if (newcomersWait(after, provider)) return after;
  const all = accountsOf(w, p, provider).filter((a) => a.reference && a.cannot?.why !== 'removed');
  const waiting = all.filter((a) => !next.accounts[a.reference] && waits(a));
  if (!waiting.length) return after;
  const accounts = { ...next.accounts };
  for (const a of all) accounts[a.reference] ??= waiting.includes(a) ? { in_use: false } : ON;
  return put(p, provider, { ...next, accounts });
}

/**
 * A policy of an earlier moment, as it may be used while the accounts `waiting` wait as new: they do
 * not start with it. While no account waits it stays as it was, so undo to the start gives the
 * policy of the start.
 */
export const bringBack = (w: World, to: Policy, waiting: string[], now: number): Policy =>
  PROVIDERS.reduce(
    (next, provider) =>
      putUses(
        w,
        next,
        provider,
        entryOf(to, provider) ?? { accounts: {}, when_used_up: 'stop' },
        now,
        (a) => waiting.includes(a.reference)
      ),
    to
  );

function setUses(
  w: World,
  p: Policy,
  provider: Provider,
  references: string[],
  change: (was: AccountUse | undefined) => AccountUse,
  now: number
): Policy {
  const next = entry(w, p, provider, now);
  for (const ref of references)
    if (ref) next.accounts[ref] = tidyUse(change(next.accounts[ref]), now);
  return putUses(w, p, provider, next, now);
}

/** In use from now on. */
export const turnOn = (w: World, p: Policy, reference: string, now: number): Policy =>
  setUses(w, p, providerOf(w, p, reference), [reference], () => ON, now);

/** Off until a time, or until he turns it on. Alone it only changes the time; `leave` leaves out. */
export const comeBack = (
  w: World,
  p: Policy,
  reference: string,
  back: number | null,
  now: number
): Policy => setUses(w, p, providerOf(w, p, reference), [reference], () => offUntil(back), now);

/** One already left out until a time keeps that time. One that is lent is not any more. */
export function onlyThis(w: World, p: Policy, reference: string, now: number): Policy {
  const provider = providerOf(w, p, reference);
  const others = [...accountsOf(w, p, provider).map((a) => a.reference), ...namedIn(p, provider)];
  const next = setUses(
    w,
    p,
    provider,
    others.filter((ref) => ref !== reference),
    (was) =>
      was && !was.in_use && was.back_at
        ? { in_use: false, back_at: was.back_at }
        : { in_use: false },
    now
  );
  return setUses(w, next, provider, [reference], () => ON, now);
}

/** What happens when all accounts in use have run out. */
export const setWhenUsedUp = (
  w: World,
  p: Policy,
  provider: Provider,
  rule: WhenUsedUp,
  now: number
): Policy => putUses(w, p, provider, { ...entry(w, p, provider, now), when_used_up: rule }, now);

/**
 * These take over until a time and are off again after it. Without a known time nothing would end
 * it, so they are in use from now on.
 */
export function lend(
  w: World,
  p: Policy,
  references: string[],
  until: number | null,
  now: number
): Policy {
  if (!references.length) return p;
  return setUses(
    w,
    p,
    providerOf(w, p, references[0]),
    references,
    (was) =>
      until === null
        ? ON
        : { ...(was && !was.in_use ? was : { in_use: false }), used_until: instant(until) },
    now
  );
}

/**
 * Leaves an account out. Where the rule "others take over" would bring it straight back, the rule
 * goes with it, and the others that take over go on until the reset that is waited for. When the
 * last chosen one goes while others take over for it, those are the chosen ones: until it is back,
 * or for good.
 */
export function leave(
  w: World,
  p: Policy,
  reference: string,
  back: number | null,
  now: number
): Policy {
  const provider = providerOf(w, p, reference);
  const is = (a: AccountFacts) => a.reference === reference;
  const before = serving(w, p, provider, now);
  const next = comeBack(w, p, reference, back, now);
  const after = serving(w, next, provider, now);
  const refs = (accounts: AccountFacts[]) =>
    accounts.filter((a) => !is(a) && a.reference).map((a) => a.reference);
  const at = before.filling.some(is) ? before : after.filling.some(is) ? after : null;
  if (at) {
    const stops = setWhenUsedUp(w, next, provider, 'stop', now);
    return at.spent ? lend(w, stops, refs(at.filling), at.spent.until, now) : stops;
  }
  const stay = before.using.filter((a) => !is(a));
  const over = stay.filter((a) => standing(p, a, now) === 'lent' || before.filling.includes(a));
  return over.length && over.length === stay.length ? lend(w, next, refs(over), back, now) : next;
}

export const everyOne = (p: Policy, provider: Provider): Policy => put(p, provider, null);

export function orderBy(p: Policy, provider: Provider, by: OrderMethod, list: string[]): Policy {
  const orders: Record<string, Order> = { ...p.account_order };
  const accounts = [...new Set(list.filter(Boolean))];
  if (by === 'most_left') orders[provider] = { by };
  else if (by === 'listed' && accounts.length) orders[provider] = { by, accounts };
  else delete orders[provider];
  return { ...p, account_order: orders };
}

/** Takes an account that is gone from the proxy out of the settings. */
export function forget(w: World, p: Policy, reference: string, now: number): Policy {
  const provider = providerOf(w, p, reference);
  const { accounts, when_used_up } = entry(w, p, provider, now);
  delete accounts[reference];
  const next = entryOf(p, provider) ? putUses(w, p, provider, { accounts, when_used_up }, now) : p;
  const list = listOf(p, provider);
  return list.includes(reference)
    ? orderBy(
        next,
        provider,
        'listed',
        list.filter((ref) => ref !== reference)
      )
    : next;
}

/** Accounts laid out by hand: `on` in this order, the rest not in use. */
export function laidOut(
  w: World,
  p: Policy,
  provider: Provider,
  on: string[],
  rest: string[],
  now: number
): Policy {
  const used = serving(w, p, provider, now).using.map((a) => a.reference);
  let next = p;
  for (const ref of on) if (!used.includes(ref)) next = turnOn(w, next, ref, now);
  for (const ref of rest) if (used.includes(ref)) next = leave(w, next, ref, null, now);
  const { by } = orderOf(next, provider);
  const queue = displayQueue(serving(w, next, provider, now), by).map((a) => a.reference);
  return sameValue(queue.filter(Boolean), on)
    ? next
    : orderBy(next, provider, 'listed', [...on, ...rest, ...listOf(p, provider)]);
}

// ---------- two policies ----------

/** One form for who is used and how: what has passed, what is empty and what an order cannot say is out. */
function meaning(w: World, p: Policy, now: number): PolicyInput {
  let next = p;
  for (const provider of PROVIDERS) {
    next = put(next, provider, entryOf(p, provider) ? entry(w, next, provider, now) : null);
    if (orderOf(p, provider).by === 'reset_first')
      next = orderBy(next, provider, 'reset_first', []);
  }
  const rules = payerRules(p).map((rule) => JSON.stringify(rule, Object.keys(rule).sort()));
  return submission({
    ...next,
    claude_extra_usage: rules.sort().map((rule) => JSON.parse(rule) as PayerRule),
  });
}
/** Both mean the same now, for a new account too. */
export const sameChoice = (w: World, a: Policy, b: Policy, now: number) =>
  a === b ||
  (PROVIDERS.every((provider) => newcomersWait(a, provider) === newcomersWait(b, provider)) &&
    samePolicy(meaning(w, a, now), meaning(w, b, now)));

/**
 * The provider that a change would stop, null for none. Work that goes on because somebody pays
 * can stop too, but ending the paying itself says so on its own button.
 */
export function stops(w: World, from: Policy, to: Policy, now: number): Provider | null {
  const bad = (p: Policy, provider: Provider) =>
    ['none', 'out'].includes(serving(w, p, provider, now).state);
  const paid = (p: Policy) => payingNow(w, p, now).map((r) => `${r.payer_scope} ${r.model}`);
  const untouched = sameValue(payerRules(from), payerRules(to));
  const ends = () => untouched && paid(from).some((one) => !paid(to).includes(one));
  return (
    PROVIDERS.find(
      (provider) => bad(to, provider) && (!bad(from, provider) || (provider === 'claude' && ends()))
    ) ?? null
  );
}

/** The change from `base` to `mine`, put on `theirs`: per account and per single setting. */
export function merge(w: World, base: Policy, mine: Policy, theirs: Policy, now: number): Policy {
  type Values = Record<string, unknown>;
  const replace = (into: Values, key: string, b: unknown, m: unknown) => {
    if (sameValue(b ?? null, m ?? null)) return;
    if (m === undefined) delete into[key];
    else into[key] = m;
  };
  type Setting = Exclude<keyof Policy, 'accounts_in_use' | 'claude_extra_usage'>;
  let next = structuredClone(theirs);
  for (const key of Object.keys(mine) as Setting[]) {
    // These two have their own way below.
    if (['accounts_in_use', 'claude_extra_usage'].includes(key)) continue;
    const [b, m] = [base[key], mine[key]];
    if (typeof m !== 'object') replace(next, key, b, m);
    else
      for (const name of new Set([...Object.keys(b), ...Object.keys(m)]))
        replace(next[key] as Values, name, (b as Values)[name], (m as Values)[name]);
  }

  // Rules are told apart by whom they name, never by their place: that could let another pay.
  const [had, want] = [payerRules(base), payerRules(mine)];
  const changed = (rule: PayerRule) =>
    !sameValue(
      had.find((r) => sameRule(r, rule)) ?? null,
      want.find((r) => sameRule(r, rule)) ?? null
    );
  const kept = payerRules(theirs).filter((rule) => !changed(rule));
  const rules = [...kept, ...want.filter(changed)];
  if (rules.length || theirs.claude_extra_usage) next.claude_extra_usage = rules;

  for (const provider of PROVIDERS) {
    const [b, m, t] = [base, mine, theirs].map((p) => entry(w, p, provider, now));
    const both = { accounts: { ...t.accounts }, when_used_up: t.when_used_up };
    // Accounts that wait under `base` and are off in `mine` only because it left nobody else off:
    // he pressed nothing about them, so `theirs` decides.
    const aside = Object.entries(m.accounts).every(([ref, u]) => !b.accounts[ref] || usedAt(u, now))
      ? Object.keys(m.accounts).filter(
          (ref) => !b.accounts[ref] && sameValue(m.accounts[ref], { in_use: false })
        )
      : [];
    const [held, holds] = [base, theirs].map((p) => entryOf(p, provider)?.accounts ?? {});
    // Named by the other page alone: this page did not know it, so it takes nothing away.
    const unknown = (ref: string) => !held[ref] && !m.accounts[ref] && !!holds[ref];
    for (const ref of new Set([...Object.keys(b.accounts), ...Object.keys(m.accounts)]))
      if (!aside.includes(ref) && !unknown(ref))
        replace(both.accounts, ref, b.accounts[ref], m.accounts[ref]);
    if (b.when_used_up !== m.when_used_up) both.when_used_up = m.when_used_up;
    if (!sameValue(b, m)) next = putUses(w, next, provider, both, now);
  }
  return next;
}
