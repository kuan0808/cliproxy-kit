/**
 * What the Usage view looks at: its scope's windows as cards, from the Ledger's own sums, and the
 * report a scope, a window and a period ask the plugin for.
 */

import type { QuotaPilotUsageRange } from '@/types';
import { accountRows, compareKinds, type Ledger } from './ledgerModel';
import type { UsagePeriod } from './uiState';

/** The scope of every provider together; one provider's accounts added up are `provider:<name>`. */
export const ALL_SCOPE = 'all';
export const providerScope = (provider: string) => `provider:${provider}`;

/** One window of the scope, as its card shows it. */
export interface LensCard {
  kind: string;
  /** Percent used, added over the scope's accounts. */
  used: number;
  /** 100% for each account with the window. */
  capacity: number;
  /** One per account: the percent it used, null when not read. */
  segments: { label: string; used: number | null }[];
  /** Among all providers: the provider the card is for. */
  provider?: string;
}

/**
 * The scope's windows from the snapshot, by the Ledger's own sums, so the two views show one
 * figure: a provider's pools, one account's windows, or among all providers each one's week.
 */
export function lensCards(ledger: Ledger, scope: string): LensCard[] {
  // The history API has no report for extended Ledger windows.
  const reported = (kind: string) => kind === '5h' || kind === '7d' || kind.startsWith('7d_');
  const ofGroup = (group: Ledger['groups'][number], kind: string): LensCard | null => {
    const pool = group.pools[kind];
    return pool
      ? {
          kind,
          used: pool.used,
          capacity: pool.capacity,
          segments: accountRows(group.rows).map((row) => {
            const quotaWindow = row.windows.find((item) => item.kind === kind);
            return { label: row.label, used: quotaWindow ? 100 - quotaWindow.remaining : null };
          }),
        }
      : null;
  };
  if (scope === ALL_SCOPE)
    return ledger.groups.flatMap((group) => {
      const card = ofGroup(group, '7d');
      return card ? [{ ...card, provider: group.provider }] : [];
    });
  const group = ledger.groups.find(
    (g) => providerScope(g.provider) === scope || g.rows.some((row) => row.key === scope)
  );
  if (!group) return [];
  if (scope === providerScope(group.provider))
    return Object.keys(group.pools)
      .filter(reported)
      .sort(compareKinds)
      .flatMap((kind) => ofGroup(group, kind) ?? []);
  const row = group.rows.find((item) => item.key === scope);
  return (row?.windows ?? [])
    .filter((item) => reported(item.kind))
    .map((quotaWindow) => ({
      kind: quotaWindow.kind,
      used: 100 - quotaWindow.remaining,
      capacity: 100,
      segments: [{ label: row?.label ?? '', used: 100 - quotaWindow.remaining }],
    }))
    .sort((a, b) => compareKinds(a.kind, b.kind));
}

/**
 * What the view reads for a scope: the window looked at, the page's pick where the scope has it,
 * else its week (all providers together are read by the week alone), over its current run or the
 * days picked; the 5-hour window has its current run only.
 */
export function usageQuery(scope: string, cards: LensCard[], kind: string, period: UsagePeriod) {
  const lens = scope !== ALL_SCOPE && cards.some((card) => card.kind === kind) ? kind : '7d';
  const range: QuotaPilotUsageRange = lens === '5h' ? '5h' : period === 'now' ? 'week' : period;
  return { lens, range, kind: lens.startsWith('7d_') ? lens : '' };
}
