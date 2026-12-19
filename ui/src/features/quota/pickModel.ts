/**
 * The likely pick for one model, as the Ledger shows it: from the model snapshot's preview (the
 * decision the scheduler takes, run without changing anything) and its serving view.
 *
 * Pure: no React, no clock. It reads codes, never sentences (docs/adr/0007), and decides nothing.
 */

import type {
  QuotaPilotDecision,
  QuotaPilotDecisionRow,
  QuotaPilotExtraUsage,
  QuotaPilotModelView,
  QuotaPilotSessionInUse,
} from '@/types';

/** A model the Ledger can preview a pick for: `provider|model`. */
export const modelChoice = (provider: string, model: string) => `${provider}|${model}`;

export const parseModelChoice = (choice: string): { provider: string; model: string } | null => {
  const [provider = '', model = ''] = choice.split('|');
  return provider && model ? { provider, model } : null;
};

/**
 * The session the pick is for: the one chosen while the snapshot still lists it for the chosen
 * model's provider, else '' for a new session, so the preview and the session select agree.
 */
export const previewedSession = (
  sessions: Pick<QuotaPilotSessionInUse, 'id' | 'provider'>[],
  choice: string,
  chosen: string
): string => {
  const provider = parseModelChoice(choice)?.provider;
  return sessions.some((item) => item.id === chosen && item.provider === provider) ? chosen : '';
};

/** The uncertainties the page words; any other is said once, as something not known. */
export const KNOWN_UNCERTAIN = [
  'offer_assumed',
  'registry_unchecked',
  'inventory_unread',
  'session_unseen',
  'quota_read_first',
] as const;

export interface PickRow {
  row: QuotaPilotDecisionRow;
  /** The session asked about is bound to it. */
  bound: boolean;
  /** A failover of that session would take it now. */
  takeover: boolean;
}

export interface LedgerPick {
  provider: string;
  model: string;
  /** `checked`, `unchecked` or `unserved`: whether which accounts serve the model is known. */
  serving: string;
  /** What a new session would meet. */
  decision: QuotaPilotDecision;
  /** The decision's rows by sign-in id, with the session's marks. */
  rows: Map<string, PickRow>;
  /** Sign-in ids in the decision's order: offered first, by rank, then those left out. */
  order: string[];
  /** The account a new session gets, and the one ranked after it. */
  chosen: QuotaPilotDecisionRow | null;
  runnerUp: QuotaPilotDecisionRow | null;
  /**
   * Every account offered rests (the plugin's all_resting stop reason): the original ranking
   * still gives one of them, and the Ledger says so (docs/adr/0014).
   */
  allResting: boolean;
  /**
   * A new session would stop rather than be sent, and when it can try again (null when not
   * known). Only on a path qualified for the stop (ADR-0014); no path is, so the plugin never
   * says so and this is null.
   */
  stop: { retryAtMs: number | null } | null;
  /**
   * The proxy holds back every account offered: after a rate limit with quota left (`rate`) or
   * on its own cooldown (`cooling`), with the cooldown's end; null otherwise.
   */
  held: { kind: 'rate' | 'cooling'; retryAtMs: number | null } | null;
  /** What the preview cannot know, in its words' order, `other` once for any code not known. */
  notes: string[];
  /** The session asked about: what its next request would meet. Null for a new session. */
  session: QuotaPilotDecision | null;
  /** Each seat's extra usage reading, on its counted serving row only. */
  extraUsage: Map<string, QuotaPilotExtraUsage>;
  /** Sign-ins with their full account reference, or why they have none, in id order. */
  references: { id: string; label: string; reference: string }[];
  /** How many references the policy's account order lists that match no verified account. */
  orderUnknown: number;
}

/**
 * The Ledger's view of one model's pick. `session` is the model view asked for a session in use,
 * null for none. The stop reason is the plugin's (decision.stop), never derived here.
 */
export function buildLedgerPick(
  view: QuotaPilotModelView,
  session: QuotaPilotModelView | null = null
): LedgerPick {
  const decision = view.preview;
  const asked = session?.preview ?? null;
  const rows = new Map<string, PickRow>();
  for (const row of decision.rows) {
    if (!rows.has(row.authId)) {
      rows.set(row.authId, {
        row,
        bound: asked !== null && asked.bound === row.authId,
        takeover: asked !== null && asked.takeover === row.authId,
      });
    }
  }
  const offered = decision.rows.filter((row) => row.offered);
  const chosen = offered.find((row) => row.chosen) ?? null;
  const runnerUp = chosen ? (offered.find((row) => row !== chosen) ?? null) : null;
  const stop = decision.stop;
  const allResting = stop?.code === 'all_resting';

  const known = new Set<string>(KNOWN_UNCERTAIN);
  const uncertain = [...decision.uncertain, ...(asked?.uncertain ?? [])];
  const notes = KNOWN_UNCERTAIN.filter((code) => uncertain.includes(code)) as string[];
  if (uncertain.some((code) => !known.has(code))) notes.push('other');

  // The reading is the seat's, said once: on a serving row, never from a decision row (06c, rule
  // 9). A same_account, disabled or not_registered sign-in shows none.
  const extraUsage = new Map<string, QuotaPilotExtraUsage>();
  for (const row of view.serving.rows) {
    if (row.status === 'serving' && row.extraUsage) extraUsage.set(row.id, row.extraUsage);
  }

  return {
    provider: view.serving.provider,
    model: view.serving.model || decision.model,
    serving: view.serving.status,
    decision,
    rows,
    order: [...rows.keys()],
    chosen,
    runnerUp,
    allResting,
    stop: allResting && stop.qualified ? { retryAtMs: stop.retryAtMs } : null,
    held:
      stop?.code === 'rate_limited' || stop?.code === 'cooling'
        ? { kind: stop.code === 'cooling' ? 'cooling' : 'rate', retryAtMs: stop.retryAtMs }
        : null,
    notes,
    session: asked,
    extraUsage,
    references: view.serving.rows
      .filter((row) => rows.has(row.id))
      .map((row) => ({ id: row.id, label: row.label, reference: row.reference })),
    orderUnknown: decision.warnings.filter((w) => w.code === 'unknown_reference').length,
  };
}

/** `items` in the pick's order, by their sign-in id; any it does not rank keep their place after. */
export function inPickOrder<T>(items: T[], idOf: (item: T) => string, pick: LedgerPick): T[] {
  const rank = new Map(pick.order.map((id, index) => [id, index]));
  return items
    .map((item, index) => ({
      item,
      index,
      rank: rank.get(idOf(item)) ?? pick.order.length + index,
    }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}

/**
 * A reading's words, by code: a verified one says what it read, an unverified one only that it
 * cannot be confirmed (06c, What 08 renders). `on` says whether the two-part note goes beside it.
 */
export function extraUsageKind(reading: QuotaPilotExtraUsage): {
  key: string;
  known: boolean;
  on: boolean;
} {
  const key = EXTRA_USAGE_KEYS[reading.reasonCode];
  return key
    ? { key, known: true, on: ON_CODES.has(reading.reasonCode) }
    : { key: '', known: false, on: false };
}

const EXTRA_USAGE_KEYS: Record<string, string> = {
  extra_usage_some_left: 'some_left',
  extra_usage_used_up: 'used_up',
  extra_usage_left_unknown: 'left_unknown',
  extra_usage_off: 'off',
  extra_usage_unverified: 'unverified',
  extra_usage_absent: 'absent',
  extra_usage_unread: 'unread',
};

const ON_CODES = new Set([
  'extra_usage_some_left',
  'extra_usage_used_up',
  'extra_usage_left_unknown',
]);

/**
 * A fallback rule from a Claude model to another, which the proxy can serve only with
 * `upstream.claude.model-level-cooling` on (docs/adr/0008).
 */
export const withinClaude = (from: string, to: string) => {
  const target = to.includes(':') ? to.split(':')[0] : to;
  return from.toLowerCase().startsWith('claude') && target.toLowerCase().startsWith('claude');
};
