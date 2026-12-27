/**
 * Quota Ledger: one dense row per credential, grouped by provider, from the quota-pilot snapshot
 * with credentials already in routing order.
 *
 * Pure: no React, no store, no clock of its own (`nowMs` is passed in).
 */

import type {
  QuotaPilotChoice,
  QuotaPilotCredential,
  QuotaPilotFallback,
  QuotaPilotHealth,
  QuotaPilotObserved,
  QuotaPilotSnapshot,
  QuotaPilotUse,
  QuotaPilotWindow,
} from '@/types';
import { providerRank, type QuotaTabId } from './constants';
import { planLabel } from './usageFormat';

export const LEDGER_WEEKLY_KIND = '7d';

/**
 * What a Google product can show of its remaining quota: project readings, nothing because the
 * provider reports none for any of its projects, or nothing.
 */
export const observedQuota = (o: QuotaPilotObserved): 'readings' | 'unsupported' | 'none' =>
  !o.quota.length
    ? 'none'
    : o.quota.every((q) => q.state === 'unsupported')
      ? 'unsupported'
      : 'readings';

/** The note of a Google product without project readings; give it `count: o.quota.length`. */
export const usageOnlyNote = (o: QuotaPilotObserved) =>
  observedQuota(o) === 'unsupported'
    ? 'quota_ledger.observed_usage_only_unsupported'
    : 'quota_ledger.observed_usage_only';

export interface LedgerWindow {
  reading?: QuotaPilotWindow['reading'];
  observedAtMs: number | null;
  kind: string;
  /** Remaining percent, rounded, 0..100. */
  remaining: number;
  resetAtMs: number | null;
  stale: boolean;
  /** A fall held until a reading confirms it: percent used it reads, when it is decided at the latest. */
  confirming: { used: number; byMs: number } | null;
}

export interface LedgerRow {
  key: string;
  /** Auth file name, e.g. `claude-…-a@example.com.json`. */
  fileName: string;
  /** Routing order; null when the plugin gives none. */
  order: number | null;
  /** Masked identity, e.g. `d•••`. */
  label: string;
  /** Full email, '' when unknown. */
  email: string;
  /** Subscription plan, '' when unknown. */
  plan: string;
  /** Routing reason from the plugin. */
  reason: string;
  sessions: number;
  serving: boolean;
  next: boolean;
  unavailable: boolean;
  /** How the choice of accounts sees it, and when that ends by itself. */
  use: QuotaPilotUse;
  useUntilMs: number | null;
  windows: LedgerWindow[];
  extraUsage?: QuotaPilotCredential['extraUsage'];
  credits?: QuotaPilotCredential['credits'];
  /** Window kinds the provider said the account does not have. */
  absent: string[];
  /** From QuotaPilotCredential.sameAs. */
  sameAs: string;
  /** That credential as the ledger names it, though a search may hide its row; null for none. */
  twin: { fileName: string; email: string; label: string } | null;
  /** While it rests: when it is tried again and after how many failures; null otherwise. */
  resting: { untilMs: number; moments: number } | null;
  /** Why its last quota read failed, with the HTTP status (0 for none); null once one worked. */
  readFailure: { why: string; status: number } | null;
}

export interface LedgerGroup {
  provider: string;
  health: QuotaPilotHealth;
  rows: LedgerRow[];
  /** The accounts the provider holds, whatever the search shows. */
  accounts: number;
  /** Null while every account is in use; its figures cover the provider, whatever the search shows. */
  choice: QuotaPilotChoice | null;
  /**
   * Each window some account of the provider reports, by kind: its use summed over the accounts
   * read, out of 100% for each account that has the window.
   */
  pools: Record<string, LedgerPool | null>;
  /** Window kinds the provider said none of the accounts has, in column order. */
  noLimit: string[];
  /** Sessions in use that run a model in place of one used up on every account. */
  fallbacks: QuotaPilotFallback[];
}

export interface LedgerPool {
  /**
   * Distinct readings of this limit, with unknowns kept out of the mean. `off` is an account that is
   * not in use: it has no figure here, read or not, and counts in none below.
   */
  segments: { label: string; used: number | null; off?: true }[];
  comparable: boolean;
  stale: boolean;
  /** Percent used, added over the accounts in use that were read. */
  used: number;
  /** 100% for each account in use with the window, read or not. */
  capacity: number;
  /** Accounts in use that were read; with 0 there is no mean. */
  known: number;
  /** Accounts in use with the window not read yet: their use is not in `used`. */
  unread: LedgerRow[];
}

export interface Ledger {
  /** Window kinds present across all groups, in column order. */
  kinds: string[];
  groups: LedgerGroup[];
}

/** `a•••@e•••.com`: first character of the local part and of the domain, then the top-level domain. */
export function maskEmailAddress(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  const labels = domain.split('.');
  const tld = labels.length > 1 ? `.${labels[labels.length - 1]}` : '';
  const first = (value: string) => Array.from(value)[0] ?? '';
  return `${first(local)}•••@${first(domain)}•••${tld}`;
}

/** The auth file name with its email masked, as the card view shows it. */
export function maskFileName(fileName: string, email: string): string {
  return email && fileName.includes(email) ? fileName.replace(email, maskEmailAddress(email)) : '•••';
}

/** Same rule as the plugin's `MaskEmail`: first character of the local part. */
export function maskEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  const first = Array.from(local)[0];
  return first ? `${first}•••` : '•••';
}

const toPercent = (fraction: number) => Math.min(100, Math.max(0, Math.round(fraction * 100)));

const kindRank = (kind: string) => (kind === '5h' ? 0 : kind === LEDGER_WEEKLY_KIND ? 1 : 2);

/** Match the snapshot order even when the first account lacks a window. */
export function compareKinds(a: string, b: string): number {
  return kindRank(a) - kindRank(b) || (a < b ? -1 : a > b ? 1 : 0);
}

export const compareProviders = (a: string, b: string) =>
  providerRank(a) - providerRank(b) || (a < b ? -1 : a > b ? 1 : 0);

/** Requests may go to it: switched on, or taking over for now. */
export const inUse = ({ use }: { use: QuotaPilotUse }) => use !== 'off' && use !== 'new';

const accountOf = (row: LedgerRow) => row.sameAs || row.key;

/** A search can hide the representative row, leaving another sign-in to supply the reading. */
const representatives = (rows: LedgerRow[]) => {
  const shown = new Set(rows.map((row) => row.key));
  const seen = new Set<string>();
  return rows.filter((row) => {
    const account = accountOf(row);
    if ((row.sameAs && shown.has(account)) || seen.has(account)) return false;
    seen.add(account);
    return true;
  });
};

/**
 * Each account once. Two users of one Codex workspace count as one account and are chosen apart, so
 * the one in use stands for both.
 */
export const accountRows = (rows: LedgerRow[]) => {
  const used = new Map(representatives(rows.filter(inUse)).map((row) => [accountOf(row), row]));
  return representatives(rows).map((row) => used.get(accountOf(row)) ?? row);
};

const enabled = (row: LedgerRow) => row.reason !== 'disabled';

/**
 * How many of the accounts shown are in use, null while the choice leaves none out or all shown are
 * disabled on the proxy. The plugin counts them, without the disabled ones; a search that hides some
 * leaves only the shown ones to count.
 */
export function usedOfShown({ choice, rows, accounts }: LedgerGroup) {
  if (!choice?.limited) return null;
  const shown = accountRows(rows.filter(enabled));
  if (!shown.length) return null;
  if (accountRows(rows).length === accounts) return { used: choice.inUse, total: choice.total };
  return { used: shown.filter(inUse).length, total: shown.length };
}

const segment = (row: LedgerRow, used: number | null): LedgerPool['segments'][number] =>
  inUse(row) ? { label: row.label, used } : { label: row.label, used: null, off: true };

/**
 * One window kind across a provider's accounts: what those read used, out of every account that has
 * it. An account the provider said has none is left out; one not read yet is named, not taken as 0;
 * one that is not in use keeps an empty segment and counts in nothing. While the choice leaves an
 * account out, one disabled on the proxy is in no figure, as in the plugin's count.
 */
const poolOf = (all: LedgerRow[], kind: string, limited: boolean): LedgerPool | null => {
  const rows = accountRows(limited ? all.filter(enabled) : all);
  // The opaque scope is reused across durations. Deduplicate within one provider and kind.
  const distinct = new Map<string, { row: LedgerRow; window: LedgerWindow }>();
  const unread: LedgerRow[] = [];
  for (const row of rows) {
    const window = row.windows.find((w) => w.kind === kind);
    if (!window) {
      if (!row.absent.includes(kind)) unread.push(row);
      continue;
    }
    const scope = window.reading?.scope ? 'scope:' + window.reading.scope : 'account:' + row.key;
    const previous = distinct.get(scope);
    const newer = (window.observedAtMs ?? 0) > (previous?.window.observedAtMs ?? 0);
    // An account in use supplies a limit it shares with one that is not.
    if (!previous || (inUse(row) === inUse(previous.row) ? newer : inUse(row)))
      distinct.set(scope, { row, window });
  }
  if (!distinct.size && !limited) return null;
  const readings = [...distinct.values()].filter(({ row }) => inUse(row));
  const awaited = unread.filter(inUse);
  const plans = new Set(readings.map(({ row }) => row.plan));
  return {
    segments: [
      ...[...distinct.values()].map(({ row, window }) => segment(row, 100 - window.remaining)),
      ...unread.map((row) => segment(row, null)),
    ],
    comparable: readings.length < 2 || (plans.size === 1 && !plans.has('')),
    stale: readings.some(({ window }) => window.stale),
    used: readings.reduce((sum, { window }) => sum + 100 - window.remaining, 0),
    capacity: (readings.length + awaited.length) * 100,
    known: readings.length,
    unread: awaited,
  };
};

/** The window kinds every account of a provider is said to lack: one not read yet lacks none. */
const noLimitOf = (all: LedgerRow[]) => {
  const [first = [], ...rest] = accountRows(all).map((row) => row.absent);
  return first
    .filter(
      (kind) =>
        rest.every((absent) => absent.includes(kind)) &&
        !all.some((row) => row.windows.some((window) => window.kind === kind))
    )
    .sort(compareKinds);
};

function buildGroup(
  provider: string,
  health: QuotaPilotHealth,
  rows: LedgerRow[],
  accounts: number,
  choice: QuotaPilotChoice | null,
  fallbacks: QuotaPilotFallback[]
): LedgerGroup {
  return {
    provider,
    health,
    rows,
    accounts,
    choice,
    pools: Object.fromEntries(
      [...new Set(rows.flatMap((row) => row.windows.map((window) => window.kind)))].map((kind) => [
        kind,
        poolOf(rows, kind, choice?.limited ?? false),
      ])
    ),
    noLimit: noLimitOf(rows),
    fallbacks,
  };
}

const collectKinds = (groups: LedgerGroup[]) =>
  [
    ...new Set(
      groups.flatMap((group) => group.rows.flatMap((row) => row.windows.map((w) => w.kind)))
    ),
  ].sort(compareKinds);

const matchesSearch = (values: string[], query: string) =>
  !query || values.some((value) => value.toLowerCase().includes(query));

/** The ledger from the quota-pilot snapshot, filtered by provider tab and search. */
export function buildLedger(
  snapshot: QuotaPilotSnapshot,
  tab: QuotaTabId,
  search: string,
  nowMs: number
): Ledger {
  const query = search.trim().toLowerCase();
  const groups = Object.keys(snapshot.providers)
    .filter((provider) => tab === 'all' || provider === tab)
    .sort(compareProviders)
    .map((provider) => {
      const view = snapshot.providers[provider];
      // "Next" is a routing fact, so it is decided before the search narrows the rows.
      const nextId = view.credentials.find(
        (cred) => inUse(cred) && cred.tier === 1 && !cred.unavailable
      )?.id;
      const byId = new Map(view.credentials.map((cred) => [cred.id, cred]));
      const labelOf = (cred: QuotaPilotCredential) => cred.label || maskEmail(cred.email);
      const twinLabel = (id: string) => {
        const label = labelOf(byId.get(id)!);
        const same = view.credentials
          .filter((cred) => labelOf(cred) === label)
          .map((cred) => cred.id)
          .sort();
        return same.length > 1 ? `${label} #${same.indexOf(id) + 1}` : label;
      };
      const rows = view.credentials
        // Same identifiers the card search matches: the auth file name and the email.
        .filter((cred) => matchesSearch([cred.id, cred.email, cred.label], query))
        .map((cred): LedgerRow => ({
          key: cred.id,
          fileName: cred.id,
          order: cred.order > 0 ? cred.order : null,
          label: labelOf(cred),
          email: cred.email,
          plan: planLabel(provider, cred.plan),
          reason: cred.reason,
          sessions: cred.sessions,
          serving: cred.sessions > 0,
          next: cred.id === nextId,
          unavailable: cred.unavailable,
          use: cred.use,
          useUntilMs: cred.useUntilMs,
          extraUsage: cred.extraUsage,
          credits: cred.credits,
          windows: cred.windows.map((window) => ({
            reading: window.reading,
            observedAtMs: window.observedAtMs,
            kind: window.kind,
            remaining: toPercent(window.remaining),
            resetAtMs: window.resetAtMs,
            stale: window.stale,
            confirming: window.confirming && {
              used: 100 - toPercent(window.confirming.remaining),
              byMs: window.confirming.byMs,
            },
          })),
          absent: cred.absent,
          sameAs: cred.sameAs,
          twin: byId.has(cred.sameAs)
            ? {
                fileName: cred.sameAs,
                email: byId.get(cred.sameAs)?.email ?? '',
                label: twinLabel(cred.sameAs),
              }
            : null,
          resting: cred.rest && cred.rest.untilMs > nowMs ? cred.rest : null,
          readFailure: cred.readFailure ? { why: cred.readFailure, status: cred.readStatus } : null,
        }));
      const accounts = view.credentials.filter((cred) => !byId.has(cred.sameAs)).length;
      return buildGroup(provider, view.health, rows, accounts, view.choice, view.fallbacks);
    })
    .filter((group) => group.rows.length > 0);

  return { kinds: collectKinds(groups), groups };
}

/** Snapshot age for "updated 12 s ago": seconds below a minute, then whole minutes. */
export function snapshotAgeParts(
  generatedAtMs: number | null,
  nowMs: number
): { value: number; unit: 'second' | 'minute' } | null {
  if (generatedAtMs === null) return null;
  // A server clock slightly ahead of the browser must not read "-3 s ago".
  const seconds = Math.max(0, Math.floor((nowMs - generatedAtMs) / 1000));
  return seconds < 60
    ? { value: seconds, unit: 'second' }
    : { value: Math.floor(seconds / 60), unit: 'minute' };
}

/** The plugin's routing reasons, as translation keys; anything else is shown as sent. */
export function reasonKey(reason: string): { key: string; family?: string } | null {
  const known: Record<string, string> = {
    'weekly quota resets soonest': 'reason_resets_soonest',
    'quota unknown': 'reason_unknown',
    'non-weekly quota measured': 'reason_nonweekly',
    'cooling down on some model': 'reason_cooling',
    'weekly quota used up': 'reason_weekly_used',
    '5-hour quota used up': 'reason_five_used',
    '5-hour quota low': 'reason_five_low',
    disabled: 'reason_disabled',
  };
  if (known[reason]) return { key: known[reason] };
  const used = /^Weekly (\w+) quota used up$/.exec(reason);
  if (used) return { key: 'reason_bucket_used', family: used[1] };
  const soonest = /^Weekly (\w+) quota resets soonest$/.exec(reason);
  return soonest ? { key: 'reason_bucket_resets_soonest', family: soonest[1] } : null;
}
