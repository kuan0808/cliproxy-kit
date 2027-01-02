/**
 * What the Usage view looks at: its scope's windows as cards, from the Ledger's own sums, and the
 * report a scope, a window and a period ask the plugin for.
 */

import type { QuotaPilotUsageRange } from '@/types';
import { compareKinds, type Ledger, type LedgerPool } from './ledgerModel';
import type { UsagePeriod } from './uiState';

/** The scope of every provider together; one provider's accounts added up are `provider:<name>`. */
export const ALL_SCOPE = 'all';
export const providerScope = (provider: string) => `provider:${provider}`;

/** One window of the scope, as its card shows it. */
export interface LensCard {
  kind: string;
  known?: number;
  stale?: boolean;
  /** Percent used, added over a provider's accounts in use, or of the one account picked. */
  used: number;
  /** 100% for each account counted in `used`, and for each in use not read yet. */
  capacity: number;
  /** One per account: the percent it used, null when not read or not in use. */
  segments: LedgerPool['segments'];
  excluded?: string[];
  /** In use and in `capacity`, but not read yet. */
  unread?: string[];
  /** Among all providers: the provider the card is for. */
  provider?: string;
}

export const hasHistory = (kind: string) => /^(5h|7d(_[a-z0-9]+)*)$/.test(kind);

export function lensCards(ledger: Ledger, scope: string): LensCard[] {
  if (scope === ALL_SCOPE)
    return ledger.groups.flatMap(({ provider }) =>
      lensCards(ledger, providerScope(provider)).map((card) => ({ ...card, provider }))
    );
  const group = ledger.groups.find(
    (g) => providerScope(g.provider) === scope || g.rows.some((row) => row.key === scope)
  );
  if (!group) return [];
  if (scope === providerScope(group.provider))
    return Object.keys(group.pools).sort(compareKinds).flatMap((kind) => {
      const pool = group.pools[kind];
      if (!pool) return [];
      const { used, capacity, segments, known, stale } = pool;
      const excluded = pool.excluded.map((row) => row.label);
      const unread = pool.unread.map((row) => row.label);
      return [{ kind, used, capacity, segments, known, stale, excluded, unread }];
    });
  const row = group.rows.find((item) => item.key === scope);
  return (row?.windows ?? [])
    .map((window) => ({
      kind: window.kind,
      used: 100 - window.remaining,
      capacity: 100,
      stale: window.stale,
      segments: [{ label: row?.label ?? '', used: 100 - window.remaining }],
    }))
    .sort((a, b) => compareKinds(a.kind, b.kind));
}

/**
 * What the view reads for a scope: the window looked at, the page's pick where the scope has it,
 * else its week (all providers together are read by the week alone), over its current run or the
 * days picked; the 5-hour window has its current run only.
 */
export function usageQuery(scope: string, cards: LensCard[], kind: string, period: UsagePeriod, exact = false) {
  const fallback = cards.find((card) => card.kind === '7d')?.kind ?? cards[0]?.kind ?? kind;
  const selected = exact || cards.some((card) => card.kind === kind);
  const lens = scope === ALL_SCOPE ? '7d' : selected ? kind : fallback;
  if (!hasHistory(lens))
    return { lens, range: period === '30d' ? '30d' as const : '7d' as const, kind: '' };
  const range: QuotaPilotUsageRange = lens === '5h' ? '5h' : period === 'now' ? 'week' : period;
  return { lens, range, kind: lens.startsWith('7d_') ? lens : '' };
}
