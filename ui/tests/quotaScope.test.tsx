import { App } from '@/App';
import { submitKey } from '@/services/api';
import { mount, withDom } from './setup/dom';

import { beforeAll, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import { normalizeQuotaPilotSnapshot } from '@/services/api/quotaPilot';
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

function ledger(credentials: unknown[]) {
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
      showEmails={false}
      onShowEmailsChange={() => {}}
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

test('a shared reading counts once, with unread seats outside the mean', () => {
  const seat = (id: string, scope: string, remaining?: number) => ({
    id,
    label: id,
    plan: 'Max',
    windows: [{ kind: '7d', scope, remaining, coverage: 'measured', duration_seconds: 604800 }],
  });
  const rows = [seat('A', 'one', 0), seat('B', 'one', 0), seat('C', 'two', 0.5), seat('D', 'three')];
  const page = ledger([...rows, { ...rows[2], id: 'E', same_as: 'C' }]);
  expect(page).toContain('75%');
  expect(page).toContain('2 of 3 read');
  expect(page).not.toContain('250%');
  expect(ledger([rows[0], { ...rows[2], plan: 'Team' }])).toContain('Different plans');
});

withDom();

test('Ledger to activity to Forecast keeps the selected limit and returns without storing identity', async () => {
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
    await click('Forecast · Codex · 30-day');
    expect(page.host.textContent).toContain('38% left');
    expect(page.host.textContent).toContain('No history for this limit');
    expect(page.host.textContent).not.toContain('Weekly quota left');
    await click('Back to Usage');
    expect(page.host.querySelector('button[aria-pressed=true].lensCard')?.textContent).toContain('62%');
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
      mode: 'all', scope: 'all', range: '30d', from: NOW_MS - 30 * 86400000, to: NOW_MS,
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
