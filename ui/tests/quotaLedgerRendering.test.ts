import { beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import {
  QuotaLedgerView,
  type QuotaLedgerViewProps,
} from '@/features/quota/components/QuotaLedger';
import { normalizeQuotaPilotSnapshot } from '@/services/api/quotaPilot';
import { NOW_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';

const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;

const baseProps: QuotaLedgerViewProps = {
  tab: 'all',
  search: '',
  resolvedTheme: 'light',
  snapshot: { status: 'live', snapshot, failure: null },
  showEmails: false,
  onShowEmailsChange: () => {},
  now: NOW_MS,
};

const render = (props: Partial<QuotaLedgerViewProps> = {}) =>
  renderToStaticMarkup(createElement(QuotaLedgerView, { ...baseProps, ...props }));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('QuotaLedger rendering', () => {
  test('a provider no-limit note yields to a window reported by a duplicate credential', () => {
    const weeklyOnly = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {
        claude: {
          health: 'healthy',
          credentials: [
            {
              id: 'claude-a@example.com.json',
              label: 'a•••',
              plan: 'Ultra',
              order: 1,
              tier: 1,
              reason: 'weekly quota resets soonest',
              windows: [
                { kind: '7d', label: 'Weekly', remaining: 0.6, reset_at: '2026-10-10T00:00:00Z' },
              ],
              absent: ['5h', '7d_fable'],
            },
            {
              id: 'claude-a-secondary.json',
              label: 'a•••2',
              same_as: 'claude-a@example.com.json',
              windows: [],
              absent: ['5h', '7d_fable'],
            },
          ],
        },
      },
    })!;
    const markup = render({ snapshot: { status: 'live', snapshot: weeklyOnly, failure: null } });
    expect(markup).toContain('The provider reports no separate quota for: 5-hour, Weekly Fable');
    expect(markup).not.toContain('>5-hour used<');

    const twin = weeklyOnly.providers.claude.credentials[1];
    twin.windows = [
      {
        kind: '7d_fable',
        label: 'Weekly Fable',
        remaining: 0.8,
        resetAtMs: NOW_MS + 86_400_000,
        observedAtMs: NOW_MS,
        stale: false,
        confirming: null,
      },
    ];
    twin.absent = ['5h'];
    const updated = render({ snapshot: { status: 'live', snapshot: weeklyOnly, failure: null } });
    expect(updated).toContain('The provider reports no separate quota for: 5-hour</p>');
    expect(updated).not.toContain('The provider reports no separate quota for: 5-hour, Weekly Fable');
    expect(updated).toContain('>Weekly Fable</span>');
    expect(updated).toContain('>20% used<');
  });

  test('a fallback is told twice: its rule in the footer, and the sessions that run it under their provider', () => {
    const fell = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      config: {
        ...rawSnapshot.config,
        fallback_map: { 'claude-fable': 'claude-opus-5-5', claude: 'codex:gpt-6-sol' },
      },
      providers: {
        ...rawSnapshot.providers,
        claude: {
          ...rawSnapshot.providers.claude,
          fallbacks: [{ from: 'claude-fable-5-2', model: 'claude-opus-5-5', sessions: 2 }],
        },
      },
    })!;
    const markup = render({ snapshot: { status: 'live', snapshot: fell, failure: null } });
    expect(markup).toContain('2 sessions run claude-opus-5-5 while claude-fable-5-2 is used up');
    expect(markup).toContain('When claude-fable is used up: claude-opus-5-5<');
    // Another provider's fallback runs from the band's offer alone.
    expect(markup).toContain('When Claude is used up: gpt-6-sol (Codex) · offered in Claude Code<');
  });

  test('a fallback rule says when no account serves its target, or the plugin could not check', () => {
    const stopped = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      config: {
        ...rawSnapshot.config,
        // A plugin older than 0.3.0 still says cross_provider; it is passed over.
        cross_provider: 'auto',
        fallback_map: {
          'claude-fable': 'claude-opus-5-5',
          claude: 'codex:gpt-6-sol',
          'claude-haiku': 'claude-sonnet-5-5',
          'claude-opus': 'gpt-6.1-sol',
        },
        fallback_stops: { 'claude-fable': 'unserved', claude: 'unchecked', 'claude-haiku': 7 },
      },
    })!;
    expect(stopped.config.fallbackStops).toEqual({
      'claude-fable': 'unserved',
      claude: 'unchecked',
    });
    const markup = render({ snapshot: { status: 'live', snapshot: stopped, failure: null } });
    expect(markup).toContain(
      'When claude-fable is used up: claude-opus-5-5 · no account serves it<'
    );
    expect(markup).toContain('When Claude is used up: gpt-6-sol (Codex) · not checked<');
    expect(markup).toContain('When claude-haiku is used up: claude-sonnet-5-5<');
    // A target named without its provider is still another provider's.
    expect(markup).toContain('When claude-opus is used up: gpt-6.1-sol · offered in Claude Code<');
    expect(markup).not.toContain('Automatic switch');
  });

  test('live: overview, routing markers, stale marker and the footer line', () => {
    const markup = render();
    expect(markup).toContain('Live routing from the quota-pilot plugin');
    expect(markup).toContain('title="Sessions bound now: 2"');
    expect(markup).toContain(
      'title="New sessions get this account first, unless their model&#x27;s own quota on it is used up"'
    );
    // Read as used, as the band and the usage view do, and said so.
    expect(markup).toContain('>Weekly used<');
    expect(markup).toContain('>137%<');
    expect(markup).toContain('of 200%');
    expect(markup).toContain('2 credentials');
    expect(markup).toContain('1 credential<');
    expect(markup).toContain('claude-a•••@e•••.com.json');
    expect(markup).toContain('In use by 2 sessions');
    expect(markup).toContain('>Max 20x<');
    expect(markup).toContain('First for new sessions');
    expect(markup).toContain('Weekly Fable');
    expect(markup).toContain('0% used<span aria-hidden="true">~</span>');
    expect(markup).toContain('>100% used<');
    expect(markup).toContain('>5-hour used<');
    expect(markup).toContain('weekly quota used up');
    expect(markup).toContain('When Claude is used up: gpt-6-sol (Codex) · offered in Claude Code<');
    expect(markup).toContain('Not reported'); // claude-b has no Fable window, claude-a does
    expect(markup).toContain('Updated 12 s ago');
    expect(markup).not.toContain('Seq ');
    expect(markup).toContain('>Plugin settings<');
  });

  test('masks identities unless emails are shown', () => {
    expect(render()).not.toContain('alice@example.com');
    expect(render({ showEmails: true })).toContain('alice@example.com');
  });

  test('says why when no snapshot was read, with no rows and no footer', () => {
    const markup = render({ snapshot: { status: 'unavailable', failure: { kind: 'missing' } } });
    expect(markup).toContain('Cannot read quota-pilot');
    expect(markup).toContain('quota-pilot does not answer on this proxy; check it under Plugins');
    expect(markup).not.toContain('Sessions bound now');
    expect(markup).not.toContain('Plugin settings');
  });

  test('keeps the snapshot read before when a read fails, and says why', () => {
    const markup = render({ snapshot: { status: 'live', snapshot, failure: { kind: 'timeout' } } });
    expect(markup).toContain('Not updated: the proxy took over 30 seconds to answer');
    expect(markup).toContain('Sessions bound now');
  });

  test('with no account at all, says how to add one; with a filter, that nothing matches', () => {
    const none = { ...snapshot, providers: {} };
    expect(render({ snapshot: { status: 'live', snapshot: none, failure: null } })).toContain(
      'No Claude or Codex account is logged in to the proxy yet.'
    );
    expect(render({ search: 'nobody@' })).toContain('quota-pilot reports no credentials for this provider or search.');
  });

  test('waits for the first snapshot', () => {
    const markup = render({ snapshot: { status: 'loading' } });
    expect(markup).toContain('Reading the quota-pilot snapshot');
    expect(markup).not.toContain('Cannot read quota-pilot');
    expect(markup).not.toContain('Weekly left, summed');
  });
});

describe('a resting account', () => {
  test('reads orange, apart from an account that cannot serve, with when it is tried again', () => {
    const raw = structuredClone(rawSnapshot) as typeof rawSnapshot;
    const claude = (raw.providers as Record<string, { credentials: Record<string, unknown>[] }>)
      .claude!;
    const bob = claude.credentials.find((c) => c.id === 'claude-bob@example.com.json')!;
    bob.rest = { until: new Date(NOW_MS + 4 * 60_000).toISOString(), moments: 2 };
    const resting = normalizeQuotaPilotSnapshot(raw)!;
    const markup = render({ snapshot: { status: 'live', snapshot: resting, failure: null } });
    expect(markup).toMatch(/class="[^"]*resting[^"]*">resting after 2 failures · back in 4 min</);
    // Once the rest has ended, nothing says so.
    const later = render({
      snapshot: { status: 'live', snapshot: resting, failure: null },
      now: NOW_MS + 5 * 60_000,
    });
    expect(later).not.toContain('resting after');
  });
});

describe('what the plugin is still confirming or could not read', () => {
  const variant = (change: (raw: typeof rawSnapshot) => void) => {
    const raw = structuredClone(rawSnapshot) as typeof rawSnapshot;
    change(raw);
    return render({
      snapshot: { status: 'live', snapshot: normalizeQuotaPilotSnapshot(raw)!, failure: null },
    });
  };
  const bobOf = (raw: typeof rawSnapshot) =>
    (
      raw.providers as Record<string, { credentials: Record<string, unknown>[] }>
    ).claude!.credentials.find((c) => c.id === 'claude-bob@example.com.json')!;

  test('a reset in place waiting for a second reading shows when it counts, with the figure in force until then', () => {
    const markup = variant((raw) => {
      const weekly = (bobOf(raw).windows as Record<string, unknown>[]).find(
        (w) => w.kind === '7d'
      )!;
      weekly.confirming = { remaining: 1, by: new Date(NOW_MS + 3.5 * 60_000).toISOString() };
    });
    expect(markup).toContain('>37% used<');
    expect(markup).toContain('>Counted in 4 min<');
    expect(markup).toContain('A reading fell to 0% used with its reset time unchanged');
    expect(markup).toContain('in 4 min at the latest');
  });

  test('an account whose last read failed says why on its row', () => {
    const markup = variant((raw) => {
      Object.assign(bobOf(raw), { read_failure: 'refused', read_status: 403 });
    });
    expect(markup).toContain('Last quota read failed: login refused, HTTP 403');
    expect(render()).not.toContain('Last quota read failed');
  });

  test('the plugin error says when it happened, on a 24-hour clock', () => {
    const failedAt = (at: number) =>
      variant((raw) => {
        Object.assign(raw, {
          last_error: 'auth list: host busy',
          last_error_at: new Date(at).toISOString(),
        });
      });
    expect(failedAt(NOW_MS - 5 * 60_000)).toMatch(
      /Last plugin error: auth list: host busy \(5 minutes ago · [^)]*23:55\)/
    );
    // Five past midnight reads 00:05, never 24:05.
    expect(failedAt(NOW_MS - 24 * 60 * 60_000 + 5 * 60_000)).toMatch(/ · [^)]*\b00:05\)/);
  });
});
