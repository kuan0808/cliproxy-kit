/**
 * The words of the Ledger's likely pick: each code the plugin gives, as the page says it. Pure,
 * so a code this page does not know falls back to the plugin's own sentence (docs/adr/0007).
 */

import type { TFunction } from 'i18next';
import { getTypeLabel } from '@/utils/providers';
import { formatRelativeInstant } from '@/utils/time/relativeTime';
import type {
  QuotaPilotDecision,
  QuotaPilotDecisionRow,
  QuotaPilotSessionInUse,
  QuotaPilotStopCause,
} from '@/types';
import { snapshotAgeParts } from './ledgerModel';
import type { AccountUse, LedgerPick } from './pickModel';
import { DAY_MS } from './timelineModel';
import { formatDayTime, formatPercent, formatTime, kindLabel, ledgerReset, modelName } from './usageFormat';
import { moveWhy } from './usageEvents';

/** A retry or a change in availability, independent of quota resets. */
export const whenText = (atMs: number, now: number, locale?: string) =>
  atMs - now < DAY_MS && atMs > now
    ? formatRelativeInstant(atMs, now, locale)
    : formatDayTime(atMs, locale);

/** "Updated 12 s ago", "Updated 30 min ago", past an hour "Updated 2 days ago". */
export function updatedText(t: TFunction, atMs: number, now: number, locale?: string) {
  const age = snapshotAgeParts(atMs, now)!;
  if (age.unit === 'second') return t('quota_ledger.updated_seconds', { seconds: age.value });
  if (age.value < 60) return t('quota_ledger.updated_minutes', { minutes: age.value });
  return t('quota_ledger.updated_relative', { when: formatRelativeInstant(atMs, now, locale) });
}

/**
 * Display the local deadline, including the date when it crosses midnight. It rounds up to the
 * whole minute, as every retry time is said, so it never names a minute before the deadline.
 */
export function retryWhen(at: number, now: number, locale?: string) {
  const minute = Math.ceil(at / 60_000) * 60_000;
  return new Date(minute).toDateString() === new Date(now).toDateString()
    ? formatTime(minute, locale)
    : formatDayTime(minute, locale);
}

export function coolingParts(t: TFunction, until: number | null, now: number, locale?: string) {
  const parts = [t('quota_ledger.reason_cooling')];
  if (until !== null && until > now) {
    parts.push(t('quota_ledger.pick_rank_back', { when: retryWhen(until, now, locale), about: '' }));
  }
  return parts;
}

/** What the choice of accounts says of one, '' while it is simply in use. */
export function choiceText(
  t: TFunction,
  { use, untilMs }: AccountUse,
  now: number,
  locale?: string
): string {
  switch (use) {
    case 'new':
      return t('quota_choice.fresh');
    case 'lent':
    case 'filling':
      return t('quota_choice.filling');
    case 'off':
      // A time that has passed is ended by the next snapshot; until then no time is promised.
      return untilMs !== null && untilMs > now
        ? t('quota_ledger.row_off_until', { when: retryWhen(untilMs, now, locale) })
        : t('quota_ledger.row_off');
    default:
      return '';
  }
}

/** A stop after which the original order still gives a resting account, so the pick is said. */
export const keepsLastResort = (stop: QuotaPilotDecision['stop']) =>
  !!stop &&
  !stop.qualified &&
  (stop.code === 'all_resting' || (stop.code === 'mixed' && !!stop.counts.resting));

/** The causes a mixed stop counts, in the order it names them. */
const MIXED_CAUSES: QuotaPilotStopCause[] = [
  'resting',
  'cooling',
  'rate_limited',
  'used_up',
  'reset_unknown',
];

/** One advisory for the request being previewed. Never infer a stop from rank. */
export function preflightText(
  t: TFunction,
  decision: QuotaPilotDecision,
  now: number,
  locale?: string
) {
  const { stop } = decision;
  // A session's route that cannot run has words of its own (ROUTE_STOPS).
  if (!stop || ROUTE_STOPS[decision.reasonCode]) return '';
  const at = stop.retryAtMs;
  const retry = at !== null && at > now
    ? t('quota_ledger.retry_clock', { time: retryWhen(at, now, locale) })
    : t('quota_ledger.retry_check');
  switch (stop.code) {
    case 'all_resting':
      return t(stop.qualified ? 'quota_ledger.pick_stop' : 'quota_ledger.pick_all_resting', { retry });
    case 'mixed': {
      const causes = MIXED_CAUSES.filter((cause) => stop.counts[cause])
        .map((cause) => t(`quota_ledger.mixed_${cause}`, { count: stop.counts[cause] }))
        .join(t('quota_usage.list_separator'));
      const key = stop.counts.resting ? 'pick_mixed_resting' : 'pick_mixed';
      return t(`quota_ledger.${key}`, { causes, retry });
    }
    case 'rate_limited':
    case 'cooling':
    case 'used_up':
    case 'retry_unknown':
    case 'no_offer':
    case 'disabled':
    case 'unserved':
    case 'signed_out':
    case 'accounts_off':
      return t(`quota_ledger.preflight_${stop.code}`, { retry });
    default:
      return '';
  }
}

/** A window's quota, "Weekly Fable quota", with the space Chinese keeps before Latin text. */
function quotaOf(t: TFunction, window: string, locale?: string) {
  const label = kindLabel(t, window, locale);
  const spaced = locale?.startsWith('zh') && /[\x21-\x7e]$/.test(label) ? `${label} ` : label;
  return t('quota_ledger.pick_quota', { window: spaced });
}

const instant = (value: string | undefined) => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** Why a decision row ranks where it does, or was left out, in words; by its code alone. */
export const rankText = (
  t: TFunction,
  row: QuotaPilotDecisionRow,
  now: number,
  locale?: string
): string => rankParts(t, row, now, locale).join(' · ');

/** The same words in their parts, so a narrow cell gives each its own line and none breaks on '·'. */
export function rankParts(
  t: TFunction,
  row: QuotaPilotDecisionRow,
  now: number,
  locale?: string
): string[] {
  const { params } = row;
  const quota = quotaOf(t, params.window ?? '', locale);
  const back = row.backAtMs ?? instant(params.back_at);
  const backText = ledgerReset(t, back, now, locale)?.text;
  const withBack = (first: string) =>
    backText ? [first, t('quota_ledger.pick_rank_back', { when: backText, about: '' })] : [first];
  switch (row.reasonCode) {
    case 'ready': {
      // Ranked by the policy's account order (reason_params.order_by): its place, or what is left.
      if (params.listed_position)
        return [t('quota_ledger.pick_rank_listed', { position: params.listed_position })];
      if (params.left_percent && params.window)
        return [
          t('quota_ledger.pick_rank_left', {
            quota,
            left: formatPercent(params.left_percent, locale),
          }),
        ];
      const reset = instant(params.reset_at);
      if (!params.window) break;
      const ready =
        reset !== null && reset > now
          ? t('quota_ledger.pick_rank_ready', { quota, when: ledgerReset(t, reset, now, locale)?.text })
          : params.reset === 'unknown'
            ? t('quota_ledger.pick_rank_reset_unknown', { quota })
            : t('quota_ledger.pick_rank_ready_plain', { quota });
      if (params.order_fallback === 'unlisted')
        return [ready, t('quota_ledger.pick_rank_unlisted')];
      if (params.order_fallback === 'identity_unverified')
        return [ready, t('quota_ledger.pick_rank_unverified')];
      return [ready];
    }
    case 'quota_unknown':
      return [
        params.window
          ? t('quota_ledger.pick_rank_unknown', { quota })
          : t('quota_ledger.reason_unknown'),
      ];
    case 'nonweekly_measured':
      return [t('quota_ledger.reason_nonweekly')];
    case 'five_hour_low':
      if (!params.window) break;
      return withBack(
        t('quota_ledger.pick_rank_low', {
          quota,
          floor: formatPercent(params.floor_percent, locale),
        })
      );
    case 'used_up':
      if (!params.window) break;
      return withBack(t('quota_ledger.pick_rank_used', { quota }));
    case 'resting': {
      const until = back ?? instant(params.until);
      return [
        until !== null && until > now
          ? t('quota_ledger.pick_rank_until', { when: retryWhen(until, now, locale) })
          : t('quota_ledger.pick_rank_resting'),
      ];
    }
    case 'cooling':
    case 'cooling_other_model':
      return coolingParts(t, back, now, locale);
    case 'disabled':
      return [t('quota_ledger.reason_disabled')];
    case 'not_offered':
      return [t('quota_ledger.pick_rank_not_offered')];
    case 'not_in_use':
      return [choiceText(t, { use: 'off', untilMs: back }, now, locale)];
    case 'not_registered':
      return [t('quota_ledger.pick_rank_not_registered')];
    case 'signed_out':
      return [t('quota_ledger.preflight_signed_out')];
  }
  // A code this page does not know: the plugin's sentence, and nothing follows from it.
  return [t('quota_ledger.pick_no_explanation')];
}

/** How a rank reads: red where the account cannot serve now, orange for a rest. */
export const rankTone = (code: string) =>
  code === 'used_up' || code === 'disabled' || code === 'not_registered'
    ? 'blocked'
    : code === 'resting'
      ? 'resting'
      : 'plain';

export type NameOf = (id: string, label: string) => string;
/** A decision row's account as the Ledger names it, or the account with that id. */
export type NameOfRow = (row: QuotaPilotDecisionRow | null, id?: string) => string;

/** "a••• · Fable 5.2 · 3 min ago", and a local number where two would read the same. */
export function sessionOption(
  t: TFunction,
  item: QuotaPilotSessionInUse,
  all: QuotaPilotSessionInUse[],
  nameOf: NameOf,
  now: number,
  locale?: string
) {
  const parts = [
    t('quota_ledger.pick_session_on', { account: nameOf(item.authId, item.authLabel) }),
    modelName(item.model),
  ];
  if (item.lastSeenMs !== null) parts.push(formatRelativeInstant(item.lastSeenMs, now, locale));
  const text = parts.join(' · ');
  const alike = all.filter(
    (other) =>
      other.authId === item.authId &&
      other.model === item.model &&
      (other.lastSeenMs === item.lastSeenMs ||
        (other.lastSeenMs !== null && item.lastSeenMs !== null &&
          formatRelativeInstant(other.lastSeenMs, now, locale) ===
            formatRelativeInstant(item.lastSeenMs, now, locale)))
  );
  return alike.length > 1 ? `${text} · ${alike.findIndex((s) => s.id === item.id) + 1}` : text;
}

/** The heading: the account a new session likely gets, or why the plugin leaves it to the proxy. */
export function headText(
  t: TFunction,
  pick: LedgerPick,
  model: string,
  name: NameOfRow,
  now: number,
  locale?: string
) {
  const { decision } = pick;
  return outcomeText(t, decision, pick, model, name, now, locale, 'new');
}

function outcomeText(
  t: TFunction,
  decision: QuotaPilotDecision,
  pick: LedgerPick,
  model: string,
  name: NameOfRow,
  now: number,
  locale: string | undefined,
  who: 'new' | 'session'
) {
  const account = name(null, decision.authId);
  switch (decision.outcome) {
    case 'pick':
      return who === 'new'
        ? t('quota_ledger.pick_new', { account })
        : t('quota_ledger.pick_session_gets', { account });
    case 'host': {
      const why = decision.params.why;
      if (why === 'no_candidates')
        return t(
          pick.serving === 'unserved'
            ? 'quota_ledger.pick_host_unserved'
            : 'quota_ledger.pick_host_unchecked',
          { model }
        );
      if (why === 'unsupported_provider') return t('quota_ledger.pick_host_provider');
      return t('quota_ledger.pick_host');
    }
    case 'keep':
      return t(
        decision.params.switched === 'true'
          ? 'quota_ledger.pick_session_keep_switched'
          : 'quota_ledger.pick_session_keep',
        { account }
      );
    case 'decline': {
      const at = decision.retryAtMs;
      return t('quota_ledger.pick_session_decline', {
        account: name(null, decision.params.account || decision.authId),
        when: at !== null ? whenText(at, now, locale) : '',
      });
    }
    case 'wait':
      return t('quota_ledger.pick_session_wait', { account });
    case 'stop': {
      const key = ROUTE_STOPS[decision.reasonCode];
      if (key)
        return t(key, {
          model: modelName(decision.params.model ?? ''),
          provider: getTypeLabel(t, decision.params.provider ?? ''),
          leave: t(
            decision.params.leave === 'new_session'
              ? 'quota_ledger.pick_route_leave_new_session'
              : 'quota_ledger.pick_route_leave_back'
          ),
        });
      const why = preflightText(t, decision, now, locale);
      if (why) return why;
    }
  }
  return t('quota_ledger.pick_no_explanation');
}

/** Why a session's held route cannot run its next turn, which is stopped, by the plugin's cause. */
const ROUTE_STOPS: Record<string, string> = {
  route_suspended: 'quota_ledger.pick_route_suspended',
  route_no_account: 'quota_ledger.pick_route_no_account',
  route_too_long: 'quota_ledger.pick_route_too_long',
  route_context_unknown: 'quota_ledger.pick_route_context_unknown',
};

/**
 * Why the account given wins: its deciding reading or reset against the runner-up's, or, when it
 * cannot serve or rests, what holds it and when an account can serve again.
 */
export function whyText(
  t: TFunction,
  pick: LedgerPick,
  name: NameOfRow,
  now: number,
  locale?: string
) {
  const { chosen, runnerUp } = pick;
  if (!chosen) return '';
  const own = rankText(t, chosen, now, locale);
  if (chosen.reasonCode !== 'ready') return own;
  if (!runnerUp) return t('quota_ledger.pick_why_only', { account: name(chosen), rank: own });
  const ordered = orderWhy(t, chosen, runnerUp, name, now, locale);
  if (ordered) return ordered;
  const why = resetWhy(t, chosen, runnerUp, own, name, now, locale);

  // Most left cannot weigh accounts held to different limits; the default order decides then.
  return chosen.params.order_fallback === 'incomparable' && runnerUp.reasonCode === 'ready'
    ? t('quota_ledger.pick_why_incomparable', { why })
    : why;
}

/**
 * Why the account given wins under the policy's account order, against a runner-up that is ready
 * too: its place on the list, what it has left, or an equal rank its earlier reset or the account ID
 * decides. Null when the order did not decide it.
 */
function orderWhy(
  t: TFunction,
  chosen: QuotaPilotDecisionRow,
  runnerUp: QuotaPilotDecisionRow,
  name: NameOfRow,
  now: number,
  locale?: string
) {
  if (runnerUp.reasonCode !== 'ready') return null;
  const mine = chosen.params;
  const theirs = runnerUp.params;
  if (theirs.tie === 'id')
    return t('quota_ledger.pick_why_tie', { account: name(chosen), runner: name(runnerUp) });
  const reset = instant(mine.order_reset_at);
  if (theirs.tie === 'reset' && mine.left_percent && reset !== null && reset > now)
    return t('quota_ledger.pick_why_tie_reset', {
      account: name(chosen),
      runner: name(runnerUp),
      left: formatPercent(mine.left_percent, locale),
      when: ledgerReset(t, reset, now, locale)?.text,
    });
  if (mine.listed_position && mine.listed_position !== theirs.listed_position)
    return t('quota_ledger.pick_why_listed', { account: name(chosen), runner: name(runnerUp) });
  // Distinct readings can round to the same displayed percentage.
  if (mine.left_percent && mine.left_percent === theirs.left_percent && !theirs.tie)
    return rankText(t, chosen, now, locale);
  if (
    mine.left_percent &&
    theirs.left_percent &&
    mine.window &&
    Number(mine.left_percent) > Number(theirs.left_percent)
  ) {
    const quota = quotaOf(t, mine.window, locale);
    return theirs.window === mine.window
      ? t('quota_ledger.pick_why_more_left', {
          quota,
          left: formatPercent(mine.left_percent, locale),
          runner: name(runnerUp),
          runnerLeft: formatPercent(theirs.left_percent, locale),
        })
      : t('quota_ledger.pick_why_more_left_other', {
          quota,
          left: formatPercent(mine.left_percent, locale),
          runner: name(runnerUp),
          runnerQuota: quotaOf(t, theirs.window ?? '', locale),
          runnerLeft: formatPercent(theirs.left_percent, locale),
        });
  }
  return null;
}

/** Why the account given wins by the default order: its reset against the runner-up's. */
function resetWhy(
  t: TFunction,
  chosen: QuotaPilotDecisionRow,
  runnerUp: QuotaPilotDecisionRow,
  own: string,
  name: NameOfRow,
  now: number,
  locale?: string
) {
  const mine = instant(chosen.params.reset_at);
  const theirs = instant(runnerUp.params.reset_at);
  if (
    runnerUp.reasonCode === 'ready' &&
    runnerUp.params.window === chosen.params.window &&
    mine !== null &&
    theirs !== null &&
    mine < theirs &&
    mine > now
  ) {
    return t('quota_ledger.pick_why_sooner', {
      quota: quotaOf(t, chosen.params.window ?? '', locale),
      when: ledgerReset(t, mine, now, locale)?.text,
      runner: name(runnerUp),
      runnerWhen: ledgerReset(t, theirs, now, locale)?.text,
    });
  }
  return t('quota_ledger.pick_why_runner', {
    account: name(chosen),
    rank: own,
    runner: name(runnerUp),
    runnerRank: rankText(t, runnerUp, now, locale),
  });
}

/** What the session asked about would meet: kept, moved and why, held or new. */
export function sessionText(
  t: TFunction,
  asked: QuotaPilotDecision,
  pick: LedgerPick,
  model: string,
  name: NameOfRow,
  now: number,
  locale?: string
) {
  const account = name(null, asked.authId);
  if (asked.outcome === 'pick' && asked.reasonCode === 'binding_left' && asked.bound) {
    const from = name(null, asked.bound);
    const move = asked.params.move ?? '';
    const why =
      move === 'hung'
        ? t('quota_ledger.pick_left_hung', { from })
        : moveWhy(
            t,
            move,
            {
              kind: '',
              status: 0,
              waitMs: 0,
              count: 0,
              reason: asked.params.cause ?? '',
              model: '',
              retries: 0,
              lastRetry: null,
              answered: false,
            },
            from,
            asked.model,
            locale
          );
    return t('quota_ledger.pick_session_leaves', { from, account, why });
  }
  if (asked.outcome === 'pick' && !asked.bound)
    return t('quota_ledger.pick_session_unbound', { account });
  return outcomeText(t, asked, pick, model, name, now, locale, 'session');
}

/** A replacement order's key in words: any model of a provider, the models a prefix starts, or one model. */
export function fallbackSource(t: TFunction, from: string) {
  const at = from.indexOf(':');
  const provider = getTypeLabel(t, from.slice(0, at));
  const pattern = from.slice(at + 1);
  if (pattern === '*') return t('quota_ledger.fallback_source_any', { provider });
  return pattern.endsWith('*')
    ? t('quota_ledger.fallback_source_prefix', { prefix: pattern.slice(0, -1), provider })
    : t('quota_ledger.fallback_source_model', { model: modelName(pattern), provider });
}
