import { beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import { QuotaForecastView } from '@/features/quota/components/QuotaForecast';
import { QuotaLedgerView } from '@/features/quota/components/QuotaLedger';
import { projectedTimeline } from '@/features/quota/pages/outlook';
import { accountsAt, lastingOf, stopsOf } from '@/features/quota/timelineModel';
import { formatQuotaDeadline, formatTime } from '@/features/quota/usageFormat';
import { normalizeQuotaPilotSnapshot, normalizeQuotaPilotTimeline } from '@/services/api/quotaPilot';
import type { QuotaPilotTimeline } from '@/types';
import { NOW_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (at: number) => new Date(at).toISOString();
const last = <T>(points: readonly T[]) => points[points.length - 1];

/** One Claude account: what is left of its week and its 5 hours, and in how many hours each is full. */
const cred = (name: string, week: number, weekIn: number, five = 1, fiveIn = 5) => ({
  id: `claude-${name}.json`,
  auth_index: name,
  label: `${name}•••`,
  email: `${name}@example.com`,
  plan: name === 'a' ? 'Max 5x' : 'Pro',
  order: 1,
  tier: week > 0 && five > 0 ? 1 : 3,
  reason: '',
  sessions: 0,
  windows: [
    { kind: '7d', label: 'Weekly', remaining: week, in: weekIn },
    { kind: '5h', label: '5-hour', remaining: five, in: fiveIn },
  ].map(({ in: hours, ...window }) => ({
    ...window,
    coverage: 'measured',
    scope: name,
    duration_seconds: window.kind === '7d' ? 604800 : 18000,
    reset_at: iso(NOW_MS + hours * HOUR),
    observed_at: iso(NOW_MS - 60_000),
    stale: false,
  })),
});
const snapshotOf = (credentials: ReturnType<typeof cred>[]) =>
  normalizeQuotaPilotSnapshot({
    ...rawSnapshot,
    providers: { claude: { health: 'healthy', credentials } },
  })!;

/** Each account's last day: a fall by `perHour` percent points of its week, up to what is left now. */
const timelineOf = (accounts: { name: string; left: number; perHour: number }[]) =>
  ({
    providers: [
      {
        provider: 'claude',
        views: [
          {
            kind: '7d',
            accounts: accounts.map(({ name, left, perHour }) => ({
              id: `claude-${name}.json`,
              label: `${name}•••`,
              marks: [],
              left,
              counted: true,
              plan: name === 'a' ? 'Max 5x' : 'Pro',
              observedAtMs: NOW_MS - 60_000,
              points: Array.from({ length: 145 }, (_, i) => {
                const ago = (144 - i) / 6;
                return [NOW_MS - ago * HOUR, left + (ago * perHour) / 100];
              }),
            })),
          },
        ],
      },
    ],
  }) as unknown as QuotaPilotTimeline;

type View = QuotaPilotTimeline['providers'][number]['views'][number];
/** A view's Fable counterpart, with each account's own use of Fable per hour as the plugin sends it. */
const fableOf = (
  view: View,
  use: Record<string, number> = Object.fromEntries(view.accounts.map((a) => [a.id, 0.02]))
): View => ({
  ...view,
  kind: '7d_fable',
  paces: view.paces.map((p) => ({ ...p, modelUsePerHour: new Map(Object.entries(use)) })),
});

describe('projecting measured demand across plans', () => {
  const scenario = () => {
    const snapshot = snapshotOf([cred('a', 0.48, 96), cred('b', 0.24, 100)]);
    const history = timelineOf([
      { name: 'a', left: 0.48, perHour: 2 },
      { name: 'b', left: 0.24, perHour: 2 },
    ]);
    history.toMs = NOW_MS;
    history.fromMs = NOW_MS - 7 * DAY;
    history.untilMs = NOW_MS + 7 * DAY;
    history.range = '7d';
    const view = history.providers[0].views[0];
    view.sinceMs = history.fromMs;
    view.capacity = 2;
    view.left = 0.72;
    view.forecast = view.accounts.map((a) => a.id);
    view.unread = [];
    view.estimated = [];
    view.pooled = [[NOW_MS, 0.72, 2]];
    view.paces = [{
      pace: '24h',
      burn: 0.04,
      unknown: 'plans_differ',
      unknownAccounts: [],
      points: [],
      emptyAtMs: null,
      backAtMs: null,
      weekEmptyAtMs: null,
      weekBackAtMs: null,
    }];
    return { history, snapshot };
  };

  const timeline = (
    { history, snapshot }: ReturnType<typeof scenario>,
    pace: '1h' | '3h' | '6h' | '24h' = '24h'
  ) => {
    setSystemTime(NOW_MS);
    try {
      return projectedTimeline(snapshot, history, pace)!;
    } finally {
      setSystemTime();
    }
  };

  const project = (trial: ReturnType<typeof scenario>) =>
    timeline(trial).providers[0].views[0].paces[0];

  test('Ledger withholds a partial Codex projection while the idle account counts', () => {
    const trial = scenario();
    const { snapshot, history } = trial;
    snapshot.providers.codex = snapshot.providers.claude;
    history.providers[0].provider = 'codex';
    const idle = snapshot.providers.codex.credentials[1];
    idle.windows[0].remaining = 1;
    const week = history.providers[0].views[0];
    week.accounts[1].left = 1;
    week.accounts[1].points = [
      [NOW_MS - DAY, 1],
      [NOW_MS, 1],
    ];
    week.left = 1.48;
    week.pooled = [[NOW_MS, 1.48, 2]];
    const ledger = () => {
      const result = timeline(trial);
      expect(result.providers[0].views[0].paces[0].weekEmptyAtMs).toBeGreaterThan(NOW_MS);
      return renderToStaticMarkup(
        createElement(QuotaLedgerView, {
          tab: 'codex',
          search: '',
          resolvedTheme: 'light',
          snapshot: { status: 'live', snapshot, failure: null },
          showEmails: false,
          now: NOW_MS,
          lasting: lastingOf(result),
        })
      );
    };
    const partial = ledger();
    expect(partial).toContain('148%');
    expect(partial).not.toMatch(/Runs out around|Lasts past/);
    idle.use = 'off';
    expect(ledger()).toContain('Runs out around');
  });

  for (const pace of ['1h', '3h', '6h', '24h'] as const) {
    test(`an idle Max and Pro pool keeps both balances at the ${pace} pace`, () => {
      const trial = scenario();
      const view = trial.history.providers[0].views[0];
      for (const account of view.accounts) {
        account.points = [
          [NOW_MS - 32 * HOUR, account.left + 0.04],
          [NOW_MS - 30 * HOUR, account.left],
          [NOW_MS, account.left],
        ];
      }
      view.paces[0] = { ...view.paces[0], pace, burn: 0, unknown: 'plans_differ' };
      const result = timeline(trial, pace);
      const run = result.providers[0].views[0].paces[0];
      expect(run.projection?.basis).toBe('combined');
      expect(run.points.find(([at]) => at === NOW_MS + DAY)?.[1]).toBeCloseTo(0.72);
      expect(run.weekEmptyAtMs).toBeNull();
      if (pace === '24h') expect(lastingOf(result).claude['7d'].weekEmptyAtMs).toBeNull();
    });

    test(`an idle Claude week at ${pace} does not repeat an older burst`, () => {
      const trial = scenario();
      const view = trial.history.providers[0].views[0];
      trial.snapshot.providers.claude.credentials.pop();
      view.accounts.pop();
      view.capacity = 1;
      view.left = 0.48;
      view.forecast = [view.accounts[0].id];
      view.accounts[0].points = [
        [NOW_MS - 32 * HOUR, 0.52],
        [NOW_MS - 30 * HOUR, 0.48],
        [NOW_MS, 0.48],
      ];
      view.pooled = [[NOW_MS, 0.48, 1]];
      view.paces[0] = { ...view.paces[0], pace, burn: 0, unknown: null };
      const run = timeline(trial, pace).providers[0].views[0].paces[0];
      expect(run.weekEmptyAtMs).toBeNull();
      expect(run.points.find(([at]) => at === NOW_MS + DAY)?.[1]).toBe(0.48);
    });
  }

  test('one measured total drives the plotted zero and its headline', () => {
    const run = project(scenario());
    expect(run.projection?.basis).toBe('combined');
    expect(run.weekEmptyAtMs).toBe(run.points.find(([, left]) => left === 0)?.[0] ?? null);
    expect(Math.abs(run.weekEmptyAtMs! - NOW_MS - 18 * HOUR)).toBeLessThanOrEqual(HOUR / 3);
    expect(run.projection?.rates.get('claude-a.json')).toBeCloseTo(0.02);
  });

  test.each(['off', 'new', 'disabled'])(
    'the timeline counts the first active sign-in when the representative is %s',
    (why) => {
      const trial = scenario();
      const rows = trial.snapshot.providers.claude.credentials;
      const [a, b] = rows;
      a.sameAs = 'primary';
      rows.unshift({
        ...a,
        id: 'primary',
        sameAs: '',
        use: why === 'off' || why === 'new' ? why : 'on',
        reason: why === 'disabled' ? 'disabled' : '',
        windows: [],
      });
      rows.push({ ...a, id: 'other', windows: [] });
      a.absent.push('7d_fable');
      b.absent.push('7d_fable');
      const { views } = trial.history.providers[0];
      views.push(fableOf(views[0]));
      for (const view of timeline(trial).providers[0].views) {
        expect(view.forecast).toEqual([a.id, b.id]);
        expect(view.paces[0].points[0]).toEqual([NOW_MS, 0.72, 0.48, 0.24]);
        expect(view.paces[0].projection?.rates.get(a.id)).toBeCloseTo(0.02);
      }
    }
  );

  test('an active representative takes precedence over an earlier duplicate', () => {
    const trial = scenario();
    const rows = trial.snapshot.providers.claude.credentials;
    rows.unshift({ ...rows[0], id: 'other', sameAs: rows[0].id, windows: [] });
    expect(project(trial).points[0]).toEqual([NOW_MS, 0.72, 0.48, 0.24]);
  });

  test.each([-120_000, -60, 60, 120_000])(
    'Fable follows the plugin window tolerance for a reset offset of %i ms',
    (offset) => {
      const trial = scenario();
      const [a, b] = trial.snapshot.providers.claude.credentials;
      const week = a.windows[0];
      a.windows.push({ ...week, kind: '7d_fable', resetAtMs: week.resetAtMs! + offset });
      b.absent.push('7d_fable');
      const { views } = trial.history.providers[0];
      views.unshift(fableOf(views[0]));
      const result = timeline(trial);
      const run = result.providers[0].views[0].paces[0];
      expect(run.points[0]).toEqual([NOW_MS, 0.72, 0.48, 0.24]);
      expect(run.weekBackAtMs).toBe(week.resetAtMs);
      expect(lastingOf(result).claude['7d_fable'].weekEmptyAtMs).toBeGreaterThan(NOW_MS);
    }
  );

  test('a missing model reset follows the week, a separate one refills only its own quota', () => {
    const trial = scenario();
    const [a] = trial.snapshot.providers.claude.credentials;
    trial.snapshot.providers.claude.credentials.pop();
    const { views } = trial.history.providers[0];
    views[0].accounts.pop();
    const model = { ...a.windows[0], kind: '7d_fable', remaining: 0, resetAtMs: null as number | null };
    a.windows.push(model);
    views.unshift({ ...fableOf(views[0]), accounts: [{ ...views[0].accounts[0], left: 0 }] });
    const at = (hours: number) => NOW_MS + hours * HOUR;
    expect(project(trial).weekBackAtMs).toBe(at(96));
    model.resetAtMs = at(112);
    const late = project(trial);
    expect(late.points.find(([t]) => t === at(96))?.[1]).toBe(0);
    expect(late.weekBackAtMs).toBe(at(112));
    model.resetAtMs = at(4);
    const early = project(trial);
    expect(early.weekBackAtMs).toBe(at(4));
    expect(early.points.find(([t]) => t === at(4))?.[1]).toBeCloseTo(0.32);
  });

  test('a registered model uses the shared week on an account without its own model limit', () => {
    const trial = scenario();
    const [a, b] = trial.snapshot.providers.claude.credentials;
    const week = a.windows.find((window) => window.kind === '7d')!;
    a.windows.push({ ...week, kind: '7d_fable', remaining: 0.76 });
    b.absent.push('7d_fable');
    // The plugin includes both accounts for Fable. Its current balance on a is
    // capped by the shared 48%, and b can still contribute its shared 24%.
    const { views } = trial.history.providers[0];
    views.unshift(fableOf(views[0]));
    const run = project(trial);
    expect(run.projection?.basis).toBe('combined');
    expect(run.points[0]).toEqual([NOW_MS, 0.72, 0.48, 0.24]);
    expect(Math.abs(run.weekEmptyAtMs! - NOW_MS - 18 * HOUR)).toBeLessThanOrEqual(HOUR / 3);
  });

  const render = ({ history, snapshot }: ReturnType<typeof scenario>, kind: string) => {
    setSystemTime(NOW_MS);
    try {
      return renderToStaticMarkup(createElement(QuotaForecastView, {
        snapshot,
        state: { status: 'ready', failure: null, timeline: history, latest: history },
        tab: history.providers[0].provider,
        kind,
        range: '7d',
        pace: '24h',
        details: [history.providers[0].provider],
        search: '',
        resolvedTheme: 'light',
        onKind: () => {},
        onRange: () => {},
        onPace: () => {},
        onDetails: () => {},
      }));
    } finally {
      setSystemTime();
    }
  };

  test('a spent dedicated model limit cannot hide a usable shared week', async () => {
    const trial = scenario();
    const [a, b] = trial.snapshot.providers.claude.credentials;
    a.windows.push({ ...a.windows[0], kind: '7d_fable', remaining: 0 });
    b.absent.push('7d_fable');
    const { views } = trial.history.providers[0];
    const [first, other] = views[0].accounts;
    views.push({
      ...fableOf(views[0]),
      accounts: [{ ...first, left: 0, points: [[NOW_MS, 0]] }, other],
      pooled: [[NOW_MS, 0.24, 2]],
      left: 0.24,
    });
    const html = render(trial, '7d_fable');
    expect(html).toContain('class="bigValue">24%');
    expect(html).toContain('Runs out around');
    expect(html).toContain('class="forecastLine"');
    expect(html).toContain('For b•••, Fable uses only');
    views[1].paces = fableOf(views[1], { [a.id]: 0, [b.id]: 0 }).paces;
    const idle = render(trial, '7d_fable');
    expect(idle).toContain('class="bigValue">24%');
    expect(idle).toContain('Not enough history');
    expect(idle).not.toContain('class="forecastLine"');

    views[1].paces = fableOf(views[1], { [a.id]: 0, [b.id]: 0.01 }).paces;
    b.windows[1].remaining = 0;
    const mixed = render(trial, '7d_fable');
    expect(mixed).toContain('class="bigValue">24%');
    expect(mixed.split('class="headline"')[1].split('</div>')[0])
      .toContain(`>Available again today ${formatTime(NOW_MS + 5 * HOUR, 'en')}<`);
    expect(mixed).not.toContain('until the blocking limit resets');

    a.windows[1].remaining = 0;
    const blocked = render(trial, '7d_fable');
    expect(blocked).toContain('class="bigValue">24%');
    const headline = blocked.split('class="headline"')[1].split('</div>')[0];
    expect(headline).toContain('5-hour quota used up');
    expect(headline).toContain(formatTime(NOW_MS + 5 * HOUR, 'en'));
    try {
      await i18n.changeLanguage('zh-TW');
      const card = render(trial, '7d_fable');
      expect(card).toContain('class="bigValue">24%');
      expect(card).toContain('已用完的額度重設後，才能使用這筆餘額。');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  const idleFable = () => {
    const trial = scenario();
    const rows = trial.snapshot.providers.claude.credentials;
    const { views } = trial.history.providers[0];
    const model = fableOf(structuredClone(views[0]), { 'claude-a.json': 0, 'claude-b.json': 0 });
    model.left = 0;
    model.pooled = [[NOW_MS, 0, 2]];
    model.paces[0].burn = 0;
    for (const [i, row] of rows.entries()) {
      const resetAtMs = NOW_MS + (i === 0 ? 4 : 2) * HOUR;
      row.windows.push({ ...row.windows[0], kind: model.kind, remaining: 0, resetAtMs });
      model.accounts[i].left = 0;
      model.accounts[i].points = [[NOW_MS, 0]];
      model.accounts[i].resetAtMs = resetAtMs;
    }
    views.push(model);
    const card = () => render(trial, model.kind);
    const headline = () => card().split('class="headline"')[1].split('</div>')[0];
    return { rows, model, card, headline };
  };

  test('idle Fable shows the first reset unless access is blocked beyond it', () => {
    const { rows, model, card, headline } = idleFable();
    const stopped = headline();
    expect(stopped).toContain('Used up · Resets');
    expect(stopped).toContain(formatTime(NOW_MS + 2 * HOUR, 'en'));
    expect(stopped).not.toContain('Not enough history');

    model.paces[0].unknown = 'flat';
    for (const row of rows) row.reason = 'cooling down on some model';
    expect(card()).toContain('Account paused · a•••, b•••');
    expect(card()).not.toContain('class="bigValue"');
    for (const row of rows) Object.assign(row, { readFailure: 'refused', readStatus: 401 });
    expect(card()).toContain('Signed out · a•••, b•••');
    expect(card()).not.toContain('class="bigValue"');
  });

  test('a Fable total above zero says when the first account returns, not that it is used up', () => {
    const { rows, model, headline } = idleFable();
    const [a, b] = rows;
    // a has used up Fable; b's week is used up and comes back before its 50% of Fable resets.
    b.windows[0].remaining = 0;
    Object.assign(b.windows[2], { remaining: 0.5, resetAtMs: NOW_MS + 120 * HOUR });
    a.windows[2].resetAtMs = NOW_MS + 2 * HOUR;
    model.paces[0].unknown = 'flat';
    const above = headline();
    expect(above).toContain('class="bigValue">50%');
    expect(above).toContain(`>Available again today ${formatTime(NOW_MS + 2 * HOUR, 'en')}<`);
    expect(above).not.toContain('sed up');
    expect(above).toContain('data-blocked="true"');
    b.windows[2].remaining = 0;
    expect(headline()).toContain('Used up · Resets');
    expect(headline()).toContain('data-blocked="true"');
  });

  test("a Fable total names the week only when every account's week is used up", () => {
    const { rows, card, headline } = idleFable();
    const [a, b] = rows;
    a.windows[2].resetAtMs = NOW_MS + 96 * HOUR;
    Object.assign(b.windows[0], { remaining: 0, resetAtMs: NOW_MS + 2 * HOUR });
    Object.assign(b.windows[2], { remaining: 0.5, resetAtMs: NOW_MS + 120 * HOUR });
    // Fable resets in 96 hours at the earliest; the week of b makes its 50% usable in two.
    const back = `today ${formatTime(NOW_MS + 2 * HOUR, 'en')}`;
    expect(headline()).toContain('class="bigValue">50%');
    expect(headline()).toContain(`>Available again ${back}<`);
    expect(headline()).toContain('data-blocked="true"');
    expect(card()).not.toContain('until the blocking limit resets');

    a.windows[0].remaining = 0;
    expect(headline()).toContain(`>Weekly quota used up · Resets ${back}<`);
    expect(headline()).toContain('data-blocked="true"');
    expect(card()).toContain('until the blocking limit resets');
  });

  test.each(['login', 'paused'])('idle Fable ignores the earlier reset during %s', (why) => {
    const { rows, card, headline } = idleFable();
    const excluded = rows[1];
    if (why === 'login') Object.assign(excluded, { readFailure: 'refused', readStatus: 401 });
    else excluded.reason = 'cooling down on some model';
    for (const first of [false, true]) {
      if (first) rows.reverse();
      const stopped = headline();
      expect(stopped).toContain('class="bigOf"> / 100%');
      expect(stopped).toContain('Used up · Resets');
      expect(stopped).toContain(formatTime(NOW_MS + 4 * HOUR, 'en'));
      expect(stopped).not.toContain(formatTime(NOW_MS + 2 * HOUR, 'en'));
    }
    const limit = excluded.windows.find((w) => w.kind === '7d_fable')!;
    limit.remaining = 0.6;
    expect(headline()).toContain('class="bigValue">0%');
    expect(card()).toContain('Not counted: b•••');
    limit.stale = true;
    expect(headline()).toContain(formatTime(NOW_MS + 4 * HOUR, 'en'));
    excluded.windows = [];
    expect(headline()).toContain(formatTime(NOW_MS + 4 * HOUR, 'en'));
  });

  test('a spent week excludes signed-out quota with and without a projection', () => {
    const trial = scenario();
    const [a, b] = trial.snapshot.providers.claude.credentials;
    a.windows[0].remaining = 0;
    b.windows[0].remaining = 0.6;
    Object.assign(b, { readFailure: 'refused', readStatus: 401 });
    const week = trial.history.providers[0].views[0];
    week.accounts[0].left = 0;
    week.accounts[1].left = 0.6;
    week.pooled = [[NOW_MS, 0.6, 2]];
    week.left = 0.6;
    for (const unknown of [null, 'flat']) {
      week.paces[0].unknown = unknown;
      if (unknown) week.paces[0].burn = 0;
      const html = render(trial, '7d');
      expect(html).toContain('class="bigValue">0%');
      expect(html).toContain('class="bigOf"> / 100%');
      expect(html).toContain('Used up · Resets');
      expect(html).toContain(unknown ? 'Not counted: b•••' : 'b••• · Not included in forecast');
    }
  });

  const scheduledReturn = () => {
    const trial = scenario();
    const [a, b] = trial.snapshot.providers.claude.credentials;
    b.use = 'off';
    b.useUntilMs = NOW_MS + HOUR;
    b.windows[1].remaining = 0;
    const { views } = trial.history.providers[0];
    const week = views[0];
    week.accounts.pop();
    week.pooled = [[NOW_MS, 0.48, 1]];
    week.capacity = 1;
    week.left = 0.48;
    a.absent.push('7d_fable');
    b.windows.push({ ...b.windows[0], kind: '7d_fable', remaining: 0.12 });
    views.push(fableOf(week, { [a.id]: 0.04 }));
    return trial;
  };

  test.each([
    {
      change: { readFailure: 'refused', readStatus: 401 },
      reason: 'Signed out · a•••',
      stopped: true,
    },
    {
      change: { reason: 'cooling down on some model', heldUntilMs: null },
      reason: 'Account paused · a•••',
      stopped: true,
    },
    { change: { plan: 'Team' }, reason: 'Limits changed · a•••', stopped: false },
    { change: { windows: [] }, reason: 'No reading for a•••', stopped: false },
  ])(
    'weekly and Fable show "$reason" and the only return after its five-hour reset',
    ({ change, reason, stopped }) => {
      const trial = scheduledReturn();
      Object.assign(trial.snapshot.providers.claude.credentials[0], change);
      const reset = NOW_MS + 5 * HOUR;
      const back = formatQuotaDeadline(reset, 'en');
      const result = timeline(trial);
      expect(result.providers[0].views.map((view) => view.kind)).toEqual(['7d', '7d_fable']);
      for (const view of result.providers[0].views) {
        const { kind } = view;
        const html = render(trial, kind);
        const [headline, chart] = html.split('role="slider"');
        expect(headline).toContain(reason);
        expect(headline).toContain(`b••• · Available again ${back}`);
        expect(html).not.toMatch(/Not applicable|Used up|\/ 0%/);
        expect(chart).toContain('class="forecastLine"');
        const spoken = chart.split('<svg')[0];
        const run = view.paces[0];
        if (stopped) {
          expect(spoken).toContain(`Available again ${back}`);
          expect(run.backAtMs).toBe(reset);
          expect(run.points[0].slice(0, 2)).toEqual([NOW_MS, 0]);
        } else {
          expect(headline).toContain('Not included in forecast');
          expect(chart).not.toContain('Available again');
          expect(spoken).toContain('48% left');
          expect(spoken).toContain('Estimate unavailable');
          expect(lastingOf(result).claude[kind].unknown).toBe(true);
          expect(run.backAtMs).toBeNull();
          expect(run.weekBackAtMs).toBeNull();
          const share = kind === '7d' ? 0.24 : 0.12;
          expect(run.points[0]).toEqual([reset, share, share]);
        }
      }
    }
  );

  test('no current reading leaves a gap until the scheduled account can serve', () => {
    const trial = scheduledReturn();
    trial.snapshot.providers.claude.credentials[0].windows = [];
    for (const view of trial.history.providers[0].views) {
      view.pooled = [[NOW_MS - DAY, 0.6, 1], [NOW_MS, 0, 0]];
      view.capacity = view.left = 0;
      Object.assign(view.accounts[0], { counted: false, points: [], left: 0 });
      const chart = render(trial, view.kind).split('role="slider"')[1];
      const spoken = chart.split('<svg')[0];
      expect(spoken).toContain('Estimate unavailable');
      expect(spoken).not.toMatch(/0% left|Available again|· Read/);
      expect(chart).toContain('class="forecastLine"');
    }
  });

  test('a pooled return adds only spendable balances at the later five-hour reset', () => {
    const trial = scheduledReturn();
    const [, b] = trial.snapshot.providers.claude.credentials;
    const result = timeline(trial);
    for (const view of result.providers[0].views) {
      const run = view.paces[0];
      const share = view.kind === '7d' ? 0.24 : 0.12;
      expect(view.capacity).toBe(1);
      expect(view.left).toBe(0.48);
      const stops = stopsOf(view, run, NOW_MS);
      const before = stops.find((s) => s.t === NOW_MS + 4 * HOUR)!;
      const back = stops.find((s) => s.t === NOW_MS + 5 * HOUR)!;
      expect(before.capacity).toBe(1);
      expect(before.left).toBeCloseTo(0.32);
      expect(accountsAt(view, run, before)).toHaveLength(1);
      expect(back.capacity).toBe(2);
      expect(back.left).toBeCloseTo(0.28 + share);
      expect(accountsAt(view, run, back)[1]).toEqual({ id: b.id, label: b.label, left: share });
      const hours = view.kind === '7d' ? 18 : 15;
      const deadline = lastingOf(result).claude[view.kind].weekEmptyAtMs!;
      expect(Math.abs(deadline - NOW_MS - hours * HOUR)).toBeLessThanOrEqual(HOUR / 3);
    }
    const html = render(trial, '7d');
    expect(html).toContain('Runs out around');
    expect(html).toContain(`Available again ${formatQuotaDeadline(NOW_MS + 5 * HOUR, 'en')}`);
    expect(html).not.toContain(b.id);
    b.useUntilMs = null;
    expect(project(trial).points[0]).toEqual([NOW_MS, 0.48, 0.48]);
  });

  test('a weekly reset restores a scheduled account only for its registered models', () => {
    const trial = scheduledReturn();
    const [, b] = trial.snapshot.providers.claude.credentials;
    const at = NOW_MS + 7 * HOUR + 42_000;
    Object.assign(b.windows[0], { remaining: 0, resetAtMs: at });
    const response = normalizeQuotaPilotTimeline({
      providers: [{ provider: 'claude', views: [{ kind: '7d_fable', ineligible: [b.id] }] }],
    });
    trial.history.providers[0].views[1].ineligible = response!.providers[0].views[0].ineligible;
    const [week, model] = timeline(trial).providers[0].views;
    const back = week.paces[0].points.find(([time]) => time === at)!;
    expect(back[3]).toBe(1);
    expect(back[1]).toBeGreaterThan(1);
    expect(model.forecast).toEqual(['claude-a.json']);
    expect(model.paces[0].weekEmptyAtMs).toBeGreaterThan(NOW_MS);
  });

  test('individual paces keep projecting and identify the excluded return', () => {
    const trial = scheduledReturn();
    const [, b] = trial.snapshot.providers.claude.credentials;
    const view = trial.history.providers[0].views[0];
    view.accounts.push({ ...view.accounts[0], removed: true, id: 'gone', untilMs: NOW_MS - HOUR });
    const run = project(trial);
    expect(run.projection?.basis).toBe('active');
    expect(run.weekEmptyAtMs).toBeGreaterThan(NOW_MS);
    expect(render(trial, '7d')).toContain('b••• · Not included in forecast');
    trial.history.providers[0].provider = 'codex';
    trial.snapshot.providers.codex = trial.snapshot.providers.claude;
    expect(project(trial).projection?.returns?.get(b.id)?.at).toBeNull();
    expect(project(trial).weekEmptyAtMs).toBeGreaterThan(NOW_MS);
  });

  test('an unread return cannot remove an otherwise usable forecast', () => {
    const trial = scheduledReturn();
    trial.snapshot.providers.claude.credentials[1].windows[0].stale = true;
    for (const view of timeline(trial).providers[0].views) {
      expect(view.forecast).toEqual(['claude-a.json']);
      expect(view.paces[0].weekEmptyAtMs).toBeGreaterThan(NOW_MS);
    }
  });

  test.each(['lent', 'filling'] as const)('%s stops drawing quota at the stated time', (use) => {
    const trial = scenario();
    const [a] = trial.snapshot.providers.claude.credentials;
    trial.snapshot.providers.claude.credentials.pop();
    trial.history.providers[0].views[0].accounts.pop();
    a.use = use;
    a.useUntilMs = NOW_MS + HOUR;
    const run = project(trial);
    expect(run.points[6][2]).toBeCloseTo(0.44);
    expect(run.points[12][2]).toBe(run.points[6][2]);
    expect(run.points[6][1]).toBe(0);
    expect(run.points[12][1]).toBe(0);
    expect(run.emptyAtMs).toBe(a.useUntilMs);
    expect(run.weekEmptyAtMs).toBeNull();
    expect(render(trial, '7d')).toContain('Temporary access ends');
    expect(lastingOf(timeline(trial)).claude['7d']).toMatchObject({
      untilMs: a.useUntilMs,
      temporary: true,
    });
  });

  test('access expiring between steps hands the remaining minutes to the next account', () => {
    const trial = scenario();
    const [a] = trial.snapshot.providers.claude.credentials;
    a.use = 'lent';
    a.useUntilMs = NOW_MS + HOUR / 12;
    const run = project(trial);
    expect(run.points[1][2]).toBeCloseTo(0.48 - 0.04 / 12);
    expect(run.points[1][0]).toBe(a.useUntilMs);
    expect(run.points[1][1]).toBeCloseTo(0.24);
    expect(run.points[2][3]).toBeCloseTo(0.24 - 0.04 / 12);
    expect(run.points[2][2]).toBe(run.points[1][2]);
    expect(run.projection?.pauses.some(({ start }) => start === a.useUntilMs)).toBe(false);
  });

  test('an expired loan cannot cover the other account’s weekly outage', () => {
    const trial = scenario();
    const [a, b] = trial.snapshot.providers.claude.credentials;
    a.use = 'lent';
    a.useUntilMs = NOW_MS + HOUR;
    const result = timeline(trial);
    const view = result.providers[0].views[0];
    const run = view.paces[0];
    expect(run.weekEmptyAtMs).toBe(run.emptyAtMs);
    expect(run.weekBackAtMs).toBe(NOW_MS + 100 * HOUR);
    expect(run.projection?.pauses).toEqual([]);
    const at = stopsOf(view, run, NOW_MS).find((s) => s.t === NOW_MS + 15 * HOUR)!;
    expect(at).toMatchObject({ left: 0, capacity: 1 });
    expect(accountsAt(view, run, at)).toEqual([{ id: b.id, label: b.label, left: 0 }]);
    expect(run.points[at.row][2]).toBeCloseTo(0.44);
  });

  test('a removed account cannot contribute its demand to a smaller pool', () => {
    const trial = scenario();
    const { accounts } = trial.history.providers[0].views[0];
    accounts.push({ ...accounts[1], id: 'former', removed: true });
    const run = project(trial);
    expect(run.projection?.basis).toBe('active');
    expect(Math.abs(run.weekEmptyAtMs! - NOW_MS - 36 * HOUR)).toBeLessThanOrEqual(HOUR / 3);
  });

  function expectOnly(
    trial: ReturnType<typeof scenario>,
    name: 'a' | 'b',
    left: number,
    hours: number,
    modelHours = hours
  ) {
    const result = timeline(trial);
    const provider = result.providers[0];
    const id = `claude-${name}.json`;
    const excluded = name === 'a' ? 'claude-b.json' : 'claude-a.json';
    for (const view of provider.views) {
      const run = view.paces[0];
      expect(view.forecast).toEqual([id]);
      expect(run.unknown).toBeNull();
      expect(run.points[0]).toEqual([NOW_MS, left, left]);
      expect(run.projection?.returns?.get(excluded)?.at).toBeNull();
      expect(run.projection?.rates.has(excluded)).toBe(false);
      const stops = stopsOf(view, run, NOW_MS);
      for (const at of [NOW_MS, NOW_MS + HOUR]) {
        const stop = stops.find((s) => s.t === at)!;
        expect(stop.capacity).toBe(1);
        expect(accountsAt(view, run, stop).map((a) => a.id)).toEqual([id]);
      }
      const deadline = lastingOf(result)[provider.provider][view.kind].weekEmptyAtMs!;
      const expected = view.kind === '7d' ? hours : modelHours;
      expect(Math.abs(deadline - NOW_MS - expected * HOUR))
        .toBeLessThanOrEqual(HOUR / 3);
    }
  }

  test.each(['claude', 'codex'])('%s rolls a passed five-hour reset between polls', (provider) => {
    const trial = scenario();
    trial.history.providers[0].provider = provider;
    trial.snapshot.providers[provider] = trial.snapshot.providers.claude;
    const [a, b] = trial.snapshot.providers[provider].credentials;
    for (const c of [a, b]) c.absent.push('7d_fable');
    const { views } = trial.history.providers[0];
    views.push(fableOf(views[0]));
    Object.assign(a.windows[1], { remaining: 0, resetAtMs: NOW_MS });
    Object.assign(b.windows[1], { remaining: 0, resetAtMs: NOW_MS - 1, stale: true });
    for (const view of timeline(trial).providers[0].views) {
      const run = view.paces[0];
      expect(run.points[0]).toEqual([NOW_MS, 0.72, 0.48, 0.24]);
      expect(run.points[6][2]).toBeCloseTo(provider === 'claude' ? 0.44 : 0.46);
      expect(run.weekEmptyAtMs).toBeGreaterThan(NOW_MS);
    }
  });

  test('the snapshot distinguishes a reset from an old reading of a full window', () => {
    const trial = scenario();
    const raw = cred('b', 0.24, 100);
    Object.assign(raw.windows[1], {
      coverage: 'stale', stale: true, remaining: 1, reset_at: null, rolled: true,
    });
    const read = () => {
      trial.snapshot = snapshotOf([cred('a', 0.48, 96), raw]);
      return project(trial);
    };
    expect(read().points[0]).toEqual([NOW_MS, 0.72, 0.48, 0.24]);
    Object.assign(raw.windows[1], { rolled: false });
    read();
    expectOnly(trial, 'a', 0.48, 12);
  });

  test('weekly and model resets roll by whole weeks and leave history intact', () => {
    const trial = scenario();
    const [a, b] = trial.snapshot.providers.claude.credentials;
    const { views } = trial.history.providers[0];
    a.absent.push('7d_fable');
    b.windows[0].resetAtMs = NOW_MS - 8 * DAY;
    b.windows.push({ ...b.windows[0], kind: '7d_fable', resetAtMs: NOW_MS - 2 * DAY });
    views.push(fableOf(views[0]));
    const [week, model] = timeline(trial).providers[0].views;
    expect(week.accounts[1].resetAtMs).toBe(NOW_MS + 6 * DAY);
    expect(model.accounts[1].resetAtMs).toBe(NOW_MS + 5 * DAY);
    for (const view of [week, model]) {
      expect(view.paces[0].points[0]).toEqual([NOW_MS, 1.48, 0.48, 1]);
      expect(last(view.accounts[1].points)).toEqual([NOW_MS, 1]);
    }
    expect(last(views[0].accounts[1].points)).toEqual([NOW_MS, 0.24]);
    expect(b.windows[0].remaining).toBe(0.24);
  });

  test('a returning account joins after its weekly balance rolls over', () => {
    const trial = scheduledReturn();
    const [, b] = trial.snapshot.providers.claude.credentials;
    const back = NOW_MS + 5 * HOUR;
    for (const w of b.windows) Object.assign(w, { remaining: 0, resetAtMs: NOW_MS - 1 });
    b.useUntilMs = back;
    for (const view of timeline(trial).providers[0].views) {
      const run = view.paces[0];
      expect(view.capacity).toBe(1);
      expect(run.points.find(([t]) => t === back)?.[1]).toBeCloseTo(1.28);
      expect(run.projection?.returns?.get(b.id)?.at).toBe(back);
    }
  });

  test('the plugin keeps idle readings current until it reports them stale', () => {
    const trial = scenario();
    const at = NOW_MS - 90 * 60_000;
    const [a] = trial.snapshot.providers.claude.credentials;
    for (const w of a.windows) w.observedAtMs = at;
    trial.history.providers[0].views[0].accounts[0].observedAtMs = at;
    expect(project(trial).weekEmptyAtMs).toBeGreaterThan(NOW_MS);
    a.windows[0].stale = true;
    expectOnly(trial, 'b', 0.24, 6);
    trial.snapshot.providers.claude.credentials[1].windows[0].stale = true;
    expect(project(trial)).toMatchObject({ unknown: 'unread', points: [], weekEmptyAtMs: null });
  });

  test('the timeline itself still expires after 15 minutes', () => {
    const trial = scenario();
    trial.history.toMs -= 16 * 60_000;
    expect(project(trial).points).toEqual([]);
  });

  test('a newer snapshot updates the plotted balance, account details and Ledger together', () => {
    const trial = scenario();
    const [a] = trial.snapshot.providers.claude.credentials;
    const resetAtMs = NOW_MS + 120 * HOUR;
    a.plan = 'Team';
    Object.assign(a.windows[0], { observedAtMs: NOW_MS, remaining: 0.36, resetAtMs });
    const result = timeline(trial);
    const view = result.providers[0].views[0];
    expect(last(view.pooled)).toEqual([NOW_MS, 0.6, 2]);
    expect(view.accounts[0]).toMatchObject({ left: 0.36, plan: 'Team', resetAtMs });
    expect(last(view.accounts[0].points)).toEqual([NOW_MS, 0.36]);
    expect(view.paces[0].points[0]).toEqual([NOW_MS, 0.6, 0.36, 0.24]);
    const deadline = lastingOf(result).claude['7d'].weekEmptyAtMs!;
    expect(Math.abs(deadline - NOW_MS - 15 * HOUR)).toBeLessThanOrEqual(HOUR / 3);
    expect(trial.history.providers[0].views[0].accounts[0].left).toBe(0.48);
  });

  test('a newer timeline wins between snapshot polls, but equal-age conflicts do not', () => {
    const trial = scenario();
    const [a] = trial.snapshot.providers.claude.credentials;
    a.windows[0].remaining = 0.1;
    expectOnly(trial, 'b', 0.24, 6);
    const account = trial.history.providers[0].views[0].accounts[0];
    account.observedAtMs = NOW_MS;
    account.resetAtMs = NOW_MS + 96 * HOUR;
    const result = timeline(trial);
    expect(result.providers[0].views[0].paces[0].points[0]).toEqual([NOW_MS, 0.72, 0.48, 0.24]);
    const deadline = lastingOf(result).claude['7d'].weekEmptyAtMs!;
    expect(Math.abs(deadline - NOW_MS - 18 * HOUR)).toBeLessThanOrEqual(HOUR / 3);
    account.plan = 'Team';
    expectOnly(trial, 'b', 0.24, 6);
  });

  test('history outside the 24-hour pace never changes the week or Fable', () => {
    const trial = scenario();
    const { views } = trial.history.providers[0];
    for (const c of trial.snapshot.providers.claude.credentials) c.absent.push('7d_fable');
    views.push(fableOf(views[0]));
    const short = timeline(trial);
    trial.history.range = '38d';
    trial.history.fromMs = NOW_MS - 38 * DAY;
    views[0].accounts.push({
      ...views[0].accounts[0], id: 'gone', removed: true, untilMs: NOW_MS - 20 * DAY,
    });
    const long = timeline(trial);
    expect(lastingOf(long)).toEqual(lastingOf(short));
    for (const v of long.providers[0].views) {
      expect(v.paces[0].projection?.basis).toBe('combined');
      expect(v.accounts.some((a) => a.removed)).toBe(true);
    }
  });

  test.each(['claude', 'codex'])('%s excludes a signed-out account from both forecasts', (provider) => {
    const trial = scenario();
    trial.history.providers[0].provider = provider;
    trial.snapshot.providers[provider] = trial.snapshot.providers.claude;
    const [a, b] = trial.snapshot.providers[provider].credentials;
    Object.assign(b, { readFailure: 'refused', readStatus: 401 });
    const { views } = trial.history.providers[0];
    a.absent.push('7d_fable');
    b.absent.push('7d_fable');
    views.push(fableOf(views[0]));
    expectOnly(trial, 'a', 0.48, provider === 'claude' ? 12 : 24);
    if (provider === 'claude') {
      const html = render(trial, '7d_fable');
      expect(html).toContain('b••• · Not included in forecast');
      expect(html).toContain('Runs out around');
      expect(html).not.toContain(b.id);
    }
    Object.assign(a, { readFailure: 'refused', readStatus: 401 });
    expect(project(trial)).toMatchObject({ unknown: 'login', unknownAccounts: [a.id, b.id], points: [] });
  });

  test('a transient failure preserves a fresh reading until it becomes stale', () => {
    const trial = scenario();
    const [, b] = trial.snapshot.providers.claude.credentials;
    Object.assign(b, { readFailure: 'refused', readStatus: 503 });
    expect(project(trial).points[0]).toEqual([NOW_MS, 0.72, 0.48, 0.24]);
    b.windows[1].stale = true;
    expectOnly(trial, 'a', 0.48, 12);
  });

  test.each(['claude', 'codex'])('%s never burns a mixed-plan limit change', (provider) => {
    const trial = scenario();
    trial.history.providers[0].provider = provider;
    trial.snapshot.providers[provider] = trial.snapshot.providers.claude;
    const { views } = trial.history.providers[0];
    for (const c of trial.snapshot.providers[provider].credentials) c.absent.push('7d_fable');
    views.push(fableOf(structuredClone(views[0])));
    const change = { atMs: NOW_MS - HOUR, mark: 'limit' as const, before: 0.9, after: 0.48 };
    views[0].accounts[1].marks.push(change);
    expectOnly(trial, 'a', 0.48, provider === 'claude' ? 12 : 24);
    change.atMs = NOW_MS - DAY;
    views[1].accounts[0].marks.push({ ...change, atMs: NOW_MS });
    const [week, model] = timeline(trial).providers[0].views;
    expect(week.paces[0].weekEmptyAtMs).toBeGreaterThan(NOW_MS);
    expect(model.forecast).toEqual(['claude-b.json']);
    expect(model.paces[0].projection?.returns?.get('claude-a.json')?.at).toBeNull();
  });

  test.each(['cooling', 'rest'])('a timed %s delays service without losing quota', (pause) => {
    const trial = scenario();
    const [a, b] = trial.snapshot.providers.claude.credentials;
    for (const c of [a, b]) c.absent.push('7d_fable');
    const { views } = trial.history.providers[0];
    views.push(fableOf(views[0]));
    if (pause === 'cooling') {
      a.reason = 'cooling down on some model';
      a.heldUntilMs = NOW_MS + HOUR;
    } else {
      a.rest = { untilMs: NOW_MS + HOUR, moments: 2 };
    }
    const result = timeline(trial);
    for (const view of result.providers[0].views) {
      const run = view.paces[0];
      expect(view.forecast).toEqual([a.id, b.id]);
      const firstHour = run.points.find(([at]) => at === NOW_MS + HOUR)!;
      expect(firstHour[2]).toBe(0.48);
      expect(firstHour[3]).toBeCloseTo(0.20);
      const deadline = lastingOf(result).claude[view.kind].weekEmptyAtMs!;
      expect(Math.abs(deadline - NOW_MS - 18 * HOUR)).toBeLessThanOrEqual(HOUR / 3);
    }
    expect(render(trial, '7d')).not.toContain('Not included in forecast');
  });

  test.each([
    { hold: 6 * HOUR + 42_000, rest: 0, delay: 6 * HOUR + 42_000 },
    { hold: 6 * HOUR, rest: 7 * HOUR + 42_000, delay: 7 * HOUR + 42_000 },
    { hold: 2 * HOUR, rest: 0, delay: 5 * HOUR },
  ])('scheduled access waits $delay ms for all holds and resets', ({ hold, rest, delay }) => {
    const trial = scheduledReturn();
    const [, b] = trial.snapshot.providers.claude.credentials;
    b.reason = 'cooling down on some model';
    b.heldUntilMs = NOW_MS + hold;
    if (rest) b.rest = { untilMs: NOW_MS + rest, moments: 2 };
    const at = NOW_MS + delay;
    for (const view of timeline(trial).providers[0].views) {
      const run = view.paces[0];
      expect(run.projection?.returns?.get(b.id)?.at).toBe(at);
      const stops = stopsOf(view, run, NOW_MS);
      expect(stops.find((s) => s.t === at)?.capacity).toBe(2);
      expect(last(stops.filter((s) => s.t < at)).capacity).toBe(1);
    }
  });

  test('an indefinite cooldown excludes only the paused account', () => {
    const trial = scenario();
    const [a] = trial.snapshot.providers.claude.credentials;
    a.reason = 'cooling down on some model';
    a.heldUntilMs = null;
    expectOnly(trial, 'b', 0.24, 6);
    expect(render(trial, '7d')).toContain('a••• · Not included in forecast');
  });

  test.each([
    { before: 0.92, burn: 0.50 / 24, hours: 43.2 },
    { before: 0.90, burn: 0.48 / 24, hours: 45 },
  ])('the remaining account takes all Claude demand for $hours hours', ({ before, burn, hours }) => {
    const trial = scenario();
    const [a, b] = trial.snapshot.providers.claude.credentials;
    Object.assign(a, { readFailure: 'refused', readStatus: 401 });
    b.windows[0].remaining = 0.9;
    for (const c of [a, b]) c.absent.push('7d_fable');
    const { views } = trial.history.providers[0];
    const week = views[0];
    week.accounts[1].left = 0.9;
    week.accounts[1].points = [[NOW_MS - DAY, before], [NOW_MS, 0.9]];
    week.pooled = [[NOW_MS - DAY, 0.96 + before, 2], [NOW_MS, 1.38, 2]];
    week.left = 1.38;
    week.paces[0].burn = burn;
    views.push(fableOf(week, { [a.id]: burn - (before - 0.9) / 24, [b.id]: (before - 0.9) / 24 }));
    expectOnly(trial, 'b', 0.9, hours);
    for (const view of timeline(trial).providers[0].views) {
      const run = view.paces[0];
      expect(run.burn).toBeCloseTo(burn);
      expect(run.points[6][1]).toBeCloseTo(0.9 - burn);
    }
  });

  test('Fable keeps demand from a signed-out account and drops only removed demand', () => {
    const trial = scenario();
    const [a, b] = trial.snapshot.providers.claude.credentials;
    Object.assign(a, { readFailure: 'refused', readStatus: 401 });
    for (const c of [a, b]) c.absent.push('7d_fable');
    const { views } = trial.history.providers[0];
    const former = { ...views[0].accounts[0], id: 'former', removed: true };
    const model = fableOf({ ...views[0], accounts: [...views[0].accounts, former] });
    model.paces[0].burn = 0.06;
    views.push(model);
    const result = timeline(trial).providers[0].views[1];
    expect(result.forecast).toEqual([b.id]);
    expect(result.paces[0].burn).toBeCloseTo(0.04);
  });

  test.each([
    { code: 'other_window', message: 'Different limit · a•••' },
    { code: 'unread', message: 'No reading for a•••' },
    { code: 'login', message: 'Signed out · a•••' },
  ])('an empty Codex week still explains $code and keeps Ledger unknown', ({ code, message }) => {
    const trial = scenario();
    trial.snapshot.providers.codex = trial.snapshot.providers.claude;
    const group = trial.history.providers[0];
    group.provider = 'codex';
    const [a] = trial.snapshot.providers.codex.credentials;
    trial.snapshot.providers.codex.credentials.pop();
    if (code === 'other_window') {
      a.windows = [{ ...a.windows[0], kind: '30d' }];
      a.absent.push('7d');
    } else {
      a.windows = [];
      if (code === 'login') Object.assign(a, { readFailure: 'refused', readStatus: 401 });
    }
    const week = group.views[0];
    week.accounts = [{ ...week.accounts[0], counted: false, points: [], left: 0 }];
    week.pooled = [];
    week.forecast = [];
    week.capacity = week.left = 0;
    Object.assign(week.paces[0], {
      burn: 0, unknown: code === 'login' ? 'unread' : code, unknownAccounts: [a.id],
    });
    const result = timeline(trial);
    expect(result.providers[0].views[0].paces[0]).toMatchObject({
      unknown: code, unknownAccounts: [a.id], points: [],
    });
    expect(lastingOf(result).codex['7d']).toMatchObject({ unknown: true, weekEmptyAtMs: null });
    const html = render(trial, '7d');
    expect(html).toContain(message);
    expect(html).not.toContain('Not enough history');
    expect(html).not.toContain(a.id);
  });

  test.each([
    { code: 'unread', expected: 'unread', accounts: ['claude-b.json'] },
    { code: 'plans_differ', expected: 'no_reading', accounts: [] },
  ])('missing or expired data reports $expected for $code', ({ code, expected, accounts }) => {
    const trial = scenario();
    const [view] = trial.history.providers[0].views;
    Object.assign(view.paces[0], { unknown: code, unknownAccounts: accounts });
    const reason = { unknown: expected, unknownAccounts: accounts, points: [] };
    setSystemTime(NOW_MS);
    try {
      expect(projectedTimeline(null, trial.history, '24h')!.providers[0].views[0].paces[0])
        .toMatchObject(reason);
    } finally {
      setSystemTime();
    }
    view.pooled = [];
    expect(project(trial)).toMatchObject(reason);
    view.pooled = [[NOW_MS, 0.72, 2]];
    trial.history.toMs -= 16 * 60_000;
    expect(project(trial)).toMatchObject(reason);
  });

  test('Codex applies a named plugin reason only to the affected account', () => {
    const trial = scenario();
    trial.snapshot.providers.codex = trial.snapshot.providers.claude;
    const group = trial.history.providers[0];
    group.provider = 'codex';
    const [a] = trial.snapshot.providers.codex.credentials;
    a.windows[0].kind = '30d';
    a.absent.push('7d');
    Object.assign(group.views[0].paces[0], { unknown: 'other_window', unknownAccounts: [a.id] });
    expectOnly(trial, 'b', 0.24, 12);
  });

  test('the model projects only accounts with a matching weekly projection', () => {
    const trial = scenario();
    const { views } = trial.history.providers[0];
    const week = views[0];
    const [a, b] = trial.snapshot.providers.claude.credentials;
    for (const account of [a, b]) account.absent.push('7d_fable');
    views.unshift({ ...fableOf(week), accounts: [...week.accounts] });
    week.accounts[1].points = [[NOW_MS, 0.24]];
    week.accounts.push({ ...week.accounts[0], id: 'former', removed: true });
    expectOnly(trial, 'a', 0.48, 24, 12);
  });

  test('Fable history survives an account being switched off or removed', () => {
    for (const removed of [false, true]) {
      const trial = scenario();
      const { views } = trial.history.providers[0];
      const [a, b] = trial.snapshot.providers.claude.credentials;
      a.absent.push('7d_fable');
      b.use = 'off';
      views[0].accounts[1].removed = removed;
      views.unshift(fableOf(views[0]));
      const [model] = timeline(trial).providers[0].views;
      expect(last(model.accounts[0].points)).toEqual([NOW_MS, 0.48]);
      expect(model.pooled).toEqual([[NOW_MS, 0.48, 1]]);
      expect(model.forecast).toEqual([a.id]);
      expect(Math.abs(model.paces[0].weekEmptyAtMs! - NOW_MS - DAY)).toBeLessThanOrEqual(HOUR / 3);
    }
  });
});

describe('a model shares the Claude week', () => {
  const forecast = (used: number, lastUseHoursAgo = 0, fiveHourPause = false, modelLeft?: number) => {
    const account = fiveHourPause ? cred('a', 0.48, 96, 0.25, 4) : cred('a', 0.48, 96);
    const left = modelLeft ?? (fiveHourPause ? 0.48 : 0.24);
    account.windows.push({ ...account.windows[0], kind: '7d_fable', remaining: left });
    const history = timelineOf([{ name: 'a', left: 0.48, perHour: 2 }]);
    history.toMs = NOW_MS;
    history.untilMs = NOW_MS + 7 * DAY;
    const week = history.providers[0].views[0];
    week.pooled = [[NOW_MS, 0.48, 1]];
    week.paces = [{
      pace: '24h',
      burn: 0.02,
      unknown: null,
      unknownAccounts: [],
      points: [],
      emptyAtMs: null,
      backAtMs: null,
      weekEmptyAtMs: null,
      weekBackAtMs: null,
    }];
    // A twelve-hour burst. Its active hourly rate is twice its daily average.
    const last = NOW_MS - lastUseHoursAgo * HOUR;
    const points: [number, number][] = Array.from({ length: 13 }, (_, i) => [
      last - (12 - i) * HOUR,
      left + (used * (12 - i)) / 12,
    ]);
    if (last < NOW_MS) points.push([NOW_MS, left]);
    const burn = lastUseHoursAgo ? 0 : used / 24;
    // The response can list the model before its shared week.
    history.providers[0].views.unshift({
      ...week,
      kind: '7d_fable',
      accounts: [{ ...week.accounts[0], left, points }],
      pooled: [[NOW_MS, left, 1]],
      paces: [{
        ...week.paces[0],
        burn,
        modelUsePerHour: new Map([[account.id, burn]]),
        unknown: burn ? null : 'flat',
      }],
    });
    setSystemTime(NOW_MS);
    try {
      const result = projectedTimeline(snapshotOf([account]), history, '24h')!;
      const [model, shared] = result.providers[0].views;
      return { model, run: model.paces[0], week: shared.paces[0], ledger: lastingOf(result).claude };
    } finally {
      setSystemTime();
    }
  };

  test('the weekly balance runs out before Fable alone would', () => {
    const { run, week, ledger } = forecast(0.06);
    expect(week.weekEmptyAtMs).toBeGreaterThan(NOW_MS);
    expect(run.weekEmptyAtMs).toBe(week.weekEmptyAtMs);
    expect(ledger['7d_fable'].weekEmptyAtMs).toBe(week.weekEmptyAtMs);
    expect(run.points.find(([, left]) => left === 0)?.[0] ?? null).toBe(week.weekEmptyAtMs);
    expect(run.weekBackAtMs).toBe(NOW_MS + 96 * HOUR);
    expect(run.emptyAtMs).toBe(run.weekEmptyAtMs);
    expect(run.points.every(([, left, a], i) => a === left && left <= week.points[i][1])).toBe(true);
  });

  test('a shared five-hour pause does not charge both rates against the same quota', () => {
    const { run, week } = forecast(0.06, 0, true);
    // The week spends more before pausing. Both projections have stopped by the hour.
    const afterHour = (points: number[][]) => points.find(([at]) => at === NOW_MS + HOUR)![1];
    expect(afterHour(week.points)).toBeCloseTo(0.48 - 0.02 / 3, 6);
    expect(afterHour(run.points)).toBeCloseTo(afterHour(week.points), 6);
  });

  test('a smaller Fable balance stops falling throughout the shared five-hour pause', () => {
    const { run, week } = forecast(0.06, 0, true, 0.01);
    const back = NOW_MS + 4 * HOUR;
    expect(week.backAtMs).toBe(back);
    expect(run.backAtMs).toBe(back);
    expect(run.points[6][1]).toBeCloseTo(run.points[24][1], 8);
    expect(run.weekEmptyAtMs).toBeGreaterThan(back);
  });

  test('Fable runs out first at its total pace, even when the last active pace is higher', () => {
    const { run, week, ledger } = forecast(0.36);
    expect(run.projection?.basis).toBe('combined');
    expect(run.weekEmptyAtMs).toBeLessThan(week.weekEmptyAtMs!);
    expect(Math.abs(run.weekEmptyAtMs! - NOW_MS - 16 * HOUR)).toBeLessThanOrEqual(HOUR / 6);
    expect(run.points.find(([, left]) => left === 0)?.[0] ?? null).toBe(run.weekEmptyAtMs);
    expect(ledger['7d_fable'].weekEmptyAtMs).toBe(run.weekEmptyAtMs);
  });

  test('without Fable use in the selected period, neither an old burst nor the week gives it a date', () => {
    const { model, week, ledger } = forecast(0.12, 30);
    expect(week.weekEmptyAtMs).toBeGreaterThan(NOW_MS);
    expect(model.paces[0]).toMatchObject({ unknown: 'flat', points: [] });
    expect(model.forecast).toHaveLength(0);
    expect(model.pooled).toEqual([[NOW_MS, 0.24, 1]]);
    expect(ledger['7d_fable']).toMatchObject({ unknown: true, weekEmptyAtMs: null });
  });

  /**
   * What the plugin sends for one account with 50% of its week and 60% of Fable left, both until
   * six days from now: the line and `burn` of Fable's view are those of the lesser figure, the week.
   */
  const weekIsLesser = (fableUse: number | null, five = 1, fiveIn = 5) => {
    const account = cred('a', 0.5, 144, five, fiveIn);
    account.windows.push({ ...account.windows[0], kind: '7d_fable', remaining: 0.6 });
    const pace = { pace: '24h', burn: 0.1 / 24, points: [] };
    const view = {
      since: NOW_MS - DAY,
      left: 0.5,
      capacity: 1,
      pooled: [[NOW_MS - DAY, 0.6, 1], [NOW_MS, 0.5, 1]],
      forecast: [account.id],
      accounts: [{
        id: account.id,
        label: account.label,
        plan: account.plan,
        counted: true,
        left: 0.5,
        observed_at: NOW_MS - 60_000,
        reset_at: NOW_MS + 144 * HOUR,
        points: Array.from({ length: 145 }, (_, i) => [
          NOW_MS - (144 - i) * (HOUR / 6),
          0.5 + (0.1 * (144 - i)) / 144,
        ]),
      }],
    };
    const own = fableUse === null ? {} : { model_use_per_hour: { [account.id]: fableUse } };
    const history = normalizeQuotaPilotTimeline({
      range: '7d',
      from: NOW_MS - 7 * DAY,
      to: NOW_MS,
      until: NOW_MS + 7 * DAY,
      providers: [{
        provider: 'claude',
        views: [
          { ...view, kind: '7d', paces: [pace] },
          { ...view, kind: '7d_fable', paces: [{ ...pace, ...own }] },
        ],
      }],
    })!;
    setSystemTime(NOW_MS);
    try {
      const result = projectedTimeline(snapshotOf([account]), history, '24h')!;
      const [week, model] = result.providers[0].views;
      return { id: account.id, week: week.paces[0], model, run: model.paces[0], ledger: lastingOf(result).claude };
    } finally {
      setSystemTime();
    }
  };
  const hoursAhead = (at: number | null) => ((at ?? 0) - NOW_MS) / HOUR;

  test('Fable spends its own balance at its own pace while the week is the lesser figure', () => {
    // Fable fell from 80% to 60% in the day: its 60 points last 72 hours, the week's 50 last 120.
    const { id, week, run, ledger } = weekIsLesser(0.2 / 24);
    expect(hoursAhead(week.weekEmptyAtMs)).toBeCloseTo(120, 0);
    expect(Math.abs(hoursAhead(run.weekEmptyAtMs) - 72)).toBeLessThanOrEqual(1 / 3);
    expect(ledger['7d_fable'].weekEmptyAtMs).toBe(run.weekEmptyAtMs);
    expect(run.projection?.rates.get(id)).toBeCloseTo(0.2 / 24, 8);
    expect(week.projection?.rates.get(id)).toBeCloseTo(0.1 / 24, 8);
  });

  test("Fable's own pace does not spend the five-hour quota faster than the account does", () => {
    // 45% of the five hours in three: 75% in a whole window, so no window runs out.
    const { week, run } = weekIsLesser(0.2 / 24, 0.55, 2);
    expect(week.projection?.pauses).toEqual([]);
    expect(run.projection?.pauses).toEqual([]);
    expect(Math.abs(hoursAhead(run.weekEmptyAtMs) - 72)).toBeLessThanOrEqual(1 / 3);
  });

  test.each([
    ['Fable was not used', 0],
    ['the plugin does not name its use', null],
  ])("the week's use gives Fable no date when %s", (_, use) => {
    const { week, model, run, ledger } = weekIsLesser(use);
    expect(week.weekEmptyAtMs).toBeGreaterThan(NOW_MS);
    expect(run).toMatchObject({ unknown: 'no_reading', points: [], weekEmptyAtMs: null });
    expect(model.forecast).toEqual([]);
    expect(ledger['7d'].weekEmptyAtMs).toBe(week.weekEmptyAtMs);
    expect(ledger['7d_fable']).toBeUndefined();
  });
});
