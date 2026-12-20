/**
 * The words of the Ledger's likely pick: each code the plugin gives, as the page says it. Pure,
 * so a code this page does not know falls back to the plugin's own sentence (docs/adr/0007).
 */

import type { TFunction } from 'i18next';
import { getTypeLabel } from '@/utils/providers';
import { formatRelativeInstant } from '@/utils/time/relativeTime';
import type { QuotaPilotDecision, QuotaPilotDecisionRow, QuotaPilotSessionInUse } from '@/types';
import { snapshotAgeParts } from './ledgerModel';
import type { LedgerPick } from './pickModel';
import { DAY_MS } from './timelineModel';
import { formatDayTime, formatTime, kindLabel, modelName } from './usageFormat';
import { moveWhy } from './usageEvents';

/** An instant as the Ledger gives a reset: how long from now within a day, the day beyond. */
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
 * When a rest ends or an account can serve again, as the C3 copy gives a retry: within a day the
 * clock and about how long until then, later the day and time alone. `when` fills the clock's
 * place, `about` follows the sentence's verb ('' for a later day).
 */
export function retryWhen(t: TFunction, atMs: number, now: number, locale?: string) {
  if (atMs - now >= DAY_MS) return { when: formatDayTime(atMs, locale), about: '' };
  const minutes = Math.max(1, Math.ceil((atMs - now) / 60_000));
  return {
    when: t('quota_ledger.retry_clock', { time: formatTime(atMs, locale) }),
    about:
      minutes < 90
        ? t('quota_ledger.retry_about_minutes', { count: minutes })
        : t('quota_ledger.retry_about_hours', { count: Math.round(minutes / 60) }),
  };
}

/**
 * The proxy holding back every account offered (the plugin's rate_limited or cooling stop reason),
 * as the C3 copy says it: about how long until its cooldown ends, or only that it must, when that
 * has passed. '' when it does not.
 */
export function heldText(t: TFunction, pick: LedgerPick, model: string, now: number) {
  const held = pick.held;
  if (!held) return '';
  const left = held.retryAtMs !== null ? held.retryAtMs - now : 0;
  const minutes = Math.max(1, Math.ceil(left / 60_000));
  const within =
    left <= 0
      ? ''
      : minutes < 90
        ? t('quota_ledger.retry_in_minutes', { count: minutes })
        : t('quota_ledger.retry_in_hours', { count: Math.round(minutes / 60) });
  const key =
    held.kind === 'rate' ? 'quota_ledger.pick_held_rate' : 'quota_ledger.pick_held_cooling';
  return within ? t(key, { model, in: within }) : t(`${key}_plain`, { model });
}

/** Two instants the plugin wrote at different precisions, the same to the second. */
const sameSecond = (a: number, b: number) => Math.floor(a / 1000) === Math.floor(b / 1000);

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
  const backText = back !== null && back > now ? whenText(back, now, locale) : '';
  const withBack = (first: string) =>
    backText ? [first, t('quota_ledger.pick_rank_back', { when: backText, about: '' })] : [first];
  switch (row.reasonCode) {
    case 'ready': {
      // Ranked by the policy's account order (reason_params.order_by): its place, or what is left.
      if (params.listed_position)
        return [t('quota_ledger.pick_rank_listed', { position: params.listed_position })];
      if (params.left_percent && params.window)
        return [t('quota_ledger.pick_rank_left', { quota, left: params.left_percent })];
      const reset = instant(params.reset_at);
      if (!params.window) break;
      const ready =
        reset !== null && reset > now
          ? t('quota_ledger.pick_rank_ready', { quota, when: whenText(reset, now, locale) })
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
        t('quota_ledger.pick_rank_low', { quota, floor: params.floor_percent ?? '' })
      );
    case 'used_up':
      if (!params.window) break;
      return withBack(t('quota_ledger.pick_rank_used', { quota }));
    case 'resting': {
      const until = instant(params.until) ?? back;
      const resting = t('quota_ledger.pick_rank_resting');
      return until !== null && until > now
        ? [resting, t('quota_ledger.pick_rank_back', retryWhen(t, until, now, locale))]
        : [resting];
    }
    case 'disabled':
      return [t('quota_ledger.reason_disabled')];
    case 'cooling_other_model':
      return [t('quota_ledger.reason_cooling')];
    case 'not_offered':
      return [t('quota_ledger.pick_rank_not_offered')];
    case 'not_registered':
      return [t('quota_ledger.pick_rank_not_registered')];
  }
  // A code this page does not know: the plugin's sentence, and nothing follows from it.
  return [row.reason || t('quota_ledger.pick_no_explanation')];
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

/** "a••• · Fable 5.2 · 3 min ago", and the id's start where two would read the same. */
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
      other.lastSeenMs !== null &&
      item.lastSeenMs !== null &&
      formatRelativeInstant(other.lastSeenMs, now, locale) ===
        formatRelativeInstant(item.lastSeenMs, now, locale)
  );
  return alike.length > 1 ? `${text} · ${item.id.slice(0, 8)}` : text;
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
  if (pick.stop) {
    // A qualified path only (synthetic in this release): the C3 words, with the retry when known.
    const at = pick.stop.retryAtMs;
    return at !== null && at > now
      ? t('quota_ledger.pick_stop', retryWhen(t, at, now, locale))
      : t('quota_ledger.pick_stop_unknown');
  }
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
    }
  }
  return decision.reason || t('quota_ledger.pick_no_explanation');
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
  const { chosen, runnerUp, decision } = pick;
  if (!chosen) return '';
  const own = rankText(t, chosen, now, locale);
  if (['quota_unknown', 'nonweekly_measured', 'five_hour_low'].includes(chosen.reasonCode))
    return own;
  if (chosen.reasonCode !== 'ready') {
    const account = name(chosen);
    const retry =
      decision.retryAtMs !== null && decision.retryAtMs > now ? decision.retryAtMs : null;
    const back = instant(chosen.params.until) ?? chosen.backAtMs ?? instant(chosen.params.back_at);
    // Its own rank already says when it is back; the retry is said only when it differs.
    const earliest = retry !== null && (back === null || !sameSecond(retry, back)) ? retry : null;
    // Every account offered rests: the original order still gives one, and the notice says so.
    if (pick.allResting)
      return earliest !== null
        ? t('quota_ledger.pick_why_all_resting_retry', {
            account,
            rank: own,
            ...retryWhen(t, earliest, now, locale),
          })
        : t('quota_ledger.pick_why_all_resting', { account, rank: own });
    if (earliest !== null)
      return t('quota_ledger.pick_why_held_retry', {
        account,
        rank: own,
        ...retryWhen(t, earliest, now, locale),
      });
    // It cannot serve or rests with no time known: what can change it said instead.
    if (retry === null && (back === null || back <= now) && rankTone(chosen.reasonCode) !== 'plain')
      return t('quota_ledger.pick_why_held_unknown', { account, rank: own });
    return t('quota_ledger.pick_why_held', { account, rank: own });
  }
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
      left: mine.left_percent,
      when: whenText(reset, now, locale),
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
          left: mine.left_percent,
          runner: name(runnerUp),
          runnerLeft: theirs.left_percent,
        })
      : t('quota_ledger.pick_why_more_left_other', {
          quota,
          left: mine.left_percent,
          runner: name(runnerUp),
          runnerQuota: quotaOf(t, theirs.window ?? '', locale),
          runnerLeft: theirs.left_percent,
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
      when: whenText(mine, now, locale),
      runner: name(runnerUp),
      runnerWhen: whenText(theirs, now, locale),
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
    : t('quota_ledger.fallback_source_model', { model: pattern, provider });
}
