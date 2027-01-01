import { beforeAll, describe, expect, mock, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import {
  QuotaLedgerView,
  type QuotaLedgerViewProps,
} from '@/features/quota/components/QuotaLedger';
import { formatDayTime } from '@/features/quota/usageFormat';
import { normalizeQuotaPilotSnapshot } from '@/services/api/quotaPilot';
import { NOW_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';
import { mount, withDom } from './setup/dom';

const snapshot = normalizeQuotaPilotSnapshot(rawSnapshot)!;

const baseProps: QuotaLedgerViewProps = {
  tab: 'all',
  search: '',
  resolvedTheme: 'light',
  snapshot: { status: 'live', snapshot, failure: null },
  showEmails: false,
  now: NOW_MS,
};

const render = (props: Partial<QuotaLedgerViewProps> = {}) =>
  renderToStaticMarkup(createElement(QuotaLedgerView, { ...baseProps, ...props }));

/** A date as the page prints it: its spaces never break a line. */
const day = (text: string) => text.replace(/ /g, '\u00a0');

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

/** The small lines on a reading: its state when out of the ordinary, and its age. */
const ages = (markup: string) =>
  markup
    .split('<span class="age">')
    .slice(1)
    .map((part) => part.slice(0, /^[^<]*<span/.test(part) ? part.indexOf('</span></span>') : part.indexOf('</span>')))
    .map((part) => part.replace(/<[^>]+>/g, ''));

describe('QuotaLedger rendering', () => {
  test('the total explains itself and the Ledger ends with the accounts', () => {
    const html = render({ onOpenSettings: () => {} });
    expect(html).toContain('aria-expanded="false">Total left</button>');
    expect(html).toContain('hidden="" class="method"');
    expect(html).not.toContain('name="pick-model"');
    expect(html).not.toContain('name="show-emails"');
    expect(html).toEndWith('</ol></section></section>');
  });

  test('a first reading still pending describes the included quota once', () => {
    const live = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {
        claude: {
          credentials: [
            {
              id: 'first',
              reason: 'quota unknown',
              windows: [],
              extra_usage: {
                enabled: 'unknown',
                left: 'unknown',
                reason_code: 'extra_usage_unread',
              },
            },
          ],
        },
      },
    })!;
    const html = render({ snapshot: { status: 'live', snapshot: live, failure: null } });
    expect(html).toContain('Quota unknown');
    expect(html).not.toContain('class="extraReading"');
  });

  test('an 8h limit uses the local long hour unit in headings, meters and reasons', async () => {
    const result = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {
        codex: {
          credentials: [
            {
              id: 'codex-spent',
              unavailable: true,
              reason: '8h quota used up',
              windows: [
                {
                  kind: '8h',
                  scope: 'shared',
                  duration_seconds: 28800,
                  slot: 'primary',
                  coverage: 'measured',
                  remaining: 0,
                },
              ],
            },
          ],
        },
      },
    })!;
    try {
      for (const [locale, hours, reason] of [
        ['en', '8 hours', '8-hour quota used up'],
        ['ru', '8 часов', 'Квота за период «{hours}» исчерпана'],
        ['zh-CN', '8小时', '{hours}额度已用完'],
        ['zh-TW', '8小時', '{hours}額度已用完'],
      ]) {
        await i18n.changeLanguage(locale);
        const markup = render({ snapshot: { status: 'live', snapshot: result, failure: null } });
        const card = locale === 'zh-TW' ? markup.replace(/8 小時/g, hours) : markup;
        expect(card).toContain(`<span>${hours}</span>`);
        expect(card).toContain(`data-label="${hours}"`);
        expect(card).toContain(i18n.t('quota_ledger.left_value', { value: '0' }));
        expect(card).toContain(reason.replace('{hours}', hours));
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('keeps the month separate from a week and shows reading and credit ages', async () => {
    const at = new Date(NOW_MS - 180_000).toISOString();
    const result = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {
        codex: {
          credentials: [
            {
              id: 'codex-x',
              plan: 'Edu_plus',
              absent: ['5h'],
              credits: { state: 'some', balance: 42.5, read_at: at, stale: true },
              windows: [
                {
                  kind: '7d',
                  scope: 'shared',
                  duration_seconds: 604800,
                  coverage: 'measured',
                  remaining: 0.75,
                  observed_at: at,
                },
                {
                  kind: '8h',
                  scope: 'shared',
                  duration_seconds: 28800,
                  coverage: 'confirming',
                  remaining: 0.2,
                  observed_at: at,
                },
                {
                  kind: '30d@astra',
                  family: 'astra',
                  duration_seconds: 2592000,
                  slot: 'primary',
                  scope: 'q1',
                  metric: 'share',
                  remaining: 0.1,
                  coverage: 'stale',
                  source: 'poll',
                  observed_at: at,
                },
              ],
            },
          ],
        },
      },
    })!;
    const markup = render({ snapshot: { status: 'live', snapshot: result, failure: null } });
    expect(result.providers.codex.credentials[0].plan).toBe('Edu_plus');
    expect(markup).toContain('>Edu plus</span>');
    expect(markup).toContain('Weekly </span>75% left');
    expect(markup).toContain('30-day Astra </span>10% left');
    // The column names the window; a line under the bar only says what is not an ordinary reading.
    expect(ages(markup)).toEqual([
      'Stale Updated 3\u00a0min ago',
      'Stale',
      'Confirming',
    ]);
    expect(markup).toContain('Credits · 42.5 left');
    expect(markup).not.toContain('0001');
    try {
      for (const [locale, visible, spoken, age, hour, days] of [
        [
          'en',
          'Stale',
          'stale',
          'Updated 3\u00a0min ago',
          'Updated 1\u00a0hour\u00a0ago',
          'Updated 3\u00a0days\u00a0ago',
        ],
        [
          'ru',
          'Устарело',
          'устарело',
          'Обновлено 3\u00a0мин назад',
          'Обновлено 1\u00a0час\u00a0назад',
          'Обновлено 3\u00a0дня\u00a0назад',
        ],
        ['zh-CN', '数据过时', '数据过时', '3\u00a0分钟前更新', '1小时前更新', '3天前更新'],
        ['zh-TW', '資料過時', '資料過時', '3\u00a0分鐘前更新', '1小時前更新', '3天前更新'],
      ]) {
        await i18n.changeLanguage(locale);
        const renderAt = (now: number) =>
          render({ snapshot: { status: 'live', snapshot: result, failure: null }, now });
        const card = renderAt(NOW_MS);
        expect(card).toContain(`<span class="age">${visible}</span>`);
        expect(card).toContain(`${visible} <span class="ageValue">${age}</span>`);
        expect(card).toContain(`<span class="srOnly"> ${spoken}</span>`);
        for (const [elapsed, expected] of [
          [3_600_000, hour],
          [3 * 86_400_000, days],
        ] as const) {
          const later = renderAt(Date.parse(at) + elapsed);
          const text = locale.startsWith('zh') ? later.replace(/[\s\u2060]/g, '') : later;
          expect(text.match(new RegExp(expected, 'g'))).toHaveLength(1);
        }
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('reports a duplicate credential’s own window without listing absent windows', () => {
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
    expect(markup).not.toContain('data-label="5-hour"');
    expect(markup).not.toContain('title="Scope ');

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
    expect(updated).toContain('>Weekly Fable</span>');
    expect(updated).toContain('>Weekly Fable </span>80% left<');
  });

  test('active replacement sessions stay on their provider without the settings route', () => {
    const live = structuredClone(snapshot);
    live.providers.claude.fallbacks = [
      { from: 'claude-fable-5-2', model: 'claude-opus-5-5', sessions: 2 },
    ];
    const html = render({ snapshot: { status: 'live', snapshot: live, failure: null } });
    expect(html).toContain('2 sessions run Opus 5.5 while Fable 5.2 is used up');
    expect(html).not.toContain('gpt-6-sol');
  });

  test('live: a pool row per window, routing markers and stale readings', () => {
    const markup = render();
    expect(markup).not.toContain('title="Sessions bound now: 2"');
    expect(markup).toContain(
      'title="New sessions get this account first, unless their model&#x27;s own quota on it is used up"'
    );
    expect(markup).toContain('<span></span><span>5-hour</span><span>Weekly</span>');
    expect(markup).toContain('Total left');
    expect(markup).toContain('<strong>168%</strong>');
    expect(markup).toContain('<strong>63%</strong>');
    expect(markup).toContain('/ 200%');
    expect(markup.match(/class="row poolRow"/g)).toHaveLength(1);
    expect(markup).toContain('claude-a•••@e•••.com.json');
    expect(markup).not.toContain('In use by 2 sessions');
    expect(markup).toContain('>Max 20x<');
    expect(markup).toContain('First for new sessions');
    expect(markup).toContain('Weekly Fable');
    expect(markup).toContain('>Weekly Fable </span>100% left<span aria-hidden="true">~</span>');
    expect(markup).toContain('Stale <span class="ageValue">Updated 4\u00a0hours\u00a0ago</span>');
    expect(markup).toContain('>Weekly </span>0% left<');
    expect(markup).toContain('Weekly quota used up');
    expect(markup).toContain('No reading yet'); // The second account lacks a Fable window.
    expect(markup).not.toContain('Seq ');
    expect(markup).not.toContain('>Plugin settings<');
  });

  test('masks identities unless emails are shown', () => {
    expect(render()).not.toContain('alice@example.com');
    expect(render({ showEmails: true })).toContain('alice@example.com');
  });

  test('says why when no snapshot was read, with no rows and no footer', () => {
    const markup = render({ snapshot: { status: 'unavailable', failure: { kind: 'missing' } } });
    expect(markup).toContain('Retry');
    expect(markup).toContain('Check Quota Pilot under Plugins');
    expect(markup).not.toContain('Sessions bound now');
    expect(markup).not.toContain('Plugin settings');
  });

  test('keeps the snapshot read before when a read fails, and says why', () => {
    const markup = render({ snapshot: { status: 'live', snapshot, failure: { kind: 'timeout' } } });
    expect(markup).toContain('Last reading · Request timed out');
    expect(markup).toContain('Weekly </span>63% left');
  });

  test('with no account at all, says how to add one; with a filter, that nothing matches', () => {
    const none = { ...snapshot, providers: {} };
    expect(render({ snapshot: { status: 'live', snapshot: none, failure: null } })).toContain(
      'Connect an account in OAuth, then refresh.'
    );
    expect(render({ search: 'nobody@' })).toContain('No matching accounts');
  });

  test('Google products share one explanation and link separately to Usage', async () => {
    const google = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {},
      observed: {
        gemini: { accounts: 2, disabled: 1, unchecked: 0, projects: 1, no_project: 0 },
        vertex: { accounts: 1, disabled: 0, unchecked: 1, projects: 0, no_project: 1 },
        'gemini-cli': { accounts: 0, disabled: 1, unchecked: 0, projects: 0, no_project: 0 },
      },
    })!;
    const live = { status: 'live' as const, snapshot: google, failure: null };
    const seen = { gemini: { attempts: 3, failed: 1 } };
    const markup = render({ snapshot: live, observedSeen: seen, onOpenUsage: () => {} });
    // No account of a provider whose quota is read, but the page is not empty.
    expect(markup).not.toContain('Connect an account in OAuth, then refresh.');
    expect(markup).toContain('aria-label="Gemini API" data-observed="true"');
    expect(markup).toContain('aria-label="Vertex" data-observed="true"');
    // A provider with only disabled sign-ins has no card.
    expect(markup).not.toContain('Gemini Code Assist');
    expect(markup).toContain('2 sign-ins · 1 project · 1 disabled');
    expect(markup).toContain('3 attempts · 1 failed');
    expect(markup).toContain('No attempts');
    expect(markup.split('Usage only · remaining quota unavailable')).toHaveLength(2);
    expect(markup).toContain('View usage for Gemini API');
    expect(markup).toContain('View usage for Vertex');
    expect(markup).not.toContain('show-emails');
    // Nothing on a card is a share of a limit.
    const cards = markup.slice(markup.indexOf('data-observed'), markup.indexOf('<footer'));
    expect(cards).not.toContain('%');
    expect(cards).not.toMatch(/runs out|resets/i);

    expect(render({ snapshot: live })).toContain('Usage unavailable');
    const vertexOnly = render({ snapshot: live, tab: 'vertex' });
    expect(vertexOnly).toContain('aria-label="Vertex"');
    expect(vertexOnly).not.toContain('aria-label="Gemini API"');
    expect(render({ snapshot: live, search: 'vert' })).not.toContain('aria-label="Gemini API"');

    await i18n.changeLanguage('zh-TW');
    try {
      const zh = render({ snapshot: live, observedSeen: seen });
      expect(zh).toContain('僅顯示用量 · 無法取得剩餘額度');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('only proven project shares render, until their actual reset', () => {
    const read = {
      source: 'antigravity_business', project: 1, state: 'fresh',
      read_at: new Date(NOW_MS).toISOString(),
      buckets: [{
        bucket: 'pro', metric: 'share', window: '5h', remaining: 0,
        reset_at: new Date(NOW_MS + 5000).toISOString(),
      }],
    };
    const denied = { ...read, project: 2, state: 'denied' };
    const product = { accounts: 2, projects: 2, quota: [read, denied] };
    const data = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {},
      observed: { antigravity: product, gemini: product },
    })!;
    const live = { status: 'live' as const, snapshot: data, failure: null };
    const markup = render({ snapshot: live });
    expect(markup.split('0% left')).toHaveLength(2);
    expect(markup).toContain('pro · 5h');
    expect(render({ snapshot: live, now: NOW_MS + 300_000 })).toContain('Access denied');
    expect(render({ snapshot: live, now: NOW_MS + 5000 })).not.toContain('0% left');
  });

  test('the provider fixture renders every bucket by its own shape, with nothing incomplete', () => {
    // The Business reply CLIProxyAPI 8.1.23 replays (sdk/auth/antigravity_aicode_probes_test.go),
    // as the plugin reports it.
    const at = (ms: number) => new Date(NOW_MS + ms).toISOString();
    const read = {
      source: 'antigravity_business', project: 1, state: 'fresh', read_at: at(0),
      buckets: [
        { bucket: 'biz-frac', metric: 'share', window: '5h', remaining: 0.625, reset_at: at(5 * 3600_000) },
        { bucket: 'biz-zero-frac', metric: 'disabled', window: '1h', remaining: 0, reset_at: at(3600_000) },
        { bucket: 'biz-amount', metric: 'amount', window: '24h', remaining: 1250, reset_at: at(86_400_000) },
      ],
    };
    const data = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {},
      observed: { antigravity: { accounts: 1, projects: 1, quota: [read] } },
    })!;
    const markup = render({ snapshot: { status: 'live', snapshot: data, failure: null } });
    expect(markup).not.toContain('Incomplete reading');
    expect(markup).toContain('biz-frac · 5h');
    expect(markup).toContain('62.5% left');
    expect(markup).toContain('biz-zero-frac · 1h');
    expect(markup).toContain('Disabled by the provider');
    expect(markup).toContain('biz-amount · 24h');
    expect(markup).toContain('1,250 left');
    // A count names no limit, so it is never a share; a disabled bucket has no remainder.
    expect(markup.match(/% left/g)).toHaveLength(1);
    expect(markup.match(/Resets /g)).toHaveLength(2);
  });

  test('a bucket past its reset is out of date; the reading it came from stays as read', () => {
    // A complete reply read at 10:00: bucket A resets at 10:02, B at 15:00. Shown at 10:03.
    const at = (minutes: number) => new Date(NOW_MS + minutes * 60_000).toISOString();
    const read = (state: string) => ({
      source: 'antigravity_business', project: 1, state, read_at: at(0),
      buckets: [
        { bucket: 'a', metric: 'share', window: '5h', remaining: 0.4, reset_at: at(2) },
        { bucket: 'b', metric: 'share', window: '5h', remaining: 0.5, reset_at: at(300) },
      ],
    });
    const live = (quota: unknown) => ({
      status: 'live' as const,
      snapshot: normalizeQuotaPilotSnapshot({
        ...rawSnapshot,
        providers: {},
        observed: { antigravity: { accounts: 1, projects: 1, quota: [quota] } },
      })!,
      failure: null,
    });
    // The same Bun joins date and time with " at" on macOS and with "," on Linux.
    const reset = /Reset Oct 4(?: at|,) 12:02\sAM UTC · Refresh to read it again/;
    // Before the next snapshot: the Ledger's own clock passes A's reset.
    const clientSide = render({ snapshot: live(read('fresh')), now: NOW_MS + 3 * 60_000 });
    // From the plugin, which marks A itself.
    const fromPlugin = read('fresh');
    fromPlugin.buckets[0] = { bucket: 'a', metric: 'reset', window: '5h', reset_at: at(2) } as never;
    const pluginSide = render({ snapshot: live(fromPlugin), now: NOW_MS + 3 * 60_000 });
    // Read at 10:02:01, one second after A reset: the same picture, from the reply itself.
    const lateRead = { ...read('fresh'), read_at: new Date(NOW_MS + 121_000).toISOString() };
    const atRead = render({ snapshot: live(lateRead), now: NOW_MS + 3 * 60_000 });
    for (const markup of [clientSide, pluginSide, atRead]) {
      expect(markup).not.toContain('Incomplete reading');
      expect(markup).not.toContain('Reading out of date');
      expect(markup).toContain('a · 5h');
      expect(markup).not.toContain('40% left');
      expect(markup).toContain('50% left');
      expect(markup.match(/Refresh to read it again/g)).toHaveLength(1);
    }
    expect(clientSide).toMatch(reset);
    expect(atRead).toMatch(reset);
    // A reply that was itself incomplete still says so.
    expect(render({ snapshot: live(read('partial')) })).toContain('Incomplete reading');
  });

  test('an unsupported project is one quiet line beside the projects that are read', () => {
    const read = {
      source: 'antigravity_business', project: 2, state: 'fresh',
      read_at: new Date(NOW_MS).toISOString(),
      buckets: [{
        bucket: 'pro', metric: 'share', window: '5h', remaining: 0.5,
        reset_at: new Date(NOW_MS + 5000).toISOString(),
      }],
    };
    const unsupported = { source: 'antigravity_business', project: 1, state: 'unsupported', read_at: read.read_at };
    const snapshotOf = (quota: unknown[]) => ({
      status: 'live' as const,
      snapshot: normalizeQuotaPilotSnapshot({
        ...rawSnapshot,
        providers: {},
        observed: {
          antigravity: { accounts: 2, projects: quota.length, quota },
          gemini: { accounts: 1, projects: 1 },
        },
      })!,
      failure: null,
    });

    // One project answers 404, the other 200: both stay visible.
    const mixed = render({ snapshot: snapshotOf([unsupported, read]), onOpenUsage: () => {} });
    expect(mixed).toContain('Project 1 · The provider doesn’t report quota for this project');
    expect(mixed).toContain('Project 2');
    expect(mixed).toContain('50% left');
    expect(mixed).toContain('View usage for Antigravity');
    expect(mixed.split('Usage only · remaining quota unavailable')).toHaveLength(2);
    expect(mixed).not.toContain('Usage only · the provider');

    // Every project unsupported: the product is usage only, with that reason said once.
    const none = render({ snapshot: snapshotOf([unsupported, { ...unsupported, project: 2 }]), onOpenUsage: () => {} });
    expect(none.split('Usage only · the provider doesn’t report quota for these projects')).toHaveLength(2);
    expect(none).not.toContain('Project 1');
    expect(none).not.toContain('Antigravity Business');
    expect(none).toContain('View usage for Antigravity');
    // The generic note stays for the product with no project reading at all.
    expect(none.split('Usage only · remaining quota unavailable')).toHaveLength(2);
    const unsupportedNote = none.indexOf('Usage only · the provider');
    expect(none.indexOf('aria-label="Antigravity"')).toBeGreaterThan(unsupportedNote);
    expect(none.indexOf('aria-label="Antigravity"')).toBeLessThan(
      none.indexOf('Usage only · remaining quota unavailable')
    );
    const one = render({ snapshot: snapshotOf([unsupported]) });
    expect(one).toContain('Usage only · the provider doesn’t report quota for this project');
  });

  test('waits for the first snapshot', () => {
    const markup = render({ snapshot: { status: 'loading' } });
    expect(markup).toContain('class="skeleton"');
    expect(markup).not.toContain('Total');
  });

  test('a blocked model with the same clock refers to the shared reset only once', () => {
    const live = structuredClone(snapshot);
    const windows = live.providers.claude.credentials[0].windows;
    const family = windows.find((w) => w.kind === '7d_fable')!;
    const week = windows.find((w) => w.kind === '7d')!;
    family.stale = false;
    family.resetAtMs = week.resetAtMs! + 60;
    const account = () =>
      render({
        snapshot: { status: 'live', snapshot: live, failure: null },
        search: 'alice@',
      }).replace(/<[^>]+>/g, ' ');

    const shared = account();
    expect(shared).toContain('Unavailable this week');
    expect(shared.match(/today 12:00/g)).toHaveLength(1);

    family.resetAtMs = NOW_MS + 15 * 3_600_000;
    const separate = account();
    expect(separate).toContain('Weekly quota used up');
    expect(separate).toContain('today 15:00');
    expect(separate).not.toContain('Unavailable this week');
    family.resetAtMs = NOW_MS + 3_600_000;
    expect(account()).toContain('Unavailable this week');
  });

  test('an expiring Astra balance names its 30-day blocker and reset', () => {
    const reset = new Date(NOW_MS + 10 * 86_400_000).toISOString();
    const live = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {
        codex: {
          credentials: [
            {
              id: 'codex-month',
              windows: [
                { kind: '30d', remaining: 0, reset_at: reset },
                { kind: '30d@astra', remaining: 0.6, reset_at: reset },
              ],
            },
          ],
        },
      },
    })!;
    const markup = render({ snapshot: { status: 'live', snapshot: live, failure: null } });
    expect(markup).toContain('30-day Astra </span>60% left');
    expect(markup).toContain('30-day quota used up · Resets');
    expect(markup).not.toContain('Unavailable this week');
  });

  test('only the final fresh account limit marks when the account returns', () => {
    const live = structuredClone(snapshot);
    const account = live.providers.claude.credentials[0];
    const five = account.windows.find((w) => w.kind === '5h')!;
    const week = account.windows.find((w) => w.kind === '7d')!;
    five.remaining = 0;
    five.resetAtMs = NOW_MS + 3_600_000;
    const read = () =>
      render({
        snapshot: { status: 'live', snapshot: live, failure: null },
        search: 'alice@',
      });

    expect(read()).toContain('Back today 12:00');
    expect(read()).not.toContain('Back today 01:00');
    week.remaining = 0.26;
    account.reason = '5-hour quota used up';
    expect(read()).toContain('Back today 01:00');
    week.stale = true;
    expect(read()).not.toContain('Back today');
    week.stale = false;
    account.use = 'off';
    expect(read()).not.toContain('Back today');
    account.use = 'on';
    five.resetAtMs = null;
    expect(read()).not.toContain('Back today');
  });

  test('reset clocks have relative times on hover', () => {
    const markup = render();
    expect(markup).toContain(`title="${day('in 11 hours')}">Back today 12:00`);
    expect(markup).toContain(`title="${day('in 6 days')}">resets 10/10 00:00`);
  });

  test('ordinary and separately blocked limits use the local reset word order', async () => {
    const live = structuredClone(snapshot);
    const windows = live.providers.claude.credentials[0].windows;
    const family = windows.find((w) => w.kind === '7d_fable')!;
    family.stale = false;
    family.resetAtMs = NOW_MS + 15 * 3_600_000;
    try {
      for (const [locale, ordinary, blocked] of [
        ['en', 'resets today 01:10', 'resets today 15:00'],
        ['ru', 'сброс сегодня в 01:10', 'сброс сегодня в 15:00'],
        ['zh-CN', '今天 01:10 重置', '今天 15:00 重置'],
        ['zh-TW', '今天 01:10 重設', '今天 15:00 重設'],
      ]) {
        await i18n.changeLanguage(locale);
        const html = render({ snapshot: { status: 'live', snapshot: live, failure: null } });
        expect(html).toContain(`>${ordinary}<`);
        expect(html).toContain(` · ${blocked}<`);
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('when a pool runs out', () => {
  const lasting = {
    claude: {
      '7d': { weekEmptyAtMs: Date.parse('2026-10-06T12:00:00Z'), untilMs: NOW_MS + 7 * 86_400_000 },
      '7d_fable': { weekEmptyAtMs: null, untilMs: Date.parse('2026-10-11T00:00:00Z') },
    },
    codex: {
      '7d': { weekEmptyAtMs: Date.parse('2026-10-08T06:00:00Z'), untilMs: NOW_MS + 7 * 86_400_000 },
    },
  };

  test('the end of temporary access does not promise quota beyond that time', () => {
    const markup = render({
      lasting: {
        codex: {
          '7d': { weekEmptyAtMs: null, untilMs: Date.parse('2026-10-08T06:00:00Z'), temporary: true },
        },
      },
    });
    expect(markup).toContain('>Temporary access ends 10/8 06:00<');
    expect(markup).not.toContain('Lasts past');
  });

  test('the total says it per window; a provider of one account says it on that account', () => {
    const markup = render({ lasting });
    expect(markup).toContain(`>Runs out around 10/6 12:00<`);
    expect(markup).toContain(`>Lasts past 10/11 00:00<`);
    // Codex holds one account, so it has no total row: the account's own row says it.
    const codex = markup.slice(markup.indexOf('aria-label="Codex"'));
    expect(codex).toContain(`>Runs out around 10/8 06:00<`);
    expect(codex).not.toContain('poolRow');
    // A search that shows one of two accounts does not make it the provider's only one.
    expect(render({ lasting, search: 'bob@' })).not.toContain('10/6');
  });

  test("a total of some of the provider's accounts does not say when all of them run out", () => {
    const raw = structuredClone(rawSnapshot) as typeof rawSnapshot;
    const claude = (raw.providers as Record<string, { credentials: Record<string, unknown>[] }>)
      .claude!;
    const bob = claude.credentials.find((c) => c.id === 'claude-bob@example.com.json')!;
    claude.credentials.push({
      ...bob,
      id: 'claude-dana@example.org.json',
      auth_index: 'd1',
      label: 'd•••',
      email: 'dana@example.org',
      order: 3,
    });
    const three = {
      status: 'live' as const,
      snapshot: normalizeQuotaPilotSnapshot(raw)!,
      failure: null,
    };
    const all = render({ lasting, snapshot: three });
    expect(all).toContain('10/6 12:00');
    // A search that keeps two of the three: their total, without the provider's run-out.
    const two = render({ lasting, snapshot: three, search: 'example.com' });
    expect(two).not.toContain('10/6');
    expect(two).not.toContain('10/11');
  });

  describe('pressed', () => {
    withDom();

    test('opens the Forecast on that window', async () => {
      const onOpenForecast = mock((_kind: string, _provider?: string) => {});
      const page = await mount(
        createElement(QuotaLedgerView, { ...baseProps, lasting, onOpenForecast })
      );
      const button = (text: string) =>
        [...page.host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(text))!;
      await page.run(() => button('Lasts past').click());
      await page.run(() => button('Runs out around 10/8').click());
      expect(onOpenForecast.mock.calls).toEqual([['7d_fable', 'claude'], ['7d', 'codex']]);
      page.unmount();
    });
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
    expect(markup).toMatch(
      /class="[^"]*resting[^"]*">Resting until 00:04 · 2 failures</
    );
    // Once the rest has ended, nothing says so.
    const later = render({
      snapshot: { status: 'live', snapshot: resting, failure: null },
      now: NOW_MS + 5 * 60_000,
    });
    expect(later).not.toContain('Resting until');
  });
});

describe('the choice of accounts', () => {
  type Use = { use: string; use_until?: string };
  /** The fixture's Claude accounts, a••• used up and b••• first, each with a use. */
  const chosen = (a: Use, b: Use, counts?: [number, number], more: object = {}) => {
    const raw = structuredClone(rawSnapshot) as unknown as {
      providers: Record<string, { choice?: object; credentials: object[] }>;
    };
    const { claude } = raw.providers;
    [a, b].forEach((use, index) => Object.assign(claude.credentials[index], use));
    Object.assign(claude.credentials[1], more);
    if (counts)
      claude.choice = { limited: true, when_used_up: 'stop', in_use: counts[0], total: counts[1] };
    return normalizeQuotaPilotSnapshot(raw)!;
  };
  const page = (snapshot: ReturnType<typeof chosen>, props: Partial<QuotaLedgerViewProps> = {}) =>
    render({ snapshot: { status: 'live', snapshot, failure: null }, tab: 'claude', ...props });
  const plain = (html: string) =>
    html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/ ([.,])/g, '$1');
  /** The last column of each account's row. */
  const routing = (html: string) =>
    html
      .split('class="routing"')
      .slice(1)
      .map((part) => plain(part.slice(1).split('</li>')[0]).trim());
  const poolRow = (html: string) => plain(html.split('poolRow')[1].split('<p id=')[0]);
  const on = { use: 'on' };
  const FRIDAY = '2026-10-09T08:00:00Z';

  test('a proxy cooldown replaces Available until the hold ends', () => {
    const cooling = { tier: 2, unavailable: false, reason: 'cooling down on some model' };
    const timed = chosen(on, on, undefined, { ...cooling, held_until: '2026-10-04T00:04:12Z' });
    const html = page(timed);
    expect(routing(html)[1]).toBe('Proxy cooldown · back 00:05');
    expect(poolRow(html)).toContain('63% / 200%');
    expect(routing(page(timed, { now: NOW_MS + 5 * 60_000 }))[1]).toBe('Available');

    const indefinite = page(chosen(on, on, undefined, cooling));
    expect(routing(indefinite)[1]).toBe('Proxy cooldown');
    expect(poolRow(indefinite)).toContain('Not counted: b•••');
  });

  test('says it before the reason, with the time when it has one', () => {
    const says = (use: Use) => routing(page(chosen(use, on, [1, 2])))[0];
    expect(says({ use: 'off' })).toBe('Not used for now Weekly quota used up');
    expect(says({ use: 'off', use_until: FRIDAY })).toStartWith(
      `Not used until ${formatDayTime(Date.parse(FRIDAY), 'en').replace(/\u00a0/g, ' ')} Weekly`
    );
    expect(says({ use: 'new' })).toStartWith('New, not used yet Weekly quota used up');
    // One that takes over reads in normal strength and is not set back.
    for (const use of ['lent', 'filling']) {
      const html = page(chosen({ use, use_until: FRIDAY }, on, [2, 2]));
      expect(routing(html)[0]).toStartWith('Taking over for now Weekly quota used up');
      expect(html).toContain('<span class="limit">Taking over for now</span>');
      expect(html).not.toContain('data-unused');
    }
    // A time that has passed promises nothing.
    expect(says({ use: 'off', use_until: '2026-10-03T23:00:00Z' })).toStartWith(
      'Not used for now W'
    );
  });

  test('sets the row back, keeps its figures and moves "first" to one in use', () => {
    const html = page(chosen(on, { use: 'off' }, [1, 2]));
    const [a, b] = html.split('<li ').slice(1);
    expect(a).not.toContain('data-unused');
    expect(b).toContain('data-unused="true"');
    expect(b).toContain('>Weekly </span>63% left');
    expect(html).toContain('<span class="limit" data-tone="off">Not used for now</span>');
    expect(html).not.toContain('First for new sessions');
    expect(routing(page(chosen({ use: 'off' }, on, [1, 2])))[1]).toBe('Available · First for new sessions');
  });

  test('the total counts the accounts in use alone and says how many', () => {
    const html = page(chosen(on, { use: 'off' }, [1, 2]));
    expect(poolRow(html)).toContain('Total left 1 of 2 accounts in use');
    // a••• alone: 2% of its 5-hour quota and all of its week.
    expect(poolRow(html)).toContain('98% / 100%');
    expect(poolRow(html)).toContain('0% / 100%');
    // An account that is not in use is not waited for: its Fable week is not read.
    expect(html).not.toContain('Not read yet');
  });

  test('the total names the excluded account once and its row keeps its reading', () => {
    const html = page(chosen(on, on, undefined, { read_failure: 'refused', read_status: 401 }));
    const total = poolRow(html);
    expect(total).toContain('0% / 100%');
    expect(total).toContain('Used up · Resets');
    expect(total).not.toContain('63%');
    expect(total.match(/Not counted: b•••/g)).toHaveLength(1);
    expect(html).toContain('>Weekly </span>63% left');
  });

  test('a model total above zero says when the first account returns, not that it is used up', () => {
    const at = (hours: number) => new Date(NOW_MS + hours * 3_600_000).toISOString();
    const total = (fable: number) => {
      const windows = (week: number, model: number, modelIn: number) => [
        { kind: '7d', remaining: week, reset_at: at(96) },
        { kind: '7d_fable', remaining: model, reset_at: at(modelIn) },
      ];
      const snapshot = normalizeQuotaPilotSnapshot({
        ...rawSnapshot,
        providers: {
          claude: {
            credentials: [
              { id: 'claude-a', label: 'a•••', windows: windows(0.4, 0, 2) },
              { id: 'claude-b', label: 'b•••', windows: windows(0, fable, 120) },
            ],
          },
        },
      })!;
      return poolRow(page(snapshot)).split('/ 200%')[2];
    };
    expect(total(0.5)).toContain('Available again today 02:00');
    expect(total(0.5)).not.toContain('sed up');
    expect(total(0)).toContain('Used up · Resets today 02:00');
  });

  test.each([
    // [what is left, hours to its reset] of the week and of Fable, for a and then for b.
    ["one account's week", [0.4, 96], [0, 96], [0, 2], [0.5, 120], 'Available again today 02:00'],
    ["one account's week, at zero", [0.4, 96], [0, 96], [0, 2], [0, 1], 'Used up · Resets today 02:00'],
    ["every account's week", [0, 5], [0, 1], [0, 2], [0.5, 120], 'Weekly quota used up · Resets today 02:00'],
    ["every account's week, and a's Fable longer", [0, 5], [0, 96], [0, 2], [0.5, 120], 'Weekly quota used up · Resets today 02:00'],
  ] as const)('a model total blocked by %s names what blocks all of it', (_, ...rest) => {
    const [weekA, fableA, weekB, fableB, says] = rest;
    const window = (kind: string, [remaining, hours]: readonly [number, number]) => ({
      kind, remaining, reset_at: new Date(NOW_MS + hours * 3_600_000).toISOString(),
    });
    const snapshot = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {
        claude: {
          credentials: [
            { id: 'claude-a', label: 'a•••', windows: [window('7d', weekA), window('7d_fable', fableA)] },
            { id: 'claude-b', label: 'b•••', windows: [window('7d', weekB), window('7d_fable', fableB)] },
          ],
        },
      },
    })!;
    expect(poolRow(page(snapshot)).split('/ 200%')[2].trim()).toBe(says);
  });

  test('a search that shows only an unused account puts no state beside the provider', () => {
    const some = chosen(on, { use: 'off' }, [1, 2]);
    some.providers.claude.health = 'exhausted';
    const searched = page(some, { search: 'bob@' });
    expect(searched).toContain('b•••');
    expect(searched).not.toContain('No accounts in use');
    expect(searched).not.toContain('Used up');
    expect(page(some)).toContain('data-tone="exhausted">Used up<');
    const unused = chosen({ use: 'off' }, { use: 'off' }, [0, 2]);
    expect(page(unused)).toContain('No accounts in use');
  });

  test('nobody in use gives no pool or estimate', () => {
    const html = page(chosen({ use: 'off' }, { use: 'off' }, [0, 2]));
    expect(html).toContain('No accounts in use');
    expect(html).not.toMatch(/poolRow|Runs out|NaN|Infinity/);
  });

  test('the ones in use not read leave a dash too, and are named', () => {
    const html = page(chosen({ use: 'off' }, on, [1, 2], { windows: [] }));
    expect(poolRow(html)).toContain('— Not read yet: b•••');
    expect(html).not.toMatch(/NaN|Infinity/);
  });

  test('a window that only a disabled account reports has a dash, and names who is not read', () => {
    const unread = { ...on, windows: [] };
    const gone = { reason: 'disabled', unavailable: true };
    const html = page(chosen(unread, { use: 'off' }, [1, 1], gone));
    expect(poolRow(html)).toContain('1 of 1 accounts in use');
    expect(poolRow(html)).toContain('— Not read yet: a•••');
    expect(html).not.toMatch(/NaN|Infinity|0 of 0/);
  });

  test('disabled accounts alone give dashes and no count of those in use', () => {
    const gone = { use: 'on', reason: 'disabled', unavailable: true };
    const html = page(chosen(gone, { use: 'off' }, [0, 0], gone));
    expect(poolRow(html)).toContain('Total left —');
    expect(poolRow(html)).not.toMatch(/%|read|in use/);
    expect(html).not.toMatch(/NaN|Infinity|0 of 0/);
  });

  test('account choices belong to individual rows, including a provider of one', () => {
    const html = render({ onOpenSettings: () => {} });
    expect(html).not.toMatch(/Choose accounts|Edit extra usage permissions/);
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(3);
  });

  test('says it in every language', async () => {
    try {
      for (const [locale, words] of Object.entries({
        'zh-TW': ['用 1 個，共 2 個帳號', '先不用', '先不用，到 ', '新帳號，還沒使用', '暫時接手'],
        'zh-CN': ['用 1 个，共 2 个账号', '先不用', '先不用，到 ', '新账号，还没使用', '暂时接手'],
        ru: [
          'Используется 1 из 2',
          'Пока не используется',
          'Не используется до ',
          'Новый, не включён',
          'Временно заменяет',
        ],
      })) {
        await i18n.changeLanguage(locale);
        const [part, off, until, fresh, over] = words;
        expect(poolRow(page(chosen(on, { use: 'off' }, [1, 2])))).toContain(part);
        const says = (use: Use) => routing(page(chosen(use, on, [1, 2])))[0];
        expect(says({ use: 'off' })).toStartWith(`${off} `);
        expect(says({ use: 'off', use_until: FRIDAY })).toStartWith(until);
        expect(says({ use: 'new' })).toStartWith(fresh);
        expect(says({ use: 'filling' })).toStartWith(over);
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  describe('from a pointer', () => {
    withDom();

    test('manage the exact account at its state or name and inspect totals separately', async () => {
      const opened: unknown[] = [];
      const { host, run, unmount } = await mount(
        createElement(QuotaLedgerView, { ...baseProps, onOpenSettings: (to) => opened.push(to) })
      );
      try {
        const total = host.querySelector<HTMLButtonElement>('button[data-explain]')!;
        const note = host.querySelector<HTMLElement>('#' + total.getAttribute('aria-controls'))!;
        expect(note.hidden).toBe(true);
        await run(() => total.click());
        expect([note.hidden, total.getAttribute('aria-expanded')]).toEqual([false, 'true']);
        await run(() => total.click());
        expect(note.hidden).toBe(true);
        const links = host.querySelectorAll<HTMLButtonElement>('[aria-haspopup="dialog"]');
        expect(links[0].textContent).toContain('Weekly quota used up');
        expect(links[1].textContent).toContain('First for new sessions');
        expect(links[2].textContent).toContain('Available');
        expect(links[2].getAttribute('aria-label')).toContain('c•••');
        for (const button of links) await run(() => button.click());
        expect(opened).toEqual([
          { provider: 'claude', account: 'claude-alice@example.com.json' },
          { provider: 'claude', account: 'claude-bob@example.com.json' },
          { provider: 'codex', account: 'codex-carol@example.com-pro.json' },
        ]);
      } finally {
        unmount();
      }
    });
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

  const weeklyWith = (fields: Record<string, unknown>) =>
    variant((raw) => {
      const weekly = (bobOf(raw).windows as Record<string, unknown>[]).find(
        (w) => w.kind === '7d'
      )!;
      Object.assign(weekly, fields);
    });
  const confirming = { remaining: 1, by: new Date(NOW_MS + 3.5 * 60_000).toISOString() };
  const scoped = { scope: 'shared', duration_seconds: 604800 };
  const staleMark = '<span aria-hidden="true">~</span><span class="srOnly"> stale</span>';

  test('an idle 5-hour window has no reset pending; one whose reset passed is unknown', () => {
    const meter = (fields: Record<string, unknown>) => {
      const markup = variant((raw) => {
        const bob = bobOf(raw);
        raw.providers.claude.credentials = [bob as (typeof raw.providers.claude.credentials)[0]];
        const five = (bob.windows as Record<string, unknown>[]).find((w) => w.kind === '5h')!;
        delete five.reset_at;
        Object.assign(five, { remaining: 1 }, fields);
      });
      const start = markup.indexOf('data-label="5-hour"');
      return markup.slice(start, markup.indexOf('class="track"', start));
    };
    // Claude sends no reset for a 5-hour window that is not running.
    const idle = meter({ stale: false });
    expect(idle).toContain('100% left');
    expect(idle).toContain('>No reset pending<');
    // Past its reset the plugin sends the limit unused and stale, without the time that passed
    // (plugin/core/state.go, effective).
    const passed = meter({ stale: true });
    expect(passed).toContain('>Reset unknown<');
    expect(passed).not.toContain('No reset pending');
    // Another limit keeps the time that passed.
    const kept = meter({ stale: true, reset_at: new Date(NOW_MS - 60 * 60_000).toISOString() });
    expect(kept).toContain('>Reset unknown<');
  });

  test('with quota readings the Ledger shows only enabled Claude extra usage', () => {
    for (const [code, enabled, left, words] of [
      ['extra_usage_some_left', 'on', 'some', 'On · some left'],
      ['extra_usage_used_up', 'on', 'none', 'On · limit reached'],
      ['extra_usage_left_unknown', 'on', 'unknown', 'On · remaining unknown'],
      ['extra_usage_unread', 'unknown', 'unknown', null],
      ['extra_usage_unverified', 'unknown', 'unknown', null],
      ['extra_usage_absent', 'unknown', 'unknown', null],
      ['extra_usage_off', 'off', 'unknown', null],
      ['extra_usage_from_later', 'unknown', 'unknown', null],
    ] as const) {
      const html = variant((raw) => {
        bobOf(raw).extra_usage = { reason_code: code, enabled, left };
      });
      expect(html).toContain('63% left');
      if (words) expect(html).toContain(`Claude extra usage · ${words}`);
      else expect(html).not.toContain('Claude extra usage');
    }
  });

  test("an account's extra usage says its age only when it is not the row's", () => {
    const line = (minutes: number, stale = false) => {
      const markup = variant((raw) => {
        const bob = bobOf(raw);
        for (const w of bob.windows as Record<string, unknown>[])
          w.observed_at = new Date(NOW_MS - 2 * 60_000).toISOString();
        bob.extra_usage = {
          enabled: 'on',
          left: 'some',
          reason_code: 'extra_usage_some_left',
          read_at: new Date(NOW_MS - minutes * 60_000).toISOString(),
          stale,
        };
      });
      const start = markup.indexOf('class="extraReading"');
      return markup.slice(start, markup.indexOf('</div>', start));
    };
    expect(line(2)).toContain('On');
    expect(line(2)).not.toContain('Updated');
    expect(line(9)).toContain('Updated 9\u00a0min ago');
    expect(line(2, true)).toContain('Updated 2\u00a0min ago');
  });

  test('an account with credits and no quota reading still says its quota is unknown', () => {
    const markup = variant((raw) => {
      const provider = (raw.providers as Record<string, { credentials: Record<string, unknown>[] }>)
        .claude!;
      const bob = bobOf(raw);
      Object.assign(bob, {
        windows: [], use: undefined, reason: 'quota unknown', unavailable: false,
        credits: { state: 'some', balance: 42, read_at: new Date(NOW_MS).toISOString() },
      });
      provider.credentials = [bob];
    });
    const row = markup.slice(markup.indexOf('b•••'));
    expect(row).toContain('42 left');
    expect(row).toMatch(/>Quota unknown</);
  });

  test("an account's credits say their age only when it is not the row's", () => {
    const line = (minutes: number, stale = false) => {
      const markup = variant((raw) => {
        const bob = bobOf(raw);
        for (const w of bob.windows as Record<string, unknown>[])
          w.observed_at = new Date(NOW_MS - 2 * 60_000).toISOString();
        bob.credits = {
          state: 'some',
          balance: 42,
          read_at: new Date(NOW_MS - minutes * 60_000).toISOString(),
          stale,
        };
      });
      const start = markup.indexOf('class="credits"');
      return markup.slice(start, markup.indexOf('</div>', start));
    };
    expect(line(2)).toContain('42 left');
    expect(line(2)).not.toContain('Updated');
    expect(line(9)).toContain('Updated 9\u00a0min ago');
    expect(line(2, true)).toContain('Stale');
    expect(line(2, true)).toContain('Updated 2\u00a0min ago');
  });

  test('after idle refresh the old week stays marked stale while the new reading confirms', () => {
    const markup = weeklyWith({
      ...scoped,
      observed_at: new Date(NOW_MS - 30 * 60_000).toISOString(),
      stale: true,
      coverage: 'confirming',
      confirming,
    });
    expect(markup).toContain(`>Weekly </span>63% left${staleMark}`);
    expect(markup).toContain('<strong>63%</strong><span class="capacity">/ 200%</span><span>Stale');
    expect(ages(markup)).toContain('Stale Updated 30\u00a0min ago');
    expect(markup).toContain('>Reset estimated · ≤ 4\u00a0min<');
    expect(markup).toContain('Reported use fell to 0%.');
    expect(markup).toContain('Awaiting confirmation.');
  });

  test('a reading switches from hours to days at 24 hours', () => {
    expect(weeklyWith({ stale: true, observed_at: '2026-10-03T00:00:01Z' })).toContain(
      'Updated 23\u00a0hours\u00a0ago'
    );
    expect(weeklyWith({ stale: true, observed_at: '2026-10-03T00:00:00Z' })).toContain(
      'Updated 1\u00a0day\u00a0ago'
    );
  });

  test.each([
    ['claude', '7d_fable'],
    ['codex', '7d@astra'],
  ])('a spent %s model week shows the pending reset countdown', (provider, kind) => {
    const live = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      providers: {
        [provider]: {
          credentials: [
            {
              id: 'model-week',
              windows: [
                { kind: '7d', remaining: 0.5 },
                {
                  kind,
                  remaining: 0,
                  reset_at: new Date(NOW_MS + 86_400_000).toISOString(),
                  scope: 'model',
                  coverage: 'confirming',
                  confirming,
                },
              ],
            },
          ],
        },
      },
    })!;
    const markup = render({ snapshot: { status: 'live', snapshot: live, failure: null } });
    expect(markup).toContain('>Reset estimated · ≤ 4\u00a0min<');
    expect(markup).toContain('Reported use fell to 0%.');
  });

  test('a fresh week awaiting confirmation keeps its figure without a stale marker', () => {
    const markup = weeklyWith({ ...scoped, coverage: 'confirming', confirming });
    // The countdown beside the figure says it; the line below adds nothing.
    expect(ages(markup)).not.toContain('Confirming');
    expect(ages(markup)).not.toContain('Stale');
    expect(markup).toContain('>Weekly </span>63% left</span>');
    expect(markup).toContain('>Reset estimated · ≤ 4\u00a0min<');
  });

  test('stale coverage and the older stale flag both mark the visible and spoken figure', () => {
    for (const fields of [{ coverage: 'stale' }, { stale: true }]) {
      const markup = weeklyWith({ ...scoped, ...fields });
      expect(markup).toContain(`>Weekly </span>63% left${staleMark}`);
      expect(ages(markup).filter((age) => age === 'Stale')).toHaveLength(1);
      expect(markup).toContain(
        'The last valid reading may be too old, or the latest reading may be invalid.'
      );
      expect(markup).not.toContain('Counted in');
    }
  });

  test('missing or invalid coverage cannot label a scoped reading as measured', () => {
    for (const coverage of [undefined, null, 'future', ' measured ', ['measured']]) {
      const markup = weeklyWith({ ...scoped, coverage });
      expect(ages(markup).filter((age) => age.startsWith('Unconfirmed'))).toHaveLength(1);
    }
  });

  test('a weekly reading without scope or coverage still shows when a fall counts', () => {
    const markup = weeklyWith({ confirming });
    expect(markup).toContain('>Weekly </span>63% left<');
    expect(markup).toContain('>Reset estimated · ≤ 4\u00a0min<');
    expect(markup).toContain('Reported use fell to 0%.');
    expect(markup).toContain('Awaiting confirmation.');
  });

  test('an account whose last read failed says why on its row', () => {
    const markup = variant((raw) => {
      Object.assign(bobOf(raw), { read_failure: 'refused', read_status: 403 });
    });
    expect(markup).toContain('Last read failed · Sign-in rejected');
    expect(render()).not.toContain('Last read failed');
  });

  test('the plugin error says when it happened, on a 24-hour clock', () => {
    const failedAt = (at: number) =>
      variant((raw) => {
        Object.assign(raw, {
          last_error: 'auth list: host busy',
          last_error_at: new Date(at).toISOString(),
        });
      });
    expect(failedAt(NOW_MS - 5 * 60_000)).not.toContain('host busy');
    expect(failedAt(NOW_MS - 5 * 60_000)).toMatch(
      /Last plugin error · [^<]*23:55/
    );
    // Five past midnight reads 00:05, never 24:05.
    expect(failedAt(NOW_MS - 24 * 60 * 60_000 + 5 * 60_000)).toMatch(/ · [^<]*\b00:05/);
  });

  test('a plugin error that left no account to list still shows beside the empty Ledger', () => {
    const markup = variant((raw) => {
      Object.assign(raw, {
        providers: {},
        observed: {},
        last_error: 'auth list: host busy',
        last_error_at: new Date(NOW_MS - 5 * 60_000).toISOString(),
      });
    });
    expect(markup).toMatch(/Last plugin error · [^<]*23:55/);
    expect(markup).not.toContain('host busy');
    expect(markup).not.toContain('Last read failed');
  });
});
