/**
 * What the accounts of one provider mean for the person: who works now, how far that goes at the
 * present pace, and when the next one is back. The accounts serve in turn.
 * The pool can draw at the observed total pace or each account's last active pace.
 *
 * The simulation starts at the end of the timeline. Check its age before drawing a projection.
 */

import type {
  QuotaPilotSnapshot,
  QuotaPilotWindow,
  QuotaPilotTimeline,
  QuotaPilotPace,
  QuotaPilotTimelinePace,
  QuotaPilotTimelineView,
} from '@/types';
import { cannotOf } from '../accountChoice';
import { activeSignIns, sameReset } from '../ledgerModel';

const MIN = 60_000;
const HOUR = 60 * MIN;
const WEEK = 7 * 24 * HOUR;
const STEP = 10 * MIN;

/** How much of its week an account used per hour in the last day it served, as the plugin's own pace. */
function paceOf(points: [number, number][], now: number, hours: number): number | null {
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
function fivePerWeek(five: QuotaPilotWindow | undefined, points: [number, number][]): number | null {
  if (!five?.resetAtMs) return null;
  const used = 1 - five.remaining;
  const from = five.resetAtMs - 5 * HOUR;
  const before = [...points].reverse().find(([at]) => at <= from);
  const last = points[points.length - 1];
  if (!before || !last || used < 0.2) return null;
  const fell = before[1] - last[1];
  return fell > 0.01 ? used / fell : null;
}

export const figure = (left: number) => (left > 0 && left < 1 ? '<1' : Math.round(left));

/** A model inherits both the shared balance and any interruption of this account. */
interface WeekStep {
  left: number;
  from: number;
}

interface Sim {
  id: string;
  pace: number;
  ratio: number | null;
  week: WeekStep[];
  until: number;
  left: number;
  resetAt: number;
  five: number;
  fiveAt: number;
  from: number;
}

function simulate(sims: Sim[], times: number[], model: boolean) {
  const now = times[0];
  const points: number[][] = [];
  const waits: { start: number; end: number }[] = [];
  let last = now;
  let holder: Sim | null = null;
  const free = (s: Sim, at: number) =>
    at >= s.from && at < s.until && s.left > 0 && s.five > 0;
  for (const [index, at] of times.entries()) {
    for (const s of sims) {
      if (at >= s.until) continue;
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
    const balances = sims.map((s) => {
      if (!model) {
        const from = s.five === 0 ? Math.max(s.from, s.fiveAt) : s.from;
        s.week.push({ left: s.left, from });
        return s.left;
      }
      const shared = s.week[points.length];
      s.from = Math.max(s.from, shared.from);
      if (shared.left === 0) s.left = 0;
      return Math.min(shared.left, s.left);
    });
    const usable = balances.reduce(
      (sum, left, i) => sum + (at < sims[i].until ? left : 0),
      0
    );
    points.push([at, usable, ...balances]);
    if (index === times.length - 1) break;
    // Sessions go on with their account until it can no longer serve.
    if (!holder || !free(holder, at)) {
      const waiting = !holder && at > now;
      holder = null;
      for (const s of sims) {
        if (!free(s, at)) continue;
        if (!holder || s.from < holder.from) holder = s;
        if (!waiting) break;
      }
    }
    if (!holder) continue;
    const from = at - holder.from < STEP ? Math.max(holder.from, last) : at;
    if (from > last) waits.push({ start: last, end: from });
    last = times[index + 1];
    const available = holder.ratio ? holder.five / holder.ratio : Infinity;
    const fall = Math.min((holder.pace * (last - at)) / HOUR, available, holder.left);
    holder.left = Math.max(0, holder.left - fall);
    if (holder.ratio !== null) {
      if (holder.fiveAt === Infinity) holder.fiveAt = at + 5 * HOUR;
      holder.five = fall >= available ? 0 : Math.max(0, holder.five - fall * holder.ratio);
    }
  }
  return { points, waits, last };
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
    const weekly = new Map<string, WeekStep[]>();
    const rows = snapshot?.providers[provider]?.credentials ?? [];
    const selected = activeSignIns(rows);
    const credentials = rows.filter((cred) => {
      const id = cred.sameAs || cred.id;
      const member = selected.get(id);
      if (member) return member === cred;
      const end = cred.useUntilMs;
      if (cred.use !== 'off' || cred.reason === 'disabled' || !end || end <= now || end >= now + WEEK)
        return false;
      selected.set(id, cred);
      return true;
    });
    // Model and provider steps must coincide. End temporary access at the exact
    // instant, including when another account takes over between ten-minute ticks.
    const times = new Set(Array.from({ length: WEEK / STEP + 1 }, (_, i) => now + i * STEP));
    for (const { use, useUntilMs: end } of credentials) {
      if ((use === 'lent' || use === 'filling') && end && end > now && end < now + WEEK) {
        times.add(end);
      }
    }
    const steps = [...times].sort((a, b) => a - b);
    const project = (view: QuotaPilotTimelineView): QuotaPilotTimelineView => {
      const measured = view.paces.find((p) => p.pace === pace);
      const past = (
        unknown = 'no_reading',
        unknownAccounts: string[] = []
      ): QuotaPilotTimelineView => ({
        ...view,
        forecast: [],
        paces: [{
          pace,
          burn: measured?.burn ?? 0,
          points: [],
          emptyAtMs: null,
          backAtMs: null,
          weekEmptyAtMs: null,
          weekBackAtMs: null,
          unknown,
          unknownAccounts,
        }],
      });
      if (measured?.unknown && measured.unknown !== 'plans_differ') {
        return past(measured.unknown, measured.unknownAccounts);
      }
      if (!snapshot || !view.pooled.length || Math.abs(Date.now() - now) > 15 * MIN) return past();
      const model = view.kind !== '7d';
      const members = new Map(view.accounts.filter((a) => !a.removed).map((a) => [a.id, a]));
      const included = credentials.flatMap((cred) => {
        if (model && !members.has(cred.id)) return [];
        const cannot = cannotOf(cred, provider);
        if (cannot?.why === 'login') return [];
        const scheduled = cred.use === 'off' ? cred.useUntilMs : null;
        const temporary = cred.use === 'lent' || cred.use === 'filling';
        const until = temporary ? cred.useUntilMs ?? Infinity : Infinity;
        return until > now ? [{ cannot, cred, scheduled, until }] : [];
      });
      // The plugin omits switched-off accounts from history. There is no measured
      // pace for their return, even though their current limits may be known.
      const missing = included.filter(({ cred, scheduled }) => scheduled && !members.has(cred.id));
      if (missing.length) return past('no_pace', missing.map(({ cred }) => cred.id));
      const samePool = view.accounts.length === included.length &&
        included.every(({ cred }) => members.has(cred.id));
      const combined =
        provider === 'claude' && samePool && measured && measured.burn > 0 ? measured.burn : null;
      if (model && !samePool) return past('pool_changed');
      if (!included.length) return past();
      const sims: Sim[] = [];
      const scopes = new Set<string>();
      const rates = new Map<string, number>();
      for (const { cannot, cred, scheduled, until } of included) {
        const { id, absent, plan } = cred;
        const account = members.get(id);
        const windows = cred.windows.filter(
          (w) => w.kind === '5h' || w.kind === '7d' || w.kind === view.kind
        );
        const week = windows.find((w) => w.kind === '7d');
        const five = windows.find((w) => w.kind === '5h');
        const limit = absent.includes(view.kind) ? week : windows.find((w) => w.kind === view.kind);
        const scope = week?.reading?.scope;
        if (
          cred.windows.some(({ kind }) =>
            kind !== '5h' && kind !== '7d' && !kind.startsWith('7d_') && !kind.includes('@')
          ) ||
          windows.some(
            (w) => w.reading && w.reading.durationSeconds !== (w.kind === '5h' ? 5 * HOUR : WEEK) / 1000
          )
        ) return past('other_window', [id]);
        if (!account) return past('pool_changed');
        if (!account.counted || !account.points.length || !week || !limit || !scope ||
          scopes.has(scope) || (!five && !absent.includes('5h')) || cred.readFailure ||
          windows.some((w) => w.stale || !w.observedAtMs || w.confirming ||
            w.reading?.coverage !== 'measured' || (w.resetAtMs !== null && w.resetAtMs <= now))) {
          return past('unread', [id]);
        }
        scopes.add(scope);
        if ((cannot && (cannot.why === 'cooling' || cannot.why === 'rest') &&
          (cannot.until === null || cannot.until > now)) || (scheduled && cannot?.until === null)) {
          return past('paused', [id]);
        }
        const left = Math.min(week.remaining, limit.remaining);
        const observedAtMs = Math.max(week.observedAtMs!, limit.observedAtMs!);
        const newer = observedAtMs > (account.observedAtMs ?? now);
        if (!sameReset(limit.resetAtMs, week.resetAtMs) || (!newer &&
          (account.plan !== plan || Math.abs(account.left - left) > 0.0001))) {
          return past('limit_changed', [id]);
        }
        const sharedWeek = model ? weekly.get(id) : [];
        if (!sharedWeek) return past('no_week');
        if (model && provider === 'claude' && !combined) return past();
        const rate = combined ?? paceOf(account.points, now, hours);
        if (rate === null) return past('no_pace', [id]);
        const points: [number, number][] = newer
          ? [...account.points.filter(([t]) => t < now), [now, left]]
          : account.points;
        if (newer) {
          members.set(id, {
            ...account,
            points,
            left,
            observedAtMs,
            plan,
            resetAtMs: limit.resetAtMs,
          });
        }
        rates.set(id, combined === null ? rate : account.points.reduce((sum, [at, value], i, all) =>
          i > 0 && at > now - hours * HOUR && at <= now
            ? sum + Math.max(0, all[i - 1][1] - value)
            : sum, 0) / hours);
        sims.push({
          id,
          pace: rate,
          week: sharedWeek,
          until,
          ratio: fivePerWeek(five, points),
          left,
          resetAt: week.resetAtMs ?? Infinity,
          five: five?.remaining ?? 1,
          fiveAt: five?.resetAtMs ?? Infinity,
          from: Math.max(scheduled ?? now, cannot ? cannot.until ?? Infinity : now),
        });
      }
      const { points, waits, last } = simulate(sims, steps, model);
      if (!model) sims.forEach(({ id, week }) => weekly.set(id, week));
      const expires = new Map(
        sims.filter((s) => s.until <= now + WEEK).map((s) => [s.id, s.until])
      );
      const end = Math.max(...sims.map((s) => s.until));
      // Losing access to the last account is distinct from spending all its quota.
      const empty = points.find(([at, left]) => at < end && left === 0)?.[0] ?? null;
      const stop = waits[0]?.start ?? (last < now + WEEK ? last : null);
      const start = points[0][1];
      const projection: QuotaPilotTimelinePace = {
        pace,
        points,
        projection: {
          basis: combined ? 'combined' : 'active',
          rates,
          ...(expires.size && { expires }),
          ...(end <= now + WEEK && { untilMs: end }),
          pauses: waits.filter(({ start }) =>
            start > now && points.some(([at, left]) => at === start && left > 0)
          ),
        },
        burn: measured?.burn ?? 0,
        emptyAtMs: stop,
        backAtMs: waits[0]?.end ?? null,
        weekEmptyAtMs: empty,
        weekBackAtMs: empty === null ? null : waits.find((w) => w.end > empty)?.end ?? null,
        unknown: null,
        unknownAccounts: [],
      };
      // The final historical point and the first projected point refer to the same accounts.
      const pooled = view.pooled.filter(([t]) => t < now);
      pooled.push([now, start, sims.length]);
      return {
        ...view,
        pooled,
        left: start,
        capacity: sims.length,
        accounts: view.accounts.map((a) => a.removed ? a : members.get(a.id)!),
        forecast: sims.map((s) => s.id),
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
