/**
 * What the accounts of one provider mean for the person: who works now, how far that goes at the
 * present pace, and when the next one is back. The accounts serve in turn.
 * The pool can draw at the observed total pace or each account's last active pace.
 *
 * The simulation starts at the end of the timeline. Check its age before drawing a projection.
 */

import type {
  QuotaPilotSnapshot,
  QuotaPilotTimeline,
  QuotaPilotPace,
  QuotaPilotTimelinePace,
  QuotaPilotTimelineView,
} from '@/types';
import {
  backAt, serving, worldOf, type AccountFacts, type Policy, type Provider,
} from '../accountChoice';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const STEP = 10 * MIN;
/** How far the pages look ahead. */
const AHEAD = WEEK;

export type State = 'turn' | 'ready' | 'out' | 'off' | 'paused' | 'lost' | 'unread' | 'stale' | 'failed';

export interface Level {
  /** Unrounded so a positive reading under 1% is never exhausted. */
  left: number;
  resetAt: number | null;
}

export interface Runner {
  id: string;
  label: string;
  state: State;
  /** Which quota stopped it. */
  spent: 'week' | 'five' | null;
  /** When it can work again; null when it can, or nobody knows. */
  backAt: number | null;
  week: Level | null;
  ahead: [number, number][];
  /** When its week is used up at that pace; null when it is not before its reset, or not known. */
  emptyAt: number | null;
  /** When it takes over from the one before it, before the first stretch without any; else null. */
  turnAt: number | null;
}

export interface Leg {
  who: string;
  from: number;
  to: number;
}

interface Gap {
  from: number;
  to: number | null;
  who: string | null;
}

export interface Outlook {
  provider: Provider;
  runners: Runner[];
  turn: Runner | null;
  /** Who works when, one after the other. */
  legs: Leg[];
  /** The first stretch without any account; `to` is null when it does not end within the week. */
  gap: Gap | null;
  /** The whole strip, including later interruptions after an initial wait. */
  gaps: Gap[];
  /** A wait of under six hours on the way there, while a 5-hour quota fills up again. */
  pause: { from: number; to: number; who: string } | null;
  /** False when no pace is known, so nothing is said about how far it goes. */
  paced: boolean;
}

/** How much of its week an account used per hour in the last day it served, as the plugin's own pace. */
function paceOf(points: [number, number][], now: number, hours = 24): number | null {
  let end: number | null = null;
  let start = 0;
  let fell = 0;
  for (let i = points.length - 1; i > 0; i -= 1) {
    const [at, left] = points[i];
    const [, before] = points[i - 1];
    if (at > now) continue;
    if (left > before + 0.001) {
      if (end !== null) break; // its reset
      continue;
    }
    if (before - left <= 0) continue;
    if (end === null) end = at;
    else if (start - at > 7 * HOUR) break;
    start = points[i - 1][0] < at - HOUR ? at - 10 * MIN : points[i - 1][0];
    fell += before - left;
    if (end - start >= hours * HOUR) break;
  }
  if (end === null || fell < 0.02) return null;
  return fell / Math.max(Math.min(2, hours), (end - start) / HOUR);
}

/** The part of the week its 5-hour quota is worth, from the 5-hour run going on now. */
function fivePerWeek(a: AccountFacts, points: [number, number][]): number | null {
  if (a.fiveLeft === null || a.fiveResetAt === null) return null;
  const used = 1 - a.fiveLeft / 100;
  const from = a.fiveResetAt - 5 * HOUR;
  const before = [...points].reverse().find(([at]) => at <= from);
  const last = points[points.length - 1];
  if (!before || !last || used < 0.2) return null;
  const fell = before[1] - last[1];
  return fell > 0.01 ? used / fell : null;
}

export const figure = (left: number) => (left > 0 && left < 1 ? '<1' : Math.round(left));

function stateOf(a: AccountFacts, inUse: boolean, now: number): State {
  if (a.cannot?.why === 'login' || a.cannot?.why === 'removed') return 'lost';
  if (!inUse || a.cannot?.why === 'disabled') return 'off';
  if (a.cannot?.why === '5h' || a.cannot?.why === '7d') return 'out';
  if (a.cannot && (a.cannot.until === null || a.cannot.until > now)) return 'paused';
  return a.limits.length ? 'ready' : 'unread';
}

interface Sim {
  runner: Runner;
  pace: number | null;
  ratio: number | null;
  sharedWeek?: Runner['ahead'];
  left: number;
  resetAt: number;
  five: number;
  fiveAt: number;
  /** Earliest usable instant, even between two simulation steps. */
  from: number;
}

/** Everything the pages say about one provider. Null while it has no account. */
export function outlookOf(
  snapshot: QuotaPilotSnapshot,
  timeline: QuotaPilotTimeline | null,
  provider: Provider,
  now: number,
  policy: Policy | null = null,
  kind = '7d',
  hours = 24,
  demand?: { rate: number; weekly: ReadonlyMap<string, Runner['ahead']> }
): Outlook | null {
  const world = worldOf(snapshot, null);
  const active = policy && serving(world, policy, provider, now);
  const view = timeline?.providers
    .find((p) => p.provider === provider)
    ?.views.find((v) => v.kind === kind);
  // A model timeline already excludes accounts that don't serve that model. An
  // account in the view with no separate model limit draws on its week alone.
  const members = kind !== '7d' && view
    ? new Set(view.accounts.filter((a) => !a.removed).map((a) => a.id))
    : null;
  const accounts = world.accounts.filter(
    (a) => a.provider === provider && a.cannot?.why !== 'removed' &&
      (members ? members.has(a.id) : !a.absent.includes(kind))
  );
  if (!accounts.length) return null;
  const creds = snapshot.providers[provider]?.credentials ?? [];
  const sims: Sim[] = [];
  const scopes = new Set<string>();
  let complete = true;
  const old = (at: number | null | undefined) => !at || now - at > 15 * MIN;
  if (active) {
    const order = [...active.able, ...active.filling, ...active.on, ...active.off];
    accounts.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  }

  const runners = accounts.map((a): Runner => {
    const cred = creds.find((c) => c.id === a.id);
    const inUse = active ? active.using.includes(a) : !!cred && !['off', 'new'].includes(cred.use);
    const weekly = a.limits.find((l) => l.kind === '7d');
    const five = a.limits.find((l) => l.kind === '5h');
    const windows = cred?.windows.filter(
      (w) => w.kind === '5h' || w.kind === '7d' || w.kind === kind
    ) ?? [];
    const limitKind = a.absent.includes(kind) ? '7d' : kind;
    const limit = windows.find((w) => w.kind === limitKind);
    const left = Math.min(weekly ? weekly.left / 100 : 1, limit?.remaining ?? 1);
    const history = view?.accounts.find((one) => one.id === a.id && !one.removed);
    const points = history?.points ?? [];
    const scope = windows.find((w) => w.kind === '7d')?.reading?.scope;
    const stale = windows.some((w) =>
      w.stale || old(w.observedAtMs) || (w.resetAtMs !== null && w.resetAtMs <= now)
    );
    const unknown = windows.some((w) => w.confirming || w.reading?.coverage !== 'measured');
    let state = stateOf(a, inUse, now);
    // A timed pause ends by itself. An indefinite pause, a new account or a disabled
    // sign-in cannot contribute either a future handoff or a recovery time.
    let scheduled: number | null = null;
    if (state === 'off' && a.cannot?.why !== 'disabled') {
      const until = policy ? backAt(policy, a, now) : cred?.useUntilMs;
      if (until && until > now && (policy || cred?.use === 'off')) scheduled = until;
    }
    const included = state !== 'lost' && (state !== 'off' || scheduled !== null);
    if (included) {
      if (cred?.readFailure) state = 'failed';
      else if (stale) state = 'stale';
      else if (unknown || (!weekly && !a.absent.includes('7d')) ||
        (!five && !a.absent.includes('5h'))) state = 'unread';
      if (
        !weekly || !limit || !scope || scopes.has(scope) || !history?.counted ||
        (kind !== '7d' && limit.resetAtMs !== weekly.resetAt) ||
        old(history.observedAtMs) || history.plan !== a.plan ||
        Math.abs(history.left - left) > 0.0001 ||
        windows.some((w) => w.reading?.durationSeconds !== (w.kind === '5h' ? 5 * HOUR : WEEK) / 1000) ||
        a.limits.some((l) => l !== weekly && l !== five) ||
        (scheduled !== null && a.cannot?.until === null) ||
        ['stale', 'failed', 'unread', 'paused'].includes(state)
      ) complete = false;
      if (scope) scopes.add(scope);
    }
    const measured = !['stale', 'failed', 'unread', 'lost'].includes(state);
    // cannotOf already takes the last exhausted limit, including an unknown reset.
    const usableAt =
      !included || !measured || state === 'ready' || a.cannot?.until === null
        ? null
        : Math.max(scheduled ?? now, a.cannot?.until ?? now);
    const runner: Runner = {
      id: a.id,
      label: a.label,
      state,
      spent: state === 'out' ? (a.cannot?.why === '5h' ? 'five' : 'week') : null,
      backAt: usableAt,
      week: measured && weekly ? { left: weekly.left, resetAt: weekly.resetAt } : null,
      ahead: [],
      emptyAt: null,
      turnAt: null,
    };
    if (weekly && measured && included) {
      sims.push({
        runner,
        pace: demand?.rate ?? paceOf(points, now, hours),
        sharedWeek: demand?.weekly.get(a.id),
        ratio: fivePerWeek(a, points),
        left,
        resetAt: weekly.resetAt ?? Infinity,
        five: five ? five.left / 100 : 1,
        fiveAt: five?.resetAt ?? Infinity,
        from: state === 'ready' ? now : usableAt ?? Infinity,
      });
    }
    return runner;
  });

  const turn = sims.find((s) => s.runner.state === 'ready' && s.left > 0)?.runner ?? null;
  if (turn) turn.state = 'turn';
  const paced = complete && sims.length > 0 && sims.every((s) => s.pace !== null);
  if (!paced) {
    const returns = (r: Runner) => r === turn ? 0 : r.backAt ?? Infinity;
    const sorted = [...runners].sort((a, b) => returns(a) - returns(b));
    const next = sorted[0];
    const gap = sorted.every((r) => r.state === 'out' || r.state === 'off') && next?.backAt
      ? { from: now, to: next.backAt, who: next.id }
      : null;
    return { provider, runners: sorted, turn, legs: [], gap, gaps: [], pause: null, paced };
  }
  const legs: Leg[] = [];
  let pause: Outlook['pause'] = null;
  let holder: Sim | null = null;
  const free = (s: Sim, at: number) => at >= s.from && s.left > 0 && s.five > 0;
  for (let at = now; at <= now + AHEAD; at += STEP) {
    for (const s of sims) {
      if (at >= s.resetAt) {
        if (s.left === 0) s.from = Math.max(s.from, s.resetAt);
        s.left = 1;
        s.resetAt += WEEK;
      }
      if (at >= s.fiveAt) {
        if (s.five === 0) s.from = Math.max(s.from, s.fiveAt);
        s.five = 1;
        s.fiveAt = Infinity;
      }
    }
    for (const s of sims) {
      // Both projections use the same ten-minute grid. Compare their balances without
      // charging the model's demand a second time against an already reduced week.
      const cap = s.sharedWeek?.[s.runner.ahead.length]?.[1] ?? 100;
      if (cap === 0 && s.left > 0) {
        s.left = 0;
        s.runner.emptyAt ??= at;
      }
      s.runner.ahead.push([at, Math.min(cap, s.left * 100)]);
    }
    if (at === now + AHEAD) break;
    // Sessions stay with their account, so the one at work goes on until it cannot.
    if (!holder || !free(holder, at)) {
      // During a wait two accounts may return in one step. The earlier one starts first.
      const waiting = !holder && at > now;
      holder = null;
      for (const s of sims) {
        if (!free(s, at)) continue;
        if (!holder || s.from < holder.from) holder = s;
        if (!waiting) break;
      }
    }
    if (holder) {
      const leg = legs[legs.length - 1];
      const from = at - holder.from < STEP ? Math.max(holder.from, leg?.to ?? now) : at;
      const waited = leg ? at - leg.to : 0;
      if (leg && waited >= 2 * STEP && waited < 6 * HOUR) {
        pause ??= { from: leg.to, to: from, who: holder.runner.id };
      }
      if (leg?.who === holder.runner.id && leg.to === at) leg.to = at + STEP;
      else legs.push({ who: holder.runner.id, from, to: at + STEP });
      if (holder.pace !== null) {
        // A five-hour limit can stop a turn partway through this time step.
        const available = holder.ratio ? holder.five / holder.ratio : Infinity;
        const fall = Math.min((holder.pace * STEP) / HOUR, available, holder.left);
        holder.left = Math.max(0, holder.left - fall);
        if (holder.ratio !== null) {
          if (holder.fiveAt === Infinity) holder.fiveAt = at + 5 * HOUR;
          holder.five = fall >= available ? 0 : Math.max(0, holder.five - fall * holder.ratio);
        }
        if (holder.left <= 0) holder.runner.emptyAt ??= at + STEP;
      }
    }
  }

  // Waiting for a 5-hour quota is a pause in the day, not a gap in the week.
  const gaps: Gap[] = [];
  let end = now;
  for (const leg of [...legs, null]) {
    const from = leg?.from ?? now + AHEAD;
    if (end === now ? from > now : from - end >= 6 * HOUR) {
      gaps.push({ from: end, to: leg?.from ?? null, who: leg?.who ?? null });
    }
    if (leg) end = leg.to;
  }
  const gap = gaps[0] ?? null;
  legs.forEach((leg, i) => {
    const r = runners.find((one) => one.id === leg.who);
    if (!r || r === turn || i === 0 || (gap && leg.from >= gap.from)) return;
    r.turnAt ??= leg.from;
  });
  // Only before its reset does it say when it runs out: after that it is another week.
  for (const r of runners) {
    if (r.week?.resetAt && r.emptyAt && r.emptyAt >= r.week.resetAt) r.emptyAt = null;
  }
  const first = (r: Runner) => {
    const leg = legs.find((l) => l.who === r.id);
    return r.state === 'turn' ? 0 : (r.backAt ?? leg?.from ?? Infinity);
  };
  return {
    provider,
    runners: [...runners].sort((a, b) => first(a) - first(b)),
    turn,
    legs,
    gap,
    gaps,
    pause: pause && (!gap || pause.from < gap.from) ? pause : null,
    paced,
  };
}

/** Use one simulation for the Ledger date, the Forecast curve and its point readouts. */
export function projectedTimeline(
  snapshot: QuotaPilotSnapshot | null | undefined,
  history: QuotaPilotTimeline | null,
  pace: QuotaPilotPace
): QuotaPilotTimeline | null {
  if (!history) return null;
  const now = history.toMs;
  const hours = pace === '7d' ? 168 : Number.parseInt(pace, 10);
  const providers = history.providers.map((group) => {
    const provider = group.provider;
    if (provider !== 'claude' && provider !== 'codex') return group;
    const weekly = new Map<string, Runner['ahead']>();
    const project = (view: QuotaPilotTimelineView): QuotaPilotTimelineView => {
      const past = { ...view, forecast: [], paces: [] };
      if (!snapshot || !view.pooled.length || Math.abs(Date.now() - now) > 15 * MIN) return past;
      const active = outlookOf(snapshot, history, provider, now, null, view.kind, hours);
      if (!active) return past;
      const measured = view.paces.find((p) => p.pace === pace);
      // Even a mixed-plan timeline reports measured consumption. Use it only when its
      // membership matches, so excluded or removed accounts cannot inflate the projection.
      const included = active.runners.filter(
        (r) => r.state !== 'lost' && (r.state !== 'off' || r.backAt !== null)
      );
      const ids = new Set(included.map((r) => r.id));
      const samePool = view.accounts.length === ids.size && view.accounts.every(
        (a) => !a.removed && a.counted && ids.has(a.id) && a.points.length > 0
      );
      const useCombined = provider === 'claude' && samePool && measured && measured.burn > 0 &&
        (!measured.unknown || measured.unknown === 'plans_differ');
      // An idle model has no pace of its own. Neither an old burst nor the shared week
      // tells us when this model will run out.
      if (provider === 'claude' && view.kind !== '7d' && !useCombined) return past;
      const model = useCombined
        ? outlookOf(snapshot, history, provider, now, null, view.kind, hours, {
            rate: measured.burn,
            weekly,
          })
        : active;
      if (!model?.paced) return past;
      const runners = model.runners.filter((r) => r.ahead.length > 0);
      if (view.kind === '7d') {
        for (const runner of runners) weekly.set(runner.id, runner.ahead);
      }
      const rates = new Map<string, number>();
      for (const runner of runners) {
        const history = view.accounts.find((a) => a.id === runner.id);
        if (!history) continue;
        const rate = useCombined
          ? history.points.reduce((sum, [at, left], i, all) =>
              i > 0 && at > now - hours * HOUR && at <= now
                ? sum + Math.max(0, all[i - 1][1] - left)
                : sum, 0) / hours
          : paceOf(history.points, now, hours);
        if (rate !== null) rates.set(runner.id, rate);
      }
      const points = runners[0].ahead.map(([time], i) => {
        const left = runners.map((r) => r.ahead[i][1] / 100);
        return [time, left.reduce((sum, x) => sum + x, 0), ...left];
      });
      const empty = points.find(([, left]) => left === 0)?.[0] ?? null;
      const waits = model.legs.flatMap((leg, i) => {
        const start = model.legs[i - 1]?.to ?? now;
        return leg.from > start ? [{ start, end: leg.from }] : [];
      });
      const last = model.legs[model.legs.length - 1]?.to ?? now;
      const stop = waits[0]?.start ?? (last < now + AHEAD ? last : null);
      const start = points[0][1];
      const until = Math.min(now + DAY, empty ?? now + DAY);
      let spent = 0;
      for (let i = 1; i < points.length && points[i][0] <= until; i++) {
        for (let j = 2; j < points[i].length; j++) {
          spent += Math.max(0, points[i - 1][j] - points[i][j]);
        }
      }
      const projection: QuotaPilotTimelinePace = {
        pace,
        points,
        projection: {
          basis: useCombined ? 'combined' : 'active',
          rates,
          pauses: waits.filter(({ start }) =>
            start > now && points.some(([at, left]) => at === start && left > 0)
          ),
        },
        burn: spent / Math.max(1, (until - now) / HOUR),
        emptyAtMs: stop,
        backAtMs: waits[0]?.end ?? null,
        weekEmptyAtMs: empty,
        weekBackAtMs: empty === null ? null : waits.find((w) => w.end > empty)?.end ?? null,
        unknown: null,
        unknownAccounts: [],
      };
      // The final historical point and the first projected point refer to the same accounts.
      const pooled = view.pooled.filter(([t]) => t < now);
      pooled.push([now, start, runners.length]);
      return {
        ...view,
        pooled,
        left: start,
        capacity: runners.length,
        forecast: runners.map((r) => r.id),
        paces: [projection],
      };
    };
    // Resolve the shared week first without changing the order of the view buttons.
    const week = group.views.find((v) => v.kind === '7d');
    const shared = week && project(week);
    const views = group.views.map((v) => v === week && shared ? shared : project(v));
    return { ...group, views };
  });
  return { ...history, providers };
}
