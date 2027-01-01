import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import {
  QuotaUsage,
  QuotaUsageView,
  type QuotaUsageViewProps,
} from '@/features/quota/components/QuotaUsage';
import { crossings } from '@/features/quota/usageCrossing';
import { submitKey } from '@/services/api/client';
import { normalizeQuotaPilotSnapshot, normalizeQuotaPilotUsage } from '@/services/api/quotaPilot';
import { rawSnapshot } from './fixtures/quotaPilotSnapshot';
import { mount, withDom } from './setup/dom';

// The report of every provider with the two-provider scenario: a Claude Code session asked for Opus,
// two replies came from Claude, then the user sent it to Astra, which answered four and failed once
// while Codex's reading stayed flat. Beside it a Codex session kept to Codex. All made up.

const H = 3_600_000;
const NOW_MS = Date.UTC(2026, 9, 5, 4, 0);
const turn = { input: 500, output: 2_000, cache_read: 8_000, cache_write: 300 };
const times = (n: number) => ({
  input: turn.input * n,
  output: turn.output * n,
  cache_read: turn.cache_read * n,
  cache_write: turn.cache_write * n,
});
const leg = (extra: Record<string, unknown>) => ({
  client: 'claude',
  requested_provider: 'claude',
  requested_model: 'claude-opus-5-5',
  route: 'none',
  failed: 0,
  ...extra,
});

const account = (id: string, provider: string) => ({
  id,
  label: `${id[0]}•••`,
  plan: '',
  provider,
  reset_at: new Date(NOW_MS + 48 * H).toISOString(),
  order: 1,
  sessions: 0,
  used: 0.1,
  known: true,
  before_log: 0,
  outside: 0,
  projects: {},
});

const raw = {
  mode: 'all',
  scope: 'all',
  range: 'week',
  capacity: 0,
  from: NOW_MS - 6 * 24 * H,
  to: NOW_MS,
  used: 0,
  known: false,
  totals: {
    claude: { capacity: 1, used: 0.16, known: true, before_log: 0.1, outside: 0.02 },
    codex: { capacity: 1, used: 0.3, known: true, before_log: 0.3, outside: 0 },
  },
  composition: { requests: 7, tokens: times(7), weights: times(7) },
  providers: [
    { provider: 'claude', accounts: [account('dana.json', 'claude')] },
    { provider: 'codex', accounts: [account('eli.json', 'codex')] },
  ],
  projects: [
    {
      name: 'billing',
      path: '/work/billing',
      used: 0.02,
      used_by: { claude: 0.02 },
      metered: true,
      requests: 6,
      last: NOW_MS - 105 * 60_000,
      tokens: times(6),
      sessions: [
        {
          id: 's-cross',
          title: 'Move the invoice worker',
          used: 0.02,
          used_by: { claude: 0.02 },
          metered: true,
          requests: 6,
          last: NOW_MS - 105 * 60_000,
          tokens: times(6),
          accounts: ['dana.json', 'eli.json'],
          providers: ['claude', 'codex'],
          legs: [
            leg({
              provider: 'claude',
              model: 'claude-opus-5-5',
              attempts: 2,
              tokens: times(2),
              first: NOW_MS - 170 * 60_000,
              last: NOW_MS - 165 * 60_000,
            }),
            leg({
              provider: 'codex',
              model: 'gpt-6.3-astra',
              route: 'user',
              attempts: 5,
              failed: 1,
              tokens: times(4),
              first: NOW_MS - 140 * 60_000,
              last: NOW_MS - 105 * 60_000,
            }),
          ],
        },
      ],
    },
    {
      name: 'matcher',
      path: '/work/matcher',
      used: 0,
      metered: false,
      requests: 1,
      last: NOW_MS - 90 * 60_000,
      tokens: times(1),
      sessions: [
        {
          id: 'x-solo',
          title: 'Port the matcher',
          used: 0,
          metered: false,
          requests: 1,
          last: NOW_MS - 90 * 60_000,
          tokens: times(1),
          accounts: ['eli.json'],
          providers: ['codex'],
        },
      ],
    },
  ],
};

const usage = normalizeQuotaPilotUsage(raw)!;

const props: QuotaUsageViewProps = {
  scope: 'all',
  onPick: () => {},
  view: 'crossing',
  onView: () => {},
  cards: [],
  lens: '7d',
  onLens: () => {},
  period: 'now',
  onPeriod: () => {},
  state: { status: 'ready', usage, failure: null, latest: usage },
  tab: 'all',
  search: '',
  resolvedTheme: 'dark',
  now: NOW_MS,
};

const render = (extra: Partial<QuotaUsageViewProps> = {}) => {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(createElement(QuotaUsageView, { ...props, ...extra }));
  return host;
};
const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
/** A row's cells, each its own text. */
const cells = (el: Element) => [...el.children].map(text);

withDom();

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('sessions across providers', () => {
  test('a session that kept to one provider has no legs; one that crossed has them, first first', () => {
    const solo = usage.projects[1].sessions[0];
    const cross = usage.projects[0].sessions[0];
    expect(solo.legs).toEqual([]);
    expect(cross.legs.map((l) => [l.provider, l.model, l.route, l.attempts, l.failed])).toEqual([
      ['claude', 'claude-opus-5-5', 'none', 2, 0],
      ['codex', 'gpt-6.3-astra', 'user', 5, 1],
    ]);
  });

  test('after midnight the failed leg keeps its date, reply count and tokens', () => {
    const host = render({ now: NOW_MS + 24 * H });
    const failed = host.querySelector('[data-session="s-cross"] li:last-child')!;
    const [when, , count, tokens] = cells(failed);
    expect(when).toContain('10/5');
    expect(when).toContain('01:40');
    expect(count).toContain('5 attempts · 4 replies');
    expect(text(failed.querySelector('small.legFailed'))).toBe('1 failed');
    expect(tokens).toBe('43k tokens');
  });

  test('filtering to Codex keeps the session with its four Astra replies and two Claude replies', () => {
    const host = render({ tab: 'codex' });
    const sessions = [...host.querySelectorAll('[data-session]')];
    expect(sessions.map((s) => s.getAttribute('data-session'))).toEqual(['s-cross']);
    // In the order they ran: the first two replies from Claude, the later four from Astra. Tokens
    // are all four kinds, one unit: 10,800 a reply.
    const legs = [...sessions[0].querySelectorAll('li')].map(cells);
    expect(legs).toEqual([
      ['01:10', 'Opus 5.5', '2 attempts · 2 replies', '22k tokens'],
      [
        '01:40',
        'gpt-6.3-astraRequested Opus 5.5 · Your choice',
        '5 attempts · 4 replies1 failed',
        '43k tokens',
      ],
    ]);
    // The view stays across providers under the filter.
    const pressed = [...host.querySelectorAll('[aria-pressed="true"]')].map(text);
    expect(pressed).toContain('Across providers');
  });

  test("each provider's quota stands apart in its own unit; a flat reading gives no percentage", () => {
    const quota = [...render().querySelectorAll('dl > div')].map(cells);
    expect(quota).toEqual([
      ['Claude quota', '2.0% of a weekly quota'],
      ['Codex quota', 'No measured increase'],
    ]);
    // The only percentage is Claude's: never one figure summed across providers.
    expect(text(render()).match(/[\d.]+%/g)).toEqual(['2.0%']);
  });

  test('legs add up to the session: each reply credited once, tokens in one unit', () => {
    const [cross] = crossings(usage, 'all');
    const tokens = cross.providers.reduce((n, p) => n + p.tokens, 0);
    const session = cross.session.tokens;
    expect(tokens).toBe(session.input + session.output + session.cacheRead + session.cacheWrite);
    expect(cross.providers.reduce((n, p) => n + p.replies, 0)).toBe(cross.session.requests);
    expect(cross.providers.map((p) => [p.provider, p.replies, p.failed])).toEqual([
      ['claude', 2, 0],
      ['codex', 4, 1],
    ]);
  });

  test('a provider no crossing session used says so, and so does a search that finds none', () => {
    expect(text(render({ tab: 'gemini' }).querySelector('p'))).toBe(
      'No transfers involving Gemini API.'
    );
    expect(text(render({ tab: 'gemini-interactions' }).querySelector('p'))).toBe(
      'No transfers involving Gemini Interactions.'
    );
    expect(crossings(usage, 'all', 'invoice')).toHaveLength(1);
    expect(crossings(usage, 'all', 'matcher')).toHaveLength(0);
  });

  test('providers stand under the names the provider menu uses', () => {
    const json = JSON.stringify(raw).replace(/"codex"/g, '"gemini-cli"');
    const cli = normalizeQuotaPilotUsage(JSON.parse(json))!;
    const host = render({ state: { status: 'ready', usage: cli, failure: null, latest: cli } });
    expect([...host.querySelectorAll('dt')].map(text)).toContain('Gemini Code Assist quota');
    expect(text(host)).not.toContain('Gemini-cli');
  });

  test('the line above the card keeps its place while a period loads or fails', () => {
    const line = (host: Element) =>
      [...host.querySelectorAll<HTMLElement>('.usage > .muted')].map((el) => el.style.visibility);
    expect(line(render())).toEqual(['']);
    expect(line(render({ state: { status: 'loading', latest: usage } }))).toEqual(['hidden']);
    const failure = { kind: 'unavailable' } as const;
    const failed = render({
      period: '30d', state: { status: 'unavailable', failure, latest: usage },
    });
    expect(line(failed)).toEqual(['hidden']);
    expect(text(failed.querySelector('.tableBar'))).toBe(
      'Sessions across providersCurrent window7 days30 days'
    );
    expect(text(failed.querySelector('.tableMessage'))).toBe(
      'Usage for 30 days could not be loadedService unavailableRetry'
    );
  });

  test('a failed period keeps its heading and buttons, and names what could not be loaded', () => {
    const failure = { kind: 'unavailable' } as const;
    let host: HTMLElement;
    const show = (props: Partial<QuotaUsageViewProps>) => {
      host = render({ view: 'providers', scope: 'provider:claude', ...props });
    };
    const buttons = '.tableBlock > .tableBar [aria-label="Time range"] button';
    const card = {
      kind: '7d', used: 10, capacity: 100, segments: [{ label: 'a•••', used: 10 }],
    };
    for (const [period, name] of [
      ['now', 'the current window'],
      ['7d', '7 days'],
      ['30d', '30 days'],
    ] as const) {
      for (const state of [
        { status: 'loading', latest: usage },
        { status: 'unavailable', failure, latest: usage },
      ] as const) {
        show({ cards: [card], period, state });
        expect(host!.querySelectorAll(buttons)).toHaveLength(3);
        expect(text(host!.querySelector('.tableBar h3'))).toBe('Quota used · Weekly');
        // The rest of the bar stays too, or the period buttons move: the note is only out of reach.
        expect(host!.querySelector<HTMLButtonElement>('.tableBar [data-explain]')?.disabled).toBe(
          true
        );
        expect(host!.querySelectorAll('.tableControls [role=group]')).toHaveLength(2);
        expect(host!.querySelector('[role=table]')).toBeNull();
      }
      expect(host!.querySelector('.tableMessage')?.textContent).toBe(
        `Usage for ${name} could not be loadedService unavailableRetry`
      );
      expect(host!.querySelector('.lensCard')?.textContent).toContain('10%');
    }
    // The 5-hour limit is always read over its running window.
    show({ lens: '5h', period: '30d', state: { status: 'unavailable', failure, latest: usage } });
    expect(host!.textContent).toContain('Usage for the current window could not be loaded');
    // Nothing was ever read, so there is no heading and no period to keep.
    show({ state: { status: 'unavailable', failure, latest: null } });
    expect(host!.querySelector('.tableBar')).toBeNull();
    expect(host!.textContent).toContain('Service unavailableRetry');
  });

  test('a title holding no-break spaces and word joiners is found by the words as typed', () => {
    const named = structuredClone(usage);
    for (const project of named.projects)
      for (const session of project.sessions)
        if (session.id === 's-cross') session.title = 'Rest\u00a010\u00a0\u2060分鐘';
    expect(crossings(named, 'all', 'rest 10 分鐘')).toHaveLength(1);
    expect(crossings(named, 'all', 'rest 11')).toHaveLength(0);
  });

  test('by provider stays the default view, the switch offered where more than one provider is known', async () => {
    const host = render({ view: undefined });
    expect(host.querySelector('[data-session="s-cross"] ol')).toBeNull();
    const toggle = host.querySelector('.viewBar > button');
    expect(text(toggle)).toBe('Across providers');
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    const single = normalizeQuotaPilotUsage({ ...raw, providers: raw.providers.slice(0, 1) })!;
    const one = render({
      state: { status: 'ready', usage: single, failure: null, latest: single },
    });
    expect(one.querySelector('.viewBar > button')).toBeNull();

    const picked: string[] = [];
    const view = await mount(
      createElement(QuotaUsageView, { ...props, view: 'providers', onView: (v) => picked.push(v) })
    );
    const across = [...view.host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Across providers'
    )!;
    await view.run(() => across.click());
    expect(picked).toEqual(['crossing']);
    view.unmount();
  });

  test('the reason names no reading only where the accounts that served the provider have none', () => {
    const finn = { ...account('finn.json', 'codex'), known: false };
    const codex = (accounts: string[], range: string, unread: string[] = []) => {
      const report = normalizeQuotaPilotUsage({
        ...raw,
        range,
        totals: { ...raw.totals, codex: { ...raw.totals.codex, unread } },
        providers: [
          raw.providers[0],
          { provider: 'codex', accounts: [raw.providers[1].accounts[0], finn] },
        ],
        projects: [
          {
            ...raw.projects[0],
            sessions: [{ ...raw.projects[0].sessions[0], accounts: ['dana.json', ...accounts] }],
          },
        ],
      })!;
      return crossings(report, 'all')[0].providers.find((p) => p.provider === 'codex')!.unknown;
    };
    // Over 7 days the report names the accounts with no reading in the range: Codex has readings
    // from Eli, none from Finn.
    expect(codex(['finn.json'], '7d', ['finn.json'])).toBe('unread');
    expect(codex(['eli.json'], '7d', ['finn.json'])).toBe('unsettled');
    expect(codex(['eli.json', 'finn.json'], '7d', ['finn.json'])).toBe('unsettled');
    // Over the current week each account's own reading says.
    expect(codex(['finn.json'], 'week')).toBe('unread');
    expect(codex(['eli.json'], 'week')).toBe('unsettled');
  });

  test('a provider whose every attempt failed keeps its leg and has no quota line', () => {
    const cross = raw.projects[0].sessions[0];
    const failed = normalizeQuotaPilotUsage({
      ...raw,
      projects: [
        {
          ...raw.projects[0],
          sessions: [
            {
              ...cross,
              requests: 2,
              tokens: times(2),
              legs: [
                leg({
                  provider: 'claude',
                  model: 'claude-opus-5-5',
                  attempts: 2,
                  tokens: times(2),
                  first: NOW_MS - 170 * 60_000,
                }),
                leg({
                  provider: 'codex',
                  model: 'gpt-6.3-astra',
                  route: 'user',
                  attempts: 3,
                  failed: 3,
                  tokens: times(0),
                  first: NOW_MS - 140 * 60_000,
                }),
              ],
            },
          ],
        },
      ],
    })!;
    const host = render({
      state: { status: 'ready', usage: failed, failure: null, latest: failed },
    });
    const legs = [...host.querySelectorAll('[data-session="s-cross"] li')].map(cells);
    expect(legs[1].slice(2)).toEqual(['3 attempts · 0 replies3 failed', '0 tokens']);
    // Failed attempts use no quota: Codex's part is nothing, not unknown.
    expect([...host.querySelectorAll('dl > div')].map(cells)).toEqual([
      ['Claude quota', '2.0% of a weekly quota'],
    ]);
  });

  test('a saved Across providers view with one provider known shows the breakdown and the chips', () => {
    const single = normalizeQuotaPilotUsage({ ...raw, providers: raw.providers.slice(0, 1) })!;
    const host = render({
      state: { status: 'ready', usage: single, failure: null, latest: single },
    });
    expect(host.querySelector('.viewBar > button')).toBeNull();
    expect(host.querySelector('[aria-label="Whose usage"]')).not.toBeNull();
    expect(host.querySelector('[data-session="s-cross"] ol')).toBeNull();
    expect(text(host)).not.toContain('Sessions across providers');
  });

  test("switching to Across providers does not read the last provider's report as no crossing", () => {
    // A provider's own report names every provider for the chips but carries no legs.
    const claude = normalizeQuotaPilotUsage({
      ...raw,
      mode: 'provider',
      scope: 'provider:claude',
      provider: 'claude',
      projects: raw.projects.map((p) => ({
        ...p,
        sessions: p.sessions.map((s) => ({ ...s, legs: [] })),
      })),
    })!;
    const host = render({ state: { status: 'loading', latest: claude } });
    expect(text(host)).not.toContain('No session crossed providers');
    expect(host.querySelector('.viewBar > button')).not.toBeNull();
    expect(host.querySelector('[aria-busy]')).not.toBeNull();
  });
});

describe('the Usage page across providers', () => {
  const realFetch = globalThis.fetch;
  const asked: URLSearchParams[] = [];
  afterEach(() => {
    globalThis.fetch = realFetch;
    asked.length = 0;
    window.localStorage.clear();
  });

  test('a saved Across providers view reuses the All report with only one provider', async () => {
    window.localStorage.setItem('quota-pilot.uiState', JSON.stringify({ usageView: 'crossing' }));
    submitKey('k1');
    globalThis.fetch = (async (url: string) => {
      const query = new URL(url, 'http://proxy').searchParams;
      asked.push(query);
      const report = { ...raw, scope: query.get('account'), providers: raw.providers.slice(0, 1) };
      return new Response(JSON.stringify(report), { status: 200 });
    }) as typeof fetch;
    const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    const page = await mount(
      createElement(QuotaUsage, {
        snapshot: { status: 'live', snapshot, failure: null },
        tab: 'all',
        search: '',
        resolvedTheme: 'dark',
        kind: '7d',
        onKind: () => {},
      })
    );
    for (let i = 0; i < 5 && asked.length < 2; i++) await page.run(() => {});
    try {
      expect(asked.map((q) => q.get('account'))).toEqual(['all']);
      expect(page.host.querySelector('[aria-label="Whose usage"]')).not.toBeNull();
      expect(page.host.querySelector('.viewBar > button')).toBeNull();
    } finally {
      page.unmount();
    }
  });
});
