import { describe, expect, test } from 'bun:test';
import {
  buildLedger,
  windowStop,
  maskEmail,
  snapshotAgeParts,
  reasonKey,
  maskFileName,
  usedOfShown,
} from '@/features/quota/ledgerModel';
import { normalizeQuotaPilotSnapshot } from '@/services/api/quotaPilot';
import { NOW_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';

const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;

describe('ledger', () => {
  const ledger = buildLedger(snapshot, 'all', '', NOW_MS);
  const [claude, codex] = ledger.groups;

  test('orders providers like the page tabs and keeps routing order inside each', () => {
    expect(ledger.groups.map((group) => group.provider)).toEqual(['claude', 'codex']);
    expect(claude.rows.map((row) => [row.order, row.label])).toEqual([
      [1, 'a•••'],
      [2, 'b•••'],
    ]);
  });

  test('marks serving accounts and only the first ready account as next', () => {
    expect(claude.rows.map((row) => [row.serving, row.sessions, row.next])).toEqual([
      [true, 2, false],
      [false, 0, true],
    ]);
    expect(codex.rows[0].next).toBe(true);
  });

  test('sums each window as shown, and counts the accounts whatever the search shows', () => {
    expect(claude.pools['7d']).toMatchObject({ used: 137, capacity: 200, known: 2, unread: [] });
    expect(claude.pools['5h']).toMatchObject({ used: 32, capacity: 200, known: 2, unread: [] });
    // Only a reports a Fable week; b's is not known, so it is named and its 100% still counts.
    expect(claude.pools['7d_fable']).toMatchObject({ used: 0, capacity: 200, known: 1 });
    expect(claude.pools['7d_fable']?.unread.map((row) => row.label)).toEqual(['b•••']);
    expect(codex.pools['7d']).toMatchObject({ used: 7, capacity: 100, known: 1, unread: [] });
    expect(codex.pools['5h']).toBeUndefined();
    expect([claude.accounts, codex.accounts]).toEqual([2, 1]);
    expect(buildLedger(snapshot, 'all', 'bob@', NOW_MS).groups[0].accounts).toBe(2);
  });

  test('a limit the provider says none of its accounts has is named for the group; one not read yet is not', () => {
    const window = (kind: string, remaining: number) => ({
      kind,
      remaining,
      reset_at: '2026-10-10T00:00:00Z',
    });
    const plans = (third: object[]) =>
      buildLedger(
        normalizeQuotaPilotSnapshot({
          providers: {
            claude: {
              credentials: [
                {
                  id: 'claude-a.json',
                  label: 'a•••',
                  windows: [window('7d', 0.6)],
                  absent: ['5h', '7d_fable', '7d_opus'],
                },
                {
                  id: 'claude-b.json',
                  label: 'b•••',
                  windows: [window('7d', 0.4), window('7d_opus', 0.9)],
                  absent: ['7d_fable', '5h'],
                },
                ...third,
              ],
            },
          },
        })!,
        'all',
        '',
        NOW_MS
      ).groups[0];
    // b has an Opus window, so only the 5-hour and Fable ones are no account's.
    expect(plans([]).noLimit).toEqual(['5h', '7d_fable']);
    // The Opus pool, as its card on the Usage view, counts b alone: a has no such window.
    expect(plans([]).pools['7d_opus']).toMatchObject({ used: 10, capacity: 100, known: 1, unread: [] });
    // c's 5-hour window is only not read yet: nothing says the plan has none.
    expect(
      plans([
        { id: 'claude-c.json', label: 'c•••', windows: [window('7d', 0.5)], absent: ['7d_fable'] },
      ]).noLimit
    ).toEqual(['7d_fable']);
  });

  test.each(['5h', '7d', '7d_fable', '7d_opus', '7d_sonnet', '7d_future'])(
    'a displayed %s window overrides a duplicate account absence',
    (kind) => {
      const absent = normalizeQuotaPilotSnapshot({
        providers: {
          claude: {
            credentials: [
              { id: 'primary.json', windows: [], absent: [kind, '7d_absent'] },
              {
                id: 'secondary.json',
                same_as: 'primary.json',
                windows: [],
                absent: [kind, '7d_absent'],
              },
            ],
          },
        },
      })!;
      expect(buildLedger(absent, 'all', '', NOW_MS).groups[0].noLimit).toContain(kind);

      for (const reportingIndex of [0, 1]) {
        const updated = structuredClone(absent);
        const credentials = updated.providers.claude.credentials;
        const reporting = credentials[reportingIndex];
        reporting.windows = [
          {
            kind,
            label: kind,
            remaining: 0.8,
            resetAtMs: NOW_MS + 86_400_000,
            observedAtMs: NOW_MS,
            stale: false,
            confirming: null,
          },
        ];
        reporting.absent = ['7d_absent'];

        for (const reverse of [false, true]) {
          if (reverse) credentials.reverse();
          for (const tab of ['all', 'claude']) {
            const ledger = buildLedger(updated, tab, '', NOW_MS);
            expect(ledger.kinds).toEqual([kind]);
            expect(ledger.groups[0].noLimit).toEqual(['7d_absent']);
            expect(buildLedger(updated, tab, reporting.id, NOW_MS).groups[0].noLimit).toEqual([
              '7d_absent',
            ]);
            const other = credentials.find((credential) => credential.id !== reporting.id)!;
            expect(buildLedger(updated, tab, other.id, NOW_MS).groups[0].noLimit).toContain(kind);
          }
        }
      }
    }
  );

  test('a pool holds every account with the window, and names those not read yet', () => {
    const window = (kind: string, remaining: number) => ({ kind, remaining, reset_at: '2026-10-10T00:00:00Z' });
    const pools = normalizeQuotaPilotSnapshot({
      providers: {
        codex: {
          credentials: [
            { id: 'codex-a.json', label: 'a•••', windows: [window('5h', 0.8), window('7d', 0.7)] },
            { id: 'codex-b.json', label: 'b•••', windows: [] },
            { id: 'codex-c.json', label: 'c•••', windows: [window('7d', 0.9)], absent: ['5h'] },
          ],
        },
      },
    })!;
    const [group] = buildLedger(pools, 'all', '', NOW_MS).groups;
    // b's week is not known: not taken as unused, and named.
    expect(group.pools['7d']).toMatchObject({ used: 40, capacity: 300, known: 2 });
    expect(group.pools['7d']?.unread.map((row) => row.label)).toEqual(['b•••']);
    // c has no 5-hour window at all, so it is not in that pool; b may have one.
    expect(group.pools['5h']).toMatchObject({ used: 20, capacity: 200, known: 1 });
    expect(group.pools['5h']?.unread.map((row) => row.label)).toEqual(['b•••']);
    expect(group.rows[2].absent).toEqual(['5h']);
    // A second credential of a's account adds no quota of its own.
    const twins = normalizeQuotaPilotSnapshot({
      providers: {
        codex: {
          credentials: [
            { id: 'codex-a.json', label: 'a•••', windows: [window('7d', 0.7)] },
            { id: 'codex-a-pro.json', label: 'a•••2', windows: [window('7d', 0.7)], same_as: 'codex-a.json' },
          ],
        },
      },
    })!;
    const [one] = buildLedger(twins, 'all', '', NOW_MS).groups;
    expect(one.pools['7d']).toMatchObject({ used: 30, capacity: 100, known: 1 });
    expect(one.accounts).toBe(1);
    expect(one.rows[1].sameAs).toBe('codex-a.json');
    // A search that shows only the second credential still counts the account, and names its twin.
    const [found] = buildLedger(twins, 'all', 'a-pro', NOW_MS).groups;
    expect(found.rows.map((row) => row.key)).toEqual(['codex-a-pro.json']);
    expect(found.pools['7d']).toMatchObject({ used: 30, capacity: 100, known: 1 });
    expect(found.rows[0].twin?.fileName).toBe('codex-a.json');
  });

  test('lines window kinds up as 5-hour, weekly, then model windows', () => {
    expect(ledger.kinds).toEqual(['5h', '7d', '7d_fable']);
    const fable = claude.rows[0].windows.find((window) => window.kind === '7d_fable');
    expect(fable).toMatchObject({ remaining: 100, stale: true });
    const fiveHour = claude.rows[0].windows.find((window) => window.kind === '5h');
    expect(fiveHour?.resetAtMs).toBeNull();
  });

  test('follows the provider tab and the card search fields', () => {
    expect(buildLedger(snapshot, 'codex', '', NOW_MS).groups.map((g) => g.provider)).toEqual([
      'codex',
    ]);
    expect(buildLedger(snapshot, 'antigravity', '', NOW_MS).groups).toEqual([]);

    const byEmail = buildLedger(snapshot, 'all', 'BOB@', NOW_MS);
    expect(byEmail.groups.map((group) => group.rows.map((row) => row.label))).toEqual([['b•••']]);
    expect(byEmail.groups[0].rows[0].next).toBe(true);

    // "Next" is decided on the full routing order, not on the filtered rows.
    const byFile = buildLedger(snapshot, 'all', 'claude-alice', NOW_MS);
    expect(byFile.groups[0].rows.map((row) => [row.label, row.next])).toEqual([['a•••', false]]);
  });
});

describe('the accounts in use', () => {
  const RESET = '2026-10-10T00:00:00Z';
  /** An account that used `used` percent of its week, null when that is not read. */
  const account = (name: string, used: number | null, more: object = {}) => ({
    id: `claude-${name}.json`,
    label: `${name}•••`,
    plan: 'Max 20x',
    tier: 1,
    windows: used === null ? [] : [{ kind: '7d', remaining: 1 - used / 100, reset_at: RESET }],
    ...more,
  });
  const choice = (inUse: number, total: number, limited = true) => ({
    limited,
    when_used_up: 'stop',
    in_use: inUse,
    total,
  });
  const group = (credentials: object[], picked?: object, search = '') =>
    buildLedger(
      normalizeQuotaPilotSnapshot({ providers: { claude: { credentials, choice: picked } } })!,
      'all',
      search,
      NOW_MS
    ).groups[0];
  const off = { use: 'off' };

  test('the weekly reset, total and segments count the same accounts', () => {
    const spent = account('a', 100);
    const signedOut = account('b', 40, { read_failure: 'refused', read_status: 401 });
    const paused = account('c', null, { reason: 'cooling down on some model' });
    for (const rows of [[spent, signedOut, paused], [paused, signedOut, spent]]) {
      const ledger = group(rows);
      const pool = ledger.pools['7d']!;
      expect(pool).toMatchObject({
        stop: { kind: '7d', resetAtMs: Date.parse(RESET) },
        left: 0,
        used: 100,
        capacity: 100,
        known: 1,
        unread: [],
      });
      expect(pool.segments).toEqual([{ label: 'a•••', used: 100 }]);
      expect(pool.excluded.map((row) => row.label).sort()).toEqual(['b•••', 'c•••']);
      expect(ledger.rows[1].windows[0].remaining).toBe(60);
    }
    expect(group([spent, account('c', null)]).pools['7d']?.stop).toBeUndefined();
    const none = group([signedOut, paused]).pools['7d']!;
    expect(none).toMatchObject({ left: 0, capacity: 0, known: 0, segments: [] });
    expect(none.stop).toBeUndefined();
  });

  test('a timed pause counts, and an indefinite pause cannot replace a shared reading', () => {
    const cooling = { reason: 'cooling down on some model' };
    const held = account('a', 40, { ...cooling, held_until: RESET });
    const paused = account('b', 10, cooling);
    const shared = [held, paused].map((row, i) => ({
      ...row,
      windows: row.windows.map((w) => ({
        ...w, scope: 'shared', observed_at: new Date(NOW_MS - (1 - i) * 60_000).toISOString(),
      })),
    }));
    const pool = group(shared).pools['7d']!;
    expect(pool).toMatchObject({ left: 60, used: 40, capacity: 100, known: 1 });
    expect(pool.segments).toEqual([{ label: 'a•••', used: 40 }]);
    expect(pool.excluded.map((row) => row.label)).toEqual(['b•••']);
  });

  test('the mean covers those alone, and one that is left out keeps an empty segment', () => {
    const all = [account('a', 60), account('b', 20), account('c', 90, off)];
    const left = group(all, choice(2, 3));
    expect(left.pools['7d']).toMatchObject({ used: 80, capacity: 200, known: 2, unread: [] });
    expect(left.pools['7d']?.segments).toEqual([
      { label: 'a•••', used: 60 },
      { label: 'b•••', used: 20 },
      { label: 'c•••', used: null, off: true },
    ]);
    expect(usedOfShown(left)).toEqual({ used: 2, total: 3 });
    // The row keeps its own figure.
    expect(left.rows[2]).toMatchObject({ use: 'off', useUntilMs: null });
    expect(left.rows[2].windows[0].remaining).toBeCloseTo(10);
    // Its piece stays where the account stands.
    const first = group([all[2], all[0], all[1]], choice(2, 3)).pools['7d'];
    expect(first?.segments.map((segment) => !!segment.off)).toEqual([true, false, false]);
  });

  test('a new account counts in nothing; one that is lent or fills in counts like any other', () => {
    for (const [use, used, known] of [
      ['new', 60, 1],
      ['lent', 80, 2],
      ['filling', 80, 2],
    ] as const) {
      const until = { use, use_until: '2026-10-04T03:00:00Z' };
      const one = group([account('a', 60), account('b', 20, until)], choice(known, 2));
      expect(one.pools['7d']).toMatchObject({ used, capacity: known * 100, known });
      expect(one.rows[1]).toMatchObject({ use, useUntilMs: Date.parse(until.use_until) });
    }
  });

  test('nobody in use leaves nothing to divide by', () => {
    const none = group([account('a', 60, off), account('b', null, off)], choice(0, 2));
    expect(none.pools['7d']).toMatchObject({ used: 0, capacity: 0, known: 0, unread: [] });
    expect(none.pools['7d']?.segments.map((segment) => segment.off)).toEqual([true, true]);
    expect(usedOfShown(none)).toEqual({ used: 0, total: 2 });
    expect(none.rows.some((row) => row.next)).toBe(false);
  });

  test('not read and not in use stay two things', () => {
    const unread = group(
      [account('a', 60), account('b', null), account('c', null, off)],
      choice(2, 3)
    ).pools['7d'];
    expect(unread).toMatchObject({ used: 60, capacity: 200, known: 1 });
    expect(unread?.unread.map((row) => row.label)).toEqual(['b•••']);
    expect(unread?.segments).toEqual([
      { label: 'a•••', used: 60 },
      { label: 'b•••', used: null },
      { label: 'c•••', used: null, off: true },
    ]);
    // The provider said that c has no such week, so it has no piece of it.
    const none = account('c', null, { ...off, absent: ['7d'] });
    expect(group([account('a', 60), none], choice(1, 2)).pools['7d']?.segments).toHaveLength(1);
  });

  test('an account signed in twice counts once, in use or not', () => {
    const twin = (more: object = {}) => account('a2', 60, { same_as: 'claude-a.json', ...more });
    const used = group([account('a', 60), twin(), account('b', 20, off)], choice(1, 2));
    expect(used.pools['7d']).toMatchObject({ used: 60, capacity: 100, known: 1 });
    expect(used.pools['7d']?.segments).toHaveLength(2);
    const left = group([account('a', 60, off), twin(off), account('b', 20)], choice(1, 2));
    expect(left.pools['7d']).toMatchObject({ used: 20, capacity: 100, known: 1 });
    expect(left.pools['7d']?.segments).toHaveLength(2);
    // Two users of one Codex workspace are chosen apart: the one in use stands for the account.
    const users = group([account('a', 90, off), twin(), account('b', 20)], choice(2, 2));
    expect(users.pools['7d']).toMatchObject({ used: 80, capacity: 200, known: 2 });
    expect(users.pools['7d']?.segments.some((segment) => segment.off)).toBe(false);
  });

  test("a limit shared with an account in use is that one's, however old its reading", () => {
    const shared = (name: string, used: number, minute: string, more: object = {}) => {
      const one = account(name, used, more);
      return {
        ...one,
        windows: one.windows.map((window) => ({
          ...window,
          scope: 'shared',
          observed_at: `2026-10-03T23:${minute}:00Z`,
        })),
      };
    };
    const [a, b] = [shared('a', 60, '10'), shared('b', 70, '50', off)];
    for (const list of [
      [a, b],
      [b, a],
    ]) {
      expect(group(list, choice(1, 2)).pools['7d']).toMatchObject({
        used: 60,
        known: 1,
        segments: [{ label: 'a•••', used: 60 }],
      });
    }
  });

  test('new sessions first get the first account that is in use, ready and available', () => {
    const next = (...list: object[]) =>
      group(list).rows.flatMap((row) => (row.next ? [row.label] : []));
    const a = account('a', 60, off);
    expect(next(a, account('b', 20), account('c', 10))).toEqual(['b•••']);
    expect(next(a, account('b', 20, { unavailable: true }), account('c', 10))).toEqual(['c•••']);
    expect(next(a, account('b', 20, { use: 'new' }), account('c', 10, { tier: 3 }))).toEqual([]);
    expect(next(a, account('b', 20, { use: 'filling' }))).toEqual(['b•••']);
  });

  // The band says the same count and mean of these accounts (mod/tests/choice.test.ts), and
  // quota-session the same count (scripts/test_quota_session.py).
  test('one that is off and serves one model alone is in neither the count nor the mean', () => {
    const one = group(
      [account('a', 20), account('b', 40, off), account('c', 90, off)],
      choice(1, 3)
    );
    expect(usedOfShown(one)).toEqual({ used: 1, total: 3 });
    expect(one.pools['7d']).toMatchObject({ used: 20, capacity: 100, known: 1, unread: [] });
  });

  test('one disabled on the proxy leaves the mean, the count and the unread while one is left out', () => {
    const gone = { use: 'on', reason: 'disabled', unavailable: true };
    const pool = (used: number | null, picked?: object) =>
      group([account('a', 60), account('b', used, gone), account('c', 90, off)], picked);
    for (const used of [20, null]) {
      const left = pool(used, choice(1, 2));
      expect(usedOfShown(left)).toEqual({ used: 1, total: 2 });
      expect(left.pools['7d']).toMatchObject({ used: 60, capacity: 100, known: 1, unread: [] });
      expect(left.pools['7d']?.segments.map(({ label }) => label)).toEqual(['a•••', 'c•••']);
      expect(left.rows).toHaveLength(3);
    }
    // The only one left out is disabled itself: the plugin counts neither.
    const rest = group([account('a', 60), account('b', 20, { ...gone, ...off })], choice(1, 1));
    expect(usedOfShown(rest)).toEqual({ used: 1, total: 1 });
    expect(rest.pools['7d']).toMatchObject({ used: 60, capacity: 100, known: 1 });
    const all = group([account('a', 60), account('b', 20, gone)]);
    expect(all.pools['7d']).toMatchObject({ used: 60, capacity: 100, known: 1 });
    const active = group([
      account('a', 90, { disabled: true }),
      account('a2', 60, { same_as: 'claude-a.json' }),
    ]);
    expect(active.pools['7d']).toMatchObject({ used: 60, capacity: 100, known: 1 });
    expect(active.rows.filter((row) => row.next).map((row) => row.label)).toEqual(['a2•••']);
    // A disabled sign-in does not stand for its account.
    const twins = [account('a', 90, off), account('a2', 60, { ...gone, same_as: 'claude-a.json' })];
    const twice = group([...twins, account('b', 20)], choice(1, 2));
    expect(twice.pools['7d']).toMatchObject({ used: 20, capacity: 100, known: 1 });
  });

  test('a window that only a disabled account reports still has a pool, without a figure', () => {
    const gone = { use: 'on', reason: 'disabled', unavailable: true };
    const pool = (first: object, picked?: object) =>
      group([account('a', null, first), account('b', 20, gone), account('c', null, off)], picked)
        .pools['7d'];
    const unread = pool({}, choice(1, 2));
    expect(unread).toMatchObject({ used: 0, capacity: 100, known: 0, stale: false });
    expect(unread?.unread.map((row) => row.label)).toEqual(['a•••']);
    expect(unread?.segments).toEqual([
      { label: 'a•••', used: null },
      { label: 'c•••', used: null, off: true },
    ]);
    // The provider said that a has no such week: nobody is waited for.
    expect(pool({ absent: ['7d'] }, choice(1, 2))).toMatchObject({ known: 0, unread: [] });
  });

  test('no count is given of disabled accounts alone, by a search or in all', () => {
    const gone = { reason: 'disabled', unavailable: true };
    const two = [account('d1', 5, gone), account('d2', 10, { ...gone, ...off })];
    const searched = group([account('a', 60), ...two], choice(1, 1), 'claude-d');
    expect(searched.rows).toHaveLength(2);
    expect(usedOfShown(searched)).toBeNull();
    expect(usedOfShown(group(two, choice(0, 0)))).toBeNull();
  });

  test("the count is the plugin's, and with a search that of the rows shown", () => {
    const disabled = account('d', 5, { reason: 'disabled', unavailable: true });
    const all = [account('a1', 60), account('a2', 90, off), disabled, account('b', 20)];
    const part = (search: string, picked: object | undefined = choice(2, 3)) =>
      usedOfShown(group(all, picked, search));
    // One that is disabled on the proxy is in neither figure.
    expect(part('')).toEqual({ used: 2, total: 3 });
    expect(part('-a')).toEqual({ used: 1, total: 2 });
    expect(part('claude-b')).toEqual({ used: 1, total: 1 });
    // Only a chosen account that is gone, or no choice at all: every account is in use.
    expect(part('', choice(3, 3, false))).toBeNull();
    expect(usedOfShown(group(all))).toBeNull();
  });
});

describe('ledger helpers', () => {
  test('masks emails the way the plugin does', () => {
    expect(maskEmail('dana@example.com')).toBe('d•••');
    expect(maskFileName('claude-0f-dana@example.com.json', 'dana@example.com')).toBe('claude-0f-d•••@e•••.com.json');
    expect(maskFileName('fixture-only.json', '')).toBe('•••');
    expect(maskEmail('')).toBe('•••');
  });

  test('reports snapshot age in seconds, then minutes, never negative', () => {
    expect(snapshotAgeParts(NOW_MS - 12_400, NOW_MS)).toEqual({ value: 12, unit: 'second' });
    expect(snapshotAgeParts(NOW_MS - 125_000, NOW_MS)).toEqual({ value: 2, unit: 'minute' });
    expect(snapshotAgeParts(NOW_MS + 3_000, NOW_MS)).toEqual({ value: 0, unit: 'second' });
    expect(snapshotAgeParts(null, NOW_MS)).toBeNull();
  });
});

describe('routing reasons', () => {
  test('known reasons become translation keys; others pass through', () => {
    expect(reasonKey('weekly quota resets soonest')).toEqual({ key: 'reason_resets_soonest' });
    expect(reasonKey('Weekly Opus quota used up')).toEqual({ key: 'reason_bucket_used', family: 'Opus' });
    expect(reasonKey('5-hour quota low')).toEqual({ key: 'reason_five_low' });
    expect(reasonKey('Weekly Fable quota resets soonest')).toEqual({
      key: 'reason_bucket_resets_soonest',
      family: 'Fable',
    });
    expect(reasonKey('something new')).toBeNull();
  });
});

test('a positive family balance waits for the last empty account limit', () => {
  const five = { kind: '5h', remaining: 0, resetAtMs: NOW_MS + 3600000, stale: false };
  const week = { ...five, kind: '7d', resetAtMs: NOW_MS + 7200000 };
  const fable = { ...week, kind: '7d_fable', remaining: 79 };
  expect(windowStop([five, week, fable], fable.kind, NOW_MS)?.kind).toBe('7d');
  const astra = { ...week, kind: '30d@astra', remaining: 60 };
  for (const kind of ['30d', '7d#secondary']) {
    const shared = { ...week, kind };
    expect(windowStop([shared, astra], astra.kind, NOW_MS)).toEqual({
      kind,
      resetAtMs: shared.resetAtMs,
    });
  }
  expect(windowStop([{ ...week, kind: '30d@other' }, astra], astra.kind, NOW_MS)).toBeNull();
  expect(windowStop([week, fable], week.kind, NOW_MS)?.resetAtMs).toBe(NOW_MS + 7200000);
  expect(windowStop([{ ...week, stale: true }, fable], fable.kind, NOW_MS)).toBeNull();
  expect(windowStop([week, fable], fable.kind, NOW_MS + 7200000)).toBeNull();
  expect(windowStop([{ ...week, remaining: 25 }, { ...fable, remaining: 0 }], '7d', NOW_MS))
    .toBeNull();
});

describe('balances that expire during an account block', () => {
  const pool = (familyHours: number, blockHours: number) => {
    const time = (hours: number) => new Date(NOW_MS + hours * 3_600_000).toISOString();
    const raw = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {
        claude: {
          credentials: [0.76, 0.34, 0.79].map((remaining, i) => ({
            id: 'account-' + i,
            label: String(i),
            windows: [
              { kind: '7d', remaining: i === 0 ? 0.64 : 0, reset_at: time(blockHours) },
              { kind: '7d_fable', remaining, reset_at: time(familyHours) },
            ],
          })),
        },
      },
    })!;
    return buildLedger(raw, 'all', '', NOW_MS).groups[0].pools['7d_fable']!;
  };

  test('counts only spendable points without calling the lost balance usage', () => {
    expect(pool(24, 24)).toMatchObject({ left: 76, capacity: 300, used: 111 });
    expect(pool(24 + 60 / 3_600_000, 24).left).toBe(76);
    expect(pool(24 + 2 / 60, 24).left).toBe(76);
    expect(pool(24 + 3 / 60, 24).left).toBe(189);
    expect(pool(20, 24).left).toBe(76);
    expect(pool(25, 24).left).toBe(189);
  });
});
