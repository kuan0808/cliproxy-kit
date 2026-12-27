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
  onShowEmailsChange: () => {},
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
        ['ru', '8 часов', 'квота за период «{hours}» исчерпана'],
        ['zh-CN', '8小时', '{hours}额度已用完'],
        ['zh-TW', '8小時', '{hours}額度已用完'],
      ]) {
        await i18n.changeLanguage(locale);
        const markup = render({ snapshot: { status: 'live', snapshot: result, failure: null } });
        const card = locale === 'zh-TW' ? markup.replace(/8 小時/g, hours) : markup;
        expect(card).toContain(`<span>${hours}</span>`);
        expect(card).toContain(`data-label="${hours}"`);
        expect(card).toContain(`>${hours} </span>100%`);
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
    expect(markup).toContain('Weekly </span>25%');
    expect(markup).toContain('30-day Astra </span>90%');
    // The column names the window; a line under the bar only says what is not an ordinary reading.
    expect(ages(markup)).toEqual([
      'Updated 3\u00a0min ago',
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
          expect(text.match(new RegExp(expected, 'g'))).toHaveLength(2);
        }
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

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
    expect(updated).toContain('The provider reports no separate quota for: 5-hour</p>');
    expect(updated).not.toContain('The provider reports no separate quota for: 5-hour, Weekly Fable');
    expect(updated).toContain('>Weekly Fable</span>');
    expect(updated).toContain('>Weekly Fable </span>20%<');
  });

  test('a fallback is told twice: its order in the footer, and the sessions that run it under their provider', async () => {
    const fell = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      config: {
        ...rawSnapshot.config,
        fallback_map: {
          'claude:claude-fable*': [
            { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
            { provider: 'codex', model: 'gpt-6-sol', mode: 'ask', offer: 'offered' },
          ],
          'claude:*': [{ provider: 'codex', model: 'gpt-6-sol', mode: 'ask', offer: 'offered' }],
          'claude:claude-opus-5-5': [
            { provider: 'claude', model: 'claude-sonnet-5-5', mode: 'auto' },
          ],
        },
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
    expect(markup).toContain('2 sessions run Opus 5.5 while Fable 5.2 is used up');
    expect(markup).toContain(
      '<span>When a Claude model starting with claude-fable is used up:</span>' +
        '<span>1. Opus 5.5 (Claude)</span>' +
        '<span>2. gpt-6-sol (Codex), your choice in Claude Code&#x27;s quota band</span>'
    );
    expect(markup).toContain(
      '<span>When any Claude model is used up:</span>' +
        '<span>1. gpt-6-sol (Codex), your choice in Claude Code&#x27;s quota band</span>'
    );
    expect(markup).toContain('<span>When Opus 5.5 (Claude) is used up:</span>');
    expect(markup).not.toMatch(/claude:\*|claude-fable\*/);
    try {
      await i18n.changeLanguage('zh-TW');
      const zh = render({ snapshot: { status: 'live', snapshot: fell, failure: null } });
      expect(zh).toContain(
        '<span>開頭為 claude-fable 的 Claude 模型用完時：</span>' +
          '<span>1. Opus 5.5（Claude）</span>' +
          '<span>2. gpt-6-sol（Codex），在 Claude Code 的額度列由你選擇</span>'
      );
      expect(zh).toContain('<span>任何 Claude 模型用完時：</span>');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('a fallback rule says when no account serves its target, or the plugin could not check', () => {
    const stopped = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      config: {
        ...rawSnapshot.config,
        fallback_map: {
          'claude:claude-fable*': [
            { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto', stop: 'unserved' },
            {
              provider: 'codex',
              model: 'gpt-6-sol',
              mode: 'ask',
              stop: 'unchecked',
            },
          ],
        },
      },
    })!;
    const markup = render({ snapshot: { status: 'live', snapshot: stopped, failure: null } });
    expect(markup).toContain('>1. Opus 5.5 (Claude) · Skipped · no account serves this model<');
    expect(markup).toContain('>2. gpt-6-sol (Codex) · Stops · accounts unverified<');
  });

  test('a step after one the walk would choose reads as an ordinary backup', () => {
    const backup = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      config: {
        ...rawSnapshot.config,
        fallback_map: {
          'claude:claude-fable*': [
            { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
            { provider: 'claude', model: 'claude-sonnet-5-5', mode: 'auto' },
          ],
        },
      },
    })!;
    const markup = render({ snapshot: { status: 'live', snapshot: backup, failure: null } });
    expect(markup).toContain('<span>2. Sonnet 5.5 (Claude)');
    expect(markup).not.toContain('Won’t run');
  });

  test('every step after the one that ends the walk says it will not run', async () => {
    const ended = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      config: {
        ...rawSnapshot.config,
        fallback_map: {
          'claude:claude-fable*': [
            { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto', stop: 'target_unread' },
            { provider: 'claude', model: 'claude-sonnet-5-5', mode: 'auto', after: 1 },
            { provider: 'codex', model: 'gpt-6-sol', mode: 'ask', after: 1 },
          ],
        },
      },
    })!;
    const markup = () => render({ snapshot: { status: 'live', snapshot: ended, failure: null } });
    expect(markup()).toContain(
      '<span>1. Opus 5.5 (Claude) · Stops · quota unknown</span>' +
        '<span>2. Sonnet 5.5 (Claude) · Won’t run after step 1</span>' +
        '<span>3. gpt-6-sol (Codex) · Won’t run after step 1</span>'
    );
    try {
      await i18n.changeLanguage('zh-TW');
      expect(markup()).toContain(
        '<span>2. Sonnet 5.5（Claude） · 第 1 步後不再嘗試</span>' +
          '<span>3. gpt-6-sol（Codex） · 第 1 步後不再嘗試</span>'
      );
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  // The plugin marks an offered step used up while every Codex account serving its target is, when
  // the band shows no choice; it is offered again once a reading has quota left.
  test('an offered step says when it is used up for now, and when it is a choice again', async () => {
    const withOffer = (offer: string) =>
      normalizeQuotaPilotSnapshot({
        ...rawSnapshot,
        config: {
          ...rawSnapshot.config,
          fallback_map: {
            'claude:*': [{ provider: 'codex', model: 'gpt-6-sol', mode: 'ask', offer }],
          },
        },
      })!;
    const markup = (offer: string) =>
      render({ snapshot: { status: 'live', snapshot: withOffer(offer), failure: null } });
    expect(markup('used_up')).toContain(
      '<span>1. gpt-6-sol (Codex), used up for now</span>'
    );
    expect(markup('used_up')).not.toContain('your choice in');
    expect(markup('offered')).toContain(
      '<span>1. gpt-6-sol (Codex), your choice in Claude Code&#x27;s quota band</span>'
    );
    try {
      await i18n.changeLanguage('zh-TW');
      expect(markup('used_up')).toContain(
        '<span>1. gpt-6-sol（Codex），目前已用完</span>'
      );
      expect(markup('offered')).toContain(
        '<span>1. gpt-6-sol（Codex），在 Claude Code 的額度列由你選擇</span>'
      );
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('a suspended question keeps the next replacement visible', async () => {
    const unoffered = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      config: {
        ...rawSnapshot.config,
        transfer: 'off',
        fallback_map: {
          'claude:claude-fable*': [
            { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
            { provider: 'codex', model: 'gpt-6-sol', mode: 'ask', stop: 'transfer_off' },
            { provider: 'claude', model: 'claude-sonnet-5-5', mode: 'auto' },
          ],
        },
      },
    })!;
    const markup = render({ snapshot: { status: 'live', snapshot: unoffered, failure: null } });
    expect(markup).toContain(
      '<span>When a Claude model starting with claude-fable is used up:</span>' +
        '<span>1. Opus 5.5 (Claude)</span>' +
        '<span>2. gpt-6-sol (Codex) · Skipped · switching to Codex is off</span>' +
        '<span>3. Sonnet 5.5 (Claude)</span>'
    );
    expect(markup).not.toContain('your choice in');
    try {
      await i18n.changeLanguage('zh-TW');
      const zh = render({ snapshot: { status: 'live', snapshot: unoffered, failure: null } });
      expect(zh).toContain(
        '<span>開頭為 claude-fable 的 Claude 模型用完時：</span>' +
          '<span>1. Opus 5.5（Claude）</span>' +
          '<span>2. gpt-6-sol（Codex） · 略過，「改用 Codex」是「關閉」</span>' +
          '<span>3. Sonnet 5.5（Claude）</span>'
      );
      expect(zh).not.toContain('在額度列由你選擇');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('live: a pool row per window, routing markers, stale marker and the footer line', () => {
    const markup = render();
    expect(markup).toContain('title="Sessions bound now: 2"');
    expect(markup).toContain(
      'title="New sessions get this account first, unless their model&#x27;s own quota on it is used up"'
    );
    // Read as used, as the band and the usage view do, and said so once above the columns.
    expect(markup).toContain('<span>Used</span><span>5-hour</span><span>Weekly</span>');
    // Only comparable readings enter the mean. A missing family limit does not count as zero.
    expect(markup).toContain('Mean used');
    expect(markup).toContain('<strong>16%</strong>');
    expect(markup).toContain('<strong>69%</strong>');
    expect(markup).toContain('1 of 2 read');
    expect(markup.match(/class="row poolRow"/g)).toHaveLength(1);
    expect(markup).toContain('claude-a•••@e•••.com.json');
    expect(markup).toContain('In use by 2 sessions');
    expect(markup).toContain('>Max 20x<');
    expect(markup).toContain('First for new sessions');
    expect(markup).toContain('Weekly Fable');
    expect(markup).toContain('>Weekly Fable </span>0%<span aria-hidden="true">~</span>');
    expect(markup).toContain('Stale <span class="ageValue">Updated 4\u00a0hours\u00a0ago</span>');
    expect(markup).toContain('>Weekly </span>100%<');
    expect(markup).toContain('weekly quota used up');
    expect(markup).toContain('When any Claude model is used up:');
    expect(markup).toContain('No reading yet'); // The second account lacks a Fable window.
    expect(markup).not.toContain('Seq ');
    expect(markup).toContain('>Plugin settings<');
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
    expect(markup).toContain('Sessions bound now');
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

  test('a reset says how long from now within a day and the day beyond, the other form on hover', () => {
    const markup = render();
    // a's week resets in 11 hours, b's in 6 days: both forms carry the weekday.
    expect(markup).toContain(`title="${day('Sun, 10/4, 12:00')}">Resets ${day('in 11 hours')}<`);
    expect(markup).toContain(`title="${day('in 6 days')}">Resets ${day('Sat, 10/10, 00:00')}<`);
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

  test('the total says it per window; a provider of one account says it on that account', () => {
    const markup = render({ lasting });
    // The date is one piece, so no width parts it from its weekday or its time.
    expect(markup).toContain(`>Runs out around ${day('Tue, 10/6, 12:00')}<`);
    expect(markup).toContain(`>Lasts past ${day('Sun, 10/11, 00:00')}<`);
    // Codex holds one account, so it has no total row: the account's own row says it.
    const codex = markup.slice(markup.indexOf('aria-label="Codex"'));
    expect(codex).toContain(`>Runs out around ${day('Thu, 10/8, 06:00')}<`);
    expect(codex).not.toContain('poolRow');
    // A search that shows one of two accounts does not make it the provider's only one.
    expect(render({ lasting, search: 'bob@' })).not.toContain(day('Tue, 10/6'));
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
    expect(all).toContain('>3 accounts<');
    expect(all).toContain(day('Tue, 10/6, 12:00'));
    // A search that keeps two of the three: their total, without the provider's run-out.
    const two = render({ lasting, snapshot: three, search: 'example.com' });
    expect(two).toContain('>2 accounts<');
    expect(two).not.toContain(day('Tue, 10/6'));
    expect(two).not.toContain(day('Sun, 10/11'));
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
      await page.run(() => button('Runs out around Thu').click());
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
  const poolRow = (html: string) => plain(html.split('poolRow')[1].split('<ol')[0]);
  const on = { use: 'on' };
  const FRIDAY = '2026-10-09T08:00:00Z';

  test('says it before the reason, with the time when it has one', () => {
    const says = (use: Use) => routing(page(chosen(use, on, [1, 2])))[0];
    expect(says({ use: 'off' })).toBe('Not used for now weekly quota used up In use by 2 sessions');
    expect(says({ use: 'off', use_until: FRIDAY })).toStartWith(
      `Not used until ${formatDayTime(Date.parse(FRIDAY), 'en').replace(/\u00a0/g, ' ')} weekly`
    );
    expect(says({ use: 'new' })).toStartWith('New, not used yet weekly quota used up');
    // One that takes over reads in normal strength and is not set back.
    for (const use of ['lent', 'filling']) {
      const html = page(chosen({ use, use_until: FRIDAY }, on, [2, 2]));
      expect(routing(html)[0]).toStartWith('Taking over for now weekly quota used up');
      expect(html).toContain('<span class="limit">Taking over for now</span>');
      expect(html).not.toContain('data-unused');
    }
    // A time that has passed promises nothing.
    expect(says({ use: 'off', use_until: '2026-10-03T23:00:00Z' })).toStartWith(
      'Not used for now w'
    );
  });

  test('sets the row back, keeps its figures and moves "first" to one in use', () => {
    const html = page(chosen(on, { use: 'off' }, [1, 2]));
    const [a, b] = html.split('<li ').slice(1);
    expect(a).not.toContain('data-unused');
    expect(b).toContain('data-unused="true"');
    expect(b).toContain('>Weekly </span>37%');
    expect(html).toContain('<span class="limit" data-tone="off">Not used for now</span>');
    expect(html).not.toContain('First for new sessions');
    expect(routing(page(chosen({ use: 'off' }, on, [1, 2])))[1]).toBe('First for new sessions');
  });

  test('the mean counts the accounts in use alone and says how many', () => {
    const html = page(chosen(on, { use: 'off' }, [1, 2]));
    expect(poolRow(html)).toContain('Mean used 1 of 2 accounts in use');
    // a••• alone: 2% of its 5-hour quota and all of its week.
    expect(poolRow(html)).toContain('2% 1 of 1 read');
    expect(poolRow(html)).toContain('100% 1 of 1 read');
    // An account that is not in use is not waited for: its Fable week is not read.
    expect(html).not.toContain('Not read yet');
  });

  test('nobody in use gives a dash and no figure', () => {
    const html = page(chosen({ use: 'off' }, { use: 'off' }, [0, 2]));
    expect(poolRow(html)).toContain('0 of 2 accounts in use');
    expect(poolRow(html)).not.toMatch(/%|read|Different plans/);
    expect(html.split('<strong>—</strong>')).toHaveLength(4);
    expect(html).not.toMatch(/NaN|Infinity/);
  });

  test('the ones in use not read leave a dash too, and are named', () => {
    const html = page(chosen({ use: 'off' }, on, [1, 2], { windows: [] }));
    expect(poolRow(html)).toContain('— 0 of 1 read Not read yet: b•••');
    expect(html).not.toMatch(/NaN|Infinity/);
  });

  test('a window that only a disabled account reports has a dash, and names who is not read', () => {
    const unread = { ...on, windows: [] };
    const gone = { reason: 'disabled', unavailable: true };
    const html = page(chosen(unread, { use: 'off' }, [1, 1], gone));
    expect(poolRow(html)).toContain('1 of 1 accounts in use');
    expect(poolRow(html)).toContain('— 0 of 1 read Not read yet: a•••');
    expect(html).not.toMatch(/NaN|Infinity|0 of 0/);
  });

  test('disabled accounts alone give dashes and no count of those in use', () => {
    const gone = { use: 'on', reason: 'disabled', unavailable: true };
    const html = page(chosen(gone, { use: 'off' }, [0, 0], gone));
    expect(poolRow(html)).toContain('Mean used 2 accounts —');
    expect(poolRow(html)).not.toMatch(/%|read|in use/);
    expect(html).not.toMatch(/NaN|Infinity|0 of 0/);
  });

  test('with nobody off, only the way to Settings is there', () => {
    const plainPage = render({ onOpenSettings: () => {} });
    const without = (label: string) => new RegExp(`<button[^>]*>${label}.*?</button>`, 'g');
    expect(plainPage).not.toMatch(/accounts in use|data-unused|class="limit"/);
    expect(plainPage).toContain('2 accounts');
    expect(
      plainPage
        .replace(without('Choose accounts'), '')
        .replace(without('Edit extra usage permissions'), '')
    ).toBe(render());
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

    test("each provider's link opens Settings and changes nothing itself", async () => {
      const opened: unknown[] = [];
      const { host, run, unmount } = await mount(
        createElement(QuotaLedgerView, { ...baseProps, onOpenSettings: (to) => opened.push(to) })
      );
      const links = [...host.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Choose accounts'
      );
      expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
        'Choose accounts · Claude',
        'Choose accounts · Codex',
      ]);
      await run(() => links[0].click());
      await run(() => links[1].click());
      expect(opened).toEqual([{ accounts: 'claude' }, { accounts: 'codex' }]);
      unmount();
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
    expect(idle).toContain('0%');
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

  test("an account's extra usage says its age only when it is not the row's", () => {
    const line = (minutes: number, stale = false) => {
      const markup = variant((raw) => {
        const bob = bobOf(raw);
        for (const w of bob.windows as Record<string, unknown>[])
          w.observed_at = new Date(NOW_MS - 2 * 60_000).toISOString();
        bob.extra_usage = {
          enabled: 'no',
          left: 'unknown',
          reason_code: 'extra_usage_off',
          read_at: new Date(NOW_MS - minutes * 60_000).toISOString(),
          stale,
        };
      });
      expect(ages(markup)).toContain('Updated 2\u00a0min ago');
      const start = markup.indexOf('class="extraReading"');
      return markup.slice(start, markup.indexOf('</div>', start));
    };
    expect(line(2)).toContain('Off');
    expect(line(2)).not.toContain('Updated');
    expect(line(9)).toContain('Updated 9\u00a0min ago');
    expect(line(2, true)).toContain('Updated 2\u00a0min ago');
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
    expect(markup).toContain(`>Weekly </span>37%${staleMark}`);
    expect(markup).toContain('<strong>69%</strong><span>2 of 2 read · Stale');
    expect(ages(markup)).toContain('Stale Updated 30\u00a0min ago');
    expect(markup).toContain('>Reset estimated · ≤ 4\u00a0min<');
    expect(markup).toContain('Reported use fell to 0%.');
    expect(markup).toContain('Awaiting confirmation.');
  });

  test('a reading switches from hours to days at 24 hours', () => {
    expect(weeklyWith({ observed_at: '2026-10-03T00:00:01Z' })).toContain(
      'Updated 23\u00a0hours\u00a0ago'
    );
    expect(weeklyWith({ observed_at: '2026-10-03T00:00:00Z' })).toContain(
      'Updated 1\u00a0day\u00a0ago'
    );
  });

  test('a fresh week awaiting confirmation keeps its figure without a stale marker', () => {
    const markup = weeklyWith({ ...scoped, coverage: 'confirming', confirming });
    // The countdown beside the figure says it; the line below adds nothing.
    expect(ages(markup)).not.toContain('Confirming');
    expect(ages(markup)).not.toContain('Stale');
    expect(markup).toContain('>Weekly </span>37%</span>');
    expect(markup).toContain('>Reset estimated · ≤ 4\u00a0min<');
  });

  test('stale coverage and the older stale flag both mark the visible and spoken figure', () => {
    for (const fields of [{ coverage: 'stale' }, { stale: true }]) {
      const markup = weeklyWith({ ...scoped, ...fields });
      expect(markup).toContain(`>Weekly </span>37%${staleMark}`);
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
    expect(markup).toContain('>Weekly </span>37%<');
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
