/**
 * The Forecast view's chart as numbers: the points the keyboard walks, what each one says, the
 * stretches drawn read, not read or estimated, the paths and the axes. Times are unix
 * milliseconds; "left" is in parts of one account's window (1 is 100%).
 */

import type {
  QuotaPilotPace,
  QuotaPilotStretch,
  QuotaPilotTimeline,
  QuotaPilotTimelineMark,
  QuotaPilotTimelinePace,
  QuotaPilotTimelineView,
} from '@/types';

export const PACES: QuotaPilotPace[] = ['1h', '3h', '6h', '24h', '7d'];

/** The pace the view opens on. */
export const DEFAULT_PACE: QuotaPilotPace = '24h';

export const DAY_MS = 86_400_000;

/** A step series' value at `t`: its last point at or before `t`; null before the first. */
export function stepAt(points: number[][], t: number): number | null {
  let lo = 0;
  let hi = points.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found < 0 ? null : points[found][1];
}

export const paceOf = (view: QuotaPilotTimelineView, pace: QuotaPilotPace) =>
  view.paces.find((p) => p.pace === pace) ?? null;

/** When a provider's week runs out at the pace the view opens on; null when it lasts. */
export type Lasting = { weekEmptyAtMs: number | null; untilMs: number };

/** Each provider's week at the opening pace, for those with accounts to forecast. */
export function lastingOf(timeline: QuotaPilotTimeline | null): Record<string, Lasting> {
  const out: Record<string, Lasting> = {};
  timeline?.providers.forEach((p) => {
    const week = p.views.find((v) => v.kind === '7d');
    const run = week && week.forecast.length > 0 ? paceOf(week, DEFAULT_PACE) : null;
    if (run) out[p.provider] = { weekEmptyAtMs: run.weekEmptyAtMs, untilMs: timeline.untilMs };
  });
  return out;
}

/** After the week runs out, the first time the pace's pooled left is above nothing again. */
export function servesAgainOf(pace: QuotaPilotTimelinePace): number | null {
  const out = pace.weekEmptyAtMs;
  if (out === null) return null;
  return pace.points.find(([t, left]) => t > out && left > 0)?.[0] ?? null;
}

/** A point the chart's card can speak for: one the pool was at, or one the forecast reaches. */
export interface Stop {
  t: number;
  left: number;
  capacity: number;
  forecast: boolean;
  /** Its place among the pace's points, for a forecast stop. */
  row: number;
}

/**
 * The pool's points from where its line begins, the pool now, then the pace's forecast after now,
 * one per time: where the forecast has two at one time (a refill), the later one stands.
 */
export function stopsOf(
  view: QuotaPilotTimelineView,
  pace: QuotaPilotTimelinePace | null,
  now: number
): Stop[] {
  const stops: Stop[] = view.pooled
    .filter(([t]) => t >= view.sinceMs && t < now)
    .map(([t, left, capacity]) => ({ t, left, capacity, forecast: false, row: -1 }));
  const last = view.pooled[view.pooled.length - 1];
  if (!last) return stops;
  stops.push({ t: now, left: last[1], capacity: last[2], forecast: false, row: -1 });
  const points = pace?.points ?? [];
  points.forEach((p, row) => {
    if (p[0] <= now || points[row + 1]?.[0] === p[0]) return;
    stops.push({ t: p[0], left: p[1], capacity: view.forecast.length, forecast: true, row });
  });
  return stops;
}

/** The stop at now, where the card starts. */
export function nowStop(stops: Stop[], now: number): number {
  const index = stops.findIndex((s) => s.t >= now);
  return index >= 0 ? index : stops.length - 1;
}

/** The stop nearest `t`. */
export function nearestStop(stops: Stop[], t: number): number {
  let best = 0;
  stops.forEach((s, i) => {
    if (Math.abs(s.t - t) < Math.abs(stops[best].t - t)) best = i;
  });
  return best;
}

/**
 * Where a key moves the picked stop: one point with the arrows, a day with Page Up and Page Down,
 * the ends with Home and End. Null for any other key.
 */
export function stepStop(stops: Stop[], from: number, key: string): number | null {
  const last = stops.length - 1;
  if (last < 0) return null;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowUp':
      return Math.min(last, from + 1);
    case 'ArrowLeft':
    case 'ArrowDown':
      return Math.max(0, from - 1);
    case 'Home':
      return 0;
    case 'End':
      return last;
    case 'PageUp': {
      const t = stops[from].t + DAY_MS;
      const next = stops.findIndex((s) => s.t >= t);
      return next < 0 ? last : next;
    }
    case 'PageDown': {
      const t = stops[from].t - DAY_MS;
      let next = 0;
      stops.forEach((s, i) => {
        if (s.t <= t) next = i;
      });
      return next;
    }
    default:
      return null;
  }
}

export type Look = 'read' | 'unread' | 'estimated';

export interface Span {
  from: number;
  to: number;
  look: Look;
}

/**
 * [from, to] in stretches by how they are drawn: estimated where a model's week was spread over
 * its requests, unread where some account went without a reading, read elsewhere.
 */
export function spansOf(
  from: number,
  to: number,
  unread: QuotaPilotStretch[],
  estimated: QuotaPilotStretch[]
): Span[] {
  if (to <= from) return [];
  const cuts = new Set([from, to]);
  [...unread, ...estimated].forEach((s) => {
    if (s.fromMs > from && s.fromMs < to) cuts.add(s.fromMs);
    if (s.toMs > from && s.toMs < to) cuts.add(s.toMs);
  });
  const sorted = [...cuts].sort((a, b) => a - b);
  const inside = (list: QuotaPilotStretch[], a: number, b: number) =>
    list.some((s) => s.fromMs <= a && s.toMs >= b);
  const spans: Span[] = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const [a, b] = [sorted[i], sorted[i + 1]];
    const look: Look = inside(estimated, a, b)
      ? 'estimated'
      : inside(unread, a, b)
        ? 'unread'
        : 'read';
    const prev = spans[spans.length - 1];
    if (prev && prev.look === look) prev.to = b;
    else spans.push({ from: a, to: b, look });
  }
  return spans;
}

/** What the stop's time lies in: the forecast, a stretch not read (and how many were), an estimate. */
export function sourceOf(
  view: QuotaPilotTimelineView,
  stop: Stop,
  now: number
): { kind: 'forecast' | 'estimated' | 'read' } | { kind: 'unread'; read: number; of: number } {
  if (stop.forecast) return { kind: 'forecast' };
  // A reading ends a stretch at its time; one still open at now has not ended.
  const at = (s: QuotaPilotStretch) =>
    s.fromMs <= stop.t && (stop.t < s.toMs || (stop.t === now && s.toMs === now));
  if (view.estimated.some(at)) return { kind: 'estimated' };
  const unread = view.unread.find(at);
  return unread ? { kind: 'unread', read: unread.read, of: unread.of } : { kind: 'read' };
}

/** Each account's left at the stop: as last read before it, or as the forecast runs it. */
export function accountsAt(
  view: QuotaPilotTimelineView,
  pace: QuotaPilotTimelinePace | null,
  stop: Stop
): { id: string; label: string; left: number }[] {
  const labels = new Map(view.accounts.map((a) => [a.id, a.label]));
  if (stop.forecast && pace) {
    const point = pace.points[stop.row] ?? [];
    return view.forecast.map((id, i) => ({
      id,
      label: labels.get(id) ?? id,
      left: point[i + 2] ?? 0,
    }));
  }
  return view.accounts.flatMap((a) => {
    if (!a.counted || (a.untilMs !== null && stop.t >= a.untilMs)) return [];
    const left = stepAt(a.points, stop.t);
    return left === null ? [] : [{ id: a.id, label: a.label, left }];
  });
}

/** The forecast accounts whose quota comes back at the stop. */
export function refillsAt(
  view: QuotaPilotTimelineView,
  pace: QuotaPilotTimelinePace | null,
  stop: Stop
): string[] {
  if (!stop.forecast || !pace) return [];
  const point = pace.points[stop.row] ?? [];
  // The point before this stop's time: a refill drawn as two points at one time compares with the first.
  let before = stop.row - 1;
  while (before >= 0 && pace.points[before][0] === stop.t) before -= 1;
  const prev = pace.points[before];
  if (!prev) return [];
  const labels = new Map(view.accounts.map((a) => [a.id, a.label]));
  return view.forecast
    .filter((_, i) => (point[i + 2] ?? 0) > (prev[i + 2] ?? 0) + 1e-9)
    .map((id) => labels.get(id) ?? id);
}

export type AccountMark = QuotaPilotTimelineMark & { label: string };

/** Every account's resets in place within [from, to], in time order. */
export function marksIn(view: QuotaPilotTimelineView, from: number, to: number): AccountMark[] {
  return view.accounts
    .flatMap((a) => a.marks.map((m) => ({ ...m, label: a.label })))
    .filter((m) => m.atMs >= from && m.atMs <= to)
    .sort((a, b) => a.atMs - b.atMs);
}

/** The marks a stop speaks for: those since the stop before it. */
export function marksAt(view: QuotaPilotTimelineView, stops: Stop[], index: number): AccountMark[] {
  const stop = stops[index];
  if (!stop || stop.forecast) return [];
  const prev = stops[index - 1];
  return marksIn(view, prev ? prev.t + 1 : stop.t, stop.t);
}

/** The plans of the accounts that count, when they are not all the same. */
export function mixedPlans(view: QuotaPilotTimelineView): string[] {
  const plans = new Set(view.accounts.filter((a) => a.counted && a.plan).map((a) => a.plan));
  return plans.size > 1 ? [...plans].sort() : [];
}

/** The chart's frame: its size in pixels and what it spans. */
export interface Frame {
  width: number;
  height: number;
  pad: { top: number; right: number; bottom: number; left: number };
  from: number;
  to: number;
  max: number;
}

export const xOf = (f: Frame, t: number) =>
  f.pad.left + ((t - f.from) / Math.max(1, f.to - f.from)) * (f.width - f.pad.left - f.pad.right);

export const yOf = (f: Frame, v: number) =>
  f.pad.top + (1 - v / Math.max(1e-9, f.max)) * (f.height - f.pad.top - f.pad.bottom);

export const tOf = (f: Frame, x: number) =>
  f.from + ((x - f.pad.left) / Math.max(1, f.width - f.pad.left - f.pad.right)) * (f.to - f.from);

const r = (n: number) => Math.round(n * 10) / 10;

/**
 * A step series between `from` and `to` as an SVG path: level until the next point, then straight
 * up or down to it, a point at `to` included. Empty where the series has no value.
 */
export function stepPath(f: Frame, points: number[][], from: number, to: number): string {
  if (to <= from) return '';
  const start = stepAt(points, from);
  const inside = points.filter(([t]) => t > from && t <= to);
  if (start === null && inside.length === 0) return '';
  const [t0, v0] = start === null ? inside.shift()! : [from, start];
  if (t0 >= to) return '';
  let d = `M${r(xOf(f, t0))} ${r(yOf(f, v0))}`;
  inside.forEach(([t, v]) => {
    d += `H${r(xOf(f, t))}V${r(yOf(f, v))}`;
  });
  return `${d}H${r(xOf(f, to))}`;
}

/**
 * Where a label `width` pixels wide goes for a marker at (x, y): centred above it, below it where
 * the plot's top is too near, and moved in to stay inside the plot with its halo.
 */
export function labelAt(f: Frame, x: number, y: number, width: number): { x: number; y: number } {
  const half = width / 2 + 4;
  const lo = f.pad.left + half;
  const hi = f.width - f.pad.right - half;
  return {
    x: lo > hi ? (f.pad.left + f.width - f.pad.right) / 2 : Math.min(hi, Math.max(lo, x)),
    y: y - f.pad.top < 18 ? y + 16 : y - 9,
  };
}

/** The area under a step path, down to 0. */
export function areaPath(f: Frame, points: number[][], from: number, to: number): string {
  const line = stepPath(f, points, from, to);
  if (!line) return '';
  const startX = line.slice(1, line.indexOf(' '));
  return `${line}V${r(yOf(f, 0))}H${startX}Z`;
}

/** Points joined by straight lines. */
export function linePath(f: Frame, points: number[][], column = 1): string {
  return points
    .map((p, i) => `${i ? 'L' : 'M'}${r(xOf(f, p[0]))} ${r(yOf(f, p[column] ?? 0))}`)
    .join('');
}

/** The top of the percent axis and its ticks: whole accounts, at most five ticks. */
export function percentTicks(capacity: number): { max: number; ticks: number[] } {
  if (capacity <= 1) return { max: 1, ticks: [0, 0.5, 1] };
  const step = Math.ceil(capacity / 4);
  const max = Math.ceil(capacity / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= max; v += step) ticks.push(v);
  return { max, ticks };
}

/** Local midnights within [from, to], spaced at least `minGap` pixels apart. */
export function dayTicks(f: Frame, minGap = 52): number[] {
  const first = new Date(f.from);
  first.setHours(24, 0, 0, 0);
  const days: number[] = [];
  for (const d = first; d.getTime() <= f.to; d.setDate(d.getDate() + 1)) days.push(d.getTime());
  const perDay = (f.width - f.pad.left - f.pad.right) / Math.max(1, (f.to - f.from) / DAY_MS);
  const every = Math.max(1, Math.ceil(minGap / Math.max(1, perDay)));
  return days.filter((_, i) => i % every === 0);
}
