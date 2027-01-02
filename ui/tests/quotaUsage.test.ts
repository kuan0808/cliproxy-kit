import { beforeAll, describe, expect, mock, test } from 'bun:test';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import { QuotaUsageView, type QuotaUsageViewProps } from '@/features/quota/components/QuotaUsage';
import { lensCards, usageQuery } from '@/features/quota/usageLens';
import { Navigation } from '@/features/quota/visit';
import { buildLedger } from '@/features/quota/ledgerModel';
import { SessionDetailView, UsageTable } from '@/features/quota/components/QuotaUsageTable';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compileString } from 'sass';
import { refreshMessage, refreshUsage, useUsageVersion } from '@/features/quota/usageRefresh';
import {
  formatCalendarDay,
  formatDate,
  formatDay,
  formatDayTime,
  formatRate,
  formatShare,
  formatTime,
  formatTokens,
  kindLabel,
  modelName,
  projectSources,
  sessionSources,
  sourceTag,
  splitAutomated,
} from '@/features/quota/usageFormat';
import {
  normalizeQuotaPilotRefresh,
  normalizeQuotaPilotSnapshot,
  normalizeQuotaPilotUsage,
  normalizeQuotaPilotUsageSession,
  quotaPilotApi,
} from '@/services/api/quotaPilot';
import type { QuotaPilotUsageRange } from '@/types';
import { amount } from '@/features/quota/settingsFields';
import { formatRelativeInstant } from '@/utils/time/relativeTime';
import { NOW_MS as SNAPSHOT_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';
import { mount, withDom } from './setup/dom';

const H = 3_600_000;
const NOW_MS = Date.UTC(2026, 9, 5, 4, 0);
const tokens = { input: 10, output: 2_000, cache_read: 4_000_000, cache_write: 30_000 };
const weights = { input: 50, output: 50_000, cache_read: 2_000_000, cache_write: 300_000 };

const account = (id: string, label: string, extra: Record<string, unknown> = {}) => ({
  id,
  label,
  plan: 'Max 20x',
  provider: 'claude',
  reset_at: new Date(NOW_MS + 48 * H).toISOString(),
  order: 1,
  sessions: 0,
  used: 0,
  known: true,
  before_log: 0,
  outside: 0,
  projects: {},
  ...extra,
});

const providers = [
  {
    provider: 'claude',
    accounts: [
      account('claude-k.json', 'k•••', {
        sessions: 6,
        used: 0.01,
        projects: { 'cliproxy-kit': 0.01 },
      }),
      account('claude-d.json', 'd•••', {
        order: 2,
        used: 1,
        before_log: 0.96,
        outside: 0.01,
        projects: { 'cliproxy-kit': 0.02, '~': 0.01 },
        covered_from: NOW_MS - 2 * H,
      }),
    ],
  },
  {
    provider: 'codex',
    accounts: [
      account('codex-k.json', 'k•••', {
        provider: 'codex',
        plan: 'Pro 200',
        used: 0.19,
        before_log: 0.19,
      }),
    ],
  },
];

// Seven days of one provider: the first two before readings began, the third quiet.
const week7 = (provider: string) =>
  Array.from({ length: 7 }, (_, i) => ({
    day: new Date(NOW_MS - (6 - i) * 24 * H).toISOString().slice(0, 10),
    metered: i >= 2,
    // Requests ran on the days before readings too: only their tokens are known.
    requests: i === 2 ? 0 : 12,
    tokens: { output: 3000, cache_read: 90_000 },
    ...(i >= 3 && {
      projects: { 'cliproxy-kit': 0.1, '~': provider === 'codex' ? 0 : 0.05 },
      outside: 0.01,
      sessions: [
        { id: 'aaaaaaaa-1', title: 'Band redesign', used: 0.1 },
        { id: '', title: '', used: null },
      ],
    }),
  }));

const projects = [
  {
    name: 'cliproxy-kit',
    path: '/Users/me/cliproxy-kit',
    used: 0.03,
    requests: 150,
    last: NOW_MS - 60_000,
    tokens,
    sessions: [
      {
        id: 'aaaaaaaa-1',
        title: 'Band redesign',
        used: 0.02,
        requests: 120,
        last: NOW_MS - 60_000,
        tokens,
        accounts: ['claude-d.json', 'claude-k.json'],
      },
      {
        id: 'bbbbbbbb-2',
        title: '',
        used: 0.01,
        requests: 30,
        last: NOW_MS - 2 * H,
        tokens,
        accounts: ['claude-gone.json'],
      },
    ],
  },
  {
    name: '~',
    path: '/Users/me',
    used: 0.01,
    requests: 4,
    last: NOW_MS - 3 * H,
    tokens,
    sessions: [
      {
        id: 'cccc',
        title: 'Home chat',
        used: 0.01,
        requests: 4,
        last: NOW_MS - 3 * H,
        tokens,
        accounts: ['claude-d.json'],
      },
    ],
  },
  {
    name: '',
    path: '',
    used: 0.0004,
    requests: 1,
    last: NOW_MS - 4 * H,
    tokens,
    sessions: [
      { id: '', title: '', used: 0.0004, requests: 1, last: NOW_MS - 4 * H, tokens, accounts: [] },
    ],
  },
];

const rawProvider = {
  mode: 'provider',
  scope: 'provider:claude',
  provider: 'claude',
  capacity: 2,
  range: 'week',
  from: NOW_MS - 6 * 24 * H,
  to: NOW_MS,
  used: 1.01,
  before_log: 0.96,
  outside: 0.01,
  log_start: NOW_MS - 2 * H,
  composition: { requests: 155, tokens, weights },
  projects,
  providers,
};

const report = (raw: Record<string, unknown>) =>
  normalizeQuotaPilotUsage({ ...rawProvider, ...raw })!;
const usage = report({});

const baseProps: QuotaUsageViewProps = {
  scope: 'provider:claude',
  onPick: () => {},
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

const render = (props: Partial<QuotaUsageViewProps> = {}) =>
  renderToStaticMarkup(createElement(QuotaUsageView, { ...baseProps, ...props }));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('usage report', () => {
  test('normalizes every scope and rejects anything else', () => {
    expect(usage.mode).toBe('provider');
    expect(usage.capacity).toBe(2);
    expect(usage.providers.map((p) => p.provider)).toEqual(['claude', 'codex']);
    expect(usage.providers[0].accounts[0]).toMatchObject({
      label: 'k•••',
      sessions: 6,
      known: true,
    });
    expect(usage.providers[0].accounts[1].projects).toEqual({ 'cliproxy-kit': 0.02, '~': 0.01 });
    expect(usage.composition.weights.cacheWrite).toBe(300_000);
    expect(usage.projects[0].sessions[0].accounts).toEqual(['claude-d.json', 'claude-k.json']);
    expect(usage.range).toBe('week');
    expect(usage.daily).toEqual({});
    // Combined use runs past 100% across accounts.
    expect(usage.used).toBe(1.01);
    const ranged = report({
      mode: 'all',
      range: '7d',
      totals: { Claude: { capacity: 2, used: 2.4, known: true, before_log: 0, outside: 0.1 } },
      daily: { Claude: week7('claude') },
      projects: [{ ...projects[0], used_by: { claude: 1.3, codex: 0.4 }, metered: true }],
    });
    expect(ranged.range).toBe('7d');
    // Over a range a provider's total runs past 100% of one account.
    expect(ranged.totals.claude).toEqual({
      capacity: 2,
      used: 2.4,
      known: true,
      beforeLog: 0,
      unplaced: 0,
      undated: 0,
      outside: 0.1,
      unread: [],
    });
    expect(ranged.daily.claude).toHaveLength(7);
    expect(ranged.daily.claude[3]).toMatchObject({
      metered: true,
      projects: { 'cliproxy-kit': 0.1, '~': 0.05 },
      outside: 0.01,
    });
    expect(ranged.projects[0]).toMatchObject({
      usedBy: { claude: 1.3, codex: 0.4 },
      metered: true,
    });
    expect(report({ range: 'year' }).range).toBe('week');
    expect(normalizeQuotaPilotUsage({ mode: 'weekly' })).toBeNull();
    expect(normalizeQuotaPilotUsage(null)).toBeNull();
  });

  test('normalizes a session report', () => {
    const detail = normalizeQuotaPilotUsageSession({
      id: '',
      unit: 'decade',
      buckets: [
        { at: NOW_MS, weight: 3, requests: 2 },
        { at: 0, weight: 1 },
      ],
      accounts: [{ id: 'x', label: '', provider: 'Claude', weight: 1 }],
    })!;
    expect(detail.unit).toBe('day');
    expect(detail.buckets).toMatchObject([{ atMs: NOW_MS, weight: 3, requests: 2, quota: {} }]);
    expect(detail.accounts[0].provider).toBe('claude');
    expect(normalizeQuotaPilotUsageSession({})).toBeNull();
  });

  test('a date, its weekday and its time leave a line nowhere to break, in every language', () => {
    const friday = new Date(2026, 11, 25, 10, 54).getTime();
    // `~` is a no-break space, `|` a word joiner: Chinese breaks between characters without a space.
    // Runtimes differ on a Russian weekday's capital, which is not what is asked here.
    const marks = (text: string) =>
      text
        .replace(/\u00a0/g, '~')
        .replace(/\u2060/g, '|')
        .toLowerCase();
    for (const [locale, date, dayTime] of [
      ['en', 'fri,~12/25', 'fri,~12/25,~10:54'],
      ['zh-TW', '12/25|（|週|五|）', '12/25|（|週|五|）|10:54'],
      ['zh-CN', '12/25|周|五', '12/25|周|五~10:54'],
      ['ru', 'пт,~25.12', 'пт,~25.12,~10:54'],
    ]) {
      expect(marks(formatDate(friday, locale))).toBe(date);
      expect(marks(formatDayTime(friday, locale))).toBe(dayTime);
    }
  });

  test('a relative time leaves a line nowhere to break, in every language', () => {
    const now = Date.UTC(2026, 11, 25);
    for (const [locale, ahead, ago] of [
      ['en', 'in 11 hours', '3 days ago'],
      ['zh-TW', '11小時後', '3天前'],
      ['zh-CN', '11小时后', '3天前'],
      ['ru', 'через 11 часов', '3 дня назад'],
    ]) {
      const chinese = locale.startsWith('zh');
      for (const [at, words] of [
        [now + 11 * H, ahead],
        [now - 72 * H, ago],
      ] as const) {
        const said = formatRelativeInstant(at, now, locale);
        expect(said).not.toContain(' ');
        // Chinese breaks between characters too; some runtimes put a space after the figure.
        if (chinese) expect(said).toMatch(/^\d+(?:[\u00a0\u2060][^\u2060])(?:\u2060[^\u2060])*$/);
        expect(said.replace(/\u2060/g, '').replace(/\u00a0/g, chinese ? '' : ' ')).toBe(words);
      }
    }
  });

  test('a duration keeps its number and unit together, in every language', () => {
    const wait = { h: 2, m: 3, s: 4 };
    const texts: [string, Record<string, unknown>?][] = [
      ['quota_ledger.updated_seconds', { seconds: 8 }],
      ['quota_ledger.updated_minutes', { minutes: 8 }],
      ['quota_ledger.reset_counted', { minutes: 8 }],
      ['quota_ledger.observed_period'],
      ['quota_usage.unit_10m'],
      ['quota_usage.event_wait_s', wait],
      ['quota_usage.event_wait_ms', wait],
      ['quota_usage.event_wait_m', wait],
      ['quota_usage.event_wait_hm', wait],
      ['quota_usage.event_wait_h', wait],
      ['quota_forecast.seen', { days: 7, list: '' }],
      ['quota_rules.help_rest_window_minutes'],
      ['quota_rules.help_idle_poll_minutes'],
      ['quota_rules.help_poll_long'],
    ];
    for (const locale of ['en', 'zh-TW', 'zh-CN', 'ru']) {
      const t = i18n.getFixedT(locale);
      for (const said of [
        ...texts.map(([key, values]) => t(key, values ?? {})),
        amount(t, 25, 'minutes', locale),
      ]) {
        expect(said, locale).toMatch(/\d[\u00a0a-z]/);
        expect(said, locale).not.toMatch(/\d /);
      }
    }
  });

  test("a figure's decimals follow the reader's language, and only Russian's change", () => {
    const said = (locale: string) => [
      ...[0.0004, 0.042, 0.52, 12.34].map((x) => formatShare(x, locale)),
      formatRate(0.9942, locale),
      ...[4_200, 16_400_000, 35_100_000_000].map((n) => formatTokens(n, locale)),
    ];
    const dots = ['<0.1%', '4.2%', '52%', '1234%', '99.4%', '4.2k', '16.4M', '35.1B'];
    for (const locale of ['en', 'zh-TW', 'zh-CN']) expect(said(locale)).toEqual(dots);
    expect(said('ru')).toEqual(dots.map((text) => text.replace('.', ',')));
  });

  test('a deadline rounded up to midnight shows the following date', () => {
    const reset = new Date(2026, 9, 5, 23, 59, 59, 800).getTime();
    expect(formatCalendarDay(reset, 'en')).toBe('10/5');
    expect(`${formatDay(reset, 'en')} ${formatTime(reset, 'en')}`).toBe('10/6 00:00');
  });

  test('formats shares, rates, tokens and model names', () => {
    expect([0, 0.0004, 0.042, 0.52].map((x) => formatShare(x, 'en'))).toEqual([
      '0%',
      '<0.1%',
      '4.2%',
      '52%',
    ]);
    expect(formatRate(0.9942, 'en')).toBe('99.4%');
    expect(formatDayTime(Date.UTC(2026, 9, 9, 23, 59, 59, 800), 'en')).toBe(
      formatDayTime(Date.UTC(2026, 9, 10), 'en')
    );
    const counts = [387, 4_200, 38_000, 1_900_000, 35_100_000_000];
    expect(counts.map((n) => formatTokens(n, 'en'))).toEqual([
      '387',
      '4.2k',
      '38k',
      '1.9M',
      '35.1B',
    ]);
    expect(
      ['claude-opus-5-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-5', 'gpt-6.1-sol'].map(
        modelName
      )
    ).toEqual(['Opus 5.5', 'Haiku 4.5', 'Sonnet 5', 'gpt-6.1-sol']);
  });
});

describe('usage view', () => {
  test('scope chips show each provider total and accounts once', () => {
    const chips = (markup: string) =>
      [
        ...markup.matchAll(
          /class="scopeChip" aria-pressed="(\w+)"[^>]*>(?:<span class="icon">.*?<\/span>)?([^<]+)</g
        ),
      ].map((m) => `${m[2]}${m[1] === 'true' ? ' (picked)' : ''}`);
    // Codex has one account: no total of its own, and its account carries the provider's icon.
    expect(chips(render())).toEqual([
      'Claude Total (picked)',
      'k•••',
      'd•••',
      'k•••',
    ]);
    expect(chips(render({ tab: 'claude' }))).toEqual(['Total (picked)', 'k•••', 'd•••']);
  });

  test('the period switch shows which is on, and the 5-hour window has none', () => {
    const markup = render({ period: '30d' });
    const range = markup.slice(markup.indexOf('aria-label="Time range"'));
    expect(range).toContain('<button type="button" aria-pressed="false">Current window</button>');
    expect(range).toContain('<button type="button" aria-pressed="true">30 days</button>');
    expect(render({ lens: '5h' })).not.toContain('aria-label="Time range"');
  });

  test('provider total: the table names the window it splits, and the rows no session holds', () => {
    const markup = render();
    expect(markup).toContain('role="columnheader">Share of one weekly quota<');
    const fable = report({ kind: '7d_fable' });
    const ready = { status: 'ready' as const, usage: fable, failure: null, latest: fable };
    expect(render({ lens: '7d_fable', state: ready })).toContain(
      'role="columnheader">Share of one weekly Fable quota<'
    );
    expect(render({ lens: '7d_fable', state: { status: 'loading', latest: usage } }))
      .not.toContain('role="columnheader"');
    // Which accounts the rows no session holds come from is said once, above the table.
    expect(markup).toContain('Used before the first reading');
    expect(markup).toContain('Not attributed');
    expect(markup).not.toContain('role="columnheader">Accounts<');
    expect(markup).toContain('Untitled session');
    expect(markup).toContain('Home folder (~)');
    expect(markup).toContain('Project unknown<');
    expect(markup).toContain('Requests not in any session');
    expect(markup).toContain('Cache hit rate');
  });

  test('the window cards: each window of the scope, as the Ledger adds it up', () => {
    const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    const ledger = buildLedger(snapshot, 'all', '', SNAPSHOT_MS);
    const figures = (scope: string) =>
      lensCards(ledger, scope).map((c) => [c.provider ?? '', c.kind, c.used, c.capacity]);
    expect(figures('provider:claude')).toEqual([
      ['', '5h', 32, 200],
      ['', '7d', 137, 200],
      ['', '7d_fable', 0, 200],
    ]);
    // b's Fable week is not read: its part is not taken as nothing used.
    const fable = lensCards(ledger, 'provider:claude')[2];
    expect(fable.segments).toEqual([
      { label: 'a•••', used: 0, blocked: true },
      { label: 'b•••', used: null },
    ]);
    expect(figures('claude-alice@example.com.json')).toEqual([
      ['', '5h', 2, 100],
      ['', '7d', 100, 100],
      ['', '7d_fable', 0, 100],
    ]);
    // Every provider retains its own periods.
    expect(figures('all')).toEqual([
      ['claude', '5h', 32, 200],
      ['claude', '7d', 137, 200],
      ['claude', '7d_fable', 0, 200],
      ['codex', '7d', 7, 100],
    ]);

    const cards = lensCards(ledger, 'provider:claude');
    const markup = render({ cards, lens: '7d_fable' });
    expect(markup).toContain('aria-pressed="false"><span class="lensName">5-hour</span>');
    expect(markup).toContain('aria-pressed="true"><span class="lensName">Weekly Fable</span>');
    expect(markup).toContain('Used <strong>137%</strong></span><span>/ 200%</span>');
    // A card opens that provider and window.
    const all = render({ scope: 'all', cards: lensCards(ledger, 'all') });
    expect(all).toContain('<span class="lensName">Claude Weekly</span>');
    expect(all).toContain('<span class="lensName">Codex Weekly</span>');
  });

  test('segment titles round the displayed percent and preserve sub-percent usage', () => {
    const cards = [{
      kind: '7d', used: 93, capacity: 200,
      segments: [{ label: 'A', used: 92.99999999999999 }, { label: 'B', used: 0.2 }],
    }];
    const markup = render({ cards });
    expect(markup).toContain('title="A 93%"');
    expect(markup).toContain('title="B &lt;1%"');
  });

  test('a provider card counts the accounts in use, as the Ledger does', () => {
    const cards = (alice: string, bob: string) => {
      const live = normalizeQuotaPilotSnapshot(rawSnapshot)!;
      live.providers.claude.credentials.forEach((cred, index) =>
        Object.assign(cred, { use: [alice, bob][index] })
      );
      return lensCards(buildLedger(live, 'all', '', SNAPSHOT_MS), 'provider:claude');
    };
    const one = render({ cards: cards('off', 'on'), lens: '7d' });
    expect(one).toContain('Used <strong>37%</strong></span><span>/ 100%</span>');
    const none = render({ cards: cards('off', 'off'), lens: '7d' });
    expect(none).toContain('<strong>—</strong></span>');
    expect(none).not.toMatch(/NaN|0 of 0/);
  });

  test('provider totals omit signed-out quota while the account keeps its usage', () => {
    const live = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    const [, bob] = live.providers.claude.credentials;
    Object.assign(bob, { readFailure: 'refused', readStatus: 401 });
    const ledger = buildLedger(live, 'all', '', SNAPSHOT_MS);
    for (const scope of ['provider:claude', 'all']) {
      const cards = lensCards(ledger, scope);
      const week = cards.find((c) => c.kind === '7d' && (!c.provider || c.provider === 'claude'))!;
      expect(week).toMatchObject({ used: 100, capacity: 100, known: 1 });
      expect(week.segments).toEqual([{ label: 'a•••', used: 100 }]);
      expect(render({ cards, scope, lens: '7d' })).toContain('Not counted: b•••');
    }
    const own = lensCards(ledger, bob.id).find((card) => card.kind === '7d')!;
    expect(own.used).toBeCloseTo(37);
    expect(own.capacity).toBe(100);
  });

  test('provider totals name an account in use that was not read yet', () => {
    const live = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    const [alice, bob] = live.providers.claude.credentials;
    alice.windows.find((w) => w.kind === '7d')!.remaining = 0.5;
    Object.assign(bob, { windows: [], absent: [] });
    const ledger = buildLedger(live, 'all', '', SNAPSHOT_MS);
    for (const scope of ['provider:claude', 'all']) {
      const markup = render({ cards: lensCards(ledger, scope), scope, lens: '7d' });
      const week = markup
        .split('class="lensCard"')
        .find((card) => card.includes('Used <strong>50%'));
      expect(week).toContain('<span>/ 200%</span>');
      expect(week).toContain('Not read yet: b•••');
    }
    const own = render({ cards: lensCards(ledger, alice.id), lens: '7d' });
    expect(own).not.toContain('Not read yet');
  });

  test('a provider card stays, with a dash, for a window that only a disabled account reports', () => {
    const live = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    const { claude } = live.providers;
    const [alice, bob] = claude.credentials;
    Object.assign(alice, { use: 'on', windows: [], absent: [] });
    Object.assign(bob, { use: 'on', reason: 'disabled', unavailable: true });
    claude.credentials.push({ ...alice, id: 'claude-carol.json', label: 'c•••', use: 'off' });
    claude.choice = { limited: true, whenUsedUp: 'stop', inUse: 1, total: 2, removed: [] };
    const cards = lensCards(buildLedger(live, 'all', '', SNAPSHOT_MS), 'provider:claude');
    expect(cards.map((card) => card.kind)).toContain('7d');
    const html = render({ cards, lens: '7d' });
    expect(html).toContain('<strong>—</strong></span>');
    expect(html).not.toMatch(/NaN|0 of 0/);
  });

  test('connect, first reading and failed reads offer different actions', () => {
    const usage = report({ providers: [], projects: [], attempts: { total: 0, failed: 0 } });
    const snapshot = normalizeQuotaPilotSnapshot({ ...rawSnapshot, providers: {} })!;
    const show = () => render({
      snapshot, state: { status: 'ready', usage, failure: null, latest: usage },
    });
    expect(show()).toContain('Connect account');
    expect(show()).not.toContain('Retry');
    const live = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    snapshot.providers = live.providers;
    for (const account of snapshot.providers.claude.credentials) account.windows = [];
    expect(render({
      snapshot, tab: 'claude', state: { status: 'ready', usage, failure: null, latest: usage },
    })).toContain('Waiting for the first quota reading');
    expect(show()).not.toContain('Retry');
    const failure = { kind: 'unreachable' } as const;
    expect(render({ state: { status: 'unavailable', failure, latest: null } })).toContain('Retry');
    const previous = report({});
    const retained = render({
      state: { status: 'ready', usage: previous, latest: previous, failure },
    });
    expect(retained).toContain('Last reading');
    expect(retained).toContain('Retry');
    expect(retained).toContain('cliproxy-kit');
  });

  test("the page's window and the period pick what the view reads", () => {
    const card = (kind: string) => ({ kind, used: 0, capacity: 100, segments: [] });
    const claude = [card('5h'), card('7d'), card('7d_fable')];
    expect(usageQuery('provider:claude', claude, '7d_fable', 'now')).toEqual({
      lens: '7d_fable',
      range: 'week',
      kind: '7d_fable',
    });
    expect(usageQuery('provider:claude', claude, '7d_fable', '30d')).toEqual({
      lens: '7d_fable',
      range: '30d',
      kind: '7d_fable',
    });
    expect(usageQuery('provider:claude', claude, '7d', '7d')).toEqual({
      lens: '7d',
      range: '7d',
      kind: '',
    });
    // The 5-hour window is read over its running windows, whatever the period.
    expect(usageQuery('provider:claude', claude, '5h', '30d')).toEqual({
      lens: '5h',
      range: '5h',
      kind: '',
    });
    // A scope without the window, and all providers together, are read by the week.
    expect(usageQuery('codex-k.json', [card('7d')], '7d_fable', 'now').lens).toBe('7d');
    expect(usageQuery('all', claude, '5h', 'now')).toEqual({ lens: '7d', range: 'week', kind: '' });
  });

  test('a provider total can pass 100% for one project', () => {
    const big = report({
      projects: [
        { ...projects[0], used: 1.5, sessions: [{ ...projects[0].sessions[0], used: 1.2 }] },
      ],
    });
    expect(big.projects[0].used).toBe(1.5);
    expect(big.projects[0].sessions[0].used).toBe(1.2);
  });

  test('the Codex scope tooltip displays spaces without changing the report plan', () => {
    const codex = report({
      providers: [
        {
          provider: 'codex',
          accounts: [account('x', 'x•••', { provider: 'codex', plan: 'Self_serve_business' })],
        },
      ],
    });
    const markup = render({
      scope: 'x',
      state: { status: 'ready', usage: codex, failure: null, latest: codex },
    });
    expect(markup).toContain('title="Self serve business"');
    expect(codex.providers[0].accounts[0].plan).toBe('Self_serve_business');
  });

  test('Codex is counted from the proxy, as Claude is', () => {
    const codex = report({
      mode: 'account',
      scope: 'codex-k.json',
      provider: '',
      capacity: 1,
      used: 0.25,
      before_log: 0,
      outside: 0.04,
      projects: [],
    });
    const markup = render({
      scope: 'codex-k.json',
      state: { status: 'ready', usage: codex, failure: null, latest: codex },
    });
    expect(markup).toContain('No matching requests');
    expect(markup.split('class="method"')[0]).not.toContain('most likely use outside');
    expect(markup).not.toContain('this Mac');
  });

  test('one account with nothing logged yet: no projects, no token card, says why', () => {
    const covered = providers.map((p) => ({
      ...p,
      accounts: p.accounts.map((a) => ({ ...a, covered_from: NOW_MS - H })),
    }));
    const codex = report({
      mode: 'account',
      scope: 'codex-k.json',
      provider: '',
      capacity: 1,
      used: 0.19,
      before_log: 0.19,
      outside: 0,
      projects: [],
      providers: covered,
      composition: { requests: 0 },
    });
    const markup = render({
      scope: 'codex-k.json',
      state: { status: 'ready', usage: codex, failure: null, latest: codex },
    });
    expect(markup).toContain('Pro 200');
    // All of it came before the first reading, so that is the one thing to say.
    expect(markup).toContain('19% already used at the first quota reading');
    expect(markup).not.toContain('This Mac has no Codex use recorded');
    expect(markup).toContain('Used before the first reading');
    expect(markup).not.toContain('Cache hit rate');
  });

  test('a Codex view names where each session came from', () => {
    const codexProjects = [
      {
        name: 'voice-notes',
        path: '/x/voice-notes',
        used: 0.08,
        requests: 10,
        last: NOW_MS,
        tokens,
        sessions: [
          {
            id: 'c1',
            title: 'Code review, round 3',
            used: 0.05,
            requests: 6,
            last: NOW_MS,
            tokens,
            accounts: ['codex-k.json'],
            origin: 'Claude Code',
          },
          {
            id: 'c2',
            title: 'Plan',
            used: 0.02,
            requests: 3,
            last: NOW_MS,
            tokens,
            accounts: ['codex-k.json'],
            origin: 'codex-tui',
          },
          {
            id: 'claude-s',
            title: 'Routed session',
            used: 0.01,
            requests: 1,
            last: NOW_MS,
            tokens,
            accounts: ['codex-k.json'],
          },
        ],
      },
    ];
    const codex = report({
      mode: 'account',
      scope: 'codex-k.json',
      provider: '',
      capacity: 1,
      used: 0.19,
      before_log: 0,
      outside: 0,
      projects: codexProjects,
    });
    const markup = render({
      scope: 'codex-k.json',
      state: { status: 'ready', usage: codex, failure: null, latest: codex },
    });
    // Codex started by Claude Code is a program's run; the others name their app.
    expect(markup).toContain('Automated</span>');
    expect(markup).toContain('Codex CLI</span>');
    expect(markup).toContain('Claude Code via proxy</span>');
    // A project whose sessions share one source says it once, on the project.
    const one = report({
      mode: 'account',
      scope: 'codex-k.json',
      provider: '',
      capacity: 1,
      used: 0.1,
      before_log: 0,
      outside: 0,
      projects: [{ ...codexProjects[0], sessions: codexProjects[0].sessions.slice(0, 1) }],
    });
    const single = render({
      scope: 'codex-k.json',
      state: { status: 'ready', usage: one, failure: null, latest: one },
    });
    expect(single).not.toContain('1 session');
    expect(single.split('Automated</span>').length - 1).toBe(1);
    // In a Claude view a Claude Code session needs no tag.
    expect(render()).not.toContain('Claude Code via proxy');
    // A program's run says so; which program waits for the session's detail.
    const sdk = report({
      projects: [
        {
          ...projects[0],
          sessions: [
            { ...projects[0].sessions[0], origin: 'sdk-py' },
            { ...projects[0].sessions[1], origin: 'sdk-cli' },
          ],
        },
      ],
    });
    const runs = render({ state: { status: 'ready', usage: sdk, failure: null, latest: sdk } });
    expect(runs).toContain('2 sessions');
    expect(runs).toContain('Automated');
    expect(runs).not.toContain('Agent SDK');
    expect(runs).not.toContain('claude -p');
  });

  test("programs' runs gather under one row beside the sessions a person ran", () => {
    const reviews = Array.from({ length: 3 }, (_, i) => ({
      ...projects[0].sessions[1],
      id: `review-${i}`,
      title: `Security review ${i}`,
      origin: 'sdk-py',
    }));
    const gathered = report({
      projects: [{ ...projects[0], sessions: [projects[0].sessions[0], ...reviews] }],
    });
    const state = { status: 'ready' as const, usage: gathered, failure: null, latest: gathered };
    const closed = render({ state });
    expect(closed).toContain('4 sessions</span>');
    // One row for the three, closed, with their figures added up; the person's session is listed.
    expect(closed).toContain('Band redesign');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain('3 sessions</span>');
    expect(closed).not.toContain('Security review 0');
    // A search that finds one of them opens the row.
    expect(render({ state, search: 'security review 2' })).toContain('Security review 2');
    // Rows open with a real button, not a row that pretends to be one.
    expect(closed).not.toContain('<button type="button" role="row"');
    expect(closed).toContain('role="row"');
  });

  test("over 5 hours: the running windows, the last day's windows, and accounts without one", () => {
    const fiveProviders = [
      {
        provider: 'claude',
        accounts: [
          account('claude-k.json', 'k•••', {
            used: 0.07,
            reset_at: new Date(NOW_MS + 4 * H).toISOString(),
            restarted_at: NOW_MS - H,
            projects: { 'cliproxy-kit': 0.07 },
          }),
          // No window running: the next request starts one.
          account('claude-d.json', 'd•••', { order: 2, used: 0, reset_at: null }),
        ],
      },
      {
        provider: 'codex',
        accounts: [
          account('codex-k.json', 'k•••', {
            provider: 'codex',
            known: false,
            used: 0,
            no_window: true,
          }),
        ],
      },
    ];
    const window = (
      from: number,
      to: number,
      used: number,
      extra: Record<string, unknown> = {}
    ) => ({
      account: 'claude-k.json',
      from,
      to,
      used,
      requests: 9,
      tokens: { output: 900 },
      projects: { 'cliproxy-kit': used },
      sessions: [{ id: 'aaaaaaaa-1', title: 'Band redesign', used }],
      ...extra,
    });
    const five = report({
      range: '5h',
      capacity: 2,
      used: 0.07,
      before_log: 0,
      outside: 0,
      providers: fiveProviders,
      windows: {
        claude: [
          window(NOW_MS - 10 * H, NOW_MS - 5 * H, 0.6),
          window(NOW_MS - H, NOW_MS + 4 * H, 0.07, { running: true }),
        ],
      },
      windows_from: NOW_MS - 12 * H,
    });
    expect(five.range).toBe('5h');
    expect(five.providers[0].accounts[0].restartedAtMs).toBe(NOW_MS - H);
    expect(five.providers[1].accounts[0].noWindow).toBe(true);
    expect(five.windows.claude).toHaveLength(2);
    const markup = render({
      lens: '5h',
      state: { status: 'ready', usage: five, failure: null, latest: five },
    });
    // The running windows: the window that started over, and the last day's windows as bars.
    expect(markup).toContain('k••• started over on');
    expect(markup).toContain('aria-label="5-hour windows of the last day, coloured by project"');
    expect(markup).toContain('60% of the window');
    expect(markup).toContain('running: 7.0% of the window');
    expect(markup).toContain('Partial · resets recorded since');
    // The table counts in parts of a 5-hour window, and the method says how they add up.
    expect(markup).toContain('role="columnheader">Share of one 5-hour quota<');
    expect(markup).not.toContain('Usage per day');
    // The strip scrolls horizontally, so each window has a label.
    const labelled = (count: number) => {
      const windows = {
        claude: Array.from({ length: count }, (_, i) => ({
          ...five.windows.claude[0],
          fromMs: NOW_MS - (count - i) * H,
        })),
      };
      const chart = render({
        lens: '5h',
        state: {
          status: 'ready',
          usage: { ...five, windows },
          failure: null,
          latest: { ...five, windows },
        },
      });
      const axis = chart.slice(chart.indexOf('class="chartAxis"'));
      return [...axis.slice(0, axis.indexOf('</div>')).matchAll(/<span>([^<]*)<\/span>/g)].flatMap(
        ([, text], i) => (text ? [i] : [])
      );
    };
    expect(labelled(7)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(labelled(15)).toHaveLength(15);
    expect(labelled(16)).toHaveLength(16);
    // The window before is not a bar when its readings did not name their reset.
    const alone = { ...five, windows: { claude: five.windows.claude.filter((w) => w.running) } };
    const aloneMarkup = render({
      lens: '5h',
      state: { status: 'ready', usage: alone, failure: null, latest: alone },
    });
    expect(aloneMarkup).toContain('started over on');
    expect(aloneMarkup).not.toContain('The window before shows in the bars above.');
  });

  test('a week that started over in place counts from then', () => {
    const restarted = report({
      providers: providers.map((p) => ({
        ...p,
        accounts: p.accounts.map((a) =>
          a.id === 'claude-k.json' ? { ...a, restarted_at: NOW_MS - 3 * H } : a
        ),
      })),
    });
    const markup = render({ state: { status: 'ready', usage: restarted, failure: null, latest: restarted } });
    expect(markup).toContain('k••• · tracking restarted');
    expect(markup).toContain(formatDayTime(NOW_MS - 3 * H, 'en'));
  });

  test('an account without a reading shows no figure', () => {
    const unread = providers.map((p) => ({
      ...p,
      accounts: p.accounts.map((a) => ({ ...a, known: false, used: 0, before_log: 0 })),
    }));
    const blank = report({
      mode: 'account',
      scope: 'claude-k.json',
      capacity: 1,
      used: 0,
      before_log: 0,
      outside: 0,
      projects: [],
      providers: unread,
      composition: {},
    });
    const markup = render({
      scope: 'claude-k.json',
      state: { status: 'ready', usage: blank, failure: null, latest: blank },
    });
    expect(markup).toContain('No reading for this window');
    expect(markup).not.toContain('>0%<');
  });

  test('all providers over the week: each provider in its own unit, never added', () => {
    const all = report({
      mode: 'all',
      scope: 'all',
      provider: '',
      capacity: 0,
      used: 1,
      before_log: 0,
      outside: 0,
      totals: {
        claude: { capacity: 2, used: 1.01, before_log: 0.96, outside: 0.01 },
        codex: { capacity: 1, used: 0.19, before_log: 0.19, outside: 0 },
      },
      projects: [
        {
          ...projects[0],
          used_by: { claude: 0.03, codex: 0.05 },
          metered: true,
          sessions: [
            {
              ...projects[0].sessions[0],
              used_by: { claude: 0.02 },
              metered: true,
              providers: ['claude'],
            },
            // Used Codex where no reading covers it: a dash, not a blank.
            {
              ...projects[0].sessions[1],
              used_by: { claude: 0.01 },
              metered: true,
              providers: ['claude', 'codex'],
            },
          ],
        },
      ],
    });
    const markup = render({
      scope: 'all',
      state: { status: 'ready', usage: all, failure: null, latest: all },
    });
    // Each provider has its own block and its own column; 101% and 19% are never one figure.
    expect(markup).toContain('<strong>Claude</strong>');
    expect(markup).toContain('<strong>Codex</strong>');
    expect(markup).toContain('Claude quota');
    expect(markup).toContain('Codex quota');
    expect(markup).toContain('data-layout="quotaAll"');
    expect(markup).not.toContain('120%');
    expect(markup).toContain(
      'title="Used, but not in the quota: its account is not known or not on the proxy, or no reading covers that time"'
    );
    // Before-logging and outside rows hold one provider's unit, so all providers lists neither.
    expect(markup).not.toContain('specialRow');
  });

  test('the before-log note dates a reset later today within the sentence', () => {
    const noon = new Date(2026, 9, 5, 12).getTime();
    const reset = new Date(2026, 9, 5, 18);
    const usage = report({
      to: noon,
      providers: [
        {
          provider: 'claude',
          accounts: [
            account('a', 'Laptop', {
              before_log: 0.96,
              covered_from: noon - H,
              reset_at: reset.toISOString(),
            }),
          ],
        },
      ],
    });
    const markup = render({
      now: noon,
      state: { status: 'ready', usage, failure: null, latest: usage },
    });
    expect(markup).toContain(`Laptop resets on ${formatDayTime(reset.getTime(), 'en')}`);
    expect(markup).not.toContain('resets on Today');
  });

  test("a model's own week dates its notes from that model's first reading", () => {
    // The account week counts from when logging began; a model's week from its first reading.
    const notes = (kind: string) => {
      const covered = providers.map((p) => ({
        ...p,
        accounts: p.accounts.map((a) => ({ ...a, covered_from: NOW_MS - 4 * 24 * H })),
      }));
      const week = report({ kind });
      const ranged = report({
        kind,
        range: '7d',
        known: true,
        used: 0.6,
        before_log: 0.2,
        providers: covered,
        daily: { claude: week7('claude') },
      });
      return [week, ranged]
        .map((u) =>
          render({
            lens: kind || '7d',
            period: u.range === '7d' ? '7d' : 'now',
            state: { status: 'ready', usage: u, failure: null, latest: u },
          })
        )
        .join('');
    };
    const fable = notes('7d_fable');
    expect(fable).toContain('96% already used at the first Fable reading');
    expect(fable).toContain('This week, since Fable&#x27;s first reading');
    expect(fable).toContain('Fable · 20% already used');
    expect(fable).toContain('Fable read since');
    expect(fable).toContain('Before Fable&#x27;s first reading: tokens only');
    for (const plain of ['after logging began', 'Logging began on', 'logged since'])
      expect(fable).not.toContain(plain);
    expect(fable).not.toContain('Before logging began');
    const weekly = notes('');
    expect(weekly).toContain('96% already used at the first quota reading');
    expect(weekly).toContain('This week, since logging began');
    expect(weekly).toContain('Partial · 20% already used');
    expect(weekly).toContain('logged since');
    expect(weekly).toContain('Before logging began: tokens only');
    for (const model of ['first Fable reading', 'Fable read since', 'Fable&#x27;s readings'])
      expect(weekly).not.toContain(model);
  });

  test('a range: what it used across weeks, each day, and days before readings', () => {
    const covered = providers.map((p) => ({
      ...p,
      accounts: p.accounts.map((a) => ({
        ...a,
        covered_from: p.provider === 'claude' ? NOW_MS - 4 * 24 * H : NOW_MS - 40 * 24 * H,
      })),
    }));
    const ranged = report({
      mode: 'all',
      scope: 'all',
      range: '7d',
      from: NOW_MS - 6 * 24 * H,
      provider: '',
      capacity: 0,
      providers: covered,
      totals: {
        claude: { capacity: 2, used: 1.45, known: true, before_log: 0, outside: 0.04 },
        codex: {
          capacity: 1,
          used: 0.4,
          known: true,
          before_log: 0,
          unplaced: 0.03,
          outside: 0.04,
        },
      },
      daily: { claude: week7('claude'), codex: week7('codex') },
    });
    const markup = render({
      scope: 'all',
      period: '7d',
      state: { status: 'ready', usage: ranged, failure: null, latest: ranged },
    });
    // Each provider's head says what its range used, in its own unit.
    expect(markup).toContain(
      '<strong>Claude</strong></div><span class="period">Weekly quota used per account (sum) · At least 145%'
    );
    expect(markup).toContain(
      '<strong>Codex</strong></div><span class="period">Weekly quota used per account (sum) · At least 40%'
    );
    expect(markup).toContain('Claude quota');
    // Claude's first days come before its readings began; Codex's own records cover them all.
    const claude = markup.slice(
      markup.indexOf('var(--usage-claude)'),
      markup.indexOf('var(--usage-codex)')
    );
    const codex = markup.slice(markup.indexOf('var(--usage-codex)'));
    expect(claude.split('chartUnread').length - 1).toBe(2);
    expect(claude).toContain('Before logging began: tokens only');
    // The headline says when its readings begin when that is inside the range.
    expect(claude).toContain('logged since');
    expect(codex).not.toContain('logged since');
    expect(codex).not.toContain('chartUnread');
    expect(claude).toContain('Partial · tracking began');
    // Use found at the first reading of a week begun before the range is said apart, not counted.
    expect(codex).toContain('Excluded · 3.0% spans the start');
    expect(claude).not.toContain('may lie on either side');
    // Each day says what it used, in a weekly quota.
    expect(claude).toContain(': 16% of a weekly quota · ');
    // Its projects largest first, what no request explains last.
    expect(claude).toContain(
      '16% of a weekly quota · cliproxy-kit 10%, Home folder (~) 5.0%, Not attributed 1.0%'
    );
    expect(codex).toContain(': 11% of a weekly quota · ');
  });

  test('a project keeps one colour everywhere, and grey only means the other projects', () => {
    // Seven projects: the sixth overall is the largest on one account.
    const names = ['p1', 'p2', 'p3', 'p4', 'p5', 'home', 'p7'];
    const many = names.map((name, i) => ({
      ...projects[0],
      name,
      path: `/x/${name}`,
      used: 0.1 - i * 0.01,
    }));
    const parts = Object.fromEntries(names.map((name) => [name, name === 'home' ? 0.3 : 0.01]));
    const accounts = providers.map((p) => ({
      ...p,
      accounts: p.accounts.map((a, i) =>
        p.provider === 'claude' && i === 0 ? { ...a, used: 0.37, projects: parts } : a
      ),
    }));
    const one = report({
      mode: 'account',
      scope: 'claude-k.json',
      capacity: 1,
      used: 0.37,
      known: true,
      before_log: 0,
      outside: 0,
      projects: many,
      providers: accounts,
      daily: { claude: [{ day: '2026-10-05', metered: true, requests: 3, projects: parts }] },
    });
    const markup = render({
      scope: 'claude-k.json',
      state: { status: 'ready', usage: one, failure: null, latest: one },
    });
    // The table and the chart give home the same colour.
    expect(markup).toContain(
      'style="background:var(--usage-6)" aria-hidden="true"></span><span class="projectText"><span class="projectName">home<'
    );
    const start = markup.indexOf('class="chartDay"');
    const day = markup.slice(start, markup.indexOf('</button>', start));
    expect(day).toContain(';background:var(--usage-6)"');
    // Five named, the other two in one grey part.
    expect(day).toContain(
      '36% of a weekly quota · home 30%, p1 1.0%, p2 1.0%, p3 1.0%, p4 1.0%, Other projects 2.0%'
    );
    expect(day.split('<span style=').length - 1).toBe(6);
    // The fifth overall is outside this account's top five and belongs to the grey segment.
    expect(markup).toContain(
      'style="background:var(--usage-rest)" aria-hidden="true"></span><span class="projectText"><span class="projectName">p5<'
    );
  });

  test('times are told against the report when the clock has not ticked since', () => {
    const fresh = report({
      to: NOW_MS + 50_000,
      projects: [{ ...projects[0], last: NOW_MS + 40_000 }],
    });
    const markup = render({ state: { status: 'ready', usage: fresh, failure: null, latest: fresh } });
    expect(markup).not.toContain('in\u00a01\u00a0minute');
    expect(markup).not.toContain(' from now');
  });

  test('a range without any reading says its use is not known, not 0%', () => {
    const blank = report({
      range: '30d',
      known: false,
      used: 0,
      before_log: 0,
      outside: 0,
      daily: { claude: week7('claude').map((d) => ({ day: d.day, metered: false })) },
    });
    const markup = render({
      period: '30d',
      state: { status: 'ready', usage: blank, failure: null, latest: blank },
    });
    expect(markup).toContain('<p class="rangeFigure">Weekly quota used per account (sum) · — · ');
    expect(markup).toContain('No reading for this window');
    expect(markup).not.toContain('Nothing used in this range');
  });

  test('each day can be read without a pointer, and accounts read from different times say so', () => {
    const staggered = providers.map((p) => ({
      ...p,
      accounts: p.accounts.map((a, i) => ({ ...a, covered_from: NOW_MS - (i + 1) * 24 * H })),
    }));
    const ranged = report({
      mode: 'provider',
      range: '7d',
      from: NOW_MS - 6 * 24 * H,
      known: true,
      used: 0.4,
      providers: staggered,
      daily: { claude: week7('claude') },
    });
    const markup = render({
      period: '7d',
      state: { status: 'ready', usage: ranged, failure: null, latest: ranged },
    });
    expect(markup).toContain('logged since k•••');
    expect(markup).toContain(', d•••');
    // A day is a button named with its figures; one of them takes the tab stop.
    expect(markup).toMatch(
      /<button type="button" class="chartDay" aria-label="[^"]+: 16% of a weekly quota · /
    );
    expect(markup.split('tabindex="0"').length - 1).toBeGreaterThanOrEqual(1);
    // At rest the chart is bars alone: a day's card waits for a pointer, a tap or the keyboard.
    expect(markup).not.toContain('class="barCard"');
  });

  test("under a model's own week a day is a share of that week, and the period keeps its name", () => {
    const fable = report({
      range: '7d',
      kind: '7d_fable',
      from: NOW_MS - 6 * 24 * H,
      known: true,
      used: 0.4,
      daily: { claude: week7('claude') },
    });
    const markup = render({
      lens: '7d_fable',
      period: '7d',
      state: { status: 'ready', usage: fable, failure: null, latest: fable },
    });
    expect(markup).toContain('Share of one weekly Fable quota');
    expect(markup).toMatch(/aria-label="[^"]+: 16% of a weekly Fable quota · /);
    expect(markup).not.toMatch(/aria-label="[^"]+: 16% of a weekly quota · /);
    expect(markup).toContain('Fable weekly quota used per account (sum) · ');
    expect(markup).not.toContain('>Weekly quota used per account (sum)');
    // The folded tokens name the period as its control does.
    expect(markup).toContain('Tokens<span>7 days</span>');
  });

  test('a known 0% stays 0%, an account off the proxy says so, and Codex via the proxy is named in all providers', () => {
    const off = providers.map((p) =>
      p.provider === 'codex'
        ? {
            ...p,
            accounts: [
              ...p.accounts,
              account('chatgpt:abcd-1', 'abcd•••', { provider: 'codex', off_proxy: true }),
            ],
          }
        : p
    );
    const all = report({
      mode: 'all',
      scope: 'all',
      provider: '',
      providers: off,
      totals: {
        claude: { capacity: 2, used: 0.1, known: true },
        codex: { capacity: 2, used: 0.2, known: true },
      },
      projects: [
        {
          ...projects[0],
          used_by: { claude: 0, codex: 0.05 },
          metered: true,
          sessions: [
            {
              ...projects[0].sessions[0],
              used_by: { claude: 0, codex: 0.05 },
              metered: true,
              providers: ['claude', 'codex'],
            },
          ],
        },
      ],
    });
    expect(all.projects[0].usedBy).toEqual({ claude: 0, codex: 0.05 });
    const markup = render({ scope: 'all', state: { status: 'ready', usage: all, failure: null, latest: all } });
    const table = markup.slice(markup.indexOf('role="table"'));
    expect(table).toContain('<span class="value">0%</span>');
    expect(table).toContain('Claude Code via proxy');
    expect(markup).toContain('Removed account');
  });

  test('an account off the proxy is named under the chart, only in the combined view', () => {
    const off = providers.map((p) =>
      p.provider === 'claude'
        ? {
            ...p,
            accounts: [
              ...p.accounts,
              account('claude-x.json', 'x•••', { order: 3, used: 0.3, off_proxy: true }),
            ],
          }
        : p
    );
    const week = report({ providers: off });
    expect(
      render({ state: { status: 'ready', usage: week, failure: null, latest: week } })
    ).toContain('Removed accounts · x••• 30%');
    // Its own view has no cards of other accounts to set it against.
    const alone = report({
      mode: 'account',
      scope: 'claude-x.json',
      capacity: 1,
      used: 0.3,
      providers: off,
    });
    expect(
      render({
        scope: 'claude-x.json',
        state: { status: 'ready', usage: alone, failure: null, latest: alone },
      })
    ).not.toContain('Off the proxy now');
  });

  test('a range with no reading hatches every day; accounts unread and use read across midnight are said', () => {
    const blank = report({
      range: '7d',
      known: false,
      used: 0,
      before_log: 0,
      outside: 0,
      daily: { claude: week7('claude') },
    });
    const none = render({
      period: '7d',
      state: { status: 'ready', usage: blank, failure: null, latest: blank },
    });
    expect(none.split('chartDay chartUnread').length - 1).toBe(7);
    // No reading at all is not the same as before logging began.
    expect(none).toContain('No quota reading: tokens only');
    expect(none).not.toContain('Before logging began');
    const partial = report({
      range: '7d',
      known: true,
      used: 0.3,
      before_log: 0,
      outside: 0.05,
      undated: 0.02,
      unread: ['claude-d.json'],
      daily: { claude: week7('claude') },
    });
    const markup = render({
      period: '7d',
      state: { status: 'ready', usage: partial, failure: null, latest: partial },
    });
    expect(markup).toContain('No reading · d•••');
    expect(markup).toContain('Included across midnight · 2.0%');
    expect(markup).not.toContain('Nothing used in this range');
  });

  test('a provider with no account on the proxy shows in the report, not in the picker', () => {
    const tokensOnly = [...providers, { provider: 'gemini', accounts: [] }];
    const all = report({
      mode: 'all',
      scope: 'all',
      range: '30d',
      provider: '',
      providers: tokensOnly,
      totals: { gemini: { capacity: 0, used: 0, known: false } },
      daily: { gemini: week7('gemini').map((d) => ({ day: d.day, metered: false })) },
    });
    const markup = render({
      scope: 'all',
      period: '30d',
      state: { status: 'ready', usage: all, failure: null, latest: all },
    });
    const picker = markup.slice(0, markup.indexOf('</div>', markup.indexOf('class="scopes"')));
    expect(picker).not.toContain('Gemini');
    // Its block and its column say what is known: its tokens, not its quota.
    expect(markup).toContain(
      '<strong>Gemini API</strong></div><span class="period">Weekly quota used per account (sum) · —'
    );
    expect(markup).toContain('Gemini API quota');
  });

  test('a provider whose quota is not read shows its counts and tokens, never a share', () => {
    const gemini = {
      provider: 'gemini',
      observed: true,
      accounts: [
        account('gemini-key-1', 'gemini•••1', { provider: 'gemini', plan: '', known: false }),
      ],
    };
    const google = report({
      mode: 'provider',
      scope: 'provider:gemini',
      range: '7d',
      provider: 'gemini',
      known: false,
      providers: [...providers, gemini],
      attempts: {
        total: 8,
        failed: 2,
        reasons: { rate: 1, server: 1 },
        paths: [{ provider: 'gemini', model: 'gemini-pro', attempts: 8, failed: 2, tokens: {} }],
      },
    });
    expect(google.providers.find((p) => p.provider === 'gemini')?.observed).toBe(true);
    expect(google.attempts).toMatchObject({ total: 8, failed: 2, reasons: { rate: 1, server: 1 } });
    const markup = render({
      scope: 'provider:gemini',
      observed: 'gemini',
      period: '7d',
      state: { status: 'ready', usage: google, failure: null, latest: google },
    });
    // Its own chip names the product, even with one sign-in.
    expect(markup).toMatch(/aria-pressed="true"><span class="icon"><img[^>]*\/><\/span>Gemini API</);
    expect(markup).toContain('8 attempts · 2 failed');
    expect(markup).toContain('Usage through this proxy only');
    expect(markup.split('Gemini API')).toHaveLength(2);
    // No current window, no quota column and no switch to one; no chart of shares.
    expect(markup).not.toContain('Current window');
    expect(markup).not.toContain('aria-label="Table columns"');
    expect(markup).not.toContain('class="chartWrap"');
    expect(markup).toContain('data-layout="tokens"');
    expect(markup).not.toContain('Weekly quota %');

    // Among all providers its quota has no column and no block: only its chip.
    const all = report({
      mode: 'all',
      scope: 'all',
      range: '30d',
      provider: '',
      providers: [...providers, gemini],
    });
    const allMarkup = render({
      scope: 'all',
      period: '30d',
      state: { status: 'ready', usage: all, failure: null, latest: all },
    });
    expect(allMarkup).not.toContain('Gemini API quota');
    expect(allMarkup).not.toContain('<strong>Gemini API</strong>');
    expect(allMarkup).toContain('Claude quota');
    // With only such providers there is no quota column at all.
    const onlyGoogle = report({
      mode: 'all',
      scope: 'all',
      range: '30d',
      provider: '',
      providers: [gemini, { ...gemini, provider: 'vertex' }],
    });
    const onlyMarkup = render({
      scope: 'all',
      period: '30d',
      state: { status: 'ready', usage: onlyGoogle, failure: null, latest: onlyGoogle },
    });
    expect(onlyMarkup).toContain('data-layout="tokens"');
    expect(onlyMarkup).not.toContain('aria-label="Table columns"');
  });

  test('nothing used is said only when every account was read', () => {
    const zero = report({
      range: '7d',
      known: true,
      used: 0,
      before_log: 0,
      outside: 0,
      unread: ['claude-d.json'],
      daily: { claude: week7('claude') },
    });
    const ranged = render({
      period: '7d',
      state: { status: 'ready', usage: zero, failure: null, latest: zero },
    });
    expect(ranged).toContain('No reading · d•••');
    expect(ranged).not.toContain('Nothing used in this range');
    const half = providers.map((p) => ({
      ...p,
      accounts: p.accounts.map((a, i) => ({ ...a, used: 0, before_log: 0, known: i === 0 })),
    }));
    const week = report({ used: 0, before_log: 0, outside: 0, providers: half, projects: [] });
    expect(render({ state: { status: 'ready', usage: week, failure: null, latest: week } })).not.toContain(
      'Nothing used this week yet.'
    );
  });

  test('a provider tab shows that provider only', () => {
    const markup = render({ tab: 'claude' });
    expect(markup).not.toContain('All providers');
    expect(markup).not.toContain('Pro 200');
  });

  test('search narrows the table, not the chart', () => {
    const week = report({ daily: { claude: week7('claude') } });
    const markup = render({
      search: 'home',
      state: { status: 'ready', usage: week, failure: null, latest: week },
    });
    const table = markup.slice(markup.indexOf('role="table"'));
    expect(table).toContain('Home chat');
    expect(table).not.toContain('Band redesign');
    expect(markup.slice(0, markup.indexOf('role="table"'))).toContain('Band redesign 10%');
  });

  test('while another report loads, keep the picker but withhold old values', () => {
    const markup = render({ state: { status: 'loading', latest: usage } });
    expect(markup).toContain('Claude Total');
    expect(markup).toContain('aria-busy="true"');
    expect(markup).not.toContain('Band redesign');
    // With no report read yet, there is nothing to keep.
    const first = render({ state: { status: 'loading', latest: null } });
    expect(first).toContain('class="skeleton"');
    expect(first).not.toContain('aria-busy');
  });

  test('a model week the locales do not name is named as every window is', () => {
    const markup = render({ cards: [{ kind: '7d_haiku', used: 12, capacity: 100, segments: [] }] });
    expect(markup).toContain('>Weekly Haiku<');
    expect(markup).not.toContain('7d_haiku');
    expect(kindLabel(i18n.getFixedT('zh-TW'), '7d_claude_haiku')).toBe('每週 Claude Haiku');
    expect(kindLabel(i18n.getFixedT('en'), '7d_fable')).toBe('Weekly Fable');
  });

  test('with no report read it says why: not answering in time is not a missing plugin', () => {
    expect(render({ state: { status: 'unavailable', failure: { kind: 'timeout' }, latest: null } })).toContain(
      'Request timed out'
    );
    expect(render({ state: { status: 'unavailable', failure: { kind: 'missing' }, latest: null } })).toContain(
      'Check Quota Pilot under Plugins'
    );
  });

  test('a read that fails keeps the report read before, and says why', () => {
    const markup = render({ state: { status: 'ready', usage, failure: { kind: 'unreachable' }, latest: usage } });
    expect(markup).toContain('Last reading · Can’t reach the proxy');
    expect(markup).toContain('Quota used · Weekly');
  });
});

describe('days, totals and texts that follow what is known', () => {
  const ready = (u: ReturnType<typeof report>) => ({ status: 'ready' as const, usage: u, failure: null, latest: u });
  const covered = [
    { provider: 'claude', accounts: [account('claude-k.json', 'k•••', { covered_from: NOW_MS - 30 * 24 * H })] },
  ];
  const dayOf = (i: number, extra: Record<string, unknown>) => ({
    day: new Date(NOW_MS - (2 - i) * 24 * H).toISOString().slice(0, 10),
    metered: true,
    requests: 0,
    ...extra,
  });

  test('a day use read across midnight may lie on says what it holds at least, or that it is not known', () => {
    const ranged = report({
      range: '7d',
      known: true,
      used: 0.4,
      undated: 0.2,
      providers: covered,
      daily: {
        claude: [
          dayOf(0, { projects: { 'cliproxy-kit': 0.15 }, undated: true }),
          dayOf(1, { metered: false, undated: true }),
          dayOf(2, { projects: { 'cliproxy-kit': 0.05 } }),
        ],
      },
    });
    expect(ranged.daily.claude[1].undated).toBe(true);
    const markup = render({ period: '7d', state: ready(ranged) });
    expect(markup).toContain('At least 15% of a weekly quota');
    expect(markup).toContain('Not known: use read across midnight may lie on this day');
    expect(markup).toContain(': 5.0% of a weekly quota');
  });

  test('temporary folders share one subtotal and still open through search', () => {
    const grouped = report({
      projects: [
        projects[0],
        ...['/tmp/run-1', '/private/tmp/run-2'].map((path) => ({
          ...projects[0],
          name: path.split('/').pop(),
          path,
          metered: true,
          used: 0.02,
        })),
      ],
    });
    const table = (search: string) => {
      const markup = render({ search, state: ready(grouped) });
      return markup.slice(markup.indexOf('role="table"'));
    };
    const folded = table('');
    expect(folded).toContain('Temporary folders');
    expect(folded).toContain('Folders · 2');
    expect(folded).toContain('>4.0%<');
    expect(folded).not.toContain('>run-1<');
    const open = table('Temporary folders');
    expect(open).toContain('>run-1<');
    expect(open).toContain('>run-2<');
  });

  test('a project the search finds by some sessions shows their figures', () => {
    const metered = report({
      projects: projects.map((p) => ({
        ...p,
        metered: true,
        sessions: p.sessions.map((x) => ({ ...x, metered: true })),
      })),
    });
    const markup = render({ search: 'band', state: ready(metered) });
    const row = markup.slice(markup.indexOf('projectName">cliproxy-kit'));
    const projectRow = row.slice(0, row.indexOf('role="row"'));
    expect(projectRow).not.toContain('1 session');
    expect(projectRow).toContain('>2.0%<');
    expect(projectRow).not.toContain('>3.0%<');
  });

  test('a project and a session whose names hold no-break spaces are found as typed', () => {
    const named = report({
      projects: projects.map((p) => ({
        ...p,
        name: p.name === 'cliproxy-kit' ? 'Kit\u00a0lab' : p.name,
        sessions: p.sessions.map((x, i) => (i ? x : { ...x, title: 'Rest\u00a010 s' })),
      })),
    });
    for (const search of ['kit lab', 'rest 10 s'])
      expect(render({ search, state: ready(named) })).toContain('projectName">Kit\u00a0lab');
    expect(render({ search: 'kit bench', state: ready(named) })).not.toContain('projectName">');
  });


});

describe('session sources', () => {
  const run = (id: string, origin = '', remote = false) => ({ id, origin, remote });
  const sourceOf = (x: { origin: string; remote: boolean }) => sessionSources(x.origin, false, x.remote);

  test('a project says where its sessions came from, once when they all share it', () => {
    // A tool ran 38 reviews beside one session: 39 sessions, 38 of them automated.
    const tool = Array.from({ length: 38 }, (_, i) => run(`r${i}`, 'sdk-py'));
    expect(projectSources([run('a'), ...tool], sourceOf)).toMatchObject({
      sessions: 39,
      shared: false,
      sources: [{ source: [{ kind: 'auto' }], count: 38 }],
    });
    // Every program's run reads the same tag.
    expect(projectSources([run('p', 'sdk-py'), run('q', 'sdk-cli')], sourceOf)).toMatchObject({
      sessions: 2,
      shared: true,
      sources: [{ count: 2 }],
    });
    expect(projectSources([run('a'), run('b')], sourceOf)).toMatchObject({ sessions: 2, sources: [] });
    // Requests that came without a session are named so, never counted as one.
    expect(projectSources([run('')], sourceOf)).toMatchObject({ sessions: 0, none: true });
    expect(projectSources([run('r', '', true)], sourceOf)).toMatchObject({
      shared: true,
      sources: [{ source: [{ kind: 'device' }] }],
    });
    // Where a session ran and what ran it are two tags: a review run on another device reads both,
    // and is counted apart from one run here.
    expect(projectSources([run('a', 'sdk-py', true), run('b', 'sdk-py')], sourceOf)).toMatchObject({
      shared: false,
      sources: [
        { source: [{ kind: 'device' }, { kind: 'auto' }], count: 1 },
        { source: [{ kind: 'auto' }], count: 1 },
      ],
    });
    // In a Codex view Claude Code run by a person came through the proxy; a program's run stays
    // automated and an app keeps its name. An unknown origin shows as given.
    expect(sessionSources('', true)).toEqual([{ kind: 'app', key: 'origin_proxy' }]);
    expect(sessionSources('', true, true)).toEqual([
      { kind: 'device', key: 'why_remote' },
      { kind: 'app', key: 'origin_proxy' },
    ]);
    expect(sessionSources('sdk-py', true)).toMatchObject([{ kind: 'auto' }]);
    expect(sessionSources('claude-desktop', true)).toMatchObject([{ kind: 'app', key: 'origin_claude_desktop' }]);
    expect(sessionSources('something-new', false)).toEqual([{ kind: 'app', key: '', raw: 'something-new' }]);
    expect(sessionSources('', false)).toEqual([]);
  });

  test('a device DNS names is named on the tag and in the detail; sessions of two devices count apart', () => {
    const laptop = sessionSources('', false, true, 'laptop');
    expect(laptop).toEqual([{ kind: 'device', key: 'why_remote_named', raw: 'laptop' }]);
    const t = i18n.getFixedT('en');
    expect(sourceTag(t, laptop[0]!)).toBe('laptop');
    expect(sourceTag(t, sessionSources('', false, true)[0]!)).toBe('Other device');
    const on = (id: string, device: string) => ({ id, device });
    const byDevice = (x: { device: string }) => sessionSources('', false, true, x.device);
    expect(projectSources([on('a', 'laptop'), on('b', 'desk'), on('c', 'laptop')], byDevice)).toMatchObject({
      shared: false,
      sources: [
        { source: [{ raw: 'laptop' }], count: 2 },
        { source: [{ raw: 'desk' }], count: 1 },
      ],
    });
  });

  test("programs' runs gather only beside sessions a person ran, and only two or more", () => {
    const tool = Array.from({ length: 3 }, (_, i) => run(`r${i}`, 'sdk-py'));
    expect(splitAutomated([run('a'), ...tool], sourceOf)).toEqual({ listed: [run('a')], automated: tool });
    expect(splitAutomated(tool, sourceOf).automated).toEqual([]);
    expect(splitAutomated([run('a'), tool[0]], sourceOf).automated).toEqual([]);
    expect(splitAutomated([run(''), ...tool], sourceOf).automated).toEqual([]);
    // One run on another device is a program's run all the same.
    expect(splitAutomated([run('a'), run('x', 'sdk-py', true), tool[0]], sourceOf).automated).toHaveLength(2);
  });
});

const bandDetail = () =>
  normalizeQuotaPilotUsageSession({
    id: 'aaaaaaaa-1',
    title: 'Band redesign',
    project: 'cliproxy-kit',
    first: NOW_MS - 2 * H,
    last: NOW_MS,
    composition: { requests: 120, tokens, weights },
    unit: 'hour',
    buckets: [
      {
        at: NOW_MS - 2 * H,
        weight: 5,
        requests: 3,
        tokens: { output: 1200, cache_read: 40_000 },
        agent: 1,
        models: [{ name: 'claude-opus-5-5', weight: 5 }],
        accounts: [{ name: 'claude-d.json', weight: 5 }],
        providers: [{ name: 'claude', weight: 5 }],
        quota: { claude: 0.004 },
      },
      { at: NOW_MS - H, weight: 0 },
      { at: NOW_MS, weight: 15, requests: 1, providers: [{ name: 'Codex', weight: 15 }] },
    ],
    models: [
      { name: 'claude-opus-5-5', weight: 90 },
      { name: 'claude-sonnet-5', weight: 10 },
    ],
    agent: 40,
    accounts: [
      { id: 'claude-d.json', label: 'd•••', provider: 'claude', weight: 60 },
      { id: 'codex-k.json', label: 'k•••', provider: 'codex', weight: 40 },
    ],
  })!;

describe('session detail', () => {
  test('tokens, time, models, accounts and subagents', () => {
    const detail = bandDetail();
    const markup = renderToStaticMarkup(
      createElement(SessionDetailView, {
        detail,
        title: 'Band redesign',
        project: 'cliproxy-kit',
        range: 'week',
        kind: '',
        locale: 'en',
      })
    );
    // Codex reports no cache writes: in a session both providers served, the count is Claude's.
    expect(markup).toContain('Claude only: Codex does not report cache writes');
    expect(markup).toContain('120 requests');
    expect(markup).toContain('d••• 60%');
    expect(markup).toContain('k••• (Codex) 40%');
    expect(markup).toContain('Opus 5.5');
    expect(markup).toContain('per hour');
    // Each hour can be picked and says what it was: its quota by provider, what its requests ran,
    // its models and subagents, and its accounts when the session had more than one.
    const hour = (ms: number) => formatTime(ms, 'en');
    const stretch = (ms: number) => `${formatDate(ms, 'en')} ${hour(ms)}–${hour(ms + H)}`;
    expect(markup).toContain(
      `${stretch(NOW_MS - 2 * H)}: Claude 0.4% · 3 requests · output 1.2k · cache read 40k · hit rate 100.0% · Opus 5.5 100% · Subagents 20% · d••• 100%"`
    );
    expect(markup).toContain(`${stretch(NOW_MS - H)}: No request"`);
    expect(markup).toContain(`${stretch(NOW_MS)}: Not settled by a reading yet`);
    // A stretch coloured by its provider; its card waits for a pointer, a tap or the keyboard.
    expect(markup).toContain('background:var(--usage-codex)');
    expect(markup).not.toContain('class="barCard"');
    expect(markup).toContain('Main 60%');
    expect(markup).toContain('Subagents 40%');
    // Nothing asked for a tier and no provider said one: no tier section.
    expect(markup).not.toContain('Service tier');
  });

  test("a stretch's quota names the window the detail counts, and its period its name", () => {
    const detail = bandDetail();
    const render = (range: QuotaPilotUsageRange, kind: string) =>
      renderToStaticMarkup(
        createElement(SessionDetailView, {
          detail: { ...detail, accounts: [detail.accounts[0]] },
          title: 'Band redesign',
          project: '',
          range,
          kind,
          locale: 'en',
        })
      );
    const hour = (ms: number) => formatTime(ms, 'en');
    const at = `${formatDate(NOW_MS - 2 * H, 'en')} ${hour(NOW_MS - 2 * H)}–${hour(NOW_MS - H)}`;
    expect(render('week', '')).toContain(`${at}: 0.4% of a weekly quota · `);
    expect(render('week', '7d_fable')).toContain(`${at}: 0.4% of a weekly Fable quota · `);
    expect(render('5h', '')).toContain(`${at}: 0.4% of a 5-hour window · `);
    expect(render('week', '')).toContain('Tokens<span>Current window</span>');
    expect(render('30d', '7d_fable')).toContain('Tokens<span>30 days</span>');
  });

  test('the service tier asked for and the one reported', () => {
    const detail = normalizeQuotaPilotUsageSession({
      id: 'codex:01a1',
      title: 'Review',
      composition: { requests: 4, tokens, weights },
      models: [{ name: 'gpt-6.1-sol', weight: 1 }],
      tiers: [{ provider: 'codex', asked: 'priority', served: 'default', requests: 4 }],
    })!;
    const render = (d: typeof detail) =>
      renderToStaticMarkup(
        createElement(SessionDetailView, {
          detail: d,
          title: 'Review',
          project: '',
          range: 'week',
          kind: '',
          locale: 'en',
        })
      );
    // One tier each way: said plainly, without shares.
    const one = render(detail);
    expect(one).toContain('Service tier</div>');
    expect(one).toContain('<dt>Asked for</dt><dd>Fast</dd>');
    expect(one).toContain('<dt>Provider reported</dt><dd>Standard</dd>');
    // A side no request said is not shown: a ChatGPT account's Codex reports no tier.
    const asked = render({ ...detail, tiers: [{ ...detail.tiers[0], served: '' }] });
    expect(asked).toContain('<dt>Asked for</dt><dd>Fast</dd>');
    expect(asked).not.toContain('Provider reported');
    // Requests from before tiers were logged: each side by its share of the requests.
    const mixed = render({
      ...detail,
      tiers: [
        ...detail.tiers.map((x) => ({ ...x, requests: 3 })),
        { provider: 'codex', asked: '', served: '', requests: 1 },
      ],
    });
    expect(mixed).toContain('Service tier<span>by requests</span>');
    expect(mixed).toContain('<dd>Fast 75% · Not recorded 25%</dd>');
    expect(mixed).toContain('<dd>Standard 75% · Not recorded 25%</dd>');
    // A tier with no name of ours shows as the provider names it, never as one of our labels.
    const odd = render({
      ...detail,
      tiers: [
        { provider: 'codex', asked: 'none', served: 'auto', requests: 3 },
        { provider: 'codex', asked: '', served: '', requests: 1 },
      ],
    });
    expect(odd).toContain('<dd>none 75% · Not recorded 25%</dd>');
    expect(odd).toContain('<dd>Auto 75% · Not recorded 25%</dd>');
    // Requests that named no tier and got the usual one say nothing: no section.
    const usual = render({
      ...detail,
      tiers: [
        { provider: 'claude', asked: 'auto', served: 'standard', requests: 3 },
        { provider: 'codex', asked: 'auto', served: '', requests: 1 },
      ],
    });
    expect(usual).not.toContain('Service tier');
    // One served a tier it did not ask for shows, its request as naming none.
    const served = render({ ...detail, tiers: [{ provider: 'claude', asked: 'auto', served: 'priority', requests: 2 }] });
    expect(served).toContain('<dt>Asked for</dt><dd>Not specified</dd>');
    expect(served).toContain('<dt>Provider reported</dt><dd>Priority</dd>');
  });
});

describe('refreshing usage', () => {
  test('a refresh says which accounts it could not read, and why', () => {
    expect(
      normalizeQuotaPilotRefresh({
        read: 2,
        failed: [{ account: 'codex-k.json', label: 'k•••', failure: 'refused', status: 401 }, { failure: 'late' }],
        complete: true,
      })
    ).toEqual({
      read: 2,
      failed: [
        {
          account: 'codex-k.json',
          label: 'k•••',
          failure: 'refused',
          status: 401,
          additionalLabels: [],
        },
      ],
      complete: true,
      loginTimeout: false,
    });
    expect(normalizeQuotaPilotRefresh({ read: 0, failed: [], complete: false }).complete).toBe(false);
  });

  test('Refresh distinguishes slow login checks and counts sign-ins behind one failed read', () => {
    const failed = normalizeQuotaPilotRefresh({
      complete: true,
      failed: [
        { account: 'x.json', label: 'x•••', failure: 'late', additional_labels: ['y•••'] },
      ],
    });
    expect(failed.failed).toHaveLength(1);
    const timeout = normalizeQuotaPilotRefresh({ complete: false, login_timeout: true });
    for (const [locale, message, count] of [
      ['en', 'Sign-in check timed out', '2 readings'],
      ['zh-TW', '檢查登入狀態逾時', '2 個帳號'],
      ['zh-CN', '检查登录状态超时', '2 个账号'],
      ['ru', 'Проверка входа заняла слишком много времени', '2 устаревших показания'],
    ]) {
      const t = i18n.getFixedT(locale);
      expect(refreshMessage(t, timeout)).toContain(message);
      const partial = refreshMessage(t, failed);
      expect(partial).toContain(count);
      expect(partial).not.toContain('x•••');
      expect(partial).not.toContain('y•••');
      expect(partial).not.toContain('x.json');
    }
    const en = i18n.getFixedT('en');
    expect(refreshMessage(en, normalizeQuotaPilotRefresh({ complete: false }))).toContain(
      'Account list unavailable'
    );
    const single = normalizeQuotaPilotRefresh({
      complete: true,
      failed: [{ account: 'x.json', label: 'x•••', failure: 'refused', status: 401 }],
    });
    expect(refreshMessage(en, single)).toContain('1 reading out of date');
    expect(refreshMessage(en, single)).not.toContain('HTTP');
    expect(refreshMessage(en, normalizeQuotaPilotRefresh({ read: 1, complete: true }))).toBe('');
  });

  test('a refresh has the view read again, even when the plugin could not read', async () => {
    const Version = () => createElement('i', null, useUsageVersion());
    const read = () => renderToStaticMarkup(createElement(Version));
    const saved = quotaPilotApi.refresh;
    const before = Number(read().replace(/\D/g, ''));
    try {
      quotaPilotApi.refresh = async () => {
        throw new Error('offline');
      };
      await expect(refreshUsage()).rejects.toThrow('offline');
    } finally {
      quotaPilotApi.refresh = saved;
    }
    expect(Number(read().replace(/\D/g, ''))).toBe(before + 1);
  });
});

describe("a bar's card and the view's controls", () => {
  withDom();
  const ranged = () =>
    report({
      range: '7d',
      from: NOW_MS - 6 * 24 * H,
      known: true,
      used: 0.4,
      daily: { claude: week7('claude') },
    });
  const pop = (host: HTMLElement) => host.querySelector('.chartPop');
  const point = (bar: Element, type: 'pointerover' | 'pointerout', pointerType = 'mouse') =>
    bar.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType, relatedTarget: document.body })
    );
  // A tap points at the bar as a touch, then as the mouse a browser makes of it, then clicks.
  const tap = (bar: HTMLElement) => {
    point(bar, 'pointerover', 'touch');
    bar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
    bar.click();
  };

  test.each([
    { lens: '7d_fable', total: 111, project: 0.1328, outside: 0.7683, shares: ['13%', '77%'] },
    { lens: '7d', total: 310, project: 3.036118, outside: 0.063882, shares: ['304%', '6.4%'] },
    { lens: '5h', total: 175, project: 1.098569, outside: 0.282231, shares: ['110%', '28%'] },
  ])('the $lens list shows local shares on one scale', async ({
    lens, total, project, outside, shares,
  }) => {
    const usage = report({
      range: lens === '5h' ? '5h' : 'week',
      kind: lens === '7d_fable' ? lens : '',
      known: true,
      used: project + outside,
      before_log: 0,
      outside,
      projects: [{ ...projects[0], metered: true, used: project }],
    });
    const { host, unmount } = await mount(createElement(QuotaUsageView, {
      ...baseProps,
      lens,
      cards: [{ kind: lens, used: total, capacity: 400, segments: [] }],
      state: { status: 'ready', usage, failure: null, latest: usage },
    }));
    try {
      const selected = host.querySelector('.lensCard[aria-pressed="true"] strong')!;
      const rows = [...host.querySelectorAll('.projectRow, .specialRow')];
      expect(selected.textContent).toBe(`${total}%`);
      expect(rows.map((row) => row.querySelector('.value')?.textContent)).toEqual([...shares]);
      expect(rows[1].querySelector('.specialName')?.textContent).toBe('Not attributed');
      const widths = rows.map((row) =>
        parseFloat(row.querySelector<HTMLElement>('.fill')!.style.width)
      );
      expect(widths[0] / widths[1]).toBeCloseTo(project / outside);
    } finally {
      unmount();
    }
  });

  test('opening a project leaves the same path on another device closed', async () => {
    const usage = report({
      projects: ['laptop', 'desk'].map((device, i) => ({
        ...projects[i],
        name: `app · ${device}`,
        path: '/home/me/app',
      })),
    });
    const view = await mount(
      createElement(UsageTable, { usage, windowLabel: 'Week', search: '', now: NOW_MS })
    );
    try {
      const [laptop, desk] = view.host.querySelectorAll<HTMLButtonElement>('.projectRow button');
      await view.run(() => laptop.click());
      await view.run(() => desk.click());
      expect(view.host.textContent).toContain('Home chat');
      expect(view.host.textContent).not.toContain('Band redesign');
    } finally {
      view.unmount();
    }
  });

  test('the automated group in folders opens independently of Temporary folders', async () => {
    const usage = report({
      projects: [
        {
          ...projects[0],
          name: 'folders',
          path: '/home/me/folders',
          sessions: [
            projects[0].sessions[0],
            { id: 'run1', origin: 'sdk-py', title: 'First run' },
            { id: 'run2', origin: 'sdk-py', title: 'Second run' },
          ],
        },
        { ...projects[1], name: 'scratch', path: '/tmp/scratch' },
      ],
    });
    const view = await mount(
      createElement(UsageTable, { usage, windowLabel: 'Week', search: '', now: NOW_MS })
    );
    try {
      const group = view.host.querySelector<HTMLButtonElement>(
        '.sessionRow:not([data-session]) button[aria-expanded]'
      )!;
      await view.run(() => group.click());
      expect(view.host.textContent).toContain('First run');
      expect(view.host.textContent).not.toContain('scratch');
    } finally {
      view.unmount();
    }
  });

  test('without projects only reported quota appears, even after a Tokens selection', () => {
    const visit = { choices: new Map([['columns', 'tokens']]) };
    const table = (outside: number, tokensOnly = false) => {
      const usage = report({ projects: [], before_log: 0, outside, used: outside });
      return renderToStaticMarkup(
        createElement(
          Navigation.Provider,
          { value: { visit, open: () => {} } },
          createElement(UsageTable, {
            usage, windowLabel: 'Week', search: '', now: NOW_MS, tokensOnly,
          })
        )
      );
    };
    expect(table(0)).toContain('No recent activity');
    expect(table(0.25)).toContain('Not attributed');
    expect(table(0.25)).toContain('25%');
    expect(table(0.25, true)).toContain('No recent activity');
    expect(visit.choices.get('columns')).toBe('tokens');
  });

  test.each([
    { locale: 'en', label: 'Not attributed', quoted: '“Not attributed”' },
    { locale: 'ru', label: 'Без привязки', quoted: '«Без привязки»' },
    { locale: 'zh-CN', label: '未归属', quoted: '“未归属”' },
    { locale: 'zh-TW', label: '未歸屬', quoted: '「未歸屬」' },
  ])('the $locale calculation explains the unattributed row by name', async ({
    locale, label, quoted,
  }) => {
    const language = i18n.language;
    try {
      await i18n.changeLanguage(locale);
      const page = document.createElement('div');
      page.innerHTML = render();
      const rows = [...page.querySelectorAll('.specialName')].map((row) => row.textContent);
      expect(rows).toContain(label);
      expect(page.querySelector('.method')?.textContent).toContain(quoted);
    } finally {
      await i18n.changeLanguage(language);
    }
  });

  test('the local breakdown is independent of the snapshot in Traditional Chinese', async () => {
    const language = i18n.language;
    try {
      await i18n.changeLanguage('zh-TW');
      const usage = report({ projects: [], before_log: 0, outside: 0.77, used: 0.77, known: true });
      const labels = (used: number) => {
        const page = document.createElement('div');
        page.innerHTML = render({
          cards: [{ kind: '7d', used, capacity: 100, segments: [] }],
          state: { status: 'ready', usage, failure: null, latest: usage },
        });
        return [...page.querySelectorAll('.specialName')].map((row) => row.textContent);
      };
      expect(labels(98)).toEqual(['未歸屬']);
      expect(labels(77)).toEqual(['未歸屬']);
      expect(labels(56)).toEqual(['未歸屬']);
    } finally {
      await i18n.changeLanguage(language);
    }
  });

  test('a late width change keeps the newest whole bar unless the reader panned back', async () => {
    const Original = globalThis.ResizeObserver;
    let resize = () => {};
    globalThis.ResizeObserver = class extends Original {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        resize = () => callback([], this);
      }
    };
    const usage = ranged();
    const page = await mount(
      createElement(QuotaUsageView, {
        ...baseProps,
        period: '7d',
        state: { status: 'ready', usage, failure: null, latest: usage },
      })
    );
    try {
      const strip = page.host.querySelector<HTMLElement>('.chartStrip')!;
      let width = 340;
      Object.defineProperties(strip, {
        scrollWidth: { value: 366 },
        clientWidth: { get: () => width },
      });
      resize();
      expect(strip.scrollLeft).toBe(26);
      width = 324;
      resize();
      expect(strip.scrollLeft).toBe(42);
      strip.scrollLeft = 10;
      width = 310;
      resize();
      expect(strip.scrollLeft).toBe(10);
    } finally {
      page.unmount();
      globalThis.ResizeObserver = Original;
    }
  });

  test('a day shows its card while focused or pointed at, and keeps it while picked', async () => {
    const usage = ranged();
    const view = await mount(
      createElement(QuotaUsageView, {
        ...baseProps,
        period: '7d',
        state: { status: 'ready', usage, failure: null, latest: usage },
      })
    );
    const days = [...view.host.querySelectorAll<HTMLButtonElement>('.chartDay')];
    // The tab stop is the latest day with use; reached by the keyboard, it shows its card.
    const stop = days.find((day) => day.tabIndex === 0)!;
    expect(stop).toBe(days[6]);
    expect(pop(view.host)).toBeNull();
    await view.run(() => stop.focus());
    const card = pop(view.host)!;
    expect(card.hasAttribute('data-pinned')).toBe(false);
    expect(card.textContent).toContain('16% of a weekly quota');
    expect([...card.querySelectorAll('dt')].map((dt) => dt.textContent)).toEqual([
      'Projects',
      'Sessions',
      'Use',
    ]);
    // Each of the day's largest sessions opens in the table; one no reading settled has no figure.
    const links = [...card.querySelectorAll('dd button')].map((b) => b.textContent);
    expect(links).toEqual(['Band redesign', 'Requests not in any session']);
    expect(card.textContent).toContain('12 requests · output 3.0k · cache read 90k');
    await view.run(() => stop.blur());
    expect(pop(view.host)).toBeNull();
    // Pointed at, a day floats its card; the pointer gone, the card goes.
    await view.run(() => point(days[3], 'pointerover'));
    expect(pop(view.host)?.textContent).toContain('Fri,\u00a010/2');
    await view.run(() => point(days[3], 'pointerout'));
    expect(pop(view.host)).toBeNull();
    // Picked, the card takes its place in the page; Escape, or the same pick again, lets it go.
    await view.run(() => days[4].click());
    expect(pop(view.host)?.getAttribute('data-pinned')).toBe('');
    expect(days[4].getAttribute('aria-pressed')).toBe('true');
    await view.run(() =>
      days[4].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    );
    expect(pop(view.host)).toBeNull();
    await view.run(() => days[4].click());
    await view.run(() => days[4].click());
    expect(pop(view.host)).toBeNull();
    // On a touch screen a tap picks the day, and the same tap again lets its card go.
    await view.run(() => tap(days[2]));
    expect(pop(view.host)?.getAttribute('data-pinned')).toBe('');
    await view.run(() => tap(days[2]));
    expect(pop(view.host)).toBeNull();
    view.unmount();
  });

  test('a pick holds its own day: a report of other days shows none picked', async () => {
    const first = ranged();
    const week = week7('claude').map((d) => ({
      ...d,
      day: new Date(Date.parse(d.day) - 7 * 24 * H).toISOString().slice(0, 10),
    }));
    const earlier = report({
      range: '7d',
      from: NOW_MS - 13 * 24 * H,
      known: true,
      used: 0.4,
      daily: { claude: week },
    });
    let show: (next: typeof first) => void = () => {};
    function Page() {
      const [shown, setShown] = useState(first);
      show = setShown;
      const state = { status: 'ready' as const, usage: shown, failure: null, latest: shown };
      return createElement(QuotaUsageView, { ...baseProps, period: '7d', state });
    }
    const view = await mount(createElement(Page));
    const days = () => [...view.host.querySelectorAll<HTMLButtonElement>('.chartDay')];
    const pressed = () =>
      days().flatMap((day, i) => (day.getAttribute('aria-pressed') === 'true' ? [i] : []));
    await view.run(() => days()[4].click());
    expect(pop(view.host)?.getAttribute('data-pinned')).toBe('');
    await view.run(() => show(earlier));
    expect(pressed()).toEqual([]);
    expect(pop(view.host)).toBeNull();
    // The same days again: the day picked is the one drawn pressed.
    await view.run(() => show(first));
    expect(pressed()).toEqual([4]);
    view.unmount();
  });

  test("a session's latest stretch with use is its tab stop, and its card names the accounts", async () => {
    const view = await mount(
      createElement(SessionDetailView, {
        detail: bandDetail(),
        title: 'Band redesign',
        project: 'cliproxy-kit',
        range: 'week',
        kind: '',
        locale: 'en',
      })
    );
    const stop = view.host.querySelector<HTMLButtonElement>('.chartDay[tabindex="0"]')!;
    await view.run(() => stop.focus());
    const card = pop(view.host)!;
    const hour = (ms: number) => formatTime(ms, 'en');
    expect(card.textContent).toContain(
      `${formatDate(NOW_MS, 'en')} ${hour(NOW_MS)}–${hour(NOW_MS + H)}`
    );
    expect([...card.querySelectorAll('dt')].map((dt) => dt.textContent)).toContain('Accounts');
    view.unmount();
  });

  test('periods remain selectable after a failure or while waiting for a first reading', async () => {
    const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    for (const account of snapshot.providers.claude.credentials) account.windows = [];
    const empty = report({ projects: [], known: false, attempts: { total: 0 } });
    for (const state of [
      { status: 'unavailable', failure: { kind: 'timeout' }, latest: usage },
      { status: 'ready', usage: empty, failure: null, latest: empty },
    ] as const) {
      const onPeriod = mock();
      const view = await mount(
        createElement(QuotaUsageView, {
          ...baseProps,
          snapshot,
          tab: 'claude',
          period: '30d',
          onPeriod,
          state,
        })
      );
      try {
        expect(view.host.textContent).toMatch(/Retry|Waiting for the first quota reading/);
        const buttons = view.host.querySelectorAll<HTMLButtonElement>(
          '[aria-label="Time range"] button'
        );
        expect(buttons[0]?.textContent).toBe('Current window');
        await view.run(() => buttons[0].click());
        expect(onPeriod).toHaveBeenCalledWith('now');
      } finally {
        view.unmount();
      }
    }
  });

  test.each([
    { from: 'ready', crossing: false },
    { from: 'ready', crossing: true },
    { from: 'empty', crossing: false },
    { from: 'empty', crossing: true },
    { from: 'unavailable', crossing: false },
    { from: 'unavailable', crossing: true },
  ])('the period keeps focus from $from through loading, crossing=$crossing', async ({
    from,
    crossing,
  }) => {
    const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;
    for (const account of snapshot.providers.claude.credentials) account.windows = [];
    const usage = report({
      ...(crossing && { mode: 'all', scope: 'all' }),
      ...(from === 'empty' && { projects: [], known: false, attempts: { total: 0 } }),
    });
    function Page() {
      const [period, setPeriod] = useState<QuotaUsageViewProps['period']>('now');
      const state: QuotaUsageViewProps['state'] =
        period !== 'now'
          ? { status: 'loading', latest: usage }
          : from === 'unavailable'
            ? { status: 'unavailable', failure: { kind: 'timeout' }, latest: usage }
            : { status: 'ready', usage, failure: null, latest: usage };
      return createElement(QuotaUsageView, {
        ...baseProps,
        snapshot,
        tab: 'claude',
        view: crossing ? 'crossing' : 'providers',
        period,
        onPeriod: setPeriod,
        state,
      });
    }
    const view = await mount(createElement(Page));
    const seven = () =>
      [...view.host.querySelectorAll<HTMLButtonElement>('[aria-label="Time range"] button')].find(
        (b) => b.textContent === '7 days'
      );
    try {
      if (from === 'empty') {
        expect(view.host.textContent).toContain('Waiting for the first quota reading');
      }
      if (from === 'unavailable') expect(view.host.textContent).toContain('Retry');
      const pressed = seven()!;
      pressed.focus();
      await view.run(() => pressed.click());
      expect(seven()).toBe(pressed);
      expect(pressed.getAttribute('aria-pressed')).toBe('true');
      expect(document.activeElement).toBe(pressed);
      expect(view.host.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(view.host.textContent).not.toContain('Band redesign');
    } finally {
      view.unmount();
    }
  });

  test('a window card picks the window, and the period switch the days', async () => {
    const onLens = mock();
    const onPeriod = mock();
    const card = (kind: string, used: number) => ({ kind, used, capacity: 200, segments: [] });
    const view = await mount(
      createElement(QuotaUsageView, {
        ...baseProps,
        cards: [card('5h', 32), card('7d', 137), card('7d_fable', 0)],
        onLens,
        onPeriod,
      })
    );
    const buttons = (selector: string) => [
      ...view.host.querySelectorAll<HTMLButtonElement>(`${selector} button`),
    ];
    const [, , fable] = buttons('.lens');
    await view.run(() => fable.click());
    const thirty = buttons('[aria-label="Time range"]').find((b) => b.textContent === '30 days')!;
    await view.run(() => thirty.click());
    expect(onLens.mock.calls).toEqual([['7d_fable']]);
    expect(onPeriod.mock.calls).toEqual([['30d']]);
    view.unmount();
  });
});

test('a current 30-day limit keeps proxy activity separate from weekly history', () => {
  const snapshot = normalizeQuotaPilotSnapshot({
    ...rawSnapshot,
    providers: {
      claude: {
        credentials: [{
          id: 'lab',
          windows: [{ kind: '30d', remaining: 0.38 }, { kind: '7d', remaining: 0.91 }],
        }],
      },
    },
  })!;
  const cards = lensCards(buildLedger(snapshot, 'all', '', NOW_MS), 'provider:claude');
  const query = usageQuery('provider:claude', cards, '30d', 'now');
  expect(query.range).toBe('7d');
  const activity = report({ range: '7d', attempts: { total: 7, failed: 1 } });
  const page = render({
    cards, lens: query.lens, period: '7d',
    state: { status: 'ready', usage: activity, failure: null, latest: activity },
  });
  expect(page).toContain('<strong>62%</strong>');
  expect(page).toContain('No history for this limit');
  expect(page).toContain('7 attempts');
  expect(page).not.toContain('Share of one weekly quota');
  expect(page).not.toContain('Current window');
});

test("the chart title opens details without repeating the other tabs", () => {
  const links = (lens: string) =>
    [
      ...renderToStaticMarkup(
        createElement(
          Navigation.Provider,
          { value: { visit: { choices: new Map() }, open: () => {} } },
          createElement(QuotaUsageView, { ...baseProps, provider: 'claude', lens })
        )
      ).matchAll(/aria-label="([^"]+)"/g),
    ]
      .map((m) => m[1])
      .filter((label) => /^(Ledger|Forecast) · /.test(label));
  expect(links('7d')).toEqual([]);
  expect(links('5h')).toEqual([]);
  expect(render()).toContain('aria-expanded="false">Quota used · Weekly</button>');
});

describe("the tokens-only table's own layout", () => {
  withDom();

  test("stacks a project's name over its sources only where no quota is read", async () => {
    const scss = readFileSync('src/features/quota/components/QuotaUsage.module.scss', 'utf8');
    const style = document.createElement('style');
    const file = pathToFileURL('src/features/quota/components/QuotaUsage.module.scss');
    style.textContent = compileString(`@use "variables.scss" as *;\n${scss}`, {
      loadPaths: ['src/styles'],
      importer: { findFileUrl: (path) => new URL(path, file) },
    }).css;
    document.head.append(style);
    const layout = async (tokensOnly: boolean) => {
      const table = createElement(UsageTable, {
        usage, windowLabel: 'Weekly', search: '', now: NOW_MS, tokensOnly,
      });
      // Inside the Usage view's own section, as the page renders it.
      const view = await mount(createElement('section', { className: 'usage' }, table));
      const text = view.host.querySelector('.projectText');
      expect(text).not.toBeNull();
      const display = getComputedStyle(text!).display;
      view.unmount();
      return display;
    };
    try {
      expect(await layout(false)).toBe('flex');
      expect(await layout(true)).toBe('grid');
    } finally {
      style.remove();
    }
  });
});
