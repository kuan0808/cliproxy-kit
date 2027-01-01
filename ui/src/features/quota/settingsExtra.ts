/**
 * Who may pay for what: what the page may say about a permission, and what a yes would write.
 * Paying costs real money, so what is not known is never taken as a yes.
 *
 * Pure: no React, no request and no clock of its own.
 */

import type { QuotaPilotPolicySchema, QuotaPilotSnapshot } from '@/types';
import type { PayerRule } from '@/types/policy.gen';
import {
  accountOf,
  accountsOf,
  forClient,
  payerRules,
  payingNow,
  payMode,
  payOrder,
  pays,
  displayQueue,
  sameRule,
  serving,
  unpaidOf,
  type AccountFacts,
  type Policy,
  type Unpaid,
  type World,
} from './accountChoice';
import type { Clients } from './hooks/usePayerSelectors';
import { orderOf } from './settingsDraft';
import type { SettingsState } from './settingsStore';
import type { Voice } from './settingsWords';

export type PayWhen = 'manual' | 'automatic';
/** As many rules as the plugin takes. */
export const MOST_RULES = 256;

/** The rules that allow something. One that allows nothing stays in the file and is not shown. */
export const allowed = (p: Policy) => payerRules(p).filter(payMode);
const withRules = (p: Policy, rules: PayerRule[]): Policy => {
  const next = { ...p, claude_extra_usage: rules };
  if (!rules.length) delete (next as Policy).claude_extra_usage;
  return next;
};
/** Ends these permissions. Nothing else of the list changes. */
export const stopPaying = (p: Policy, rules: PayerRule[]) =>
  withRules(
    p,
    payerRules(p).filter((rule) => !rules.some((other) => sameRule(other, rule)))
  );

/** The rule names a client key the plugin no longer knows, so no request can ever match it. */
export const clientGone = (clients: Clients, rule: PayerRule) =>
  clients.status === 'read' && !clients.rows.some((row) => row.selector === rule.payer_scope);

/** The policy with the permissions that count, to ask who pays: none while the file is refused. */
export const usable = (p: Policy, schema: QuotaPilotPolicySchema | null, clients: Clients) =>
  withRules(
    p,
    schema?.active.rejection ? [] : payerRules(p).filter((rule) => !clientGone(clients, rule))
  );

/** What is true of extra usage now, in one line: under its title, and in the search. */
export function extraText(
  { t }: Voice,
  { schema, policy, world }: SettingsState & { policy: Policy },
  clients: Clients,
  now: number
): string {
  if (schema?.active.rejection) return t('quota_settings.payer_suspended');
  if (!allowed(policy).length) {
    const claude = !world || accountsOf(world, policy, 'claude').length > 0;
    return t(`quota_rules.${claude ? 'extra_none' : 'extra_nobody'}`);
  }
  const live = payerRules(usable(policy, schema, clients));
  const paid = !world || live.some((rule) => pays(world, policy, rule, now));
  return t(`quota_rules.${paid ? 'extra_on_say' : 'extra_asleep'}`);
}

/** The allowed rules in the order the accounts would pay. */
export function inPayOrder(w: World, p: Policy) {
  const order = payOrder(w, p).map((a) => a.reference);
  const place = (rule: PayerRule) => {
    const at = order.indexOf(rule.account_reference);
    return at < 0 ? order.length : at;
  };
  return allowed(p).sort((a, b) => place(a) - place(b));
}

/** The accounts a permission can name: those in use first, and none that is gone or unproven. */
export function payable(w: World, p: Policy, now: number): AccountFacts[] {
  const s = serving(w, p, 'claude', now);
  return [...displayQueue(s, orderOf(p, 'claude').by), ...s.rest].filter(
    (a) => a.reference && a.cannot?.why !== 'removed'
  );
}

/** One exact model: a rule takes no alias and no pattern. */
export const payableModels = (w: World) =>
  w.models.claude.filter((model) => /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(model));

/** The last reading of its extra usage is too old to pay on. */
export const extraIsOld = (snapshot: QuotaPilotSnapshot | null, a: AccountFacts) =>
  !!snapshot?.providers.claude?.credentials.find((cred) => cred.id === a.id)?.extraUsage?.stale;

export interface Wish {
  account: string;
  model: string;
  when: PayWhen;
  client: string;
}

/** Whether the account serves the model, from the model's own view. */
export type Serves = 'yes' | 'no' | 'loading' | 'unread';

export type Verdict =
  /** Which clients there are is not known, or there is none yet. */
  | { kind: 'clients_loading' | 'clients_unread' | 'no_client' }
  | { kind: 'choose' | 'choose_client' }
  | { kind: 'twice' | 'not_on' | 'serves_loading' | 'serves_unread' | 'no_account' | 'full' }
  | { kind: 'unpaid'; why: Unpaid }
  | {
      kind: 'ready';
      rule: PayerRule;
      next: Policy;
      /** `next` as this client key meets it, to say who pays. */
      own: Policy;
      /** What is allowed now, when only the time to pay changes. */
      was: PayWhen | null;
      /** It would start paying at once. */
      atOnce: boolean;
    };

/** What the panel says to a wish, and with `ready` what "Allow paying" writes. */
export function judge(
  w: World,
  p: Policy,
  { account, model, when, client }: Wish,
  clients: Clients,
  serves: Serves,
  now: number
): Verdict {
  if (clients.status !== 'read') return { kind: `clients_${clients.status}` };
  if (!clients.rows.length) return { kind: 'no_client' };
  const rule: PayerRule = {
    account_reference: account,
    model,
    mode: 'standard',
    payer_scope: client,
    manual: when === 'manual',
    automatic: when === 'automatic',
  };
  const rules = payerRules(p);
  const is = rules.find((other) => sameRule(other, rule));
  const was = is ? payMode(is) : null;
  if (was === when) return { kind: 'twice' };
  if (account) {
    const why = unpaidOf(w, p, account, now);
    const { extra } = accountOf(w, p, account);
    if (extra && !extra.on && why !== 'disabled' && why !== 'login') return { kind: 'not_on' };
    if (why) return { kind: 'unpaid', why };
  }
  if (!account || !model) return { kind: 'choose' };
  if (!clients.rows.some((row) => row.selector === client)) return { kind: 'choose_client' };
  if (serves === 'loading' || serves === 'unread') return { kind: `serves_${serves}` };
  if (serves === 'no') return { kind: 'no_account' };
  if (!is && rules.length >= MOST_RULES) return { kind: 'full' };
  // What the page does not know in a rule stays in it.
  const will = { ...is, ...rule };
  const next = withRules(p, is ? rules.map((r) => (r === is ? will : r)) : [...rules, will]);
  const own = forClient(next, client);
  const atOnce = payingNow(w, own, now).includes(will);
  return { kind: 'ready', rule: will, next, own, was, atOnce };
}

/**
 * When each client key was last used, which is all there is to tell them apart by. Two that read
 * the same get their seconds too, and a number if that is the same as well.
 */
export function clientTimes(v: Voice, clients: Clients): Map<string, string> {
  const rows = clients.status === 'read' ? clients.rows : [];
  const time = (last: number | null, exact: boolean) => {
    if (last === null) return v.t('quota_rules.size_unknown');
    if (!exact) return v.when(Math.floor(last / 60_000) * 60_000);
    const clock = { hour: '2-digit', minute: '2-digit', second: '2-digit' } as const;
    const day = { month: 'numeric', day: 'numeric' } as const;
    return new Intl.DateTimeFormat(v.locale, { ...day, ...clock, hourCycle: 'h23' }).format(last);
  };
  const shared = (texts: string[], text: string) => texts.filter((t) => t === text).length > 1;
  const short = rows.map((row) => time(row.last, false));
  const long = rows.map((row, i) => (shared(short, short[i]) ? time(row.last, true) : short[i]));
  return new Map(
    rows.map((row, i) => {
      const nth = long.slice(0, i + 1).filter((text) => text === long[i]).length;
      return [row.selector, shared(long, long[i]) ? `${long[i]} (${nth})` : long[i]];
    })
  );
}
