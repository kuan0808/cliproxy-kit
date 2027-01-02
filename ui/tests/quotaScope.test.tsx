import { App } from '@/App';
import { submitKey } from '@/services/api';
import { mount, withDom } from './setup/dom';

import { beforeAll, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import {
  normalizeQuotaPilotModelView,
  normalizeQuotaPilotSnapshot,
} from '@/services/api/quotaPilot';
import { buildLedgerPick } from '@/features/quota/pickModel';
import { rawModelView } from './fixtures/quotaPilotModelView';
import { QuotaLedgerView } from '@/features/quota/components/QuotaLedger';
import { NOW_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const [alice] = rawSnapshot.providers.claude.credentials;
const extra = {
  enabled: 'on',
  left: 'some',
  reason_code: 'extra_usage_some_left',
  read_at: rawSnapshot.generated_at,
  amounts: { currency: 'USD', monthly_limit: 5000, used_credits: 1250, remaining: 3750 },
};

function ledger(credentials: unknown[], showEmails = false) {
  const snapshot = normalizeQuotaPilotSnapshot({
    ...rawSnapshot,
    providers: { claude: { credentials } },
  })!;
  return renderToStaticMarkup(
    <QuotaLedgerView
      snapshot={{ status: 'live', snapshot, failure: null }}
      tab="claude"
      search=""
      resolvedTheme="light"
      showEmails={showEmails}
      now={NOW_MS}
    />
  );
}

test('monthly facts beside included quota before preview, one per seat', () => {
  const markup = ledger([
    { ...alice, extra_usage: extra },
    { ...alice, id: 'second', same_as: alice.id },
  ]);
  for (const amount of ['50.00', '12.50', '37.50'])
    expect(markup.split('USD ' + amount)).toHaveLength(2);
  expect(markup).not.toContain(alice.email);
});

test('a second sign-in names the counted one by its own label, whatever their rank', async () => {
  // The counted sign-in ranks first; by id it comes second.
  const twins = [
    { ...alice, id: 'claude-2.json', label: 'shar•••2', email: 'shared@example.com' },
    {
      ...alice, id: 'claude-1.json', label: 'shar•••', email: 'shared@example.com',
      same_as: 'claude-2.json',
    },
  ];
  const words = {
    en: 'Same account as shar•••2',
    'zh-TW': '與 shar•••2 是同一個帳號',
    'zh-CN': '与 shar•••2 是同一个账号',
    ru: 'Тот же аккаунт, что shar•••2',
  };
  try {
    for (const [locale, note] of Object.entries(words)) {
      await i18n.changeLanguage(locale);
      const markup = ledger(twins);
      expect(markup.split(note)).toHaveLength(2);
      expect(markup).toContain(`title="shar•••2">${note}</span>`);
      expect(markup).not.toContain('title="•••"');
      expect(markup).not.toContain('claude-1.json');
      expect(markup).not.toContain('claude-2.json');
      expect(markup).not.toContain('shared@example.com');
    }
    await i18n.changeLanguage('en');
    expect(ledger(twins, true)).toContain(
      'title="claude-2.json">Same account as claude-2.json</span>'
    );
    // Two sign-ins the proxy labels alike are told apart by id order.
    const alike = twins.map((cred) => ({ ...cred, label: 'shar•••' }));
    expect(ledger(alike)).toContain('Same account as shar••• #2');
  } finally {
    await i18n.changeLanguage('en');
  }
});

test('with a model preview open, a second sign-in still names the counted one by its label', () => {
  const [, bob] = rawSnapshot.providers.claude.credentials;
  const snapshot = normalizeQuotaPilotSnapshot({
    ...rawSnapshot,
    providers: {
      claude: {
        models: ['claude-fable-5-2'],
        credentials: [{ ...alice }, { ...bob, same_as: alice.id }],
      },
    },
  })!;
  const pick = buildLedgerPick(normalizeQuotaPilotModelView(rawModelView)!);
  // The preview lists b first; b is the second sign-in of a's account.
  expect(pick.order.slice(0, 2)).toEqual([bob.id, alice.id]);
  const markup = renderToStaticMarkup(
    <QuotaLedgerView
      snapshot={{ status: 'live', snapshot, failure: null }}
      tab="claude"
      search=""
      resolvedTheme="light"
      showEmails={false}
      now={NOW_MS}
      pick={{ status: 'live', pick, failure: null }}
    />
  );
  const rows = [...markup.matchAll(/class="identity">([^<]+)</g)].map((m) => m[1]);
  expect(rows).toEqual(['b•••', 'a•••']);
  expect(markup).toContain('title="a•••">Same account as a•••</span>');
  expect(markup).not.toContain('Same account as b•••');
});

test('a shared reading counts once and unread accounts stay named', () => {
  const seat = (id: string, scope: string, remaining?: number) => ({
    id,
    label: id,
    plan: 'Max',
    windows: [{ kind: '7d', scope, remaining, coverage: 'measured', duration_seconds: 604800 }],
  });
  const rows = [seat('A', 'one', 0), seat('B', 'one', 0), seat('C', 'two', 0.5), seat('D', 'three')];
  const page = ledger([...rows, { ...rows[2], id: 'E', same_as: 'C' }]);
  expect(page).toContain('<strong>50%</strong><span class="capacity">/ 300%</span>');
  expect(page).toContain('Not read yet: D');
  expect(page).not.toContain('250%');
  expect(ledger([rows[0], { ...rows[2], plan: 'Team' }])).toContain('/ 200%');
});

withDom();

test('Ledger to activity keeps the selected limit and returns without storing identity', async () => {
  const original = globalThis.fetch;
  localStorage.clear();
  submitKey('fixture');
  const calls: URL[] = [];
  const id = 'private-person@example.com.json';
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input, 'http://localhost');
    calls.push(url);
    if (url.pathname.endsWith('/snapshot')) return Response.json({
      ...rawSnapshot,
      providers: {
        codex: {
          credentials: [{
            id, label: 'p•••', email: 'private-person@example.com',
            windows: [
              { kind: '7d', remaining: 0.93 },
              { kind: '30d', remaining: 0.38, reset_at: '2026-10-24T12:00:00Z' },
            ],
          }],
        },
      },
    });
    if (url.pathname.endsWith('/usage')) return Response.json({
      mode: 'account', scope: id, range: url.searchParams.get('range'),
      from: NOW_MS - 7 * 86400000, to: NOW_MS,
      providers: [{ provider: 'codex', accounts: [{ id, label: 'p•••' }] }],
      projects: [], attempts: { total: 7, failed: 1 },
    });
    return Response.json({
      range: '7d', from: NOW_MS - 7 * 86400000, to: NOW_MS, until: NOW_MS + 7 * 86400000,
      providers: [{ provider: 'codex', views: [{ kind: '7d', accounts: [], paces: [] }] }],
    });
  }) as unknown as typeof fetch;
  const page = await mount(<App />);
  const click = async (name: string) => {
    const button = [...page.host.querySelectorAll('button')].find(
      (b) => (b.getAttribute('aria-label') || b.textContent) === name
    );
    expect(button, name).toBeDefined();
    await page.run(() => button!.click());
  };
  try {
    await click('Usage · p••• · 30-day');
    const query = calls.find((url) => url.pathname.endsWith('/usage'))!.searchParams;
    expect(query.get('account')).toBe(id);
    expect(query.get('range')).toBe('7d');
    expect(page.host.textContent).toContain('7 attempts · 1 failed · 6 replies');
    expect(page.host.textContent).toContain('10/4');
    await click('30 days');
    expect(page.host.textContent).not.toContain('Forecast · Codex');
    const lens = page.host.querySelector('button[aria-pressed=true].lensCard');
    expect(lens?.querySelector('.lensUsed')?.textContent).toBe('Used 62%');
    expect([...page.host.querySelectorAll('button[aria-pressed=true]')].some(
      (b) => b.textContent === '30 days'
    )).toBe(true);
    await click('Back to Ledger');
    expect(page.host.querySelector('#view-ledger')?.getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem('quota-pilot.uiState') ?? '').not.toContain('private-person');
    expect(JSON.stringify(history.state)).not.toContain('private-person');
    expect(page.host.textContent).not.toContain('private-person');
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

test('Refresh keeps the keyboard focus while it reads, and reads once', async () => {
  const original = globalThis.fetch;
  localStorage.clear();
  submitKey('fixture');
  let reads = 0;
  let done = () => {};
  globalThis.fetch = (async (input: string) => {
    if (!input.includes('/refresh')) return Response.json(rawSnapshot);
    reads++;
    await new Promise<void>((resolve) => (done = resolve));
    return Response.json({ read: 1, failed: [], complete: true });
  }) as unknown as typeof fetch;
  const page = await mount(<App />);
  const refresh = [...page.host.querySelectorAll('button')].find((b) => b.textContent === 'Refresh')!;
  try {
    refresh.focus();
    await page.run(() => refresh.click());
    // A browser takes the focus off a control that is disabled.
    expect(refresh.disabled).toBe(false);
    expect(refresh.getAttribute('aria-disabled')).toBe('true');
    await page.run(() => refresh.click());
    expect(reads).toBe(1);
    await page.run(() => done());
    expect(refresh.hasAttribute('aria-disabled')).toBe(false);
    expect(document.activeElement).toBe(refresh);
    await page.run(() => refresh.click());
    expect(reads).toBe(2);
    await page.run(() => done());
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

test('the Ledger counts all sessions once, even for blocked or paused accounts', async () => {
  const original = globalThis.fetch;
  localStorage.clear();
  submitKey('fixture');
  const [first, second] = rawSnapshot.providers.claude.credentials;
  const rest = { until: '2099-01-01T00:00:00Z', moments: 2 };
  const all = ['1 account unavailable', '1 account resting'];
  const top = async (a: string, b: string) => {
    const credentials = [
      { ...first, use: a },
      { ...second, use: b, sessions: 1, rest },
    ];
    globalThis.fetch = (async () =>
      Response.json({
        ...rawSnapshot,
        providers: { claude: { credentials } },
      })) as unknown as typeof fetch;
    const page = await mount(<App />);
    const said = page.host.querySelector('header')!.textContent!;
    page.unmount();
    const count = i18n.resolvedLanguage === 'zh-TW' ? /3 個對話/g : /3 sessions/g;
    expect(said.match(count)).toHaveLength(1);
    return all.filter((words) => said.includes(words));
  };
  try {
    expect(await top('on', 'on')).toEqual(all);
    expect(await top('lent', 'filling')).toEqual(all);
    expect(await top('off', 'on')).toEqual([all[1]]);
    expect(await top('on', 'new')).toEqual([all[0]]);
    expect(await top('off', 'off')).toEqual([]);
    await i18n.changeLanguage('zh-TW');
    await top('on', 'on');
  } finally {
    await i18n.changeLanguage('en');
    globalThis.fetch = original;
  }
});

test('a failed refresh is said until a later read succeeds or the key changes', async () => {
  const original = globalThis.fetch;
  localStorage.clear();
  submitKey('fixture');
  let down = false;
  globalThis.fetch = (async (input: string) => {
    if (input.includes('/refresh') || (down && input.includes('/snapshot')))
      return Response.json({ error: 'unavailable' }, { status: 503 });
    return Response.json(rawSnapshot);
  }) as unknown as typeof fetch;
  const page = await mount(<App />);
  const failed = () => page.host.textContent!.includes('Couldn’t refresh. Try again.');
  const press = () =>
    page.run(() =>
      [...page.host.querySelectorAll('button')].find((b) => b.textContent === 'Refresh')!.click()
    );
  /** The next read of the page's readings, as every 15 seconds. */
  const poll = () => page.run(() => document.dispatchEvent(new Event('visibilitychange')));
  try {
    // The refresh reads the page again at once, which says nothing about the refresh.
    await press();
    expect(failed()).toBe(true);
    await poll();
    expect(failed()).toBe(false);
    // While the proxy fails, no read takes the words away.
    down = true;
    await press();
    await poll();
    expect(failed()).toBe(true);
    down = false;
    await poll();
    expect(failed()).toBe(false);
    down = true;
    await press();
    expect(failed()).toBe(true);
    await page.run(() => submitKey('another'));
    expect(failed()).toBe(false);
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

test("another account picked after a 30-day link reads that account's week, not 30 days", async () => {
  const original = globalThis.fetch;
  localStorage.clear();
  submitKey('fixture');
  const calls: URL[] = [];
  const thirty = 'codex-thirty.json';
  const weekly = 'codex-weekly.json';
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input, 'http://localhost');
    calls.push(url);
    if (url.pathname.endsWith('/snapshot')) return Response.json({
      ...rawSnapshot,
      providers: {
        codex: {
          credentials: [
            { id: thirty, label: 'p•••', windows: [
              { kind: '7d', remaining: 0.93 },
              { kind: '30d', remaining: 0.38 },
            ] },
            { id: weekly, label: 'q•••', windows: [
              { kind: '5h', remaining: 0.8 },
              { kind: '7d', remaining: 0.6 },
            ] },
          ],
        },
      },
    });
    if (url.pathname.endsWith('/usage')) {
      const scope = url.searchParams.get('account') ?? '';
      return Response.json({
        mode: 'account', scope, range: url.searchParams.get('range'),
        from: NOW_MS - 7 * 86400000, to: NOW_MS,
        providers: [{ provider: 'codex', accounts: [
          { id: thirty, provider: 'codex', label: 'p•••' },
          { id: weekly, provider: 'codex', label: 'q•••' },
        ] }],
        projects: [], attempts: { total: 2, failed: 0 },
      });
    }
    return Response.json({
      range: '7d', from: NOW_MS - 7 * 86400000, to: NOW_MS, until: NOW_MS + 7 * 86400000,
      providers: [{ provider: 'codex', views: [{ kind: '7d', accounts: [], paces: [] }] }],
    });
  }) as unknown as typeof fetch;
  const page = await mount(<App />);
  const click = async (name: string) => {
    const button = [...page.host.querySelectorAll('button')].find(
      (b) => (b.getAttribute('aria-label') || b.textContent) === name
    );
    expect(button, name).toBeDefined();
    await page.run(() => button!.click());
  };
  const lastUsage = () => {
    const usage = calls.filter((url) => url.pathname.endsWith('/usage'));
    return usage[usage.length - 1].searchParams;
  };
  try {
    await click('Usage · p••• · 30-day');
    expect(lastUsage().get('account')).toBe(thirty);
    expect(page.host.textContent).toContain('No history for this limit');
    await click('q•••');
    expect(lastUsage().get('account')).toBe(weekly);
    expect(lastUsage().get('range')).toBe('week');
    expect(page.host.textContent).not.toContain('No history for this limit');
    expect(page.host.querySelector('button[aria-pressed=true].lensCard')?.textContent).toContain(
      'Weekly'
    );
    await click('Back to Ledger');
    expect(page.host.querySelector('#view-ledger')?.getAttribute('aria-pressed')).toBe('true');
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

test('an account without a weekly limit opens on the limit it has', async () => {
  const original = globalThis.fetch;
  localStorage.clear();
  submitKey('fixture');
  const calls: URL[] = [];
  const [alice] = rawSnapshot.providers.claude.credentials;
  const monthly = 'codex-monthly.json';
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input, 'http://localhost');
    calls.push(url);
    if (url.pathname.endsWith('/snapshot')) return Response.json({
      ...rawSnapshot,
      providers: {
        claude: { credentials: [alice] },
        codex: { credentials: [
          { id: monthly, label: 'm•••', windows: [{ kind: '30d', remaining: 0.38 }], absent: ['5h', '7d'] },
        ] },
      },
    });
    if (url.pathname.endsWith('/usage')) return Response.json({
      mode: 'account', scope: url.searchParams.get('account') ?? '',
      range: url.searchParams.get('range'), from: NOW_MS - 7 * 86400000, to: NOW_MS,
      providers: [
        { provider: 'claude', accounts: [{ id: alice.id, provider: 'claude', label: alice.label }] },
        { provider: 'codex', accounts: [{ id: monthly, provider: 'codex', label: 'm•••' }] },
      ],
      projects: [], attempts: { total: 2, failed: 0 },
    });
    return Response.json({
      range: '7d', from: NOW_MS - 7 * 86400000, to: NOW_MS, until: NOW_MS + 7 * 86400000, providers: [],
    });
  }) as unknown as typeof fetch;
  const page = await mount(<App />);
  const click = async (match: (b: HTMLButtonElement) => boolean, name: string) => {
    const button = [...page.host.querySelectorAll('button')].find(match);
    expect(button, name).toBeDefined();
    await page.run(() => button!.click());
  };
  try {
    await click((b) => b.id === 'view-usage', 'the Usage tab');
    await click((b) => /^All\s*\(\d+\)$/.test(b.textContent ?? ''), 'the All filter');
    await click((b) => b.matches('.scopeChip') && b.textContent === 'm•••', 'the Codex account');
    const chosen = page.host.querySelector('button[aria-pressed=true].lensCard');
    expect(chosen?.textContent).toContain('30-day');
    expect(page.host.textContent).toContain('No history for this limit');
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

test('leaving a drill-down through a view or provider tab drops its Back link, not its history', async () => {
  const original = globalThis.fetch;
  localStorage.clear();
  submitKey('fixture');
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname.endsWith('/snapshot')) return Response.json(rawSnapshot);
    if (url.pathname.endsWith('/usage')) return Response.json({
      mode: 'provider', scope: 'provider:claude', range: url.searchParams.get('range'),
      from: NOW_MS - 7 * 86400000, to: NOW_MS,
      providers: [{ provider: 'claude', accounts: [] }],
      projects: [], attempts: { total: 0, failed: 0 },
    });
    return Response.json({
      range: '7d', from: NOW_MS - 7 * 86400000, to: NOW_MS, until: NOW_MS + 7 * 86400000,
      providers: [],
    });
  }) as unknown as typeof fetch;
  const page = await mount(<App />);
  const buttons = () => [...page.host.querySelectorAll('button')];
  const click = async (match: (b: HTMLButtonElement) => boolean, name: string) => {
    const button = buttons().find(match);
    expect(button, name).toBeDefined();
    await page.run(() => button!.click());
  };
  const drill = () =>
    click((b) => (b.getAttribute('aria-label') ?? '').startsWith('Usage · '), 'a Usage link');
  const back = () =>
    buttons()
      .map((b) => b.textContent ?? '')
      .filter((text) => text.startsWith('Back to '));
  const pressed = () => page.host.querySelector('[id^="view-"][aria-pressed=true]')?.id;
  try {
    await drill();
    expect(pressed()).toBe('view-usage');
    expect(back()).toEqual(['Back to Ledger']);
    await click((b) => b.id === 'view-ledger', 'the Ledger tab');
    expect(back()).toEqual([]);
    await page.run(() => history.back());
    expect(pressed()).toBe('view-ledger');
    expect(back()).toEqual([]);

    await drill();
    expect(back()).toEqual(['Back to Ledger']);
    await click((b) => /^Codex\b/.test(b.textContent ?? ''), 'the Codex tab');
    expect(back()).toEqual([]);
    await page.run(() => history.back());
    expect(pressed()).toBe('view-ledger');
    expect(
      page.host.querySelector('[aria-label="Provider"] button[aria-pressed=true]')?.textContent
    ).toStartWith('All');
    expect(back()).toEqual([]);
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

test('after browser Back and Forward, the next drill-down returns on the first Back click', async () => {
  const original = globalThis.fetch;
  localStorage.clear();
  submitKey('fixture');
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname.endsWith('/snapshot')) return Response.json(rawSnapshot);
    if (url.pathname.endsWith('/usage')) return Response.json({
      mode: 'provider', scope: 'provider:claude', range: url.searchParams.get('range'),
      from: NOW_MS - 7 * 86400000, to: NOW_MS,
      providers: [{ provider: 'claude', accounts: [] }],
      projects: [], attempts: { total: 0, failed: 0 },
    });
    return Response.json({
      range: '7d', from: NOW_MS - 7 * 86400000, to: NOW_MS, until: NOW_MS + 7 * 86400000,
      providers: [],
    });
  }) as unknown as typeof fetch;
  const page = await mount(<App />);
  const buttons = () => [...page.host.querySelectorAll('button')];
  const drill = async () => {
    const link = buttons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Usage · '));
    expect(link, 'a Usage link').toBeDefined();
    await page.run(() => link!.click());
  };
  const back = () => buttons().filter((b) => (b.textContent ?? '').startsWith('Back to '));
  const pressed = () => page.host.querySelector('[id^="view-"][aria-pressed=true]')?.id;
  try {
    await drill();
    expect(pressed()).toBe('view-usage');
    await page.run(() => history.back());
    expect(pressed()).toBe('view-ledger');
    await page.run(() => history.forward());
    expect(pressed()).toBe('view-ledger');
    expect(back()).toHaveLength(0);

    await drill();
    expect(pressed()).toBe('view-usage');
    expect(back().map((b) => b.textContent)).toEqual(['Back to Ledger']);
    await page.run(() => back()[0].click());
    expect(pressed()).toBe('view-ledger');
    expect(back()).toHaveLength(0);
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

/**
 * Claude with two accounts and Codex with one, mounted on the whole page. With `removed`, the
 * usage log still holds a Codex account the proxy no longer serves. With `twin`, Claude's second
 * sign-in is alice's account again, which the usage report does not list apart.
 */
async function mountOneCodexAccount({ removed = false, twin = false, references = false } = {}) {
  localStorage.clear();
  submitKey('fixture');
  const calls: URL[] = [];
  const [, bob] = rawSnapshot.providers.claude.credentials;
  const [carol] = rawSnapshot.providers.codex.credentials;
  const snapshot = twin
    ? {
        ...rawSnapshot,
        providers: {
          ...rawSnapshot.providers,
          claude: {
            ...rawSnapshot.providers.claude,
            credentials: [
              alice,
              { ...alice, id: 'claude-alice-2.json', label: 'a•••2', same_as: alice.id },
            ],
          },
        },
      }
    : rawSnapshot;
  if (references) {
    const named = Object.entries(snapshot.providers).map(([provider, view]) => [
      provider,
      {
        ...view,
        credentials: view.credentials.map((c) => ({ ...c, reference: 'acc_' + c.auth_index })),
      },
    ]);
    Object.assign(snapshot, { providers: Object.fromEntries(named) });
  }
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input, 'http://localhost');
    calls.push(url);
    if (url.pathname.endsWith('/snapshot')) return Response.json(snapshot);
    if (url.pathname.endsWith('/usage')) return Response.json({
      mode: url.searchParams.has('account') ? 'account' : 'provider',
      scope: url.searchParams.get('account') ?? 'provider:codex',
      range: url.searchParams.get('range'),
      from: NOW_MS - 7 * 86400000, to: NOW_MS,
      providers: [
        { provider: 'claude', accounts: [
          { id: alice.id, provider: 'claude', label: alice.label },
          ...(twin ? [] : [{ id: bob.id, provider: 'claude', label: bob.label }]),
        ] },
        { provider: 'codex', accounts: [
          { id: carol.id, provider: 'codex', label: carol.label },
          ...(removed
            ? [{ id: 'codex-gone.json', provider: 'codex', label: 'g•••', off_proxy: true }]
            : []),
        ] },
      ],
      projects: [], attempts: { total: 0, failed: 0 },
    });
    return Response.json({
      range: '7d', from: NOW_MS - 7 * 86400000, to: NOW_MS, until: NOW_MS + 7 * 86400000,
      providers: ['claude', 'codex'].map((provider) => ({
        provider, views: [{ kind: '7d', accounts: [], paces: [] }],
      })),
    });
  }) as unknown as typeof fetch;
  const page = await mount(<App />);
  const lastUsage = () => {
    const usage = calls.filter((url) => url.pathname.endsWith('/usage'));
    return usage[usage.length - 1]?.searchParams;
  };
  return {
    page,
    carol,
    click: async (match: (b: HTMLButtonElement) => boolean, name: string) => {
      const button = [...page.host.querySelectorAll('button')].find(match);
      expect(button, name).toBeDefined();
      await page.run(() => button!.click());
    },
    lastAccount: () => lastUsage()?.get('account'),
    lastRange: () => lastUsage()?.get('range'),
    calls,
    pressedScopes: (host = page.host) =>
      [
        ...host.querySelectorAll(
          '[role=group][aria-label="Whose usage"] button[aria-pressed=true]'
        ),
      ].map((b) => b.textContent),
  };
}

test('Usage starts on Claude without changing All on Ledger, Forecast or reload', async () => {
  const original = globalThis.fetch;
  const { page, click } = await mountOneCodexAccount();
  const active = (host: HTMLElement) =>
    host.querySelector('[aria-label="Provider"] button[aria-pressed=true]')?.textContent;
  try {
    expect(active(page.host)).toStartWith('All');
    await click((b) => b.id === 'view-usage', 'Usage');
    expect(active(page.host)).toStartWith('Claude');
    await click((b) => b.id === 'view-forecast', 'Forecast');
    expect(active(page.host)).toStartWith('All');
    await click((b) => b.id === 'view-ledger', 'Ledger');
    expect(active(page.host)).toStartWith('All');
    page.unmount();
    const reloaded = await mount(<App />);
    try {
      expect(active(reloaded.host)).toStartWith('All');
    } finally {
      reloaded.unmount();
    }
  } finally {
    if (page.host.isConnected) page.unmount();
    globalThis.fetch = original;
  }
});

test('a reload brings back the accounts Usage showed, All included, without storing who they are', async () => {
  const original = globalThis.fetch;
  const [, bob] = rawSnapshot.providers.claude.credentials;
  const first = await mountOneCodexAccount({ references: true });
  let { page } = first;
  const { carol, lastAccount, lastRange, pressedScopes } = first;
  const tab = () =>
    page.host.querySelector('[aria-label="Provider"] button[aria-pressed=true]')?.textContent;
  const click = async (match: (b: HTMLButtonElement) => boolean, name: string) => {
    const button = [...page.host.querySelectorAll('button')].find(match);
    expect(button, name).toBeDefined();
    await page.run(() => button!.click());
  };
  const all = (b: HTMLButtonElement) => /^All\s*\(\d+\)$/.test(b.textContent ?? '');
  const chip = (label: string) => (b: HTMLButtonElement) =>
    b.matches('.scopeChip') && b.textContent === label;
  const reload = async () => {
    const before = [tab(), lastAccount(), lastRange(), pressedScopes(page.host)];
    page.unmount();
    first.calls.length = 0;
    page = await mount(<App />);
    expect([tab(), lastAccount(), lastRange(), pressedScopes(page.host)]).toEqual(before);
    expect(localStorage.getItem('quota-pilot.uiState')).not.toMatch(/example\.com|\.json|•/);
  };
  try {
    await click((b) => b.id === 'view-usage', 'Usage');
    expect(tab()).toStartWith('Claude');
    await reload();
    await click(chip(bob.label), "bob's chip");
    expect(lastAccount()).toBe(bob.id);
    await reload();
    await click((b) => b.matches('.lensCard') && /^5-hour/.test(b.textContent ?? ''), '5-hour');
    await reload();
    await click(all, 'the All filter');
    expect(tab()).toStartWith('All');
    await reload();
    await click(chip(carol.label), "carol's chip");
    expect(lastAccount()).toBe(carol.id);
    await reload();
    // The filter every view shares is still the one picked.
    await click((b) => b.id === 'view-ledger', 'Ledger');
    expect(tab()).toStartWith('All');
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

test("a Ledger meter opens the account's current window despite a saved period", async () => {
  const original = globalThis.fetch;
  const { page, carol, click, lastAccount, lastRange, pressedScopes } = await mountOneCodexAccount();
  try {
    await click((b) => b.id === 'view-usage', 'Usage');
    await click((b) => b.textContent === '30 days', '30 days');
    expect(lastRange()).toBe('30d');
    await click((b) => b.id === 'view-ledger', 'the Ledger tab');
    await click(
      (b) => (b.getAttribute('aria-label') ?? '').startsWith('Usage · c••• · '),
      "the Codex card's Usage link"
    );
    expect(lastAccount()).toBe(carol.id);
    expect(lastRange()).toBe('week');
    expect(pressedScopes()).toEqual([carol.label]);
    expect(JSON.stringify(history.state)).not.toContain('carol');
    expect(localStorage.getItem('quota-pilot.uiState') ?? '').not.toContain('carol');
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

for (const pick of ['window card', 'account chip']) {
  test(`under All providers, the ${pick} keeps the period and selects the sole account`, async () => {
    const original = globalThis.fetch;
    const { page, carol, click, lastAccount, lastRange, pressedScopes } = await mountOneCodexAccount();
    try {
      await click((b) => b.id === 'view-usage', 'the Usage tab');
      await click((b) => /^All\s*\(\d+\)$/.test(b.textContent ?? ''), 'the All filter');
      await click((b) => b.textContent === '30 days', '30 days');
      expect(pressedScopes()).toEqual([]);
      await click(
        (b) =>
          pick === 'window card'
            ? b.matches('.lensCard') && (b.textContent ?? '').startsWith('Codex ')
            : b.matches('.scopeChip') && b.textContent === carol.label,
        `the Codex ${pick}`
      );
      expect(lastAccount()).toBe(carol.id);
      expect(lastRange()).toBe('30d');
      expect(pressedScopes()).toEqual([carol.label]);
    } finally {
      page.unmount();
      globalThis.fetch = original;
    }
  });
}

test("a provider total that holds a removed account's usage stays selectable", async () => {
  const original = globalThis.fetch;
  const { page, carol, click, lastAccount, pressedScopes } = await mountOneCodexAccount({ removed: true });
  try {
    await click((b) => b.id === 'view-usage', 'the Usage tab');
    await click((b) => /^All\s*\(\d+\)$/.test(b.textContent ?? ''), 'the All filter');
    await click(
      (b) => b.matches('.lensCard') && (b.textContent ?? '').startsWith('Codex '),
      'the Codex window card'
    );
    expect(lastAccount()).toBe('provider:codex');
    expect(pressedScopes()).toEqual(['Total']);
    await click((b) => b.textContent === carol.label, "carol's chip");
    expect(pressedScopes()).toEqual([carol.label]);
    await click((b) => b.matches('.scopeChip') && b.textContent === 'Total', 'the Codex total chip');
    expect(lastAccount()).toBe('provider:codex');
    expect(pressedScopes()).toEqual(['Total']);
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

test("one account signed in twice opens Usage on that account's chip", async () => {
  const original = globalThis.fetch;
  const { page, click, lastAccount, pressedScopes } = await mountOneCodexAccount({ twin: true });
  try {
    await click((b) => b.id === 'view-ledger', 'the Ledger tab');
    await click(
      (b) => (b.getAttribute('aria-label') ?? '').startsWith('Usage · a••• · '),
      "the Claude card's Usage link"
    );
    expect(lastAccount()).toBe(alice.id);
    expect(pressedScopes()).toEqual([alice.label]);
    await click((b) => /^Claude\b/.test(b.textContent ?? ''), 'the Claude tab');
    await click((b) => b.id === 'view-ledger', 'the Ledger tab');
    await click((b) => b.id === 'view-usage', 'the Usage tab');
    expect(lastAccount()).toBe(alice.id);
    expect(pressedScopes()).toEqual([alice.label]);
  } finally {
    page.unmount();
    globalThis.fetch = original;
  }
});

test('a transfer opens the matching session past the preview, retaining its range on return', async () => {
  const original = globalThis.fetch;
  localStorage.clear();
  localStorage.setItem('quota-pilot.uiState', JSON.stringify({
    view: 'usage', usageView: 'crossing', usagePeriod: '30d', tab: 'codex',
  }));
  submitKey('fixture');
  const calls: URL[] = [];
  const id = 'private-session-unique';
  const title = 'Compare two long identical titles without opening the wrong record';
  const sessions = Array.from({ length: 10 }, (_, i) => ({
    id: i === 9 ? id : 'other-' + i,
    title,
    last: NOW_MS - i * 60000,
    providers: ['claude', 'codex'],
    legs: i !== 9 ? [] : [
      { provider: 'claude', model: 'original', requested_model: 'original', attempts: 1 },
      { provider: 'codex', model: 'alternate', requested_model: 'original', attempts: 2,
        failed: 1, route: 'user' },
      { provider: 'claude', model: 'original', requested_model: 'original', attempts: 1 },
    ],
  }));
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input, 'http://localhost');
    calls.push(url);
    if (url.pathname.endsWith('/snapshot')) return Response.json(rawSnapshot);
    if (url.pathname.endsWith('/session')) return Response.json({
      id, title, first: NOW_MS - 720000, last: NOW_MS, attempts: { total: 4, failed: 1 },
    });
    return Response.json({
      mode: 'all', scope: 'all', range: url.searchParams.get('range'),
      from: NOW_MS - 30 * 86400000, to: NOW_MS,
      providers: ['claude', 'codex'].map((provider) => ({
        provider, accounts: [{ id: provider, label: 'a•••', provider }],
      })),
      projects: [{ name: 'sample', sessions }],
    });
  }) as unknown as typeof fetch;
  const page = await mount(<App />);
  try {
    const transfer = page.host.querySelector<HTMLButtonElement>('.sessionLink')!;
    expect(transfer.textContent).toBe(title);
    expect(page.host.querySelectorAll('ol li')).toHaveLength(3);
    expect(page.host.textContent?.match(/Requested original/g)).toHaveLength(1);
    expect(page.host.textContent).not.toContain('mean used');
    await page.run(() => transfer.click());
    const reports = calls.filter((url) => url.pathname.endsWith('/usage'));
    expect(reports[reports.length - 1].searchParams.get('range')).toBe('30d');
    const params = calls.find((url) => url.pathname.endsWith('/session'))?.searchParams;
    expect(params?.get('id')).toBe(id);
    expect(params?.get('account')).toBe('all');
    expect(params?.get('range')).toBe('30d');
    expect(page.host.querySelector('.detailHead')?.textContent).toContain('4 attempts · 1 failed · 3 replies');
    expect(page.host.querySelector('.detailHead strong')?.textContent).toBe(title);
    expect(page.host.textContent).not.toContain(id);
    expect(JSON.stringify(history.state)).not.toContain(id);
    await page.run(() => history.back());
    expect(page.host.querySelector('.sessionLink')?.textContent).toBe(title);
    expect(page.host.querySelectorAll('ol li')).toHaveLength(3);
    expect(calls[calls.length - 1]?.searchParams.get('range')).toBe('30d');
  } finally {
    page.unmount();
    globalThis.fetch = original;
    localStorage.clear();
  }
});
