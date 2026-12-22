/**
 * Usage's sessions that crossed providers, from the report of every provider: each session asked
 * for or served on more than one, with each way it was served, and each serving provider's part in
 * that provider's own unit. A provider picked keeps the sessions it took part in, with both sides.
 */

import type {
  QuotaPilotTokens,
  QuotaPilotUsage,
  QuotaPilotUsageLeg,
  QuotaPilotUsageSession,
} from '@/types';
import { searchText } from './searchText';
import { isWindowRange } from './usageFormat';

/** One provider that answered a crossing session at least once. */
export interface CrossingProvider {
  provider: string;
  /** Answered attempts, and failed ones, on its legs. */
  replies: number;
  failed: number;
  tokens: number;
  /** Its part of one account's weekly quota, in its own unit; null where no reading supports one. */
  used: number | null;
  /**
   * Why there is no part: no reading in the range of the accounts that served it there, or no
   * measured rise covers these replies.
   */
  unknown: 'unread' | 'unsettled' | null;
}

export interface Crossing {
  session: QuotaPilotUsageSession;
  project: string;
  /** First first. */
  legs: QuotaPilotUsageLeg[];
  /**
   * The providers that answered it, in the order they first served it; failed attempts alone use
   * no quota, so a provider with no reply has no row.
   */
  providers: CrossingProvider[];
}

/** All the tokens run, one unit: the four kinds add up to everything. */
export const allTokens = (t: QuotaPilotTokens) => t.input + t.output + t.cacheRead + t.cacheWrite;

/** The providers a leg took part in: the one asked for, where known, and the one that served it. */
const legProviders = (leg: QuotaPilotUsageLeg) =>
  leg.requestedProvider ? [leg.requestedProvider, leg.provider] : [leg.provider];

/** Whether the session's accounts on `provider` have no reading in the range, or it has none. */
function unread(usage: QuotaPilotUsage, session: QuotaPilotUsageSession, provider: string) {
  const totals = usage.totals[provider];
  if (!totals?.known) return true;
  const accounts = usage.providers.find((p) => p.provider === provider)?.accounts ?? [];
  const served = accounts.filter((a) => session.accounts.includes(a.id));
  // Over the current window an account's own reading is the window's; over a range the totals name
  // the accounts with none in it.
  const window = isWindowRange(usage.range);
  return (
    served.length > 0 && served.every((a) => (window ? !a.known : totals.unread.includes(a.id)))
  );
}

/**
 * The report's crossing sessions, latest first: with `provider` set (not `all`), those it was asked
 * for or served on; with `search`, those whose title, id or project holds it.
 */
export function crossings(usage: QuotaPilotUsage, provider: string, search = ''): Crossing[] {
  const query = searchText(search);
  const out: Crossing[] = [];
  for (const project of usage.projects) {
    for (const session of project.sessions) {
      if (session.legs.length === 0) continue;
      if (provider !== 'all' && !session.legs.some((leg) => legProviders(leg).includes(provider)))
        continue;
      if (
        query &&
        ![session.title, session.id, project.name].some((s) => searchText(s).includes(query))
      )
        continue;
      const served: CrossingProvider[] = [];
      for (const leg of session.legs) {
        let row = served.find((p) => p.provider === leg.provider);
        if (!row) {
          const used = session.usedBy[leg.provider];
          row = {
            provider: leg.provider,
            replies: 0,
            failed: 0,
            tokens: 0,
            used: used ?? null,
            unknown:
              used !== undefined
                ? null
                : unread(usage, session, leg.provider)
                  ? 'unread'
                  : 'unsettled',
          };
          served.push(row);
        }
        row.replies += leg.attempts - leg.failed;
        row.failed += leg.failed;
        row.tokens += allTokens(leg.tokens);
      }
      out.push({
        session,
        project: project.name,
        legs: session.legs,
        providers: served.filter((p) => p.replies > 0),
      });
    }
  }
  return out.sort((a, b) => (b.session.lastMs ?? 0) - (a.session.lastMs ?? 0));
}
