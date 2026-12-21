import { describe, expect, test } from 'bun:test';
import {
  buildLedger,
  maskEmail,
  snapshotAgeParts,
  reasonKey,
  maskFileName,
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
