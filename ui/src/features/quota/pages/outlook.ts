/**
 * What the accounts of one provider mean for the person: who works now, how far that goes at the
 * present pace, and when the next one is back. The accounts serve in turn.
 * The pool can draw at the observed total pace or each account's last active pace.
 *
 * The simulation starts at the end of the timeline. Check its age before drawing a projection.
 */

import type {
  QuotaPilotCredential,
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
    });
    // Model and provider steps must coincide. End temporary access at the exact
    // instant, including when another account takes over between ten-minute ticks.
    const times = new Set(Array.from({ length: WEEK / STEP + 1 }, (_, i) => now + i * STEP));
    const addTime = (at: number | null) => {
      if (at && at > now && at < now + WEEK) times.add(at);
    };
    for (const cred of credentials) {
      addTime(cred.useUntilMs);
      const weekReset = cred.windows.find((w) => w.kind === '7d')?.resetAtMs ?? null;
      for (const w of cred.windows) {
        if (w.kind === '5h' || w.kind === '7d' || !sameReset(w.resetAtMs, weekReset)) {
          addTime(w.resetAtMs);
        }
      }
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
      const login = included.find((c) => c.use !== 'off' && cannotOf(c, provider)?.why === 'login');
      if (login) return past('login', [login.id]);
      if (measured?.unknown && measured.unknown !== 'plans_differ') {
        return past(measured.unknown, measured.unknownAccounts);
      }
      if (!snapshot || !view.pooled.length || Math.abs(Date.now() - now) > 15 * MIN) return past();
      const lastChange = (id: string) => {
        const marks = members.get(id)?.marks ?? [];
        const shared = model ? weekAccounts.get(id)?.marks ?? [] : [];
        return [...marks, ...shared].reduce((last, m) =>
          m.mark === 'limit' && m.atMs <= now ? Math.max(last, m.atMs) : last, 0);
      };
      const changed = included.filter((c) => c.use !== 'off' && lastChange(c.id) > since);
      if (changed.length) return past('limit_changed', changed.map((c) => c.id));
      const samePool = view.accounts.every((a) =>
        a.removed
          ? (a.untilMs ?? a.observedAtMs ?? now) <= since
          : included.some((c) => c.id === a.id)
      ) && included.every((c) => c.use === 'off' || members.has(c.id));
      const combined =
        provider === 'claude' && samePool && measured && measured.burn > 0 ? measured.burn : null;
      if (model && !samePool) return past('pool_changed');
      const sims: Sim[] = [];
      const scopes = new Set<string>();
      const rates = new Map<string, number>();
      const returns = new Map<string, { at: number | null; label: string }>();
      const add = (cred: QuotaPilotCredential): string | null => {
        const { id, absent, plan } = cred;
        const scheduled = cred.use === 'off' ? cred.useUntilMs : null;
        const temporary = cred.use === 'lent' || cred.use === 'filling';
        const until = temporary ? cred.useUntilMs ?? Infinity : Infinity;
        const account = members.get(id);
        const shared = weekAccounts.get(id);
        const lastLimit = lastChange(id);
        if (scheduled && lastLimit > since) return 'limit_changed';
        if (!account && !scheduled) return 'pool_changed';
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
        if ((!scheduled && (!account?.counted || !account.points.length)) || !weekWindow || !limit ||
          !scope || scopes.has(scope) || (!five && !absent.includes('5h')) || cred.readFailure ||
          windows.some((w) => w.stale || !w.observedAtMs || w.confirming ||
            w.reading?.coverage !== 'measured')) return 'unread';
        const cannot = cannotOf(cred, provider);
        if (cannot && (cannot.why === 'cooling' || cannot.why === 'rest') &&
          (cannot.until === null || cannot.until > now)) return 'paused';
        const sharedWeek = model ? weekly.get(id) : [];
        const observedAtMs = Math.max(weekWindow.observedAtMs!, limit.observedAtMs!);
        const recorded = account?.observedAtMs ?? now;
        const newer = !scheduled && account && recorded > observedAtMs ? account : null;
        const newerWeek = !scheduled && shared && (shared.observedAtMs ?? 0) > weekWindow.observedAtMs!
          ? shared : null;
        const weekReset = newerWeek ? newerWeek.resetAtMs : weekWindow.resetAtMs;
        const weekLeft = newerWeek?.left ?? weekWindow.remaining;
        const ownReset = newer ? newer.resetAtMs : limit.resetAtMs;
        const reset = limit === weekWindow || ownReset == null || sameReset(ownReset, weekReset)
          ? weekReset : ownReset;
        if ([reset, weekReset, five?.resetAtMs].some((at) => at != null && at <= now)) return 'unread';
        const snapshotLeft = limit === weekWindow ? weekLeft : Math.min(weekLeft, limit.remaining);
        if (!scheduled && account && recorded >= observedAtMs && (account.plan !== plan ||
          (recorded === observedAtMs && Math.abs(account.left - snapshotLeft) > 0.0001))) {
          return 'limit_changed';
        }
        if (!sharedWeek) return 'no_week';
        if (model && provider === 'claude' && !combined) return 'no_reading';
        const readings = (account?.points ?? []).filter(([at]) => at >= lastLimit);
        const rate = combined ?? paceOf(readings, now, hours);
        if (rate === null) return 'no_pace';
        const left = newer?.left ?? snapshotLeft;
        let points = account?.points ?? [];
        if (account && !scheduled && observedAtMs > recorded) {
          points = [...points.filter(([t]) => t < now), [now, left]];
          members.set(id, {
            ...account,
            points,
            left,
            observedAtMs,
            plan,
            resetAtMs: reset,
          });
        }
        const ownLeft = model && limit !== weekWindow && !newer ? limit.remaining : left;
        const from = Math.max(
          scheduled ?? now,
          five?.remaining === 0 ? five.resetAtMs ?? Infinity : now,
          weekLeft === 0 ? weekReset ?? Infinity : now,
          ownLeft === 0 ? reset ?? Infinity : now
        );
        if (scheduled && from >= now + WEEK) return 'paused';
        if (scheduled) returns.set(id, { at: from, label: cred.label });
        scopes.add(scope);
        if (readings.length) {
          rates.set(id, combined === null ? rate : readings.reduce((sum, [at, value], i, all) =>
            i > 0 && at > since && at <= now
              ? sum + Math.max(0, all[i - 1][1] - value)
              : sum, 0) / hours);
        }
        sims.push({
          id,
          pace: rate,
          week: sharedWeek,
          starts: scheduled ? from : now,
          until,
          ratio: fivePerWeek(five, points.filter(([at]) => at >= lastLimit)),
          left: ownLeft,
          resetAt: reset ?? Infinity,
          five: five?.remaining ?? 1,
          fiveAt: five?.resetAtMs ?? Infinity,
          from,
        });
        return null;
      };
      for (const cred of included) {
        if (cred.use === 'off') continue;
        const reason = add(cred);
        if (reason) return past(reason, [cred.id]);
      }
      if (!sims.length) return past();
      for (const cred of included) {
        if (cred.use === 'off' && add(cred)) returns.set(cred.id, { at: null, label: cred.label });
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
          ...(returns.size && { returns }),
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
      const capacity = sims.filter((s) => s.starts === now).length;
      pooled.push([now, start, capacity]);
      return {
        ...view,
        pooled,
        left: start,
        capacity,
        accounts: view.accounts.map((a) => a.removed ? a : members.get(a.id)!),
        forecast: sims.map((s) => s.id),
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
