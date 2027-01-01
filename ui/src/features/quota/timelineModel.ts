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

export const startsLater = (run: QuotaPilotTimelinePace | null, now: number) =>
  !!run?.projection && run.points[0]?.[0] > now;

/**
 * When a provider's week runs out at the pace the view opens on; null when it lasts. Unknown when
 * the readings cannot carry that pace on: then neither is claimed.
 */
export type Lasting = {
  forecast?: Set<string>;
  weekEmptyAtMs: number | null;
  untilMs: number;
  temporary?: true;
  unknown?: true;
};

/**
 * Each provider's weekly windows at the opening pace, by provider then window kind (`7d`,
 * `7d_fable`), for those with accounts to forecast or an account the forecast is missing.
 */
export function lastingOf(
  timeline: QuotaPilotTimeline | null
): Record<string, Record<string, Lasting>> {
  const out: Record<string, Record<string, Lasting>> = {};
  timeline?.providers.forEach((p) =>
    p.views.forEach((view) => {
      const run = paceOf(view, DEFAULT_PACE);
      if (run && (view.forecast.length > 0 || (run.unknown && run.unknown !== 'no_reading')))
        (out[p.provider] ??= {})[view.kind] = {
          ...(run.projection && { forecast: new Set(view.forecast) }),
          weekEmptyAtMs: run.weekEmptyAtMs,
          untilMs: run.projection?.untilMs ?? timeline.untilMs,
          ...(run.projection?.untilMs && { temporary: true as const }),
          ...(run.unknown || startsLater(run, timeline.toMs) ? { unknown: true as const } : {}),
        };
    })
  );
  return out;
}

/** The codes of a pace with no forecast that this page words; any other reads as unknown alone. */
export const UNKNOWN_CODES = [
  'other_window',
  'unread',
  'no_reading',
  'plans_differ',
  'limit_changed',
  'flat',
  'paused',
  'no_pace',
  'login',
  'pool_changed',
  'no_week',
] as const;

/** The labels of the accounts a pace with no forecast names, as the view lists them. */
export function unknownLabels(
  view: QuotaPilotTimelineView,
  pace: QuotaPilotTimelinePace,
  rows: readonly { key: string; label: string }[] = []
): string[] {
  const labels = new Map(view.accounts.map((a) => [a.id, a.label]));
  return pace.unknownAccounts.map(
    (id) => labels.get(id) ?? rows.find((row) => row.key === id)?.label ?? '•••'
  );
}

function availableAt(pace: QuotaPilotTimelinePace | null, id: string, at: number) {
  const projection = pace?.projection;
  return at >= (projection?.returns?.get(id)?.at ?? 0) &&
    at < (projection?.expires?.get(id) ?? Infinity);
}

export function forecastCapacity(
  view: QuotaPilotTimelineView,
  pace: QuotaPilotTimelinePace | null,
  at: number
) {
  return view.forecast.filter((id) => availableAt(pace, id, at)).length;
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
    const capacity = forecastCapacity(view, pace, p[0]);
    stops.push({ t: p[0], left: p[1], capacity, forecast: true, row });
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
  if (pace && (stop.forecast || (pace.projection && stop.t === pace.points[0]?.[0]))) {
    const point = pace.points[stop.forecast ? stop.row : 0] ?? [];
    return view.forecast.flatMap((id, i) => {
      if (!availableAt(pace, id, stop.t)) return [];
      const label = labels.get(id) ?? pace.projection?.returns?.get(id)?.label ?? '•••';
      return [{ id, label, left: point[i + 2] ?? 0 }];
    });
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
    .filter((id, i) => availableAt(pace, id, stop.t) && availableAt(pace, id, prev[0]) &&
      (point[i + 2] ?? 0) > (prev[i + 2] ?? 0) + 1e-9)
    .map((id) => labels.get(id) ?? pace.projection?.returns?.get(id)?.label ?? '•••');
}

/**
 * When the pool serves again after a stop where it stops: the first time no account can serve, or
 * the week running out. Null at any other stop, and when it does not before the forecast ends.
 */
export function servesAgainAt(pace: QuotaPilotTimelinePace | null, stop: Stop): number | null {
  if (!pace) return null;
  if (stop.t === pace.emptyAtMs) return pace.backAtMs;
  if (stop.t === pace.weekEmptyAtMs) return pace.weekBackAtMs;
  return null;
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
 * A step series between `from` and `to` as the corners of its line, in pixels: level until the next
 * point, then straight up or down to it, a point at `to` included. Empty where the series has no
 * value.
 */
export function stepPoints(f: Frame, points: number[][], from: number, to: number): number[][] {
  if (to <= from) return [];
  const start = stepAt(points, from);
  const inside = points.filter(([t]) => t > from && t <= to);
  if (start === null && inside.length === 0) return [];
  const [t0, v0] = start === null ? inside.shift()! : [from, start];
  if (t0 >= to) return [];
  const corners = [[r(xOf(f, t0)), r(yOf(f, v0))]];
  inside.forEach(([t, v]) => {
    corners.push([r(xOf(f, t)), corners[corners.length - 1][1]], [r(xOf(f, t)), r(yOf(f, v))]);
  });
  corners.push([r(xOf(f, to)), corners[corners.length - 1][1]]);
  return corners;
}

/** A step line's corners as an SVG path: each corner after the first is level, then up or down. */
export const stepD = (corners: number[][]) =>
  corners.map(([x, y], i) => (i === 0 ? `M${x} ${y}` : i % 2 ? `H${x}` : `V${y}`)).join('');

/** A step series between `from` and `to` as an SVG path. */
export const stepPath = (f: Frame, points: number[][], from: number, to: number) =>
  stepD(stepPoints(f, points, from, to));

/** A rectangle on the chart, in pixels. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Whether the segment from `a` to `b` passes through the box (Liang-Barsky clipping). */
function crosses(box: Box, [x1, y1]: number[], [x2, y2]: number[]): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  let lo = 0;
  let hi = 1;
  const sides = [
    [-dx, x1 - box.x],
    [dx, box.x + box.width - x1],
    [-dy, y1 - box.y],
    [dy, box.y + box.height - y1],
  ];
  for (const [p, q] of sides) {
    if (p === 0) {
      if (q < 0) return false;
    } else if (p < 0) lo = Math.max(lo, q / p);
    else hi = Math.min(hi, q / p);
    if (lo > hi) return false;
  }
  return true;
}

/** Whether a line, its corners running left to right, passes through the box. */
function hits(box: Box, line: number[][]): boolean {
  // Skip to the first segment that reaches the box's left edge.
  let lo = 0;
  let hi = line.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (line[mid + 1][0] < box.x) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < line.length - 1 && line[i][0] <= box.x + box.width; i += 1) {
    if (crosses(box, line[i], line[i + 1])) return true;
  }
  return false;
}

/** The space a label keeps from every line and mark around it. */
export const LABEL_GAP = 5;

/**
 * Where a label `width` by `height` pixels goes for a marker at (x, y): the place inside the plot
 * nearest the marker, above it rather than below and centred rather than aside, that keeps
 * LABEL_GAP from every line (each a list of corners running left to right) and every box. A label
 * of the week ahead keeps right of `ahead`, now's x, by preference: a place across it wins when it
 * is more than 40 px nearer the marker than the nearest clear place right of it, and one over the
 * past only when nothing else is clear. Where the plot has no such place, centred above the marker.
 */
export function placeLabel(
  f: Frame,
  x: number,
  y: number,
  width: number,
  height: number,
  lines: number[][][],
  boxes: Box[],
  ahead = f.pad.left
): Box {
  const [left, right] = [f.pad.left, f.width - f.pad.right];
  const [top, bottom] = [f.pad.top, f.height - f.pad.bottom];
  const free = (b: Box) => {
    const room = {
      x: b.x - LABEL_GAP,
      y: b.y - LABEL_GAP,
      width: b.width + 2 * LABEL_GAP,
      height: b.height + 2 * LABEL_GAP,
    };
    return !boxes.some((o) => overlaps(room, o)) && !lines.some((l) => hits(room, l));
  };
  const places: { box: Box; cost: number }[] = [];
  for (let bx = left; bx + width <= right; bx += 3) {
    for (let by = top; by + height <= bottom; by += 2) {
      const dx = Math.max(bx - x, 0, x - bx - width);
      const dy = Math.max(by - y, 0, y - by - height);
      const behind = bx >= ahead ? 0 : bx + width > ahead ? 40 : 1000;
      const cost =
        Math.hypot(dx, dy) + (by > y ? 6 : 0) + Math.abs(bx + width / 2 - x) * 0.05 + behind;
      places.push({ box: { x: bx, y: by, width, height }, cost });
    }
  }
  places.sort((a, b) => a.cost - b.cost);
  const found = places.find((p) => free(p.box));
  if (found) return found.box;
  const bx = Math.min(Math.max(x - width / 2, left), Math.max(left, right - width));
  return { x: bx, y: Math.max(top, y - 8 - height), width, height };
}

/**
 * A vertical line at `x` from `y1` down to `y2` as the stretches drawn of it: broken, with
 * LABEL_GAP either side, where it would run through the label.
 */
export function around(x: number, y1: number, y2: number, label: Box | null): number[][] {
  if (!label || x <= label.x - LABEL_GAP || x >= label.x + label.width + LABEL_GAP)
    return [[y1, y2]];
  return [
    [y1, Math.min(y2, label.y - LABEL_GAP)],
    [Math.max(y1, label.y + label.height + LABEL_GAP), y2],
  ].filter(([a, b]) => b > a);
}

/** The area under a step path, down to 0. */
export function areaPath(f: Frame, points: number[][], from: number, to: number): string {
  const line = stepPath(f, points, from, to);
  if (!line) return '';
  const startX = line.slice(1, line.indexOf(' '));
  return `${line}V${r(yOf(f, 0))}H${startX}Z`;
}

/** Points joined by straight lines, as corners in pixels. */
export const linePoints = (f: Frame, points: number[][]) =>
  points.map((p) => [r(xOf(f, p[0])), r(yOf(f, p[1]))]);

/** Corners joined by straight lines, as an SVG path. */
export const lineD = (corners: number[][]) =>
  corners.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join('');

/** The percent axis: every account full at the top, half of it, and nothing. */
export function percentTicks(capacity: number): { max: number; ticks: number[] } {
  const max = Math.max(1, capacity);
  return { max, ticks: [0, max / 2, max] };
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
