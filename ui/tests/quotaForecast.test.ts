import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import {
  QuotaForecastView,
  type QuotaForecastViewProps,
} from '@/features/quota/components/QuotaForecast';
import { QuotaLedgerView } from '@/features/quota/components/QuotaLedger';
import {
  DAY_MS,
  LABEL_LINE,
  accountsAt,
  dayTicks,
  labelAt,
  lastingOf,
  marksAt,
  mixedPlans,
  nowStop,
  paceOf,
  percentTicks,
  refillsAt,
  sourceOf,
  spansOf,
  stepAt,
  stepPath,
  stepStop,
  stopsOf,
  type Frame,
} from '@/features/quota/timelineModel';
import { formatDay, formatDayTime, formatTime } from '@/features/quota/usageFormat';
import { submitKey } from '@/services/api/client';
import {
  QUOTA_PILOT_TIMELINE_PATH,
  normalizeQuotaPilotSnapshot,
  normalizeQuotaPilotTimeline,
  quotaPilotApi,
} from '@/services/api/quotaPilot';
import type { QuotaPilotTimeline, QuotaPilotTimelinePace } from '@/types';
import { NOW_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';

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
              plan: 'pro',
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
const withPace = (pace: QuotaPilotTimelinePace): QuotaPilotTimeline => ({
  ...timeline,
  providers: [{ ...timeline.providers[0], views: [{ ...week, paces: [pace] }] }],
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

  test('the percent axis counts whole accounts, at most five ticks', () => {
    expect(percentTicks(1)).toEqual({ max: 1, ticks: [0, 0.5, 1] });
    expect(percentTicks(3)).toEqual({ max: 3, ticks: [0, 1, 2, 3] });
    expect(percentTicks(7)).toEqual({ max: 8, ticks: [0, 2, 4, 6, 8] });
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

  test('a pool of different plans says so', () => {
    expect(mixedPlans(week)).toEqual(['max', 'pro']);
    expect(mixedPlans({ ...week, accounts: week.accounts.slice(1) })).toEqual([]);
  });

  test("the Ledger learns when each provider's week runs out at the opening pace", () => {
    expect(lastingOf(timeline)).toEqual({
      claude: { weekEmptyAtMs: NOW + 132 * H, untilMs: NOW + 7 * DAY_MS },
    });
    // A 5-hour window that stops every account is not the week running out.
    expect(lastingOf(stall)).toEqual({
      claude: { weekEmptyAtMs: null, untilMs: NOW + 7 * DAY_MS },
    });
    expect(lastingOf(null)).toEqual({});
  });

  test('a marker label stays inside the plot, and goes below a marker near its top', () => {
    const phone: Frame = {
      width: 320,
      height: 232,
      pad: { top: 20, right: 14, bottom: 24, left: 42 },
      from: 0,
      to: 100,
      max: 1,
    };
    const inside = (x: number, width: number) =>
      x - width / 2 - 4 >= phone.pad.left && x + width / 2 + 4 <= phone.width - phone.pad.right;
    // 190 px of label for a marker 10 px from the plot's right edge, plate and all.
    const right = labelAt(phone, 296, 120, 190, 1);
    expect(inside(right.x, 190)).toBe(true);
    expect(right.y).toBeLessThan(120);
    expect(inside(labelAt(phone, 50, 120, 190, 1).x, 190)).toBe(true);
    // With room on both sides it stays centred on the marker.
    expect(labelAt(phone, 180, 120, 100, 1).x).toBe(180);
    expect(labelAt(phone, 180, 24, 100, 1).y).toBeGreaterThan(24);
    // Two lines stand wholly above the marker and inside the plot, or below it near the top.
    const two = labelAt(phone, 180, 120, 100, 2);
    expect(two.y + LABEL_LINE).toBeLessThan(120 - 4);
    expect(two.y - 8).toBeGreaterThanOrEqual(phone.pad.top);
    expect(labelAt(phone, 180, 40, 100, 1).y).toBeLessThan(40);
    expect(labelAt(phone, 180, 40, 100, 2).y).toBeGreaterThan(40 + 4);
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
  state: { status: 'ready', timeline, failure: null, latest: timeline },
};
const render = (over: Partial<QuotaForecastViewProps> = {}) =>
  renderToStaticMarkup(createElement(QuotaForecastView, { ...props, ...over }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'");
/** The pace panel under the headline, and the chart's mark where no account can serve. */
const paceText = (markup: string) =>
  text(markup.slice(markup.indexOf('class="pace"')).split('</dl>')[0]);
const markText = (markup: string) =>
  text(markup.slice(markup.indexOf('class="empty"')).split('</g>')[0]);

describe('Forecast view', () => {
  test('says what is left, the pace, when it runs out and when it serves again', () => {
    const markup = render();
    expect(markup).toContain('aria-pressed="true">24 h</button>');
    expect(markup).toContain('aria-pressed="true">7 days</button>');
    const words = text(markup);
    expect(words).toContain('Weekly quota left');
    expect(markup).toContain('>120%</span>');
    expect(words).toContain('of 200%');
    expect(words).toContain("At the last 24 h's pace");
    expect(words).toContain('10% an hour');
    expect(paceText(markup)).toContain(`Runs out ${formatDayTime(NOW + 132 * H, 'en')}`);
    expect(paceText(markup)).toContain(`Serves again ${formatDayTime(NOW + 144 * H, 'en')}`);
    const [empty, back] = [NOW + 132 * H, NOW + 144 * H];
    expect(markText(markup)).toContain(
      `No account can serve ${formatDay(empty, 'en')} ${formatTime(empty, 'en')}`
    );
    expect(markText(markup)).toContain(
      `Serves again ${formatDay(back, 'en')} ${formatTime(back, 'en')}`
    );
    // The view counts what is left; nothing on it reads as used.
    expect(words).not.toMatch(/\d% used|Weekly used/);
  });

  test('opens its card on now, and the chart is one stop that names it', () => {
    const markup = render();
    expect(markup).toContain('role="slider"');
    expect(markup.match(/tabindex="0"/g)).toHaveLength(1);
    expect(markup).toContain(`aria-valuenow="5"`);
    expect(text(markup)).toContain(`Now · ${formatDayTime(NOW, 'en')}`);
    expect(markup).toContain(
      `aria-valuetext="Now · ${formatDayTime(NOW, 'en')}: 120% of 200% · Read"`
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
    const words = text(
      render({ state: { status: 'ready', timeline: quiet, failure: null, latest: quiet } })
    );
    expect(words).toContain('No account read; each from its last reading');
  });

  test('tells resets in place, limit changes, mixed plans and an account removed', () => {
    const words = text(render());
    expect(words).toContain('Seen in these 7 days: 1 reset in place, 1 limit change.');
    expect(words).toContain('These accounts are on different plans: max, pro.');
    expect(words).toContain(`Not on the proxy since ${formatDayTime(NOW - 2 * DAY_MS, 'en')}`);
    expect(words).toContain('70% left');
  });

  test('a week that lasts says so; a 5-hour window stopping the pool is marked on the line', () => {
    const markup = render({
      state: { status: 'ready', timeline: stall, failure: null, latest: stall },
    });
    const pace = paceText(markup);
    expect(pace).toContain(`Lasts past ${formatDayTime(NOW + 7 * DAY_MS, 'en')}`);
    expect(pace).not.toContain('Runs out');
    expect(pace).not.toContain('Serves again');
    // The mark tells the stall and its end, as the plugin gives them.
    const [stop, back] = [NOW + 2 * H, NOW + 2.5 * H];
    expect(markText(markup)).toContain(
      `No account can serve ${formatDay(stop, 'en')} ${formatTime(stop, 'en')}`
    );
    expect(markText(markup)).toContain(
      `Serves again ${formatDay(back, 'en')} ${formatTime(back, 'en')}`
    );
    // On the dashed line at 110% of a 200% axis, not at 0%: 20 px of top padding, 188 px of plot.
    const mark = markup.slice(markup.indexOf('class="empty"'));
    const cy = Number(mark.match(/<circle cx="[^"]+" cy="([^"]+)"/)?.[1]);
    expect(cy).toBeCloseTo(20 + (1 - 1.1 / 2) * 188, 5);
  });

  test('a week that refills beside a used-up 5-hour window serves again only when both have', () => {
    const markup = render({
      state: { status: 'ready', timeline: besideFive, failure: null, latest: besideFive },
    });
    const pace = paceText(markup);
    expect(pace).toContain(`Runs out ${formatDayTime(NOW, 'en')}`);
    expect(pace).toContain(`Serves again ${formatDayTime(NOW + 4 * H, 'en')}`);
    expect(pace).not.toContain(formatDayTime(NOW + 2 * H, 'en'));
  });

  test('a pace that lasts says so, and how little it used', () => {
    const words = text(render({ pace: '1h' }));
    expect(words).toContain('Nothing used at this pace');
    expect(words).toContain(`Lasts past ${formatDayTime(NOW + 7 * DAY_MS, 'en')}`);
    expect(words).not.toContain('Runs out');
  });

  test('offers each model of the provider, and the search narrows the accounts', () => {
    const markup = render({ search: 'b•' });
    expect(markup).toContain('aria-pressed="true">All models</button>');
    expect(markup).toContain('>Fable</button>');
    const list = text(markup.slice(markup.indexOf('aria-label="Accounts"')));
    expect(list).toContain('b•••');
    expect(list).not.toContain('a•••');
    expect(text(render({ search: 'zz' }))).toContain('No account matches the search.');
  });

  test('says when it cannot read, has nothing to chart, or is loading', () => {
    expect(
      text(
        render({ state: { status: 'unavailable', failure: { kind: 'unreachable' }, latest: null } })
      )
    ).toContain('Cannot read the timeline');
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
    expect(text(markup)).toContain('Not updated:');
  });
});

describe('Ledger', () => {
  test("a provider's overview says when its week runs out at the opening pace", () => {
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
            onShowEmailsChange: () => {},
            now: NOW_MS,
            lasting,
            onOpenForecast: () => {},
          })
        )
      );
    expect(ledger(lastingOf(timeline))).toContain(
      `Runs out ${formatDayTime(NOW + 132 * H, 'en')} at the last 24 h's pace`
    );
    // A 5-hour window that stops every account leaves the week lasting.
    expect(ledger(lastingOf(stall))).toContain(
      `Lasts past ${formatDayTime(NOW + 7 * DAY_MS, 'en')} at the last 24 h's pace`
    );
    expect(ledger({})).not.toContain('24 h');
  });
});
