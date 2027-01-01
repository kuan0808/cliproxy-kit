/**
 * What the accounts of one provider mean for the person: who works now, how far that goes at the
 * present pace, and when the next one is back. The accounts serve in turn.
 * The pool can draw at the observed total pace or each account's last active pace.
 *
 * The simulation starts at the end of the timeline. Check its age before drawing a projection.
 */

import type {
  QuotaPilotForecastReturn,
  QuotaPilotSnapshot,
  QuotaPilotWindow,
  QuotaPilotTimeline,
  QuotaPilotPace,
  QuotaPilotTimelinePace,
  QuotaPilotTimelineView,
} from '@/types';
import { accessOf, canReturn } from '../accountChoice';
import { activeSignIns, inUse, sameReset } from '../ledgerModel';

const MIN = 60_000;
const HOUR = 60 * MIN;
const WEEK = 7 * 24 * HOUR;
const STEP = 10 * MIN;

function stock(window: QuotaPilotWindow, now: number): QuotaPilotWindow {
  const reset = window.resetAtMs;
  if (reset == null || reset > now) return window;
  if (window.kind !== '5h' && window.kind !== '7d' && !window.kind.startsWith('7d_')) return window;
  return {
    ...window,
    rolled: true,
    remaining: 1,
    resetAtMs: window.kind === '5h' ? null : now + WEEK - ((now - reset) % WEEK),
  };
}

/** Estimate the active pace over the selected hours without crossing a reset or long idle gap. */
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
  starts: number;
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
        const from = Math.max(s.from, s.five === 0 ? s.fiveAt : 0, s.left === 0 ? s.resetAt : 0);
        s.week.push({ left: s.left, from });
        return s.left;
      }
      const shared = s.week[points.length];
      s.from = Math.max(s.from, shared.from);
      return Math.min(shared.left, s.left);
    });
    const usable = balances.reduce(
      (sum, left, i) => sum + (at >= sims[i].starts && at < sims[i].until ? left : 0),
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
  const since = now - hours * HOUR;
  const providers = history.providers.map((group) => {
    const provider = group.provider;
    if (provider !== 'claude' && provider !== 'codex') return group;
    const week = group.views.find((v) => v.kind === '7d');
    const weekAccounts = new Map(week?.accounts.filter((a) => !a.removed).map((a) => [a.id, a]));
    const weekly = new Map<string, WeekStep[]>();
    const rows = snapshot?.providers[provider]?.credentials ?? [];
    const selected = activeSignIns(rows);
    const credentials = rows.filter((cred) => {
      const id = cred.sameAs || cred.id;
      const member = selected.get(id);
      if (member) {
        if ((cred.use === 'lent' || cred.use === 'filling') && cred.useUntilMs && cred.useUntilMs <= now)
          return false;
        return member === cred;
      }
      const end = cred.useUntilMs;
      if (cred.use !== 'off' || cred.reason === 'disabled' || !end || end <= now || end >= now + WEEK)
        return false;
      selected.set(id, cred);
      return true;
    }).map((cred) => {
      const reset = cred.windows.find((w) => w.kind === '7d')?.resetAtMs ?? null;
      const windows = cred.windows.map((w) => {
        if (w.kind.startsWith('7d_') && reset !== null &&
          (w.resetAtMs === null || sameReset(w.resetAtMs, reset))) {
          return stock({ ...w, resetAtMs: reset }, now);
        }
        return stock(w, now);
      });
      const access = accessOf(cred);
      const resume = Math.max(access?.until ?? now, cred.rest?.untilMs ?? now);
      return { ...cred, windows, access, resume };
    });
    // Model and provider steps must coincide. End temporary access at the exact
    // instant, including when another account takes over between ten-minute ticks.
    const times = new Set(Array.from({ length: WEEK / STEP + 1 }, (_, i) => now + i * STEP));
    const addTime = (at: number | null) => {
      if (at && at > now && at < now + WEEK) times.add(at);
    };
    for (const cred of credentials) {
      addTime(cred.useUntilMs);
      addTime(cred.resume);
      for (const w of cred.windows) addTime(w.resetAtMs);
    }
    for (const view of group.views) {
      for (const account of view.accounts) {
        if (!account.removed) addTime(account.resetAtMs);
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
      const model = view.kind !== '7d';
      const members = new Map(view.accounts.filter((a) => !a.removed).map((a) => [a.id, a]));
      const included = credentials.filter((cred) => {
        if (!model || members.has(cred.id)) return true;
        return cred.use === 'off' && !weekAccounts.has(cred.id) &&
          !view.ineligible?.includes(cred.id) &&
          (cred.absent.includes(view.kind) || cred.windows.some((w) => w.kind === view.kind));
      });
      if (included.length && !included.some((c) => canReturn(c.access))) {
        const signedOut = included.filter((c) => c.access?.why === 'login');
        return signedOut.length
          ? past('login', signedOut.map((c) => c.id))
          : past('paused', included.map((c) => c.id));
      }
      const reason = measured?.unknown === 'plans_differ' ? null : measured?.unknown;
      if (!included.length || !view.pooled.length || Math.abs(Date.now() - now) > 15 * MIN) {
        return reason ? past(reason, measured?.unknownAccounts) : past();
      }
      if (reason && !measured?.unknownAccounts.length) return past(reason);
      const lastChange = (id: string) => {
        const marks = members.get(id)?.marks ?? [];
        const shared = model ? weekAccounts.get(id)?.marks ?? [] : [];
        return [...marks, ...shared].reduce((last, m) =>
          m.mark === 'limit' && m.atMs <= now ? Math.max(last, m.atMs) : last, 0);
      };
      const samePool = view.accounts.every((a) =>
        a.removed
          ? (a.untilMs ?? a.observedAtMs ?? now) <= since
          : included.some((c) => c.id === a.id)
      ) && included.every((c) => c.use === 'off' || members.has(c.id));
      const observedRate = (readings: [number, number][]) =>
        readings.reduce((sum, [at, value], i, all) =>
          i > 0 && at > since && at <= now
            ? sum + Math.max(0, all[i - 1][1] - value)
            : sum, 0) / hours;
      const modelUse = measured?.modelUsePerHour;
      let combined: number | null = null;
      if (provider === 'claude' && model) {
        combined = included.reduce((sum, { id }) => sum + (modelUse?.get(id) ?? 0), 0) || null;
      } else if (provider === 'claude' && samePool && measured && (measured.burn > 0 || !reason)) {
        combined = measured.burn;
      }
      const sims: Sim[] = [];
      const scopes = new Set<string>();
      const rates = new Map<string, number>();
      const returns = new Map<string, QuotaPilotForecastReturn>();
      const add = (cred: typeof credentials[number]): string | null => {
        const { id, absent, plan, access } = cred;
        const scheduled = cred.use === 'off' ? cred.useUntilMs : null;
        const temporary = cred.use === 'lent' || cred.use === 'filling';
        const until = temporary ? cred.useUntilMs ?? Infinity : Infinity;
        const account = members.get(id);
        const shared = weekAccounts.get(id);
        if (!canReturn(access)) return access?.why === 'login' ? 'login' : 'paused';
        if (reason && measured?.unknownAccounts.includes(id)) return reason;
        const lastLimit = lastChange(id);
        if (lastLimit > since) return 'limit_changed';
        if (!scheduled && !account) return 'pool_changed';
        const windows = cred.windows.filter(
          (w) => w.kind === '5h' || w.kind === '7d' || w.kind === view.kind
        );
        const weekWindow = windows.find((w) => w.kind === '7d');
        const five = windows.find((w) => w.kind === '5h');
        const limit = absent.includes(view.kind)
          ? weekWindow
          : windows.find((w) => w.kind === view.kind);
        const scope = weekWindow?.reading?.scope;
        if (
          cred.windows.some(({ kind }) =>
            kind !== '5h' && kind !== '7d' && !kind.startsWith('7d_') && !kind.includes('@')
          ) ||
          windows.some(
            (w) => w.reading && w.reading.durationSeconds !== (w.kind === '5h' ? 5 * HOUR : WEEK) / 1000
          )
        ) return 'other_window';
        if (!weekWindow || !limit || !scope || scopes.has(scope) ||
          (!scheduled && !account?.counted) || (!five && !absent.includes('5h'))) return 'unread';
        for (const w of windows) {
          const coverage = w.reading?.coverage;
          if (!w.observedAtMs || w.confirming || (coverage !== 'measured' && coverage !== 'stale'))
            return 'unread';
          if ((w.stale || coverage === 'stale') && !(w.rolled && w.remaining === 1)) return 'unread';
        }
        const sharedWeek = model ? weekly.get(id) : [];
        const observedAtMs = Math.max(weekWindow.observedAtMs!, limit.observedAtMs!);
        const recorded = account?.observedAtMs ?? now;
        const newer = !scheduled && account && recorded > observedAtMs ? account : null;
        const newerWeek = !scheduled && shared && (shared.observedAtMs ?? 0) > weekWindow.observedAtMs!
          ? shared : null;
        const weeklyStock = newerWeek
          ? stock({
              ...weekWindow, rolled: false, remaining: newerWeek.left, resetAtMs: newerWeek.resetAtMs,
            }, now)
          : weekWindow;
        const weekReset = weeklyStock.resetAtMs;
        const weekLeft = weeklyStock.remaining;
        const own = newer
          ? stock({ ...limit, rolled: false, remaining: newer.left, resetAtMs: newer.resetAtMs }, now)
          : limit;
        const followsWeek = own.resetAtMs == null || sameReset(own.resetAtMs, weekReset);
        const reset = limit === weekWindow || followsWeek ? weekReset : own.resetAtMs;
        const rolled = weeklyStock.rolled || own.rolled;
        const refilled = weeklyStock.rolled && followsWeek && weekReset != null &&
          (newer?.observedAtMs ?? own.observedAtMs!) <= weekReset - WEEK;
        const ownLeft = limit === weekWindow ? weekLeft : refilled ? 1 : own.remaining;
        const left = Math.min(weekLeft, ownLeft);
        if (!scheduled && account?.counted && recorded >= observedAtMs && (account.plan !== plan ||
          (!rolled && recorded === observedAtMs && Math.abs(account.left - left) > 0.0001))) {
          return 'limit_changed';
        }
        if (!sharedWeek) return 'no_week';
        const use = modelUse?.get(id);
        if (model && ((!scheduled && use === undefined) || (provider === 'claude' && combined === null)))
          return 'no_reading';
        const readings = (account?.points ?? []).filter(([at]) => at >= lastLimit);
        const rate = combined ?? (model ? use ?? null : paceOf(readings, now, hours));
        if (rate === null || (model && rate === 0)) return 'no_pace';
        let points = account?.points ?? [];
        if (account && !scheduled && (observedAtMs > recorded || rolled)) {
          points = [...points.filter(([t]) => t < now), [now, left]];
          members.set(id, {
            ...account,
            points,
            left,
            observedAtMs: newer?.observedAtMs ?? observedAtMs,
            plan,
            resetAtMs: reset,
          });
        }
        const from = Math.max(
          cred.resume,
          scheduled ?? now,
          five?.remaining === 0 ? five.resetAtMs ?? Infinity : now,
          weekLeft === 0 ? weekReset ?? Infinity : now,
          ownLeft === 0 ? reset ?? Infinity : now
        );
        if (scheduled && from >= now + WEEK) return 'paused';
        if (scheduled) returns.set(id, { at: from, label: cred.label });
        scopes.add(scope);
        const observed = observedRate(readings);
        if (readings.length) rates.set(id, combined === null ? rate : use ?? observed);
        const perWeek = fivePerWeek(five, points.filter(([at]) => at >= lastLimit));
        const weekPerOwn = ownLeft > weekLeft && use && observed ? observed / use : 1;
        sims.push({
          id,
          pace: rate,
          week: sharedWeek,
          starts: scheduled ? from : now,
          until,
          ratio: perWeek && perWeek * weekPerOwn,
          left: ownLeft,
          resetAt: reset ?? Infinity,
          five: five?.remaining ?? 1,
          fiveAt: five?.resetAtMs ?? Infinity,
          from,
        });
        return null;
      };
      let firstReason: string | undefined;
      const named: string[] = [];
      for (const cred of included) {
        const excluded = add(cred);
        if (!excluded) continue;
        firstReason ??= excluded;
        if (excluded === firstReason) named.push(cred.id);
        returns.set(cred.id, { at: null, label: cred.label, reason: excluded });
      }
      if (!sims.length) return past(firstReason, named);
      const { points, waits, last } = simulate(sims, steps, model);
      if (!model) sims.forEach(({ id, week }) => weekly.set(id, week));
      const capacity = sims.filter((s) => s.starts === now).length;
      const deferred = !capacity && included.some((c) => inUse(c) && canReturn(c.access));
      const first = deferred ? Math.min(...sims.map((s) => s.starts)) : now;
      const expires = new Map(
        sims.filter((s) => s.until <= now + WEEK).map((s) => [s.id, s.until])
      );
      const end = Math.max(...sims.map((s) => s.until));
      // Losing access to the last account is distinct from spending all its quota.
      const empty = deferred ? null : points.find(([at, left]) => at < end && left === 0)?.[0] ?? null;
      const stop = deferred ? null : waits[0]?.start ?? (last < now + WEEK ? last : null);
      const start = points[0][1];
      const projection: QuotaPilotTimelinePace = {
        pace,
        points: deferred ? points.filter(([at]) => at >= first) : points,
        projection: {
          basis: combined !== null ? 'combined' : 'active',
          rates,
          ...(returns.size && { returns }),
          ...(expires.size && { expires }),
          ...(end <= now + WEEK && { untilMs: end }),
          pauses: deferred ? [] : waits.filter(({ start }) =>
            start > now && points.some(([at, left]) => at === start && left > 0)
          ),
        },
        burn: combined ?? measured?.burn ?? 0,
        emptyAtMs: stop,
        backAtMs: deferred ? null : waits[0]?.end ?? null,
        weekEmptyAtMs: empty,
        weekBackAtMs: empty === null ? null : waits.find((w) => w.end > empty)?.end ?? null,
        unknown: null,
        unknownAccounts: [],
      };
      const forecast = sims.map((s) => s.id);
      if (deferred) return { ...view, forecast, paces: [projection] };
      // The final historical point and the first projected point refer to the same accounts.
      const pooled = view.pooled.filter(([t]) => t < now);
      pooled.push([now, start, capacity]);
      return {
        ...view,
        pooled,
        left: start,
        capacity,
        accounts: view.accounts.map((a) => a.removed ? a : members.get(a.id)!),
        forecast,
        paces: [projection],
      };
    };
    // Resolve the shared week first without changing the order of the view buttons.
    const shared = week && project(week);
    const views = group.views.map((v) => v === week && shared ? shared : project(v));
    return { ...group, views };
  });
  return { ...history, providers };
}
