import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { act, createElement } from 'react';
import i18n from '@/i18n';
import { App } from '@/App';
import { QuotaSettings } from '@/features/quota/components/QuotaSettings';
import { usePolicyEditor } from '@/features/quota/hooks/usePolicyEditor';
import { submitKey } from '@/services/api/client';
import { normalizeQuotaPilotSnapshot } from '@/services/api/quotaPilot';
import type { Effective } from '@/types/policy.gen';
import { rawModelView } from './fixtures/quotaPilotModelView';
import { DEFAULTS } from './fixtures/quotaPilotPolicy';
import { rawSnapshot } from './fixtures/quotaPilotSnapshot';
import { mount, withDom } from './setup/dom';

withDom();

const FABLE = 'claude-fable-5-2';

/** What runs: a policy with a 30% floor, beside a flat field the earlier format left. */
const running: Effective = { ...structuredClone(DEFAULTS), min_five_hour_left_percent: 30 };

const snapshot = {
  ...rawSnapshot,
  policy: {
    present: true,
    mode: 'policy',
    digest: 'd1d1d1d1d1d1',
    ignored_fields: ['min_five_hour_left_percent'],
  },
  providers: {
    ...rawSnapshot.providers,
    claude: {
      ...rawSnapshot.providers.claude,
      models: [FABLE, 'claude-opus-5-5'],
      // One session runs a replacement for Fable now.
      fallbacks: [{ from: FABLE, model: 'claude-opus-5-5', sessions: 1 }],
    },
  },
};

/**
 * Fable's decision, with each account's reference: b••• is ready and a••• reads 26% on its
 * 5-hour window, under the 30% floor (P2-2). `listed` words b•••'s place in a list.
 */
const decisionWith = (listed: boolean) => {
  const raw = structuredClone(rawModelView);
  const [alice, , bob] = raw.serving.rows as Record<string, unknown>[];
  alice.account_reference = 'acc_a';
  bob.account_reference = 'acc_b';
  delete bob.reference_reason;
  const [bobRow, aliceRow] = raw.preview.rows as Record<string, unknown>[];
  bobRow.reason_params = listed
    ? { window: '7d', order_by: 'listed', listed_position: '2', reset_at: '2026-10-10T00:00:00Z' }
    : { window: '7d', reset_at: '2026-10-10T00:00:00Z' };
  Object.assign(aliceRow, {
    reason_code: 'five_hour_low',
    reason: '5-hour quota below the floor',
    reason_params: { window: '5h', floor_percent: '30', left_percent: '26' },
  });
  delete aliceRow.back_at;
  return raw;
};

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}
let calls: Call[] = [];
const realFetch = globalThis.fetch;
/**
 * The policy status the plugin reports now, in its snapshot and its schema alike. While the four
 * flat fields run (`legacy`) no policy runs for a draft to start from.
 */
let policyStatus: Record<string, unknown> = snapshot.policy;

/** The plugin, on this machine alone: reads and the two checks answer; anything else is 404. */
const plugin = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input), 'http://lab.invalid');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  calls.push({ method, path: url.pathname, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const route = url.pathname.replace('/v0/management/quota-pilot/', '');
  if (method === 'GET' && route === 'snapshot')
    return url.searchParams.has('model')
      ? json(decisionWith(false))
      : json({ ...snapshot, policy: policyStatus });
  if (method === 'GET' && route === 'schema')
    return json({
      active:
        policyStatus.mode === 'legacy' ? policyStatus : { ...policyStatus, effective: running },
      capabilities: { options: { account_order: true, fallback_map: false }, save: false },
      defaults: { digest: 'ffff', policy: DEFAULTS },
      server: { boot_id: 'boot-1' },
    });
  if (method === 'POST' && route === 'validate') {
    const staged = Object.keys((body?.policy as Effective).fallback_map).length > 0;
    return staged
      ? json(
          {
            valid: false,
            warnings: [],
            errors: [{ path: 'policy.fallback_map', code: 'unsupported' }],
          },
          422
        )
      : json({ valid: true, warnings: [], errors: [] });
  }
  if (method === 'POST' && route === 'preview') {
    const order = (body?.policy as Effective).account_order.claude;
    return json({
      valid: true,
      warnings: [],
      errors: [],
      preview: { decision: decisionWith(order?.by === 'listed').preview },
    });
  }
  return json({ error: 'not_found' }, 404);
}) as typeof fetch;

/** Lets timers (the 250 ms checks) and the answers they wait on run. */
const settle = (ms = 400) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

const byText = (root: ParentNode, text: string, selector = 'button') =>
  [...root.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.trim() === text);
const byLabel = (root: ParentNode, label: string) =>
  root.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const choose = (select: HTMLElement | null, value: string) => {
  const element = select as HTMLSelectElement;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(element, value);
  element.dispatchEvent(new Event('change', { bubbles: true }));
};
const lastBody = (route: string) => {
  const sent = calls.filter((call) => call.path.endsWith(route));
  return sent[sent.length - 1]?.body as { policy: Effective };
};
/** Every request but a read and the two checks: what the plugin would keep. */
const writes = () =>
  calls.filter(
    (call) =>
      call.method !== 'GET' &&
      !(call.method === 'POST' && /\/quota-pilot\/(validate|preview)$/.test(call.path))
  );

beforeAll(async () => {
  await i18n.changeLanguage('en');
});
beforeEach(() => {
  calls = [];
  policyStatus = snapshot.policy;
  globalThis.fetch = plugin;
  localStorage.clear();
  submitKey('test-key');
});
afterEach(() => {
  globalThis.fetch = realFetch;
  document.body.innerHTML = '';
});

const openSettings = async () => {
  const page = await mount(createElement(App));
  await settle();
  await page.run(() => byText(document, 'Settings')!.click());
  await settle(700);
  return page;
};

describe('Settings stages, previews and writes nothing', () => {
  test('a move by button keeps focus, is announced and marks the draft everywhere (P2-7, P2-11)', async () => {
    const page = await openSettings();
    const text = () => document.body.textContent ?? '';
    expect(text()).toContain('Running: a policy, revision d1d1d1d1');
    expect(text()).toContain('The plugin settings also hold min_five_hour_left_percent');

    await page.run(() => choose(byLabel(document, 'Account order for Claude'), 'listed'));
    await settle(700);
    // The list starts as the plugin ranks the accounts now; a••• says why it is under the floor.
    expect(lastBody('validate').policy.account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_b', 'acc_a'],
    });
    expect(text()).toContain('5-hour quota below the 30% floor');

    await page.run(() => byLabel(document, 'Move b••• down')!.click());
    await settle(700);
    expect(lastBody('validate').policy.account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_a', 'acc_b'],
    });
    // b••• reached the end: focus moves to its other arrow, the one still enabled.
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Move b••• up');
    const live = document.querySelector('[aria-live="polite"][role="status"]');
    expect(live?.textContent).toBe('b••• moved to position 2 of 2.');
    expect(text()).toContain('With this draft');
    expect(text()).toContain('Running now');
    expect(byText(document, 'Settings●Draft not saved')).toBeTruthy();

    // Away from Settings the draft stays, says so, and leaving the page asks first.
    await page.run(() => byText(document, 'Ledger')!.click());
    await settle();
    expect(text()).toContain('Settings has a draft that is not saved.');
    expect(text()).toContain('The plugin settings also hold min_five_hour_left_percent');
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);

    await page.run(() => byText(document, 'Back to Settings')!.click());
    await settle(700);
    expect((byLabel(document, 'Account order for Claude') as HTMLSelectElement).value).toBe(
      'listed'
    );
    await page.run(() => byText(document, 'Discard changes')!.click());
    await settle(700);
    expect(byText(document, 'Settings●Draft not saved')).toBeFalsy();
    const after = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);

    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('dragging an item does what its arrow does', async () => {
    const page = await openSettings();
    await page.run(() => choose(byLabel(document, 'Account order for Claude'), 'listed'));
    await settle(700);
    const items = () => [
      ...document.querySelectorAll<HTMLElement>('[data-list="accounts"] ol > li'),
    ];
    const drag = (type: string, target: Element) => {
      const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(event, 'dataTransfer', {
        value: { setData: () => {}, effectAllowed: '' },
      });
      target.dispatchEvent(event);
    };
    await page.run(() => drag('dragstart', items()[0].querySelector('[draggable]')!));
    await page.run(() => drag('dragover', items()[1]));
    await page.run(() => drag('drop', items()[1]));
    await settle(700);
    expect(lastBody('validate').policy.account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_a', 'acc_b'],
    });
    expect(document.querySelector('[aria-live="polite"][role="status"]')?.textContent).toBe(
      'b••• moved to position 2 of 2.'
    );
    await page.run(() => byText(document, 'Undo')!.click());
    await settle(700);
    expect(lastBody('validate').policy.account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_b', 'acc_a'],
    });
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('the named example sets only that model’s list, staged inactive across providers (F14, P2-3)', async () => {
    const page = await openSettings();
    const text = () => document.body.textContent ?? '';
    await page.run(() => byText(document, 'No replacement')!.click());
    await settle(700);
    expect(text()).toContain('Fable 5.2 has no replacement: none is tried.');
    // Under the running policy, a route the draft's order no longer runs automatically ends.
    expect(text()).toContain(
      "1 session runs a replacement for Fable 5.2 now. This order does not run it automatically, so that route ends at the session's next request."
    );

    await page.run(() => byText(document, 'Try the Fable example')!.click());
    expect(text()).toContain('What the example would set for Fable 5.2');
    expect(text()).toContain('gpt-6.3-astra: another provider, inactive. It is skipped.');
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await settle(700);

    // The example runs Opus automatically: the session's route to Opus goes on.
    expect(text()).not.toContain('runs a replacement for Fable 5.2 now');
    const map = lastBody('validate').policy.fallback_map;
    expect(Object.keys(map)).toEqual([`claude:${FABLE}`]);
    expect(map[`claude:${FABLE}`].map((step) => `${step.provider}:${step.mode}`)).toEqual([
      'claude:auto',
      'codex:ask',
    ]);
    // The preview leaves out what this build cannot run and says so; the draft stays staged.
    expect(lastBody('preview').policy.fallback_map).toEqual({});
    expect(text()).toContain('The preview leaves out the replacement models');
    expect(text()).toContain('Staged only');
    expect(text()).not.toContain('policy.fallback_map: unsupported');
    expect(text()).toContain('Draft not saved');
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('a search marks matches and keeps every item in order (P2-8)', async () => {
    // Settings gets the page's search as it is typed; React here reads no typing, so it is given.
    const live = normalizeQuotaPilotSnapshot(snapshot)!;
    function Searched() {
      const editor = usePolicyEditor(true, 'boot-1');
      return createElement(QuotaSettings, {
        snapshot: live,
        editor,
        tab: 'all',
        search: 'acc_a',
        choice: '',
        onChoice: () => {},
      });
    }
    const page = await mount(createElement(Searched));
    await settle(700);
    await page.run(() => choose(byLabel(document, 'Account order for Claude'), 'listed'));
    await settle(700);
    const items = [...document.querySelectorAll<HTMLElement>('[data-list="accounts"] ol > li')];
    expect(items.map((item) => item.querySelector('.itemName')?.textContent)).toEqual([
      'b•••',
      'a•••',
    ]);
    expect(items.map((item) => item.hasAttribute('data-match'))).toEqual([false, true]);
    expect(document.body.textContent).toContain(
      '1 match highlighted. The whole list stays in order.'
    );
    page.unmount();
  });
});

describe('the Ledger keeps the panel’s link and gives the editor its own', () => {
  test('Settings opens from the footer and from the chosen model, beside Plugin settings', async () => {
    const page = await mount(createElement(App));
    await settle();
    expect(byText(document, 'Plugin settings›')).toBeTruthy();
    await page.run(() =>
      choose(document.querySelector('select[name="pick-model"]'), `claude|${FABLE}`)
    );
    await settle(700);
    await page.run(() => byText(document, 'Change the order for Fable 5.2 in Settings')!.click());
    await settle(700);
    expect((document.querySelector('#settings-model') as HTMLSelectElement).value).toBe(
      `claude|${FABLE}`
    );

    await page.run(() => byText(document, 'Ledger')!.click());
    await settle();
    await page.run(() => byText(document, 'Settings›')!.click());
    await settle();
    expect(document.querySelector('#settings-model')).toBeTruthy();
    expect(writes()).toEqual([]);
    page.unmount();
  });
});

describe('a draft from the shipped defaults is not called what runs', () => {
  test('while the flat fields run, the labels name the defaults and the running pick stays beside', async () => {
    policyStatus = { present: false, mode: 'legacy', digest: '', ignored_fields: [] };
    const page = await openSettings();
    const text = () => document.body.textContent ?? '';
    expect(text()).toContain('Running: the four fields in Plugin settings');
    expect(text()).toContain('The draft starts from the shipped defaults');
    expect(text()).toContain('With the shipped defaults');
    expect(text()).toContain('Running now');
    expect(text()).toContain('Same as the shipped defaults');
    expect(text()).not.toContain('With the running settings');
    expect(text()).not.toContain('Same as what runs');

    await page.run(() => byText(document, 'No replacement')!.click());
    await settle(700);
    expect(text()).toContain('Changed from the shipped defaults for Fable 5.2.');
    expect(text()).not.toContain('Changed from what runs');
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('while the flat fields run, every automatic route is counted as one a policy suspends', async () => {
    policyStatus = { present: false, mode: 'legacy', digest: '', ignored_fields: [] };
    const page = await openSettings();
    const text = () => document.body.textContent ?? '';
    const suspended =
      '1 session runs a replacement for Fable 5.2 now. Once a policy runs, that route is suspended until back is chosen in the band.';
    expect(text()).toContain(suspended);
    // A draft that runs Opus automatically does not keep a route the legacy settings started.
    await page.run(() => byText(document, 'Try the Fable example')!.click());
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await settle(700);
    expect(text()).toContain(suspended);
    expect(text()).not.toContain('route ends at the session');
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('a draft from the running policy keeps the running words', async () => {
    const page = await openSettings();
    const text = () => document.body.textContent ?? '';
    expect(text()).toContain('With the running settings');
    expect(text()).toContain('Same as what runs');
    expect(text()).not.toContain('Running now');
    page.unmount();
  });
});

describe('Plugin settings asks before an unsaved draft is lost', () => {
  let realConfirm: typeof window.confirm;
  let realOpen: typeof window.open;
  let asked: string[] = [];
  let opened: string[] = [];
  let answer = false;
  beforeEach(() => {
    asked = [];
    opened = [];
    realConfirm = window.confirm;
    realOpen = window.open;
    window.confirm = (question?: string) => {
      asked.push(question ?? '');
      return answer;
    };
    window.open = ((url?: string | URL) => {
      opened.push(String(url));
      return null;
    }) as typeof window.open;
  });
  afterEach(() => {
    window.confirm = realConfirm;
    window.open = realOpen;
  });
  const question = 'Settings has a draft that is not saved. Leave the page and lose it?';

  test('a decline keeps the page and the draft, from Settings and from the Ledger', async () => {
    const page = await openSettings();
    await page.run(() => byText(document, 'Plugin settings›')!.click());
    // A clean draft has nothing to lose.
    expect(asked).toEqual([]);
    expect(opened).toEqual(['/management.html#/plugins']);
    opened = [];

    await page.run(() => choose(byLabel(document, 'Account order for Claude'), 'listed'));
    await settle(700);
    answer = false;
    await page.run(() => byText(document, 'Plugin settings›')!.click());
    expect(asked).toEqual([question]);
    expect(opened).toEqual([]);
    expect((byLabel(document, 'Account order for Claude') as HTMLSelectElement).value).toBe(
      'listed'
    );

    await page.run(() => byText(document, 'Ledger')!.click());
    await settle();
    await page.run(() => byText(document, 'Plugin settings›')!.click());
    expect(asked).toEqual([question, question]);
    expect(opened).toEqual([]);
    expect(byText(document, 'Settings●Draft not saved')).toBeTruthy();

    answer = true;
    await page.run(() => byText(document, 'Plugin settings›')!.click());
    expect(opened).toEqual(['/management.html#/plugins']);
    page.unmount();
  });
});

describe('Settings follows the running status the Ledger shows', () => {
  test('a rejected reload and a flat field added keep boot, mode and digest, yet Settings reads again (F5)', async () => {
    policyStatus = { ...snapshot.policy, ignored_fields: [] };
    const page = await openSettings();
    const text = () => document.body.textContent ?? '';
    const schemaReads = () => calls.filter((call) => call.path.endsWith('/schema')).length;
    /** The next snapshot poll, which a page shown again asks for at once. */
    const poll = async () => {
      await page.run(() => document.dispatchEvent(new Event('visibilitychange')));
      await settle(700);
    };
    expect(text()).not.toContain('The latest settings were turned away');
    expect(text()).not.toContain('The plugin settings also hold');

    let read = schemaReads();
    policyStatus = {
      ...snapshot.policy,
      ignored_fields: [],
      rejection: { path: 'policy.recovery.first_rest_minutes', code: 'above_max_rest' },
    };
    await poll();
    expect(schemaReads()).toBeGreaterThan(read);
    expect(text()).toContain(
      'The latest settings were turned away (policy.recovery.first_rest_minutes: above_max_rest)'
    );

    read = schemaReads();
    policyStatus = { ...snapshot.policy, ignored_fields: ['idle_poll_minutes'] };
    await poll();
    expect(schemaReads()).toBeGreaterThan(read);
    expect(text()).not.toContain('The latest settings were turned away');
    expect(text()).toContain('The plugin settings also hold idle_poll_minutes');
    expect(writes()).toEqual([]);
    page.unmount();
  });
});
