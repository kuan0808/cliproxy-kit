import { describe, expect, setSystemTime, test } from 'bun:test';
import { outlookOf, projectedTimeline } from '@/features/quota/pages/outlook';
import { lastingOf } from '@/features/quota/timelineModel';
import { normalizeQuotaPilotSnapshot } from '@/services/api/quotaPilot';
import type { QuotaPilotTimeline } from '@/types';
import { NOW_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (at: number) => new Date(at).toISOString();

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

describe('how far the quota goes', () => {
  test('each account falls at its own pace, one after the other, whatever its plan', () => {
    // a: 48% at 2% an hour is a day; b: 24% at 2% an hour is half a day more.
    const o = outlookOf(
      snapshotOf([cred('a', 0.48, 96), cred('b', 0.24, 100)]),
      timelineOf([
        { name: 'a', left: 0.48, perHour: 2 },
        { name: 'b', left: 0.24, perHour: 2 },
      ]),
      'claude',
      NOW_MS
    )!;
    expect(o.turn?.label).toBe('a•••');
    expect(Math.abs(o.turn!.emptyAt! - NOW_MS - DAY)).toBeLessThanOrEqual(HOUR);
    const b = o.runners.find((r) => r.label === 'b•••')!;
    expect(b.turnAt).toBe(o.turn!.emptyAt);
    expect(Math.abs(o.gap!.from - NOW_MS - 1.5 * DAY)).toBeLessThanOrEqual(HOUR);
    // Nothing until the first of them is reset.
    expect(o.gap!.to).toBe(NOW_MS + 96 * HOUR);
    expect(o.gap!.who).toBe(o.turn!.id);
  });

  test('one that lasts until its reset leaves no gap and says no time it runs out', () => {
    const o = outlookOf(
      snapshotOf([cred('a', 0.9, 24)]),
      timelineOf([{ name: 'a', left: 0.9, perHour: 0.5 }]),
      'claude',
      NOW_MS
    )!;
    expect(o.paced).toBe(true);
    expect(o.gap).toBeNull();
    expect(o.turn!.emptyAt).toBeNull();
  });

  test('all used up: nobody works until the first reset', () => {
    const o = outlookOf(
      snapshotOf([cred('a', 0, 30), cred('b', 0, 20)]),
      timelineOf([]),
      'claude',
      NOW_MS
    )!;
    expect(o.turn).toBeNull();
    expect(o.runners.map((r) => [r.label, r.state, r.spent])).toEqual([
      ['b•••', 'out', 'week'],
      ['a•••', 'out', 'week'],
    ]);
    expect(o.gap).toEqual({ from: NOW_MS, to: NOW_MS + 20 * HOUR, who: 'claude-b.json' });
  });

  test('without a pace nothing is said about how far it goes', () => {
    const o = outlookOf(snapshotOf([cred('a', 0.5, 60)]), null, 'claude', NOW_MS)!;
    expect(o.turn?.label).toBe('a•••');
    expect(o.paced).toBe(false);
    expect(o.gap).toBeNull();
  });

  test('no account, nothing to say', () => {
    expect(outlookOf(snapshotOf([cred('a', 0.5, 60)]), null, 'codex', NOW_MS)).toBeNull();
  });
});

describe('projecting measured demand across plans', () => {
  const scenario = () => {
    const snapshot = snapshotOf([cred('a', 0.48, 96), cred('b', 0.24, 100)]);
    const history = timelineOf([
      { name: 'a', left: 0.48, perHour: 2 },
      { name: 'b', left: 0.24, perHour: 2 },
    ]);
    history.toMs = NOW_MS;
    const view = history.providers[0].views[0];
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

  const project = ({ history, snapshot }: ReturnType<typeof scenario>) => {
    setSystemTime(NOW_MS);
    try {
      return projectedTimeline(snapshot, history, '24h')!.providers[0].views[0].paces[0];
    } finally {
      setSystemTime();
    }
  };

  test('one measured total drives the plotted zero and its headline', () => {
    const run = project(scenario());
    expect(run.projection?.basis).toBe('combined');
    expect(run.weekEmptyAtMs).toBe(run.points.find(([, left]) => left === 0)?.[0] ?? null);
    expect(Math.abs(run.weekEmptyAtMs! - NOW_MS - 18 * HOUR)).toBeLessThanOrEqual(HOUR / 3);
    expect(run.projection?.rates.get('claude-a.json')).toBeCloseTo(0.02);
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
    views.unshift({ ...views[0], kind: '7d_fable' });
    const run = project(trial);
    expect(run.projection?.basis).toBe('combined');
    expect(run.points[0]).toEqual([NOW_MS, 0.72, 0.48, 0.24]);
    expect(Math.abs(run.weekEmptyAtMs! - NOW_MS - 18 * HOUR)).toBeLessThanOrEqual(HOUR / 3);
  });

  test('a removed account cannot contribute its demand to a smaller pool', () => {
    const trial = scenario();
    const { accounts } = trial.history.providers[0].views[0];
    accounts.push({ ...accounts[1], id: 'former', removed: true });
    const run = project(trial);
    expect(run.projection?.basis).toBe('active');
    expect(Math.abs(run.weekEmptyAtMs! - NOW_MS - 36 * HOUR)).toBeLessThanOrEqual(HOUR / 3);
  });

  test('a combined rate never makes stale readings forecastable', () => {
    const trial = scenario();
    trial.history.providers[0].views[0].accounts[0].observedAtMs = NOW_MS - HOUR;
    expect(project(trial)).toBeUndefined();
  });
});

describe('a model shares the Claude week', () => {
  const forecast = (used: number, lastUseHoursAgo = 0, fiveHourPause = false) => {
    const account = fiveHourPause ? cred('a', 0.48, 96, 0.25, 4) : cred('a', 0.48, 96);
    const left = fiveHourPause ? 0.48 : 0.24;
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
      paces: [{ ...week.paces[0], burn, unknown: burn ? null : 'flat' }],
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
    expect(model.paces).toHaveLength(0);
    expect(model.forecast).toHaveLength(0);
    expect(model.pooled).toEqual([[NOW_MS, 0.24, 1]]);
    expect(ledger['7d_fable']).toBeUndefined();
  });
});
