import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import {
  QuotaForecastView,
  type QuotaForecastViewProps,
} from '@/features/quota/components/QuotaForecast';
import { QuotaLedgerView } from '@/features/quota/components/QuotaLedger';
import {
  DAY_MS,
  LABEL_GAP,
  accountsAt,
  around,
  dayTicks,
  lastingOf,
  marksAt,
  nowStop,
  paceOf,
  percentTicks,
  placeLabel,
  refillsAt,
  servesAgainAt,
  sourceOf,
  spansOf,
  stepAt,
  stepPath,
  stepStop,
  stopsOf,
  type Box,
  type Frame,
} from '@/features/quota/timelineModel';
import { formatDayTime } from '@/features/quota/usageFormat';
import { submitKey } from '@/services/api/client';
import {
  QUOTA_PILOT_TIMELINE_PATH,
  normalizeQuotaPilotSnapshot,
  normalizeQuotaPilotTimeline,
  quotaPilotApi,
} from '@/services/api/quotaPilot';
import type { QuotaPilotTimeline, QuotaPilotTimelinePace } from '@/types';
import { NOW_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';
import { mount, withDom } from './setup/dom';

const NOW = Date.UTC(2026, 11, 12, 12, 0);
const H = 3_600_000;
const A = 'claude-a@example.com.json';
const B = 'claude-b@example.com.json';
const C = 'claude-c@example.com.json';

// The plugin's timeline document: a holds a reset in place a day ago; b came twelve hours ago; c
// left the proxy two days ago after a limit change; a night went partly unread. Fable's week is
// known for every account only from twelve hours ago, estimated until two hours ago.
const rawTimeline = {
  range: '7d',
  from: NOW - 7 * DAY_MS,
  to: NOW,
  until: NOW + 7 * DAY_MS,
  providers: [
    {
      provider: 'claude',
      views: [
        {
          kind: '7d',
          since: NOW - 7 * DAY_MS,
          left: 1.2,
          capacity: 2,
          // Out of order, as a careless writer might send it: read in time order.
          pooled: [
            [NOW - 6 * DAY_MS, 1.3, 2],
            [NOW - 7 * DAY_MS, 1.5, 2],
            [NOW - 2.5 * DAY_MS, 1.4, 2],
            [NOW - DAY_MS, 1.5, 1],
            [NOW - 2 * H, 1.2, 2],
          ],
          unread: [{ from: NOW - 3 * DAY_MS, to: NOW - 2 * DAY_MS, read: 1, of: 2 }],
          estimated: [],
          accounts: [
            {
              id: A,
              label: 'a•••',
              plan: 'max',
              counted: true,
              left: 0.7,
              reset_at: NOW + 2 * DAY_MS,
              points: [
                [NOW - 7 * DAY_MS, 0.8],
                [NOW - DAY_MS, 1],
                [NOW - 2 * H, 0.7],
              ],
              marks: [{ t: NOW - DAY_MS, mark: 'reset', before: 0.5, after: 1 }],
            },
            {
              id: B,
              label: 'b•••',
              plan: 'max',
              counted: true,
              left: 0.5,
              reset_at: NOW + 6 * DAY_MS,
              points: [
                [NOW - 12 * H, 0.6],
                [NOW - H / 2, 0.5],
              ],
              marks: [],
            },
            {
              id: C,
              label: 'c•••',
              plan: 'pro',
              removed: true,
              until: NOW - 2 * DAY_MS,
              counted: true,
              left: 0.1,
              points: [
                [NOW - 6 * DAY_MS, 0.3],
                [NOW - 2 * DAY_MS, 0.1],
              ],
              marks: [{ t: NOW - 3 * DAY_MS, mark: 'limit', before: 0.2, after: 0.4 }],
            },
          ],
          forecast: [A, B],
          paces: [
            {
              pace: '24h',
              burn: 0.1,
              empty_at: NOW + 132 * H,
              back_at: NOW + 144 * H,
              week_empty_at: NOW + 132 * H,
              week_back_at: NOW + 144 * H,
              points: [
                [NOW, 1.2, 0.7, 0.5],
                [NOW + 48 * H, 0.4, 0, 0.4],
                [NOW + 48 * H, 1.4, 1, 0.4],
                [NOW + 132 * H, 0, 0, 0],
                [NOW + 144 * H, 0, 0, 0],
                [NOW + 144 * H, 1, 0, 1],
                [NOW + 168 * H, 0.9, 0, 0.9],
              ],
            },
            {
              pace: '1h',
              burn: 0,
              points: [
                [NOW, 1.2, 0.7, 0.5],
                [NOW + 168 * H, 1.2, 0.7, 0.5],
              ],
            },
            { pace: 'fortnight', burn: 1, points: [] },
          ],
        },
        {
          kind: '7d_fable',
          since: NOW - 12 * H,
          left: 0.85,
          capacity: 2,
          pooled: [
            [NOW - 12 * H, 0.9, 2],
            [NOW - 2 * H, 0.85, 2],
          ],
          unread: [],
          estimated: [{ from: NOW - 12 * H, to: NOW - 2 * H }],
          accounts: [],
          forecast: [],
          paces: [],
        },
      ],
    },
  ],
};

const timeline = normalizeQuotaPilotTimeline(rawTimeline) as QuotaPilotTimeline;
const week = timeline.providers[0].views[0];
const fable = timeline.providers[0].views[1];
const run = paceOf(week, '24h');
const stops = stopsOf(week, run, NOW);
const stopAt = (t: number) => stops.findIndex((s) => s.t === t);

// The same week with only its 24-hour pace, as given.
const withPace = (
  pace: Omit<QuotaPilotTimelinePace, 'unknown' | 'unknownAccounts'> &
    Partial<Pick<QuotaPilotTimelinePace, 'unknown' | 'unknownAccounts'>>
): QuotaPilotTimeline => ({
  ...timeline,
  providers: [
    {
      ...timeline.providers[0],
      views: [{ ...week, paces: [{ unknown: null, unknownAccounts: [], ...pace }] }],
    },
  ],
});

// A 5-hour window stalls the pool from two hours on until it refills at two and a half, while the
// week keeps quota left past the forecast's end.
const stall = withPace({
  pace: '24h',
  burn: 0.1,
  emptyAtMs: NOW + 2 * H,
  backAtMs: NOW + 2.5 * H,
  weekEmptyAtMs: null,
  weekBackAtMs: null,
  points: [
    [NOW, 1.2, 0.7, 0.5],
    [NOW + 2 * H, 1.1, 0.6, 0.5],
    [NOW + 2.5 * H, 1.1, 0.6, 0.5],
    [NOW + 168 * H, 0.5, 0.2, 0.3],
  ],
});

// Every week is used up now; a's refills in two hours while its 5-hour window, used up too, refills
// only in four: no account can serve until then.
const besideFive = withPace({
  pace: '24h',
  burn: 0.1,
  emptyAtMs: NOW,
  backAtMs: NOW + 4 * H,
  weekEmptyAtMs: NOW,
  weekBackAtMs: NOW + 4 * H,
  points: [
    [NOW, 0, 0, 0],
    [NOW + 2 * H, 0, 0, 0],
    [NOW + 2 * H, 1, 1, 0],
    [NOW + 4 * H, 1, 1, 0],
    [NOW + 168 * H, 0.6, 0.6, 0],
  ],
});

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('timeline document', () => {
  test('is read in time order, with each account, mark and pace as the page uses them', () => {
    expect(timeline.untilMs).toBe(NOW + 7 * DAY_MS);
    expect(week.pooled.map((p) => p[0])).toEqual(
      [7, 6, 2.5, 1].map((d) => NOW - d * DAY_MS).concat(NOW - 2 * H)
    );
    const c = week.accounts[2];
    expect(c).toMatchObject({ removed: true, untilMs: NOW - 2 * DAY_MS, plan: 'pro' });
    expect(week.accounts[0].marks).toEqual([
      { atMs: NOW - DAY_MS, mark: 'reset', before: 0.5, after: 1 },
    ]);
    expect(week.unread).toEqual([
      { fromMs: NOW - 3 * DAY_MS, toMs: NOW - 2 * DAY_MS, read: 1, of: 2 },
    ]);
    // A pace the page does not know is left out; one that lasts has no empty time.
    expect(week.paces.map((p) => p.pace)).toEqual(['24h', '1h']);
    expect(run).toMatchObject({
      emptyAtMs: NOW + 132 * H,
      backAtMs: NOW + 144 * H,
      weekEmptyAtMs: NOW + 132 * H,
      weekBackAtMs: NOW + 144 * H,
    });
    expect(paceOf(week, '1h')).toMatchObject({
      emptyAtMs: null,
      backAtMs: null,
      weekEmptyAtMs: null,
      weekBackAtMs: null,
    });
    expect(fable.estimated).toEqual([{ fromMs: NOW - 12 * H, toMs: NOW - 2 * H }]);
  });

  test('is refused when it is not a timeline', () => {
    expect(normalizeQuotaPilotTimeline({ range: '7d' })).toBeNull();
    expect(normalizeQuotaPilotTimeline('nope')).toBeNull();
  });
});

describe('timeline API', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('asks the management route for the range picked', async () => {
    submitKey('k1');
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ ...rawTimeline, range: '14d' }), { status: 200 });
    }) as typeof fetch;
    const read = await quotaPilotApi.getTimeline('14d');
    expect(urls).toEqual([`${QUOTA_PILOT_TIMELINE_PATH}?range=14d`]);
    expect(QUOTA_PILOT_TIMELINE_PATH).toBe('/v0/management/quota-pilot/timeline');
    expect(read.range).toBe('14d');
  });
});

describe('timeline chart model', () => {
  test('a step series holds each value until the next point', () => {
    const points = [
      [10, 1],
      [20, 2],
    ];
    expect([5, 10, 15, 20, 99].map((t) => stepAt(points, t))).toEqual([null, 1, 1, 2, 2]);
  });

  test('the stops are the past points, now, then the forecast, the later of two at one time', () => {
    expect(stops.map((s) => [(s.t - NOW) / H, s.left, s.forecast])).toEqual([
      [-168, 1.5, false],
      [-144, 1.3, false],
      [-60, 1.4, false],
      [-24, 1.5, false],
      [-2, 1.2, false],
      [0, 1.2, false],
      [48, 1.4, true],
      [132, 0, true],
      [144, 1, true],
      [168, 0.9, true],
    ]);
    // The card starts at now, and a forecast stop counts the accounts the forecast runs.
    expect(nowStop(stops, NOW)).toBe(5);
    expect(stops[stopAt(NOW + 48 * H)].capacity).toBe(2);
  });

  test('the keys walk a point, a day, or to either end', () => {
    const now = nowStop(stops, NOW);
    expect(stepStop(stops, now, 'ArrowRight')).toBe(now + 1);
    expect(stepStop(stops, now, 'ArrowLeft')).toBe(now - 1);
    expect(stepStop(stops, 0, 'ArrowLeft')).toBe(0);
    expect(stepStop(stops, now, 'Home')).toBe(0);
    expect(stepStop(stops, now, 'End')).toBe(stops.length - 1);
    // A day on from now is the first stop at or after it; a day back, the last at or before it.
    expect(stepStop(stops, now, 'PageUp')).toBe(stopAt(NOW + 48 * H));
    expect(stepStop(stops, now, 'PageDown')).toBe(stopAt(NOW - DAY_MS));
    expect(stepStop(stops, now, 'Enter')).toBeNull();
  });

  test('a stop says where its figure came from', () => {
    const source = (t: number) => sourceOf(week, stops[stopAt(t)], NOW);
    expect(source(NOW - 6 * DAY_MS)).toEqual({ kind: 'read' });
    expect(source(NOW - 2.5 * DAY_MS)).toEqual({ kind: 'unread', read: 1, of: 2 });
    expect(source(NOW + 48 * H)).toEqual({ kind: 'forecast' });
    // A stretch still open at now leaves now unread.
    const open = { ...week, unread: [{ fromMs: NOW - H, toMs: NOW, read: 1, of: 2 }] };
    expect(sourceOf(open, stops[stopAt(NOW)], NOW)).toEqual({ kind: 'unread', read: 1, of: 2 });
    // A stretch begins just after the reading before it, as the plugin tells it: that one was read.
    const opening = stops[stopAt(NOW - 6 * DAY_MS)];
    const after = {
      ...week,
      unread: [{ fromMs: opening.t + 1, toMs: opening.t + 10 * H, read: 0, of: 1 }],
    };
    expect(sourceOf(after, opening, NOW)).toEqual({ kind: 'read' });
    const fableStops = stopsOf(fable, null, NOW);
    expect(sourceOf(fable, fableStops[0], NOW)).toEqual({ kind: 'estimated' });
  });

  test("a stop names each account's left, and the resets since the stop before", () => {
    const at = (t: number) =>
      accountsAt(week, run, stops[stopAt(t)]).map((a) => `${a.label} ${a.left}`);
    // c counts until its last line; b only from its first reading.
    expect(at(NOW - 6 * DAY_MS)).toEqual(['a••• 0.8', 'c••• 0.3']);
    expect(at(NOW - DAY_MS)).toEqual(['a••• 1']);
    expect(at(NOW + 48 * H)).toEqual(['a••• 1', 'b••• 0.4']);
    // At c's last line the pool drops it, and so does the list.
    const pooled = [...week.pooled, [NOW - 2 * DAY_MS, 0.8, 1] as [number, number, number]];
    const gone = { ...week, pooled: pooled.sort((p, q) => p[0] - q[0]) };
    const goneStops = stopsOf(gone, run, NOW);
    const until = goneStops.find((s) => s.t === NOW - 2 * DAY_MS)!;
    expect(accountsAt(gone, run, until).map((a) => `${a.label} ${a.left}`)).toEqual(['a••• 0.8']);
    const marks = (t: number) => marksAt(week, stops, stopAt(t)).map((m) => `${m.label} ${m.mark}`);
    expect(marks(NOW - 6 * DAY_MS)).toEqual([]);
    expect(marks(NOW - 2.5 * DAY_MS)).toEqual(['c••• limit']);
    expect(marks(NOW - DAY_MS)).toEqual(['a••• reset']);
    expect(refillsAt(week, run, stops[stopAt(NOW + 48 * H)])).toEqual(['a•••']);
    expect(refillsAt(week, run, stops[stopAt(NOW + 144 * H)])).toEqual(['b•••']);
    expect(refillsAt(week, run, stops[stopAt(NOW + 132 * H)])).toEqual([]);
  });

  test('stretches are drawn estimated over unread over read, each merged', () => {
    const spans = spansOf(
      0,
      100,
      [
        { fromMs: 10, toMs: 30 },
        { fromMs: 30, toMs: 40 },
        { fromMs: 60, toMs: 90 },
      ],
      [{ fromMs: 70, toMs: 120 }]
    );
    expect(spans).toEqual([
      { from: 0, to: 10, look: 'read' },
      { from: 10, to: 40, look: 'unread' },
      { from: 40, to: 60, look: 'read' },
      { from: 60, to: 70, look: 'unread' },
      { from: 70, to: 100, look: 'estimated' },
    ]);
  });

  test('a step path goes level to each point, then up or down to it', () => {
    const f: Frame = {
      width: 120,
      height: 110,
      pad: { top: 0, right: 0, bottom: 10, left: 20 },
      from: 0,
      to: 100,
      max: 2,
    };
    const points = [
      [0, 2],
      [50, 1],
    ];
    expect(stepPath(f, points, 0, 100)).toBe('M20 0H70V50H120');
    // A path that ends at a point steps to it, so the stretch after starts where it left off.
    expect(stepPath(f, points, 0, 50)).toBe('M20 0H70V50H70');
    expect(stepPath(f, points, 60, 100)).toBe('M80 50H120');
    expect(stepPath(f, [[50, 1]], 0, 100)).toBe('M70 50H120');
    expect(stepPath(f, [[50, 1]], 0, 50)).toBe('');
    expect(stepPath(f, [], 0, 100)).toBe('');
    // An account gone before the stretch begins draws nothing, not a line back to it.
    expect(stepPath(f, points, 60, 30)).toBe('');
    expect(stepPath(f, points, 60, 60)).toBe('');
  });

  test('the percent axis reads every account full, half of it, and nothing', () => {
    expect(percentTicks(1)).toEqual({ max: 1, ticks: [0, 0.5, 1] });
    expect(percentTicks(3)).toEqual({ max: 3, ticks: [0, 1.5, 3] });
    expect(percentTicks(7)).toEqual({ max: 7, ticks: [0, 3.5, 7] });
  });

  test('the day axis keeps its labels apart on a narrow chart', () => {
    const frame = (width: number): Frame => ({
      width,
      height: 200,
      pad: { top: 0, right: 0, bottom: 0, left: 0 },
      from: NOW - 7 * DAY_MS,
      to: NOW + 7 * DAY_MS,
      max: 1,
    });
    const wide = dayTicks(frame(1400));
    expect(wide).toHaveLength(14);
    expect(new Date(wide[0]).getUTCHours()).toBe(0);
    expect(dayTicks(frame(300))).toEqual(wide.filter((_, i) => i % 3 === 0));
  });

  test('mixed plans retain the pooled balance', () => {
    const accounts = week.accounts.map((a) => (a.id === B ? { ...a, plan: 'pro' } : a));
    const mixed = { ...week, accounts };
    const shown = {
      ...timeline,
      providers: [{ ...timeline.providers[0], views: [mixed, ...timeline.providers[0].views.slice(1)] }],
    };
    const markup = renderToStaticMarkup(
      createElement(QuotaForecastView, {
        ...props,
        state: { status: 'ready', timeline: shown, failure: null, latest: shown },
      })
    );
    expect(markup).toContain('120%');
    expect(markup).not.toContain('Different plans');
    expect(renderToStaticMarkup(createElement(QuotaForecastView, props))).not.toContain('Plans · ');
  });

  test("the Ledger learns when each provider's weekly windows run out at the opening pace", () => {
    expect(lastingOf(timeline)).toEqual({
      claude: { '7d': { weekEmptyAtMs: NOW + 132 * H, untilMs: NOW + 7 * DAY_MS } },
    });
    // A 5-hour window that stops every account is not the week running out.
    expect(lastingOf(stall)).toEqual({
      claude: { '7d': { weekEmptyAtMs: null, untilMs: NOW + 7 * DAY_MS } },
    });
    // Fable's week, once it has accounts to forecast, is told apart from the provider's week.
    const fableRun = { pace: '24h', burn: 0.05, week_empty_at: NOW + 17 * H, points: [] };
    const both = normalizeQuotaPilotTimeline({
      ...rawTimeline,
      providers: [
        {
          provider: 'claude',
          views: [
            rawTimeline.providers[0].views[0],
            { ...rawTimeline.providers[0].views[1], forecast: [A], paces: [fableRun] },
          ],
        },
      ],
    });
    expect(lastingOf(both)).toEqual({
      claude: {
        '7d': { weekEmptyAtMs: NOW + 132 * H, untilMs: NOW + 7 * DAY_MS },
        '7d_fable': { weekEmptyAtMs: NOW + 17 * H, untilMs: NOW + 7 * DAY_MS },
      },
    });
    expect(lastingOf(null)).toEqual({});
  });

  test('a stop where the pool stops serving says when it serves again', () => {
    const at = (t: number) => servesAgainAt(run, stops[stopAt(t)]);
    expect(at(NOW + 132 * H)).toBe(NOW + 144 * H);
    expect(at(NOW + 48 * H)).toBeNull();
    expect(at(NOW)).toBeNull();
    // A 5-hour stall first, then the week running out: each says its own.
    const later: QuotaPilotTimelinePace = {
      ...run!,
      emptyAtMs: NOW + 48 * H,
      backAtMs: NOW + 50 * H,
      weekEmptyAtMs: NOW + 132 * H,
      weekBackAtMs: null,
    };
    const laterStops = stopsOf(week, later, NOW);
    const laterStop = (t: number) => laterStops.find((s) => s.t === t)!;
    expect(servesAgainAt(later, laterStop(NOW + 48 * H))).toBe(NOW + 50 * H);
    expect(servesAgainAt(later, laterStop(NOW + 132 * H))).toBeNull();
    expect(servesAgainAt(null, stops[0])).toBeNull();
  });
});

describe('the label where the pool stops serving', () => {
  const frame = (width: number): Frame => ({
    width,
    height: 232,
    pad: { top: 20, right: 14, bottom: 24, left: 42 },
    from: 0,
    to: 100,
    max: 1,
  });
  // Every half pixel along each line, checked against the box and the gap around it: a check
  // that shares nothing with how the label finds its place.
  const touches = (box: Box, lines: number[][][]) =>
    lines.some((line) =>
      line.slice(1).some(([x2, y2], i) => {
        const [x1, y1] = line[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 2));
        for (let k = 0; k <= steps; k += 1) {
          const x = x1 + ((x2 - x1) * k) / steps;
          const y = y1 + ((y2 - y1) * k) / steps;
          const inX = x > box.x - LABEL_GAP && x < box.x + box.width + LABEL_GAP;
          if (inX && y > box.y - LABEL_GAP && y < box.y + box.height + LABEL_GAP) return true;
        }
        return false;
      })
    );
  const inPlot = (f: Frame, box: Box) =>
    box.x >= f.pad.left &&
    box.x + box.width <= f.width - f.pad.right &&
    box.y >= f.pad.top &&
    box.y + box.height <= f.height - f.pad.bottom;
  const dot = (x: number, y: number): Box => ({ x: x - 5, y: y - 5, width: 10, height: 10 });
  const apart = (a: Box, b: Box) =>
    a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  const gapTo = (box: Box, x: number, y: number) =>
    Math.hypot(
      Math.max(box.x - x, 0, x - box.x - box.width),
      Math.max(box.y - y, 0, y - box.y - box.height)
    );

  test('keeps off the line falling into the marker and the refill beside it, and stays near', () => {
    const f = frame(720);
    // The 0.2.4 picture: the pace falls to nothing at (560, 208), a refill rises at 590.
    const lines = [
      [
        [42, 120],
        [200, 120],
        [200, 90],
        [400, 90],
      ],
      [
        [400, 90],
        [560, 208],
        [590, 208],
        [590, 145],
        [650, 208],
        [706, 208],
      ],
      [
        [400, 14],
        [400, 208],
      ],
    ];
    const marks = [dot(560, 208), dot(400, 90)];
    // Centred above the marker, the old place, the falling line runs through the words.
    expect(touches({ x: 485, y: 187, width: 150, height: 13 }, lines)).toBe(true);
    const box = placeLabel(f, 560, 208, 150, 13, lines, marks);
    expect(touches(box, lines)).toBe(false);
    expect(inPlot(f, box)).toBe(true);
    expect(marks.every((m) => apart(box, m))).toBe(true);
    // Nothing nearer is clear: the nearest room is over the refill, straight above the marker.
    expect(box.y + box.height + LABEL_GAP).toBeLessThanOrEqual(145);
    expect(Math.abs(box.x + box.width / 2 - 560)).toBeLessThanOrEqual(3);
  });

  test('reaches across now on a phone-wide chart where the week ahead is a sliver', () => {
    // 38 days back and 7 ahead in 274 px: now at 273, the pace falls to nothing at 300.
    const f = frame(330);
    const lines = [
      [
        [42, 150],
        [120, 150],
        [120, 175],
        [200, 175],
        [200, 140],
        [273, 140],
      ],
      [
        [273, 140],
        [300, 208],
        [316, 208],
      ],
    ];
    const marks = [dot(300, 208), dot(273, 140)];
    const box = placeLabel(f, 300, 208, 140, 13, lines, marks, 273);
    expect(touches(box, lines)).toBe(false);
    expect(inPlot(f, box)).toBe(true);
    expect(marks.every((m) => apart(box, m))).toBe(true);
    expect(box.x + box.width).toBeGreaterThan(273);
  });

  test('keeps to the week ahead before reaching across now', () => {
    // Centred on the marker it would reach back across now; just right of now is as near.
    const box = placeLabel(frame(720), 410, 120, 100, 13, [], [dot(410, 120)], 400);
    expect(box.x).toBeGreaterThanOrEqual(400);
    expect(apart(box, dot(410, 120))).toBe(true);
    expect(gapTo(box, 410, 120)).toBeLessThan(16);
  });

  test('reaches across now before it sits over the past, however near the past is', () => {
    // The week ahead, 66 px wide, is full of lines below its top band; the past beside the
    // marker is empty.
    const f = frame(480);
    const lines = Array.from({ length: 18 }, (_, i) => [
      [400, 40 + i * 10],
      [466, 40 + i * 10],
    ]);
    const box = placeLabel(f, 420, 200, 100, 13, lines, [dot(420, 200)], 400);
    expect(touches(box, lines)).toBe(false);
    expect(box.x).toBeLessThan(400);
    expect(box.x + box.width).toBeGreaterThan(400);
    expect(box.y + box.height + LABEL_GAP).toBeLessThanOrEqual(40);
  });

  test('reaches across now only when that is more than 40 px nearer than room right of now', () => {
    // A refill rises at 360 in a week ahead 406 px wide: with the gap, room right of now starts
    // at 365, and room across now ends at 355 and sits 10 px above the marker, clear of its dot.
    const f = frame(720);
    const wall = [
      [
        [360, 20],
        [360, 208],
      ],
    ];
    // At 330 the room right of now is 35 px away, across now 10: 25 px nearer is not enough.
    const near = placeLabel(f, 330, 120, 100, 13, wall, [dot(330, 120)], 300);
    expect(near.x).toBeGreaterThanOrEqual(300);
    expect(touches(near, wall)).toBe(false);
    expect(apart(near, dot(330, 120))).toBe(true);
    expect(gapTo(near, 330, 120)).toBeLessThan(40);
    // At 310 the room right of now is 55 px away, across now 10: 45 px nearer wins.
    const far = placeLabel(f, 310, 120, 100, 13, wall, [dot(310, 120)], 300);
    expect(far.x).toBeLessThan(300);
    expect(far.x + far.width).toBeGreaterThan(300);
    expect(touches(far, wall)).toBe(false);
    expect(apart(far, dot(310, 120))).toBe(true);
    expect(gapTo(far, 310, 120)).toBeLessThan(16);
  });

  test("now's line breaks where it would run through the label", () => {
    const label = { x: 100, y: 50, width: 80, height: 13 };
    expect(around(140, 14, 208, label)).toEqual([
      [14, 50 - LABEL_GAP],
      [63 + LABEL_GAP, 208],
    ]);
    expect(around(90, 14, 208, label)).toEqual([[14, 208]]);
    expect(around(140, 14, 208, null)).toEqual([[14, 208]]);
    // A label at the plot's top leaves only the stretch below it.
    expect(around(140, 20, 208, { ...label, y: 20 })).toEqual([[33 + LABEL_GAP, 208]]);
  });

  test('with nothing in the way it sits centred just above the marker', () => {
    const box = placeLabel(frame(720), 300, 150, 100, 13, [], [dot(300, 150)]);
    expect(Math.abs(box.x + box.width / 2 - 300)).toBeLessThanOrEqual(1.5);
    expect(box.y + box.height).toBeLessThanOrEqual(150 - 5);
    expect(gapTo(box, 300, 150)).toBeLessThan(12);
  });

  test('with no room anywhere it stands centred above the marker, inside the plot', () => {
    const f = frame(320);
    const lines = Array.from({ length: 20 }, (_, i) => [
      [42, 20 + i * 10],
      [306, 20 + i * 10],
    ]);
    expect(placeLabel(f, 300, 120, 100, 13, lines, [])).toEqual({
      x: 206,
      y: 99,
      width: 100,
      height: 13,
    });
  });
});

const props: QuotaForecastViewProps = {
  tab: 'all',
  search: '',
  resolvedTheme: 'light',
  range: '7d',
  onRange: () => {},
  pace: '24h',
  onPace: () => {},
  details: [],
  onDetails: () => {},
  kind: '7d',
  onKind: () => {},
  state: { status: 'ready', timeline, failure: null, latest: timeline },
};
const render = (over: Partial<QuotaForecastViewProps> = {}) =>
  renderToStaticMarkup(createElement(QuotaForecastView, { ...props, ...over }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'");
/** The markup inside the first element carrying `attribute`, up to `end`. */
const inside = (markup: string, attribute: string, end: string) =>
  markup.slice(markup.indexOf('>', markup.indexOf(attribute)) + 1).split(end)[0];
/** The pace's line beside the headline, the chart's mark where no account can serve, the chart. */
const paceText = (markup: string) => text(inside(markup, 'class="pace"', '</p>')).trim();
const markText = (markup: string) => text(inside(markup, 'class="runOut"', '</g>')).trim();
const chartOf = (markup: string) => inside(markup, 'role="slider"', '</svg>');
const count = (markup: string, needle: string) => markup.split(needle).length - 1;

describe('Forecast view', () => {
  test('shows a remaining balance with a labelled disclosure instead of a footer', () => {
    const markup = render();
    expect(markup).toContain('aria-pressed="true">24 h</button>');
    expect(markup).toContain('aria-pressed="true">7 days</button>');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('Weekly quota left');
    expect(markup).toContain('>120%</span>');
    expect(markup).toContain('/ 200%');
    expect(paceText(markup)).toContain('Runs out around');
    expect(markup).toEndWith('</article></section>');
    expect(count(text(markup), formatDayTime(NOW + 132 * H, 'en'))).toBe(1);
    expect(text(markup)).not.toMatch(/\d% used|Weekly used/);
  });

  test('keeps the deadline above the chart and labels the point in Details', () => {
    const markup = render();
    expect(inside(markup, 'class="runOut"', '</g>')).toContain('<circle');
    expect(markText(markup)).toBe('');
    expect(markText(render({ details: ['claude'] }))).toBe('Runs out around 12/18 00:00');
    // Nothing tells when it serves again until that point is picked; the card starts at now.
    expect(text(markup)).not.toContain('Serves again');
  });

  test('draws by default the pooled line, the pace ahead and the axis, without a legend', () => {
    const markup = render();
    const chart = chartOf(markup);
    expect(count(chart, 'class="lineRead"')).toBe(1);
    expect(count(chart, 'class="forecastLine"')).toBe(1);
    for (const off of ['account', 'capacity', 'lineUnread', 'markReset', 'markLimit'])
      expect(chart).not.toContain(`class="${off}"`);
    expect(markup).not.toContain('class="legend"');
    // Every account full, half of it, and nothing.
    expect([...markup.matchAll(/class="axis"[^>]*>(\d+)%</g)].map((m) => m[1])).toEqual([
      '0',
      '100',
      '200',
    ]);
    expect(markup).toMatch(/<input type="checkbox" name="forecast-details-claude"(?![^>]*checked)/);
  });

  test('with Details on draws each account, every account full and the marks, and names them', () => {
    const markup = render({ details: ['claude'] });
    expect(markup).toMatch(/<input type="checkbox" name="forecast-details-claude"[^>]*checked/);
    const chart = chartOf(markup);
    expect(count(chart, 'class="account"')).toBe(3);
    expect(chart).toContain('class="capacity"');
    expect(chart).toContain('class="lineUnread"');
    expect(count(chart, 'class="markReset"')).toBe(1);
    expect(count(chart, 'class="markLimit"')).toBe(1);
    // Their fainter lines and the grid's break where the label is; the pool's own line never does.
    const mask = chart.match(/<mask id="([^"]+)"/)?.[1];
    expect(chart).toContain('fill="black"');
    expect(count(chart, `mask="url(#${mask})"`)).toBe(3 + 2 + 3);
    expect(count(chart, 'class="grid"')).toBe(3);
    expect(chart).not.toMatch(/class="grid"(?![^>]*mask=)/);
    expect(chart).not.toMatch(/class="line\w+"[^>]*mask=/);
    // Only what is drawn: no stretch here is estimated.
    const legend = inside(markup, 'class="legend"', '</ul>');
    expect([...legend.matchAll(/<\/svg>([^<]+)<\/li>/g)].map((m) => m[1])).toEqual([
      'Read',
      'Some accounts not read',
      'Each account',
      'At this pace',
      'Every account full',
      'Reset in place',
      'Limit change',
    ]);
  });

  test('shows no card at rest, and the chart is one stop that names now', () => {
    const markup = render();
    expect(markup).toContain('role="slider"');
    expect(markup.match(/tabindex="0"/g)).toHaveLength(1);
    expect(markup).toContain(`aria-valuenow="5"`);
    expect(markup).not.toContain('class="pop"');
    expect(text(markup)).not.toContain(`Now · ${formatDayTime(NOW, 'en')}`);
    expect(markup).toContain(
      `aria-valuetext="Now · ${formatDayTime(NOW, 'en')}: 120% left · 2 accounts · Read"`
    );
  });

  test('a card in a stretch no account was read says so', () => {
    const quiet = {
      ...timeline,
      providers: [
        {
          ...timeline.providers[0],
          views: [{ ...week, unread: [{ fromMs: NOW - H, toMs: NOW, read: 0, of: 2 }] }],
        },
      ],
    };
    const markup = render({
      state: { status: 'ready', timeline: quiet, failure: null, latest: quiet },
    });
    expect(markup).toMatch(/aria-valuetext="[^"]*· No account read; each from its last reading"/);
  });

  test('shows Codex plan labels in the notice and account list without changing the timeline', () => {
    const accounts = week.accounts.map((a, i) => ({ ...a, plan: i ? 'Pro 200' : 'Edu_plus' }));
    const codex = {
      ...timeline,
      providers: [{ provider: 'codex', views: [{ ...week, accounts }] }],
    };
    const markup = render({
      details: ['codex'],
      state: { status: 'ready', timeline: codex, failure: null, latest: codex },
    });
    expect(markup).not.toContain('Different plans or unknown limits');
    expect(markup).toContain('<small>Edu plus</small>');
    expect(accounts[0].plan).toBe('Edu_plus');
  });

  test('with Details on, resets in place, limit changes and each account', () => {
    const plain = text(render());
    expect(plain).not.toContain('Different plans');
    expect(plain).not.toContain('Seen in these 7\u00a0days');
    expect(plain).not.toContain('70% left');
    const words = text(render({ details: ['claude'] }));
    expect(words).toContain('Seen in these 7\u00a0days: 1 reset in place, 1 limit change.');
    expect(words).toContain(`Not on the proxy since ${formatDayTime(NOW - 2 * DAY_MS, 'en')}`);
    expect(words).toContain('70% left');
  });

  test('a week that lasts says so; a 5-hour window stopping the pool is marked on the line', () => {
    const markup = render({
      details: ['claude'],
      state: { status: 'ready', timeline: stall, failure: null, latest: stall },
    });
    expect(paceText(markup)).toBe('Estimated through 12/19 12:00');
    // The mark tells the stall, as the plugin gives it.
    expect(markText(markup)).toBe('No account can serve 12/12 14:00');
    // On the dashed line at 110% of a 200% axis, not at 0%: 20 px of top padding, 188 px of plot.
    const mark = inside(markup, 'class="runOut"', '</g>');
    const cy = Number(mark.match(/<circle cx="[^"]+" cy="([^"]+)"/)?.[1]);
    expect(cy).toBeCloseTo(20 + (1 - 1.1 / 2) * 188, 5);
  });

  test('zh-TW distinguishes a pause with quota left from estimated exhaustion', async () => {
    try {
      await i18n.changeLanguage('zh-TW');
      const paused = render({
        details: ['claude'],
        state: { status: 'ready', timeline: stall, failure: null, latest: stall },
      });
      expect(paceText(paused)).toBe('預估 12/19 12:00 後仍可用');
      expect(markText(paused)).toBe('預估 12/12 14:00 沒有可用的帳號');
      expect(text(paused)).toContain('每小時約 10%');
      const spent = render({ details: ['claude'] });
      expect(paceText(spent)).toMatch(/^預估 .*00:00 用完$/);
      expect(markText(spent)).toBe('預估 12/18 00:00 用完');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('lists every short interruption only in Details and shows the rate rule once', () => {
    const sample = structuredClone(timeline);
    sample.providers[0].views[0].paces[0].projection = {
      basis: 'combined',
      rates: new Map([[A, 0.012]]),
      pauses: [1, 6].map((h) => ({ start: NOW + h * H, end: NOW + (h + 1) * H })),
    };
    const state = { status: 'ready' as const, timeline: sample, failure: null, latest: sample };
    const plain = text(render({ state }));
    expect(plain).not.toContain('5-hour quota pauses');
    expect(plain).toContain('Based on total use across accounts');
    const detail = render({ details: ['claude'], state });
    expect(count(detail, '5-hour quota pauses')).toBe(1);
    expect(count(inside(detail, 'class="pauses"', '</dl>'), '<span>')).toBe(2);
    expect(text(detail)).toContain('About 1.2%/h');
  });

  test('a pace that lasts says so, and how little it used', () => {
    const html = render({ pace: '1h' });
    expect(paceText(html)).toBe('Estimated through 12/19 12:00');
    expect(text(html)).toContain('About 0%/h');
  });

  test('offers each window of the provider, and a search lists the accounts it finds', () => {
    const markup = render({ search: 'b•' });
    expect(markup).toContain('aria-pressed="true">Weekly</button>');
    expect(markup).toContain('aria-pressed="false">Weekly Fable</button>');
    const list = text(markup.slice(markup.indexOf('aria-label="Accounts"')));
    expect(list).toContain('b•••');
    expect(list).not.toContain('a•••');
    expect(text(render({ search: 'zz' }))).toContain('No account matches the search.');
  });

  test("shows the page's window where the provider has it, else its week", () => {
    const markup = render({ kind: '7d_fable' });
    expect(markup).toContain('aria-pressed="true">Weekly Fable</button>');
    expect(text(markup)).toContain('Fable · lower of both weekly limits');
    // Claude has no Opus week to show: its card stays on its week.
    const opus = render({ kind: '7d_opus' });
    expect(opus).toContain('aria-pressed="true">Weekly</button>');
    expect(text(opus)).toContain('Weekly quota left');
  });

  test("on a provider's tab, a page window the timeline does not chart keeps its week", () => {
    const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    for (const kind of ['5h', '7d_opus']) {
      const markup = render({ snapshot, tab: 'claude', kind });
      expect(markup).toContain('aria-pressed="true">Weekly</button>');
      expect(markup).toContain('role="slider"');
      expect(text(markup)).not.toContain('No history for this limit');
    }
  });

  test('history stays visible without presenting its last balance as a live reading', () => {
    const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    for (const account of snapshot.providers.claude.credentials) {
      account.windows = [];
      account.absent = [];
      account.reason = 'quota unknown';
    }
    const markup = render({ snapshot, tab: 'claude', details: ['claude'] });
    expect(markup).toContain('role="slider"');
    expect(markup).toContain('quota unknown');
    expect(markup).not.toContain('class="bigValue"');
  });

  test('an empty timeline offers connection only before the first sign-in', () => {
    const none = { ...timeline, providers: [] };
    const state = { status: 'ready' as const, timeline: none, failure: null, latest: none };
    const empty = normalizeQuotaPilotSnapshot({ ...rawSnapshot, providers: {} })!;
    const first = render({ snapshot: empty, state });
    expect(first).toContain('Connect account');
    expect(first).not.toContain('Retry');
    const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    for (const account of snapshot.providers.claude.credentials) account.windows = [];
    const waiting = render({ snapshot, state, tab: 'claude' });
    expect(waiting).toContain('Waiting for the first quota reading');
    expect(waiting).not.toMatch(/Connect account|Retry/);
    const failed = render({ snapshot: empty, state: { ...state, failure: { kind: 'unreachable' } } });
    expect(failed).toContain('Retry');
    expect(failed).not.toContain('Connect account');
  });

  test('says when it cannot read, has nothing to chart, or is loading', () => {
    expect(
      text(
        render({ state: { status: 'unavailable', failure: { kind: 'unreachable' }, latest: null } })
      )
    ).toContain('Can’t reach the proxy');
    const none = { ...timeline, providers: [] };
    expect(
      text(render({ state: { status: 'ready', timeline: none, failure: null, latest: none } }))
    ).toContain('No quota readings to chart');
    expect(render({ state: { status: 'loading', latest: null } })).not.toContain('role="slider"');
    expect(render({ tab: 'codex' })).toContain('No quota readings to chart');
  });

  test('says a range it could not read, while the chart read before stays', () => {
    const markup = render({
      state: { status: 'unavailable', failure: { kind: 'unreachable' }, latest: timeline },
    });
    expect(markup).toContain('role="slider"');
    expect(text(markup)).toContain('Last reading · Can’t reach the proxy');
    expect(markup).toContain('Retry');
  });
});

// The week's 24-hour pace as the plugin sends one it cannot forecast, with a stray outage and line
// it must not draw.
const unknownPace = (unknown: string, accounts: string[] = [], burn = 0.1) =>
  normalizeQuotaPilotTimeline({
    ...rawTimeline,
    providers: [
      {
        provider: 'claude',
        views: [
          {
            ...rawTimeline.providers[0].views[0],
            paces: [
              {
                pace: '24h',
                burn,
                week_empty_at: NOW + 30 * H,
                empty_at: NOW + 30 * H,
                points: [
                  [NOW, 1.2],
                  [NOW + 30 * H, 0],
                ],
                unknown,
                unknown_accounts: accounts,
              },
            ],
          },
        ],
      },
    ],
  })!;

describe('a pace the readings cannot carry on', () => {
  const renderUnknown = (pace: QuotaPilotTimeline) =>
    render({ state: { status: 'ready', timeline: pace, failure: null, latest: pace } });

  test('is read with no outage and no line ahead, and names its accounts', () => {
    const p = paceOf(unknownPace('unread', [B]).providers[0].views[0], '24h')!;
    expect(p).toMatchObject({
      unknown: 'unread',
      unknownAccounts: [B],
      emptyAtMs: null,
      weekEmptyAtMs: null,
      points: [],
    });
    expect(paceOf(week, '24h')).toMatchObject({ unknown: null, unknownAccounts: [] });
  });

  test('says why in the pace line, and draws no dashed line or run-out mark', () => {
    const cases: [string, string[], string][] = [
      ['unread', [B], 'No reading for b•••'],
      ['other_window', [A, B], 'Different limit · a•••, b•••'],
      ['plans_differ', [], 'Different plans'],
      ['limit_changed', [A], 'Limits changed · a•••'],
      ['no_reading', [], 'Not enough history'],
      ['paused', [A], 'Account paused · a•••'],
      ['no_pace', [B], 'No measured pace · b•••'],
      ['pool_changed', [], 'Accounts changed during this period'],
      ['no_week', [], 'Weekly forecast unavailable'],
      ['a_later_code', [A], 'Estimate unavailable'],
    ];
    for (const [code, accounts, why] of cases) {
      const markup = renderUnknown(unknownPace(code, accounts));
      expect(paceText(markup)).toBe(why);
      expect(chartOf(markup)).not.toContain('class="forecastLine"');
      expect(markup).not.toContain('class="runOut"');
    }
  });

  test('a flat reading says no change was read rather than nothing used', () => {
    expect(paceText(renderUnknown(unknownPace('flat', [], 0)))).toBe(
      'Requests recorded, no measured change'
    );
  });

  test('says it in Traditional Chinese', async () => {
    await i18n.changeLanguage('zh-TW');
    try {
      expect(paceText(renderUnknown(unknownPace('flat', [], 0)))).toBe(
        '有請求，讀數未變'
      );
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('the Ledger learns it is unknown, except where no account on the proxy was read', () => {
    expect(lastingOf(unknownPace('unread', [B]))).toEqual({
      claude: { '7d': { weekEmptyAtMs: null, untilMs: NOW + 7 * DAY_MS, unknown: true } },
    });
    const none = normalizeQuotaPilotTimeline({
      ...rawTimeline,
      providers: [
        {
          provider: 'claude',
          views: [
            {
              ...rawTimeline.providers[0].views[0],
              forecast: [],
              paces: [{ pace: '24h', burn: 0, points: [], unknown: 'no_reading' }],
            },
          ],
        },
      ],
    });
    expect(lastingOf(none)).toEqual({});
  });
});

describe('Ledger', () => {
  test("a provider's overview says when its week runs out at the opening pace", async () => {
    const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    const ledger = (lasting: ReturnType<typeof lastingOf>) =>
      text(
        renderToStaticMarkup(
          createElement(QuotaLedgerView, {
            tab: 'all',
            search: '',
            resolvedTheme: 'light',
            snapshot: { status: 'live', snapshot, failure: null },
            showEmails: false,
            now: NOW_MS,
            lasting,
            onOpenForecast: () => {},
          })
        )
      );
    expect(ledger(lastingOf(timeline))).toContain(
      'Runs out around 12/18 00:00'
    );
    // A 5-hour window that stops every account leaves the week lasting.
    expect(ledger(lastingOf(stall))).toContain(
      'Lasts past 12/19 12:00'
    );
    expect(ledger({})).not.toMatch(/Runs out around|Lasts past/);
    // Readings that cannot carry the pace on claim neither.
    const unknown = text(ledger(lastingOf(unknownPace('unread', [B]))));
    expect(unknown).not.toContain('Run-out unknown');
    expect(unknown).not.toMatch(/Runs out around|Lasts past/);

    try {
      await i18n.changeLanguage('zh-TW');
      expect(ledger(lastingOf(stall))).toContain('12/19 12:00 後仍可用');
      expect(ledger(lastingOf(timeline))).toContain('預估 12/18 00:00 用完');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe("the chart's card", () => {
  withDom();
  const open = (over: Partial<QuotaForecastViewProps> = {}) =>
    mount(createElement(QuotaForecastView, { ...props, ...over }));
  /** The chart, laid out 720 px wide as a page would, so a pointer at x falls on a time. */
  const chartOf = (host: HTMLElement) => {
    const chart = host.querySelector<HTMLElement>('[role="slider"]')!;
    chart.getBoundingClientRect = () => new DOMRect(0, 0, 720, 232);
    return chart;
  };
  const card = (host: HTMLElement) => host.querySelector('.pop');
  const pinned = (host: HTMLElement) => card(host)?.hasAttribute('data-pinned');
  const key = (chart: HTMLElement, name: string) =>
    chart.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  const click = (chart: HTMLElement, x: number) =>
    chart.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x }));

  test('the mask fits the measured label on opening Details and widening the plot', async () => {
    const prototype = Object.getPrototypeOf(
      document.createElementNS('http://www.w3.org/2000/svg', 'text')
    );
    const original = Object.getOwnPropertyDescriptor(prototype, 'getBBox');
    const observer = globalThis.ResizeObserver;
    let resize: (width: number) => void = () => {};
    let width = 168;
    Object.defineProperty(prototype, 'getBBox', {
      configurable: true,
      value(this: SVGTextElement) {
        const y = Number(this.getAttribute('y'));
        Object.defineProperty(this, 'y', { configurable: true, value: { baseVal: [{ value: y }] } });
        return new DOMRect(0, y - 10, width, 14);
      },
    });
    globalThis.ResizeObserver = class extends observer {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        resize = (width) =>
          callback([{ contentRect: new DOMRect(0, 0, width, 232) } as ResizeObserverEntry], this);
      }
    };
    function Chart() {
      const [details, setDetails] = useState<string[]>([]);
      return createElement(QuotaForecastView, {
        ...props, details, onDetails: (provider, on) => setDetails(on ? [provider] : []),
      });
    }
    const page = await mount(createElement(Chart));
    const mask = () => page.host.querySelector('mask rect[fill="black"]')?.getAttribute('width');
    try {
      await page.run(() => page.host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
      expect(mask()).toBe('178');
      await page.run(() => resize(399));
      expect(mask()).toBeUndefined();
      width = 180;
      await page.run(() => resize(400));
      expect(mask()).toBe('190');
    } finally {
      page.unmount();
      globalThis.ResizeObserver = observer;
      if (original) Object.defineProperty(prototype, 'getBBox', original);
      else Reflect.deleteProperty(prototype, 'getBBox');
    }
  });

  test('floats while a point is pointed at, and goes when the pointer leaves', async () => {
    const page = await open();
    const chart = chartOf(page.host);
    expect(card(page.host)).toBeNull();
    await page.run(() => {
      chart.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 300 }));
    });
    expect(pinned(page.host)).toBe(false);
    await page.run(() => {
      chart.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true, relatedTarget: page.host.parentElement })
      );
    });
    expect(card(page.host)).toBeNull();
    page.unmount();
  });

  test('with the keyboard on the chart it shows now; a key picks and pins, Escape lets go', async () => {
    const page = await open();
    const chart = chartOf(page.host);
    await page.run(() => chart.focus());
    expect(pinned(page.host)).toBe(false);
    expect(card(page.host)?.textContent).toContain(`Now · ${formatDayTime(NOW, 'en')}`);
    await page.run(() => key(chart, 'ArrowLeft'));
    expect(pinned(page.host)).toBe(true);
    expect(card(page.host)?.textContent).toContain(formatDayTime(NOW - 2 * H, 'en'));
    await page.run(() => key(chart, 'Escape'));
    expect(card(page.host)).toBeNull();
    expect(document.activeElement).toBe(chart);
    await page.run(() => chart.blur());
    expect(card(page.host)).toBeNull();
    page.unmount();
  });

  test('a click picks a point and pins its card; a click on it again lets it go', async () => {
    const page = await open();
    const chart = chartOf(page.host);
    await page.run(() => click(chart, 300));
    expect(pinned(page.host)).toBe(true);
    await page.run(() => click(chart, 300));
    expect(card(page.host)).toBeNull();
    page.unmount();
  });

  test('where it runs out, the card says it serves again only when both windows have', async () => {
    const page = await open({
      state: { status: 'ready', timeline: besideFive, failure: null, latest: besideFive },
    });
    await page.run(() => chartOf(page.host).focus());
    const words = card(page.host)?.textContent ?? '';
    expect(words).toMatch(new RegExp(`Serves again\\s*${formatDayTime(NOW + 4 * H, 'en')}`));
    expect(words).not.toContain(formatDayTime(NOW + 2 * H, 'en'));
    page.unmount();
  });

  test('pace and history expose every choice directly and mark the current ones', async () => {
    const onPace = mock((_value: string) => {});
    const onRange = mock((_value: string) => {});
    const page = await open({ onPace, onRange });
    const controls = [...page.host.querySelectorAll('.toolbar [role="group"]')];
    expect(controls.map((group) => group.querySelectorAll('button').length)).toEqual([5, 3]);
    for (const group of controls) {
      expect(group.querySelectorAll('button[aria-pressed=true]').length).toBe(1);
      const second = group.querySelectorAll('button')[1];
      await page.run(() => second.click());
    }
    expect(onPace.mock.calls).toEqual([['3h']]);
    expect(onRange.mock.calls).toEqual([['14d']]);
    page.unmount();
  });

  test("Details and the window are the page's: pressing them asks the page", async () => {
    const onDetails = mock((_provider: string, _on: boolean) => {});
    const onKind = mock((_kind: string) => {});
    const page = await open({ onDetails, onKind });
    const details = page.host.querySelector<HTMLInputElement>(
      'input[name="forecast-details-claude"]'
    )!;
    await page.run(() => details.click());
    const fable = [...page.host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Weekly Fable'
    )!;
    await page.run(() => fable.click());
    expect(onDetails.mock.calls).toEqual([['claude', true]]);
    expect(onKind.mock.calls).toEqual([['7d_fable']]);
    page.unmount();
  });
});

test('an estimate names the weakest observation, counts seats once and gives one deadline', () => {
  const sample = structuredClone(timeline);
  const view = sample.providers[0].views[0];
  for (const a of view.accounts) {
    a.plan = 'max';
    a.observedAtMs = a.id === A ? NOW - H : NOW - H / 2;
  }
  const markup = render({ details: ['claude'], state: { status: 'ready', timeline: sample, latest: sample, failure: null } });
  expect(markup).toContain('120%');
  expect(markup).toContain('/ 200%');
  expect(markup).toContain('Last read ' + formatDayTime(NOW - H, 'en'));
  expect(text(markup).split(formatDayTime(NOW + 132 * H, 'en'))).toHaveLength(2);
});
