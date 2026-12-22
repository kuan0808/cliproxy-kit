import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import i18n from '@/i18n';
import { App } from '@/App';
import { QuotaSettings } from '@/features/quota/components/QuotaSettings';
import { usePolicyEditor } from '@/features/quota/hooks/usePolicyEditor';
import { submitKey } from '@/services/api/client';
import { normalizeQuotaPilotSnapshot } from '@/services/api/quotaPilot';
import type { Effective, PayerRule } from '@/types/policy.gen';
import { rawModelView } from './fixtures/quotaPilotModelView';
import { DEFAULTS } from './fixtures/quotaPilotPolicy';
import { rawSnapshot } from './fixtures/quotaPilotSnapshot';
import { mount, withDom } from './setup/dom';

withDom();
// Each test drives the page through several reads and waits, as a person would.
setDefaultTimeout(30000);

const FABLE = 'claude-fable-5-2';

/** What runs: a policy with a 30% floor, beside a flat field the earlier format left. */
const running: Effective = { ...structuredClone(DEFAULTS), min_five_hour_left_percent: 30 };

const snapshot = {
  ...rawSnapshot,
  sessions: {
    bound: { provider: 'claude', auth_label: 'b•••', auth_id: 'b', model: FABLE },
  },
  policy: {
    digest: 'd1d1d1d1d1d1',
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

/** The schema the plugin bundles, as its schema operation hands it over: bounds and units. */
const policySchema = JSON.parse(
  readFileSync(new URL('../../plugin/policy/schema.json', import.meta.url), 'utf8')
);

/**
 * What the plugin's compiler says of the numbers these tests edit, as `plugin/policy` words it
 * (its own tests hold the compiler; this stands in for it here): an emptied field is a missing
 * number, and the first rest is checked against the longest only when both are numbers.
 */
const problemsOf = (policy: Effective) => {
  const problems: { path: string; code: string }[] = [];
  Object.values(policy.fallback_map).forEach((steps, source) =>
    steps.forEach((step, row) => {
      if (step.mode === 'ask' && step.provider === 'claude')
        problems.push({ path: `policy.fallback_map[${source}][${row}].mode`, code: 'local_ask' });
    })
  );
  const number = (path: string, value: unknown, ok: (n: number) => boolean) => {
    if (typeof value !== 'number') problems.push({ path, code: 'expected_number' });
    else if (!ok(value)) problems.push({ path, code: 'out_of_range' });
  };
  number(
    'policy.min_five_hour_left_percent',
    policy.min_five_hour_left_percent,
    (n) => n > 0 && n < 100
  );
  number('policy.idle_poll_minutes', policy.idle_poll_minutes, (n) => n >= 1 && n <= 1440);
  number(
    'policy.switching.refill_soon_minutes',
    policy.switching.refill_soon_minutes,
    (n) => n <= 60
  );
  Object.values(policy.context_lengths).forEach((limit, index) =>
    number(`policy.context_lengths[${index}]`, limit, (n) => n >= 1)
  );
  const { first_rest_minutes: first, max_rest_minutes: max } = policy.recovery;
  if (typeof first === 'number' && typeof max === 'number' && first > max)
    problems.push({ path: 'policy.recovery.first_rest_minutes', code: 'above_max_rest' });
  // As plugin/policy decodes the list: a row with its own problem is never compared, an omitted
  // permission is off, and an identical row is a duplicate_item against the list. Only a clean
  // list is compiled, where the first row repeating a scope with other permissions is a
  // duplicate_rule.
  const rules = policy.claude_extra_usage ?? [];
  const before = problems.length;
  const seen = new Set<string>();
  for (const [i, rule] of rules.entries()) {
    const empty = (['account_reference', 'model', 'payer_scope'] as const).filter((k) => !rule[k]);
    for (const key of empty)
      problems.push({ path: `policy.claude_extra_usage[${i}].${key}`, code: 'invalid_name' });
    if (empty.length) continue;
    const { account_reference, model, mode, payer_scope } = rule;
    const flags = { manual: rule.manual ?? false, automatic: rule.automatic ?? false };
    const value = JSON.stringify({ account_reference, model, mode, payer_scope, ...flags });
    if (seen.has(value))
      problems.push({ path: 'policy.claude_extra_usage', code: 'duplicate_item' });
    seen.add(value);
  }
  if (problems.length === before) {
    const scopes = new Set<string>();
    for (const [i, { account_reference, model, mode, payer_scope }] of rules.entries()) {
      const scope = JSON.stringify([account_reference, model, mode, payer_scope]);
      if (scopes.has(scope)) {
        problems.push({ path: `policy.claude_extra_usage[${i}]`, code: 'duplicate_rule' });
        break;
      }
      scopes.add(scope);
    }
  }
  return problems;
};
const realFetch = globalThis.fetch;
let policyStatus: Record<string, unknown> = snapshot.policy;
/** The plugin cannot answer a preview now, as while it reloads. */
let previewDown = false;
/** Replacement orders compile, as in a build that runs them, and the preview walks their steps. */
let payerSupport = false;
let selectorsDown = false;
let modelViewDown = false;
/** Both of the model's accounts go by one label. */
let twinLabels = false;
/** Holds every model view until it settles; null answers at once. */
let modelViewHeld: Promise<void> | null = null;
let payerRows: Effective['claude_extra_usage'];
/** The reason code the preview gives a step on another provider; '' for none. */
let crossingReason = '';
/** The plugin's warnings about a draft that compiles. */
let validateWarnings: { path: string; code: string }[] = [];
/** Holds every draft preview until it settles; null answers at once. */
let previewHeld: Promise<void> | null = null;
/** What the preview's walk met at each step, by model; unset steps name only a crossing reason. */
let stepResults: Record<string, { outcome: string; reason_code: string; stops?: boolean }> = {};
/**
 * The preview's walk over an order: each step's result, and past the first step that stops the
 * walk, reached or not, that step's number (docs/architecture.md).
 */
const walked = (order: Effective['fallback_map'][string]) => {
  const stop = order.findIndex(
    (step) => stepResults[step.model]?.outcome === 'stopped' || stepResults[step.model]?.stops
  );
  return order.map((step, i) =>
    stop >= 0 && i > stop
      ? { provider: step.provider, model: step.model, outcome: 'not_reached', after: stop + 1 }
      : {
          provider: step.provider,
          model: step.model,
          outcome: stepResults[step.model]?.outcome,
          reason_code:
            stepResults[step.model]?.reason_code ??
            (step.provider === 'claude' ? '' : crossingReason),
        }
  );
};
/** The session's held route cannot run its turn under the draft (docs/architecture.md). */
let routeStopped = false;
/** The session's held route runs its turn on Codex under the draft. */
let routedToCodex = false;
const routeStop = {
  session: 'bound',
  model: '',
  outcome: 'stop',
  reason_code: 'route_too_long',
  reason: 'conversation too long for gpt-6.1-sol; compact or hand off first',
  reason_params: { provider: 'codex', model: 'gpt-6.1-sol', leave: 'back' },
  offer: 'assumed',
  extra_usage_permission: 'unavailable',
  rows: [],
  stop: {
    code: 'route_unfit',
    reason: 'conversation too long for gpt-6.1-sol; compact or hand off first',
    provider: 'codex',
    model: 'gpt-6.1-sol',
    qualified: false,
  },
};

/** The plugin, on this machine alone: reads and the two checks answer; anything else is 404. */
const plugin = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input), 'http://lab.invalid');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  calls.push({ method, path: url.pathname, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const route = url.pathname.replace('/v0/management/quota-pilot/', '');
  if (method === 'GET' && route === 'selectors' && selectorsDown)
    return json({ error: 'unavailable' }, 503);
  if (method === 'GET' && route === 'selectors')
    return json({
      selectors: [
        { selector: unlabelled, last_request: '2026-12-19T14:35:00Z' },
        {
          selector,
          label: 'Studio',
          last_request: '2026-12-19T14:35:00Z',
          other: 'private-fixture',
        },
      ],
    });
  if (method === 'GET' && route === 'snapshot' && modelViewHeld && url.searchParams.has('model'))
    await modelViewHeld;
  if (method === 'GET' && route === 'snapshot' && modelViewDown && url.searchParams.has('model'))
    return json({ error: 'unavailable' }, 503);
  if (method === 'GET' && route === 'snapshot' && payerSupport && url.searchParams.has('model')) {
    const view = decisionWith(false);
    view.serving.rows[0].account_reference = 'acc_lab';
    if (twinLabels) {
      view.serving.rows[2].account_reference = 'acc_other';
      view.serving.rows[2].label = view.serving.rows[0].label;
    }
    return json(view);
  }
  if (method === 'GET' && route === 'snapshot')
    return url.searchParams.has('model')
      ? json(decisionWith(false))
      : json({ ...snapshot, policy: policyStatus });
  if (method === 'GET' && url.pathname === '/v8/management/config/plugins/configs/quota-pilot')
    return json({
      policy: payerRows
        ? {
            ...running,
            claude_extra_usage: payerRows.map((row) => {
              const copy = { ...row } as PayerRule & { note?: string };
              delete copy.note; // Extra metadata in the plugin answer only.
              return copy;
            }),
          }
        : running,
    });
  if (method === 'GET' && route === 'schema')
    return json({
      active: {
              ...policyStatus,
              effective: payerRows ? { ...running, claude_extra_usage: payerRows } : running,
            },
      capabilities: {
        options: {
          account_order: true,
          fallback_map: true,
          claude_extra_usage: payerSupport,
          'transfer.remind_below_percent': true,
        },
      },
      defaults: { digest: 'ffff', policy: DEFAULTS },
      schema: policySchema,
      server: { boot_id: 'boot-1' },
    });
  if (previewDown && method === 'POST' && route === 'preview')
    return json({ error: 'unavailable' }, 503);
  const draft = body?.policy as Effective;
  const errors = draft ? problemsOf(draft) : [];
  if (method === 'POST' && (route === 'validate' || route === 'preview') && errors.length > 0)
    return json({ valid: false, warnings: [], errors }, 422);
  if (method === 'POST' && route === 'validate') {
    const timing = { stale_after_minutes: 2 * draft.idle_poll_minutes + 5, idle_pause_minutes: 15 };
    return json({
      valid: true,
      warnings: validateWarnings,
      errors: [],
      timing,
      digest: snapshot.policy.digest,
      effective: draft,
    });
  }
  if (method === 'POST' && route === 'preview') {
    if (previewHeld) await previewHeld;
    const request = body?.request as {
      model: string;
      input_tokens?: number;
      session?: string;
      max_output?: number;
    };
    const own = draft.context_lengths[request.model];
    const context = {
      ...(own === undefined
        ? { tokens: 1000000, source: 'family', key: 'claude-fable-5' }
        : { tokens: own, source: 'exact' }),
      ...(request.input_tokens === undefined
        ? {}
        : { need_tokens: request.input_tokens + (request.max_output ?? 32000) }),
    };
    return json({
      valid: true,
      warnings: [],
      errors: [],
      preview: {
        events: {
          return: { count: 1, at: '2026-10-04T01:00:00Z' },
          rest: { count: 1, at: '2026-10-04T00:05:00Z' },
          rest_sessions: 2,
        },
        routes_ending: draft.fallback_map[`claude:${request.model}`]?.length === 0 ? 1 : 0,
        running: { decision: decisionWith(false).preview, context },
        decision: request.session
          ? routeStopped
            ? routeStop
            : routedToCodex
              ? {
                  ...decisionWith(false).preview,
                  provider: 'codex',
                  model: 'gpt-6.1-sol',
                  outcome: 'keep',
                  session: request.session,
                  auth_id: 'codex-a.json',
                  label: 'c•••',
                  rows: [
                    {
                      auth_id: 'codex-a.json',
                      label: 'c•••',
                      order: 1,
                      offered: true,
                      chosen: true,
                      tier: 1,
                      reason_code: 'ready',
                      reason: 'weekly quota resets soonest',
                    },
                  ],
                }
              : { ...decisionWith(false).preview, outcome: 'keep', session: request.session }
          : decisionWith(draft.account_order.claude?.by === 'listed').preview,
        context,
        replacement: {
          steps: walked(draft.fallback_map[`claude:${request.model}`] ?? []),
        },
      },
    });
  }
  return json({ error: 'not_found' }, 404);
}) as typeof fetch;

/** Lets timers (the 250 ms checks) and the answers they wait on run. */
const settle = (ms = 400) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const settleUntil = async (text: string, limit = 20000) => {
  const end = Date.now() + limit;
  while (!document.body.textContent?.includes(text) && Date.now() < end) await settle(100);
};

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
  previewDown = false;
  payerSupport = false;
  selectorsDown = false;
  modelViewDown = false;
  twinLabels = false;
  modelViewHeld = null;
  payerRows = undefined;
  crossingReason = '';
  validateWarnings = [];
  previewHeld = null;
  stepResults = {};
  routeStopped = false;
  routedToCodex = false;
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
  test('a bound session can preview and repair a missing last entry', async () => {
    const previous = running.account_order;
    running.account_order = { claude: { by: 'listed', accounts: ['acc_missing'] } };
    try {
      const page = await openSettings();
      expect(document.body.textContent).not.toContain('acc_missing');
      const order = document.querySelector('[data-list="accounts"]')!;
      expect(order.querySelector('[data-arrow]')).toBeNull();
      expect(order.textContent).toMatch(/b•••\s*Rank 1.*a•••\s*Rank 2/);
      await page.run(() => choose(document.querySelector('[name="preview-session"]'), 'bound'));
      await settle();
      const last = calls.filter((c) => c.path.endsWith('preview')).pop()!;
      expect(last.body!.request).toMatchObject({ session: 'bound', model: FABLE });
      await page.run(() => choose(document.querySelector('[name="replace-account"]'), 'acc_b'));
      await settle();
      expect(lastBody('validate').policy.account_order.claude).toEqual({
        by: 'listed',
        accounts: ['acc_b'],
      });
      page.unmount();
      expect(writes()).toEqual([]);
    } finally {
      running.account_order = previous;
    }
  });

  // The draft pick is built on the model view: until that view answers, the pick is still being
  // read, not unavailable, and a listed account it cannot name yet is not offered for removal.
  test('a slow model view leaves the pick reading and the listed order alone', async () => {
    const previous = running.account_order;
    running.account_order = { claude: { by: 'listed', accounts: ['acc_a'] } };
    let release = () => {};
    modelViewHeld = new Promise<void>((resolve) => (release = resolve));
    try {
      const page = await openSettings();
      const order = () => document.querySelector('[data-list="accounts"]')!;
      expect(document.body.textContent).toContain('Loading preview…');
      expect(document.body.textContent).not.toContain('Preview unavailable');
      expect(order().textContent).toContain('Reading settings…');
      expect(order().querySelector('[aria-label^="Remove"]')).toBeNull();
      await page.run(() => release());
      await settle(700);
      expect(document.body.textContent).not.toContain('Loading preview…');
      expect(document.body.textContent).not.toContain('Preview unavailable');
      expect(order().textContent).toContain('a•••');
      page.unmount();
      expect(writes()).toEqual([]);
    } finally {
      running.account_order = previous;
    }
  });

  test('an unread model view is the reason the draft pick gives, and no account reads forever', async () => {
    const previous = running.account_order;
    running.account_order = { claude: { by: 'listed', accounts: ['acc_a'] } };
    modelViewDown = true;
    try {
      const page = await openSettings();
      const order = document.querySelector('[data-list="accounts"]')!;
      expect(document.body.textContent).toContain('Preview unavailable · ');
      expect(order.textContent).toContain('Account not read');
      expect(order.textContent).not.toContain('Reading settings…');
      expect(order.textContent).not.toContain('Missing account');
      page.unmount();
    } finally {
      running.account_order = previous;
    }
  });

  test('a session whose route the draft stops is previewed as stopped, and the order stays named', async () => {
    const previous = running.account_order;
    running.account_order = { claude: { by: 'listed', accounts: ['acc_a'] } };
    routeStopped = true;
    try {
      const page = await openSettings();
      await page.run(() => choose(document.querySelector('[name="preview-session"]'), 'bound'));
      await settle(700);
      const text = document.body.textContent ?? '';
      expect(text).toContain(
        'Stopped: this session is routed to gpt-6.1-sol but is too long for it. Raise or clear its context limit, or choose “Back to requested model” in the band.'
      );
      expect(text).not.toContain('This session likely gets');
      const order = document.querySelector('[data-list="accounts"]')!;
      expect(order.textContent).toContain('a•••');
      expect(order.textContent).not.toContain('Missing account');
      page.unmount();
      expect(writes()).toEqual([]);
    } finally {
      running.account_order = previous;
    }
  });

  // A session whose route runs its turn on another provider gets a pick of that provider's
  // accounts: the Claude order is not read from it, so no Claude reference reads as missing.
  test('a session routed to another provider leaves the order as a new session meets it', async () => {
    const previous = running.account_order;
    running.account_order = { claude: { by: 'listed', accounts: ['acc_a'] } };
    routedToCodex = true;
    try {
      const page = await openSettings();
      await page.run(() => choose(document.querySelector('[name="preview-session"]'), 'bound'));
      await settle(700);
      const order = document.querySelector('[data-list="accounts"]')!;
      const listed = order.querySelector('ol')!;
      expect(listed.textContent).toContain('a•••');
      expect(listed.textContent).not.toContain('c•••');
      expect(order.textContent).not.toContain('Missing account');
      expect(order.textContent).toContain('This session stays on c•••');
      expect(order.querySelector('[aria-label^="Remove"]')).toBeNull();
      page.unmount();
      expect(writes()).toEqual([]);
    } finally {
      running.account_order = previous;
    }
  });

  // A rejected file can list a reference twice (plugin/policy TestRejectedPolicyDraft): each row
  // stays its own, so removing one repeat leaves the order as the owner means it.
  test('a listed order repeating a reference shows each row and removes one repeat', async () => {
    const saved = running.account_order;
    running.account_order = { claude: { by: 'listed', accounts: ['acc_b', 'acc_a', 'acc_a'] } };
    const errors: unknown[][] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const page = await openSettings();
      const remove = () => [
        ...document.querySelectorAll<HTMLElement>('[aria-label="Remove a•••"]'),
      ];
      expect(remove().length).toBe(2);
      await page.run(() => remove()[1].click());
      await settle(700);
      expect(lastBody('validate').policy.account_order.claude).toEqual({
        by: 'listed',
        accounts: ['acc_b', 'acc_a'],
      });
      expect(remove().length).toBe(1);
      expect(errors.filter((args) => String(args[0]).includes('same key'))).toEqual([]);
      page.unmount();
    } finally {
      console.error = error;
      running.account_order = saved;
    }
  });

  test('a move by button keeps focus, is announced and marks the draft everywhere (P2-7, P2-11)', async () => {
    const page = await openSettings();
    const text = () => document.body.textContent ?? '';

    await page.run(() => choose(byLabel(document, 'Order for Claude'), 'listed'));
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
    expect(live?.textContent).toBe('b••• · Position 2 of 2');
    expect(text()).toContain('Draft');
    expect(text()).toContain('Running');
    expect(byText(document, 'Settings●Unsaved changes')).toBeTruthy();

    // Away from Settings the draft stays, says so, and leaving the page asks first.
    await page.run(() => byText(document, 'Ledger')!.click());
    await settle();
    expect(text()).toContain('Unsaved changes');
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);

    await page.run(() => byText(document, 'Back to Settings')!.click());
    await settle(700);
    expect((byLabel(document, 'Order for Claude') as HTMLSelectElement).value).toBe(
      'listed'
    );
    await page.run(() => byText(document, 'Discard')!.click());
    await settle(700);
    expect(byText(document, 'Settings●Unsaved changes')).toBeFalsy();
    const after = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);

    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('a listed row names its rank only where the pick ranks it elsewhere', async () => {
    const page = await openSettings();
    await page.run(() => choose(byLabel(document, 'Order for Claude'), 'listed'));
    await settle(700);
    const names = () =>
      [...document.querySelectorAll<HTMLElement>('[data-list="accounts"] ol > li')].map(
        (item) => item.querySelector('.itemName')?.textContent
      );
    // b••• is ready and a••• under the floor: listed b, a, each ranks at its place.
    expect(names()).toEqual(['b•••', 'a•••']);
    await page.run(() => byLabel(document, 'Move a••• up')!.click());
    await settle(700);
    expect(lastBody('validate').policy.account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_a', 'acc_b'],
    });
    // Listed first, a••• still ranks after the ready b•••: both rows say where they rank.
    expect(names()).toEqual(['a•••Rank 2', 'b•••Rank 1']);
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('dragging an item does what its arrow does', async () => {
    const page = await openSettings();
    await page.run(() => choose(byLabel(document, 'Order for Claude'), 'listed'));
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
      'b••• · Position 2 of 2'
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
    await page.run(() => byText(document, 'Never replace')!.click());
    await settle(700);
    expect(text()).toContain('Never replace Fable 5.2');
    // Under the running policy, a route the draft's order no longer runs automatically ends.
    expect(text()).toContain(
      "1 active route will end on the next request."
    );

    await page.run(() => byText(document, 'Try the Fable example')!.click());
    expect(text()).toContain('New order for Fable 5.2');
    expect(text()).toContain('gpt-6.3-astra');
    expect(document.body.textContent).not.toContain('the switch menu still follows the models');
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await settle(700);

    // The example runs Opus automatically: the session's route to Opus goes on.
    expect(text()).not.toContain('active route will end');
    const map = lastBody('validate').policy.fallback_map;
    expect(Object.keys(map)).toEqual([`claude:${FABLE}`]);
    expect(map[`claude:${FABLE}`].map((step) => `${step.provider}:${step.mode}`)).toEqual([
      'claude:auto',
      'codex:ask',
    ]);
    expect(lastBody('preview').policy.fallback_map).toEqual(map);
    expect(text()).toContain('Unsaved changes');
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
        onSearch: () => {},
        choice: '',
        onChoice: () => {},
      });
    }
    const page = await mount(createElement(Searched));
    await settle(700);
    await page.run(() => choose(byLabel(document, 'Order for Claude'), 'listed'));
    await settle(700);
    const items = [...document.querySelectorAll<HTMLElement>('[data-list="accounts"] ol > li')];
    // Every listed account ranks at its own place, so the list's numbers say it all.
    expect(items.map((item) => item.querySelector('.itemName')?.textContent)).toEqual([
      'b•••',
      'a•••',
    ]);
    expect(items.map((item) => item.hasAttribute('data-match'))).toEqual([false, true]);
    expect(document.body.textContent).toContain('1 match');
    page.unmount();
  });
});

describe('Across providers restricts the manual routes and adds none (ticket 22)', () => {
  const MODE = 'settings-transfer-mode';
  const REMIND = 'settings-field-transfer-remind-below-percent';

  for (const [language, label, cleared] of [
    ['en', 'Remind below', 'Saving clears the reminder'],
    ['zh-TW', '剩餘額度低於此值時提醒', '儲存後會清除提醒'],
    ['zh-CN', '剩余额度低于此值时提醒', '保存后会清除提醒'],
    ['ru', 'Напомнить, если осталось меньше', 'При сохранении напоминание удалится'],
  ] as const) {
    test(`the reminder and clearing on Save in ${language}`, async () => {
      const page = await openSettings();
      try {
        await page.run(async () => {
          await i18n.changeLanguage(language);
        });
        expect(document.querySelector(`label[for="${REMIND}"]`)?.textContent).toBe(label);
        await page.run(() => type(REMIND, '20'));
        await page.run(() => choose(document.getElementById(MODE) as HTMLSelectElement, 'off'));
        expect(document.body.textContent).toContain(cleared);
        expect(document.getElementById(REMIND)).toBeNull();
      } finally {
        page.unmount();
        await i18n.changeLanguage('en');
      }
    });
  }

  test('a reminder survives mode changes but only Ask sends it', async () => {
    const page = await openSettings();
    const text = () => document.body.textContent ?? '';
    const mode = () => document.getElementById(MODE) as HTMLSelectElement;
    expect(mode().value).toBe('suggest');
    expect(text()).toContain('Claude Code');
    expect(document.getElementById(REMIND)).toBeTruthy();
    await page.run(() => type(REMIND, '20'));

    await page.run(() => choose(mode(), 'off'));
    await settle(700);
    expect(lastBody('validate').policy.transfer).toEqual<Partial<Effective['transfer']>>({
      mode: 'off',
    });
    expect(document.getElementById(REMIND)).toBeNull();
    expect(text()).toContain('Saving clears the reminder');

    await page.run(() => choose(mode(), 'manual'));
    await settle(700);
    expect(lastBody('validate').policy.transfer).toEqual<Partial<Effective['transfer']>>({
      mode: 'manual',
    });
    await page.run(() => choose(mode(), 'suggest'));
    await settle(700);
    expect((document.getElementById(REMIND) as HTMLInputElement).value).toBe('20');
    expect(lastBody('validate').policy.transfer.remind_below_percent).toBe(20);
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('a rejected inherited row names its source and can be removed alone', async () => {
    const saved = running.fallback_map;
    running.fallback_map = {
      'claude:z*': [],
      'claude:claude-fable*': [
        { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
        { provider: 'claude', model: 'claude-sonnet-5-5', mode: 'ask' },
      ],
    };
    const page = await openSettings();
    try {
      const problem = document.getElementById('settings-problems')!;
      expect(problem.textContent).toContain(
        'Replacement models › a Claude model starting with claude-fable › step 2 · '
      );
      expect(problem.textContent).not.toContain('claude:claude-fable*');
      await page.run(() => byText(problem, 'Remove')!.click());
      await settle(700);
      expect(lastBody('validate').policy.fallback_map).toEqual({
        'claude:z*': [],
        'claude:claude-fable*': [running.fallback_map['claude:claude-fable*'][0]],
      });
      expect(writes()).toEqual([]);
    } finally {
      running.fallback_map = saved;
      page.unmount();
    }
  });

  test('a rule-wide warning shows once, and only a step Remove settles offers Remove', async () => {
    const saved = running.fallback_map;
    running.fallback_map = {
      'claude:claude-fable-5-2': [{ provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' }],
      'claude:claude-fable*': [
        { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
        { provider: 'claude', model: 'claude-sonnet-5-5', mode: 'auto' },
      ],
    };
    validateWarnings = [
      { path: 'policy.fallback_map[1]', code: 'source_shadowed' },
      { path: 'policy.fallback_map[1][0].model', code: 'target_unread' },
      { path: 'policy.fallback_map[1][1].model', code: 'target_unserved' },
    ];
    const page = await openSettings();
    try {
      // A rule is named in words, never by the key config.yaml holds it under.
      expect(document.body.textContent).not.toContain('claude:claude-');
      await page.run(() => choose(document.getElementById(MODE), 'manual'));
      await settle(700);
      const review = [...document.querySelectorAll('details')].find((details) =>
        details.querySelector('summary')?.textContent?.includes('Review replacement rules')
      )!;
      const lines = [...review.querySelectorAll('p')].map((line) => ({
        text: [...line.childNodes]
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent)
          .join('')
          .trim(),
        remove: !!byText(line, 'Remove'),
      }));
      const source = 'Replacement models › a Claude model starting with claude-fable';
      expect(lines).toEqual([
        {
          text: `${source} · A more specific rule takes priority for every matching model.`,
          remove: false,
        },
        { text: `${source} › step 1 · Stops · quota unknown`, remove: false },
        { text: `${source} › step 2 · Skipped · no account serves this model`, remove: true },
      ]);
    } finally {
      running.fallback_map = saved;
      page.unmount();
    }
  });

  test('step labels follow their own results while a reorder waits for its preview', async () => {
    stepResults = {
      'claude-opus-5-5': { outcome: 'skipped', reason_code: 'target_used_up' },
      'gpt-6.3-astra': { outcome: 'stopped', reason_code: 'mapped_alert' },
    };
    const page = await openSettings();
    const rows = () =>
      [...document.querySelectorAll<HTMLElement>('[data-list="steps"] ol > li')].map((item) => ({
        astra: !!item.textContent?.includes('gpt-6.3-astra'),
        text: item.textContent ?? '',
        inactive: item.hasAttribute('data-inactive'),
      }));
    await page.run(() => byText(document, 'Try the Fable example')!.click());
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await settle(700);
    expect(rows().map((row) => row.astra)).toEqual([false, true]);
    expect(rows()[0].text).toContain('Skipped · quota used up');
    expect(rows()[1].text).toContain('Ask in Claude Code');

    let release = () => {};
    previewHeld = new Promise<void>((resolve) => (release = resolve));
    const up = [...document.querySelectorAll<HTMLElement>('[data-list="steps"] button')].find(
      (button) => /^Move .*astra.* up$/i.test(button.getAttribute('aria-label') ?? '')
    )!;
    await page.run(() => up.click());
    await settle(400);
    const [astra, opus] = rows();
    expect(astra.astra).toBe(true);
    expect(astra.text).toContain('Ask in Claude Code');
    expect(astra.text).not.toContain('used up');
    expect(astra.inactive).toBe(false);
    expect(opus.text).toContain('Skipped · quota used up');
    release();
    previewHeld = null;
    await settle(700);
    expect(rows()[1].text).toContain('Won’t run after step 1');
    expect(rows()[1].inactive).toBe(true);
    page.unmount();
  });

  test('while the model still serves, the step that would stop the walk says why', async () => {
    stepResults = {
      'claude-opus-5-5': { outcome: 'not_reached', reason_code: 'target_unread', stops: true },
    };
    const page = await openSettings();
    await page.run(() => byText(document, 'Try the Fable example')!.click());
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await settle(700);
    const [first, second] = document.querySelectorAll<HTMLElement>('[data-list="steps"] ol > li');
    expect(first.textContent).toContain('Stops · quota unknown');
    expect(first.textContent).not.toContain('Automatic');
    expect(second.textContent).toContain('Won’t run after step 1');
    expect(second.hasAttribute('data-inactive')).toBe(true);
    page.unmount();
  });

  test('a step the walk would choose leaves the next one an ordinary backup', async () => {
    stepResults = {
      'claude-opus-5-5': { outcome: 'chosen', reason_code: 'replacement_chosen' },
      'gpt-6.3-astra': { outcome: 'not_reached', reason_code: 'mapped_alert' },
    };
    const page = await openSettings();
    await page.run(() => byText(document, 'Try the Fable example')!.click());
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await settle(700);
    const [first, second] = document.querySelectorAll<HTMLElement>('[data-list="steps"] ol > li');
    expect(first.textContent).toContain('Selected automatically');
    expect(second.textContent).toContain('gpt-6.3-astra');
    expect(second.textContent).toContain('Ask in Claude Code');
    expect(second.textContent).not.toContain('Won’t run');
    expect(second.hasAttribute('data-inactive')).toBe(false);
    page.unmount();
  });

  test('a suspended question links to Across providers and keeps the order', async () => {
    crossingReason = 'transfer_off';
    const page = await openSettings();
    await page.run(() => byText(document, 'Try the Fable example')!.click());
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await page.run(() => choose(document.getElementById(MODE), 'off'));
    await settle(700);
    const box = document.querySelector('[data-list="steps"]')!;
    expect(box.querySelectorAll('li select')).toHaveLength(0);
    const before = lastBody('validate').policy.fallback_map;
    await page.run(() => byText(document, 'Enable questions')!.click());
    expect(document.activeElement?.id).toBe(MODE);
    await page.run(() => choose(document.getElementById(MODE), 'suggest'));
    await settle(700);
    expect(lastBody('validate').policy.fallback_map).toEqual(before);
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('a step on another provider says the preview’s reason, never that it runs', async () => {
    const page = await openSettings();
    const crossing = () =>
      [...document.querySelectorAll<HTMLElement>('[data-list="steps"] ol > li')].find((item) =>
        item.textContent?.includes('gpt-6.3-astra')
      )!;
    await page.run(() => byText(document, 'Try the Fable example')!.click());
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await settle(700);
    // Without a reason from the preview, Settings names only the provider; the step stays inactive.
    expect(crossing().textContent).toContain('gpt-6.3-astra');
    expect(crossing().textContent).not.toContain('no account serves it');
    expect(crossing().hasAttribute('data-inactive')).toBe(true);

    crossingReason = 'transfer_manual';
    await page.run(() => choose(document.getElementById(MODE), 'manual'));
    await settle(700);
    expect(crossing().textContent).toContain(
      'Skipped · manual switch only'
    );
    expect(crossing().hasAttribute('data-inactive')).toBe(true);

    crossingReason = 'transfer_off';
    await page.run(() => choose(document.getElementById(MODE), 'off'));
    await settle(700);
    expect(crossing().textContent).toContain(
      'Skipped · provider switching off'
    );
    expect(crossing().hasAttribute('data-inactive')).toBe(true);

    crossingReason = 'mapped_alert';
    await page.run(() => choose(document.getElementById(MODE), 'suggest'));
    await settle(700);
    expect(crossing().textContent).toContain(
      'Ask in Claude Code'
    );
    expect(crossing().hasAttribute('data-inactive')).toBe(false);
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('suspension takes priority over registration', async () => {
    crossingReason = 'transfer_off';
    // Only Claude accounts: no account registers gpt-6.3-astra.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await plugin(input, init);
      const url = new URL(String(input), 'http://lab.invalid');
      if (!url.pathname.endsWith('/snapshot') || url.searchParams.has('model')) return response;
      const read = await response.json();
      delete read.providers.codex;
      return new Response(JSON.stringify(read));
    }) as typeof fetch;
    const page = await openSettings();
    const crossing = () =>
      [...document.querySelectorAll<HTMLElement>('[data-list="steps"] ol > li')].find((item) =>
        item.textContent?.includes('gpt-6.3-astra')
      )!;
    await page.run(() => byText(document, 'Try the Fable example')!.click());
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await page.run(() => choose(document.getElementById(MODE), 'off'));
    await settle(700);
    expect(crossing().textContent).toContain(
      'Skipped · provider switching off'
    );
    expect(crossing().textContent).not.toContain('no account serves');
    expect(crossing().hasAttribute('data-inactive')).toBe(true);
    page.unmount();
  });

  test('a step on another provider that is used up says so', async () => {
    crossingReason = 'target_used_up';
    const page = await openSettings();
    await page.run(() => byText(document, 'Try the Fable example')!.click());
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await settle(700);
    const step = [...document.querySelectorAll<HTMLElement>('[data-list="steps"] ol > li')].find(
      (item) => item.textContent?.includes('gpt-6.3-astra')
    )!;
    expect(step.textContent).toContain(
      'Skipped · quota used up'
    );
    expect(step.hasAttribute('data-inactive')).toBe(true);
    page.unmount();
  });

  test('Off keeps a direct link even while the preview is unavailable', async () => {
    crossingReason = 'target_unserved';
    const page = await openSettings();
    const crossing = () =>
      [...document.querySelectorAll<HTMLElement>('[data-list="steps"] ol > li')].find((item) =>
        item.textContent?.includes('gpt-6.3-astra')
      )!;
    await page.run(() => byText(document, 'Try the Fable example')!.click());
    await page.run(() => byText(document, 'Apply to the draft')!.click());
    await settle(700);
    expect(crossing().textContent).toContain(
      'Skipped · no account serves this model'
    );
    expect(crossing().hasAttribute('data-inactive')).toBe(true);

    previewDown = true;
    await page.run(() => choose(document.getElementById(MODE), 'off'));
    await settle(700);
    expect(document.body.textContent).toContain('Preview unavailable');
    expect(crossing().textContent).toContain('gpt-6.3-astra');
    await page.run(() => byText(document, 'Enable questions')!.click());
    expect(document.activeElement?.id).toBe(MODE);
    expect(document.body.textContent).toContain('resume');
    expect(crossing().hasAttribute('data-inactive')).toBe(true);
    expect(writes()).toEqual([]);
    page.unmount();
  });
});

describe('Gemini stays at observation: nothing switches to or from it (ticket 38)', () => {
  /** The plugin as before, with a Gemini API product the proxy holds sign-ins of. */
  const withGemini = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lab.invalid');
    const answer = await plugin(input, init);
    if ((init?.method ?? 'GET') !== 'GET' || !url.pathname.endsWith('/quota-pilot/snapshot'))
      return answer;
    if (url.searchParams.has('model')) return answer;
    const body = await answer.json();
    const gemini = { accounts: 2, disabled: 0, unchecked: 0, projects: 1, no_project: 0 };
    return new Response(JSON.stringify({ ...body, observed: { gemini } }), { status: 200 });
  }) as typeof fetch;

  test('the Ledger opens the selected product for seven days despite saved filters', async () => {
    const queries: URLSearchParams[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input), 'http://lab.invalid');
      if (url.pathname.endsWith('/usage')) queries.push(url.searchParams);
      return withGemini(input, init);
    }) as typeof fetch;
    localStorage.setItem('quota-pilot.uiState', JSON.stringify({
      usageView: 'crossing', usagePeriod: '30d',
    }));
    const page = await mount(createElement(App));
    try {
      await settle();
      const search = document.querySelector<HTMLInputElement>('[name="search"]')!;
      search.id = 'google-filter';
      await page.run(() => type(search.id, 'Gemini'));
      await page.run(() => byLabel(document, 'View usage for Gemini API')!.click());
      await settle();
      expect(queries[queries.length - 1]?.get('account')).toBe('provider:gemini');
      expect(queries[queries.length - 1]?.get('range')).toBe('7d');
      expect((document.querySelector('[name="search"]') as HTMLInputElement).value).toBe('');
      expect(writes()).toEqual([]);
    } finally {
      page.unmount();
    }
  });

  test('Gemini setup links to Gemini API usage without editing settings', async () => {
    globalThis.fetch = withGemini;
    const page = await openSettings();
    try {
      await page.run(() => byText(document, 'Local tools')!.click());
      await page.run(() => document.getElementById('client-gemini')!.click());
      await page.run(() => byText(document, 'View Gemini usage')!.click());
      await settle();
      expect(document.querySelector('summary')?.textContent).toContain('Gemini API');
      expect(byText(document, 'Usage')!.getAttribute('aria-pressed')).toBe('true');
      expect(writes()).toEqual([]);
    } finally {
      page.unmount();
    }
  });

  test('provider search keeps unsaved edits and access to Settings on a usage-only product', async () => {
    globalThis.fetch = withGemini;
    const page = await openLimits();
    try {
      await page.run(() => type(POLL, '17'));
      await settle();
      expect(!!byLabel(document, 'Find provider')).toBe(true);
      await page.run(() => document.querySelector('summary')!.click());
      await page.run(() => type('provider-search', 'Gemini'));
      await page.run(() =>
        [...document.querySelectorAll('button')]
          .find((b) => b.textContent?.startsWith('Gemini API'))!
          .click()
      );
      expect((document.getElementById(POLL) as HTMLInputElement).value).toBe('17');
      expect(byText(document, 'Save')?.hasAttribute('disabled')).toBe(false);
      expect(writes()).toEqual([]);
    } finally {
      page.unmount();
    }
  });

  // Safari and Firefox on macOS never focus a clicked button: unless the press is held back, focus
  // leaves the search box for nothing (relatedTarget null) before the click lands.
  test('a mouse pick in the provider filter lands where a click moves no focus', async () => {
    globalThis.fetch = withGemini;
    const page = await openSettings();
    const press = (target: HTMLElement) => {
      const moved = target.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      );
      if (moved) (document.activeElement as HTMLElement | null)?.blur();
    };
    try {
      const filter = byLabel(document, 'Find provider')!.closest('details')!;
      const summary = filter.querySelector('summary')!;
      await page.run(() => {
        press(summary);
        summary.click();
      });
      expect(filter.open).toBe(true);
      expect(document.activeElement?.id).toBe('provider-search');
      const gemini = [...filter.querySelectorAll('button')].find((b) =>
        b.textContent?.startsWith('Gemini API')
      )!;
      await page.run(() => press(gemini));
      expect(filter.open).toBe(true);
      await page.run(() => gemini.click());
      await settle();
      expect(summary.textContent).toContain('Gemini API');
      expect(filter.open).toBe(false);

      await page.run(() => {
        press(summary);
        summary.click();
      });
      expect(filter.open).toBe(true);
      await page.run(() => {
        press(summary);
        summary.click();
      });
      expect(filter.open).toBe(false);
      expect(writes()).toEqual([]);
    } finally {
      page.unmount();
    }
  });

  test('a Gemini tab without a rule for it has no rule card', async () => {
    globalThis.fetch = withGemini;
    const page = await openSettings();
    await page.run(() =>
      [...document.querySelectorAll<HTMLElement>('button')]
        .find((b) => b.textContent?.startsWith('Gemini API'))!
        .click()
    );
    await settle(700);
    expect(document.body.textContent).toContain('Usage only · remaining quota unavailable');
    expect(document.getElementById('observed-rules-title')).toBeNull();
    page.unmount();
  });

  test('an Antigravity tab whose only project is unsupported gives that reason', async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), 'http://lab.invalid');
      const answer = await plugin(input, init);
      if ((init?.method ?? 'GET') !== 'GET' || !url.pathname.endsWith('/quota-pilot/snapshot'))
        return answer;
      if (url.searchParams.has('model')) return answer;
      const body = await answer.json();
      const quota = [
        { source: 'antigravity_business', project: 1, state: 'unsupported', read_at: body.generated_at },
      ];
      const antigravity = { accounts: 1, disabled: 0, unchecked: 0, projects: 1, no_project: 0, quota };
      return new Response(JSON.stringify({ ...body, observed: { antigravity } }), { status: 200 });
    }) as typeof fetch;
    const page = await openSettings();
    await page.run(() =>
      [...document.querySelectorAll<HTMLElement>('button')]
        .find((b) => b.textContent?.startsWith('Antigravity'))!
        .click()
    );
    await settle(700);
    const text = document.body.textContent;
    expect(text).toContain('Usage only · the provider doesn’t report quota for this project');
    expect(text).not.toContain('Usage only · remaining quota unavailable');
    expect(text).not.toContain('The proxy selects the account.');
    page.unmount();
  });
});

describe('the Ledger keeps the panel’s link and gives the editor its own', () => {
  test('Settings opens from the footer and from the chosen model, beside Plugin settings', async () => {
    payerSupport = true;
    const page = await mount(createElement(App));
    await settle();
    expect(byText(document, 'Plugin settings\u00a0›')).toBeTruthy();
    await page.run(() =>
      choose(document.querySelector('select[name="pick-model"]'), `claude|${FABLE}`)
    );
    await settle(700);
    const pressed = (name: string) => byText(document, name)!.getAttribute('aria-pressed');
    await page.run(() => byText(document, 'Edit order')!.click());
    await settle(700);
    expect(pressed('Accounts and models')).toBe('true');
    expect((document.querySelector('#settings-model') as HTMLSelectElement).value).toBe(
      `claude|${FABLE}`
    );

    // The pick's link is about the orders: it lands there after the other section was open.
    await page.run(() => byText(document, 'Quota and waiting')!.click());
    expect(pressed('Quota and waiting')).toBe('true');
    await page.run(() => byText(document, 'Ledger')!.click());
    await settle();
    await page.run(() =>
      choose(document.querySelector('select[name="pick-model"]'), `claude|${FABLE}`)
    );
    await settle(700);
    await page.run(() => byText(document, 'Edit order')!.click());
    await settle(700);
    expect(pressed('Accounts and models')).toBe('true');
    expect(document.querySelector('#settings-model')).toBeTruthy();

    await page.run(() => byText(document, 'Ledger')!.click());
    await settle();
    await page.run(() => byText(document, 'Edit extra usage permissions\u00a0›')!.click());
    await settle();
    expect(document.activeElement?.id).toBe('settings-payer-add');
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test("the header gives the snapshot's age as the rows do, not in minutes past an hour", async () => {
    // The fixture's snapshot is from 2026-10-03, far more than an hour before any clock now.
    const page = await mount(createElement(App));
    await settle();
    const age = document.querySelector('.metaMuted')?.textContent ?? '';
    expect(age).toMatch(/^Updated .+\sago$/);
    expect(age).not.toContain('min ago');
    page.unmount();
  });

  test('a read that failed is said once in Settings, beside its Retry and nothing to search', async () => {
    globalThis.fetch = (async () =>
      Response.json({ error: 'unavailable' }, { status: 503 })) as unknown as typeof fetch;
    const page = await openSettings();
    const text = document.getElementById('root')?.textContent ?? document.body.textContent ?? '';
    expect(text.split('Service unavailable')).toHaveLength(2);
    expect(byText(document, 'Retry')).toBeTruthy();
    expect(document.querySelector('input[type="search"]')).toBeNull();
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
  const question = 'Discard unsaved edits?';

  test('a decline keeps the draft when leaving from the Ledger', async () => {
    const page = await openSettings();
    await page.run(() => choose(byLabel(document, 'Order for Claude'), 'listed'));
    await settle(700);
    answer = false;
    await page.run(() => byText(document, 'Ledger')!.click());
    await settle();
    await page.run(() => byText(document, 'Plugin settings\u00a0›')!.click());
    expect(asked).toEqual([question]);
    expect(opened).toEqual([]);
    expect(byText(document, 'Settings●Unsaved changes')).toBeTruthy();

    answer = true;
    await page.run(() => byText(document, 'Plugin settings\u00a0›')!.click());
    expect(opened).toEqual(['/management.html#/plugins']);
    page.unmount();
  });
});

describe('Settings follows the running status the Ledger shows', () => {
  test('a rejected reload keeps the current draft and explains the problem', async () => {
    const page = await openSettings();
    const text = () => document.body.textContent ?? '';
    const schemaReads = () => calls.filter((call) => call.path.endsWith('/schema')).length;
    /** The next snapshot poll, which a page shown again asks for at once. */
    const poll = async () => {
      await page.run(() => document.dispatchEvent(new Event('visibilitychange')));
      await settle(700);
    };
    expect(text()).not.toContain('Rejected.');

    const read = schemaReads();
    policyStatus = {
      ...snapshot.policy,
      rejection: { path: 'policy.recovery.first_rest_minutes', code: 'above_max_rest' },
    };
    await poll();
    expect(schemaReads()).toBeGreaterThan(read);
    expect(text()).toContain('First rest exceeds Longest rest');
    expect(text()).not.toContain('above_max_rest');
    expect(writes()).toEqual([]);
    page.unmount();
  });

  // Rejections a file edited outside the page can bring, by the path and code plugin/policy
  // answers for them: each names where the problem is and what to change, never the code.
  const rejections = [
    {
      problem: { path: 'settings', code: 'duplicate_key' },
      en: 'Plugin settings · The same name appears twice. Keep only one.',
      zh: '外掛設定 · 同一個名稱出現兩次。請只留一個。',
    },
    {
      problem: { path: 'policy', code: 'unknown_field' },
      en: 'Plugin settings · Holds a name Quota Pilot does not know. Remove it or correct its spelling.',
      zh: '外掛設定 · 有 Quota Pilot 不認得的名稱。請移除或修正拼字。',
    },
    {
      problem: { path: 'policy.recovery', code: 'unknown_field' },
      en: 'Retry and rest · Holds a name Quota Pilot does not know. Remove it or correct its spelling.',
      zh: '重試和暫停 · 有 Quota Pilot 不認得的名稱。請移除或修正拼字。',
    },
    {
      problem: { path: 'policy.fallback_map[0][1].mode', code: 'cross_provider_auto' },
      en: 'Replacement models › entry 1 › step 2 · Choose a model from the same provider or ask in Claude Code for a switch to Codex.',
      zh: '替代模型 › 第 1 項 › 第 2 步 · 請選擇同一供應商的模型，或在 Claude Code 詢問是否切換到 Codex。',
    },
    {
      problem: { path: 'policy.fallback_map[0][0].model', code: 'duplicate_target' },
      en: 'Replacement models › entry 1 › step 1 · This model is already a step of the order. Remove the repeat.',
      zh: '替代模型 › 第 1 項 › 第 1 步 · 這個模型已在順序中。請刪掉重複的一步。',
    },
    {
      problem: { path: 'policy.account_order[0]', code: 'unsupported_provider' },
      en: 'Account order › entry 1 · Only Claude and Codex work here. Choose one of them.',
      zh: '帳號順序 › 第 1 項 · 這裡只支援 Claude 和 Codex。請改選其中之一。',
    },
    // A listed order's own problems stand at its list, never as an unknown order.
    {
      problem: { path: 'policy.account_order[0].accounts', code: 'duplicate_item' },
      en: 'Account order › entry 1 › My own order · The same item appears twice. Remove one.',
      zh: '帳號順序 › 第 1 項 › 自己排順序 · 同一個項目出現兩次。請刪掉一個。',
    },
    {
      problem: { path: 'policy.account_order[0].accounts[1]', code: 'invalid_name' },
      en: 'Account order › entry 1 › My own order › entry 2 · Not an account reference. Choose the account in Settings, or copy its reference from the Ledger.',
      zh: '帳號順序 › 第 1 項 › 自己排順序 › 第 2 項 · 不是帳號識別碼。請在設定頁選擇帳號，或從帳本複製它的識別碼。',
    },
    {
      problem: { path: 'policy.claude_extra_usage[1].automatic', code: 'expected_boolean' },
      en: 'Claude extra usage › entry 2 › Allow automatic preference · Expected true or false. Write one of them.',
      zh: 'Claude 額外用量 › 第 2 項 › 允許自動優先使用 · 這裡只能填 true 或 false。',
    },
    {
      problem: { path: 'policy.transfer.mode', code: 'invalid_choice' },
      en: 'Across providers · Not one of the allowed values. Choose one that Settings offers.',
      zh: '跨供應商 · 不是允許的值。請選設定頁提供的選項。',
    },
    // The bounds are the schema's for every context limit: 1 to 2,147,483,647 tokens.
    {
      problem: { path: 'policy.context_lengths[0]', code: 'out_of_range' },
      en: 'Context limit › entry 1 · Out of range. Enter 1 to 2,147,483,647\u00a0tokens.',
      zh: '上下文上限 › 第 1 項 · 超出範圍。有效範圍：1 到 2,147,483,647\u00a0個 token。',
    },
    {
      problem: { path: 'policy.claude_extra_usage[0].account_reference', code: 'invalid_name' },
      en: 'Claude extra usage › entry 1 › Account · Not an account reference. Choose the account in Settings, or copy its reference from the Ledger.',
      zh: 'Claude 額外用量 › 第 1 項 › 帳號 · 不是帳號識別碼。請在設定頁選擇帳號，或從帳本複製它的識別碼。',
    },
    {
      problem: { path: 'policy.claude_extra_usage[0].payer_scope', code: 'invalid_name' },
      en: 'Claude extra usage › entry 1 › Verified client · Choose a verified client in Settings.',
      zh: 'Claude 額外用量 › 第 1 項 › 已驗證的用戶端 · 請在設定中選擇已驗證的用戶端。',
    },
  ];
  for (const language of ['en', 'zh-TW'] as const)
    test(`a reload rejected from the file says where and why, in ${language}`, async () => {
      const page = await openSettings();
      try {
        await act(async () => {
          await i18n.changeLanguage(language);
        });
        const text = () => document.body.textContent ?? '';
        for (const { problem, en, zh } of rejections) {
          policyStatus = { ...snapshot.policy, rejection: problem };
          await page.run(() => document.dispatchEvent(new Event('visibilitychange')));
          await settle(700);
          expect(text()).toContain(
            language === 'en'
              ? `Rejected. Previous settings still active. ${en}`
              : `未套用，仍使用原設定。${zh}`
          );
          expect(text()).not.toContain(problem.code);
        }
      } finally {
        page.unmount();
        await i18n.changeLanguage('en');
      }
    });
});

/**
 * Types into a field: focus, the whole text, then a key let go. Under happy-dom React finds no
 * `oninput`, so it reads a text field's change on the focused field's keyup instead.
 */
const type = (id: string, text: string) => {
  const input = document.getElementById(id) as HTMLInputElement;
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
  input.dispatchEvent(new Event('keyup', { bubbles: true }));
};
const FLOOR = 'settings-field-min-five-hour-left-percent';
const POLL = 'settings-field-idle-poll-minutes';
const REFILL = 'settings-field-switching-refill-soon-minutes';
const FIRST = 'settings-field-recovery-first-rest-minutes';
const LONGEST = 'settings-field-recovery-max-rest-minutes';
const CONTEXT = 'settings-field-context-lengths';
const errorOf = (id: string) => {
  const input = document.getElementById(id)!;
  const described = (input.getAttribute('aria-describedby') ?? '').split(' ');
  return {
    invalid: input.getAttribute('aria-invalid') === 'true',
    error: described[0].endsWith('-error')
      ? document.getElementById(described[0])?.textContent
      : '',
  };
};

const openLimits = async () => {
  const page = await openSettings();
  await page.run(() => byText(document, 'Quota and waiting')!.click());
  await settle(700);
  return page;
};

describe('Quota and waiting names each problem at its field and writes nothing (P2-11)', () => {
  test('an edit keeps the last pick on screen until the next preview answers', async () => {
    const page = await openLimits();
    const previews = () => calls.filter((call) => call.path.endsWith('preview')).length;
    const before = previews();
    expect(document.body.textContent).not.toContain('Loading preview…');
    await page.run(() => type(POLL, '17'));
    await settle(50);
    expect(document.body.textContent).not.toContain('Loading preview…');
    await settle(700);
    expect(previews()).toBeGreaterThan(before);
    expect(document.body.textContent).not.toContain('Loading preview…');
    page.unmount();
  });

  test('bad numbers are named where they are, the first is focused across sections, a fix previews again', async () => {
    const page = await openLimits();
    const text = () => document.body.textContent ?? '';
    expect(text()).toContain('Readings expire after 25\u00a0minutes');
    // The running policy started the replacement Fable runs on, so the return timing reaches it.
    expect(text()).toContain('1 automatic route');
    expect(text()).toContain('2 active sessions on resting accounts');

    await page.run(() => {
      type(FLOOR, '0');
      type(POLL, '1441');
      type(REFILL, '');
      type(LONGEST, '20');
      type(FIRST, '40');
    });
    await settle(700);
    const sent = lastBody('validate').policy;
    // An emptied field goes to the compiler empty; it is never sent as a zero.
    expect(sent.min_five_hour_left_percent).toBe(0);
    expect(sent.idle_poll_minutes).toBe(1441);
    expect(sent.switching.refill_soon_minutes).toBeNull();
    expect(sent.recovery).toEqual({
      ...DEFAULTS.recovery,
      first_rest_minutes: 40,
      max_rest_minutes: 20,
    });
    // Nested defaults around the edited numbers stay as they were.
    expect(sent.switching.move_after_idle_hours).toBe(DEFAULTS.switching.move_after_idle_hours);
    expect(sent.transfer).toEqual(DEFAULTS.transfer);

    expect(errorOf(FLOOR)).toEqual({
      invalid: true,
      error: 'Out of range. Enter more than 0% and less than 100%, with 2 decimal places at most.',
    });
    expect(errorOf(POLL)).toEqual({
      invalid: true,
      error: 'Out of range. Enter 1 to 1,440\u00a0minutes.',
    });
    expect(errorOf(REFILL)).toEqual({ invalid: true, error: 'Empty. Enter 0 to 60\u00a0minutes.' });
    expect(errorOf(FIRST)).toEqual({
      invalid: true,
      error:
        'First rest exceeds Longest rest (20\u00a0minutes).',
    });
    expect(errorOf(LONGEST).invalid).toBe(false);
    expect(text()).not.toContain('Readings expire after');

    // From the other section, the bar reaches the first problem: the section opens on its field.
    await page.run(() => byText(document, 'Accounts and models')!.click());
    expect(byText(document, 'Quota and waiting44 to fix')).toBeTruthy();
    await page.run(() => byText(document, 'Go to the first of 4 problems')!.click());
    await settle(100);
    expect(document.activeElement?.id).toBe(FLOOR);

    await page.run(() => {
      type(FLOOR, '25');
      type(POLL, '17');
      type(REFILL, '30');
      type(FIRST, '5');
    });
    await settle(700);
    expect(errorOf(FLOOR).invalid).toBe(false);
    expect(byText(document, 'Go to the first of 4 problems')).toBeUndefined();
    // The corrected draft previews again, with what its interval sets.
    expect(text()).toContain('Readings expire after 39\u00a0minutes');
    expect(text()).toContain('Next account');
    expect(text()).not.toContain('DraftNew sessions');
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('a context limit under the conversation says how far over; clearing it inherits', async () => {
    const page = await openLimits();
    const text = () => document.body.textContent ?? '';
    expect(text()).toContain('Inherited · 1,000,000 tokens');
    expect(text()).not.toContain('claude-fable-5');
    await page.run(() => {
      type(CONTEXT, '200000');
      type('settings-context-check', '248000');
    });
    await settle(700);
    expect(lastBody('validate').policy.context_lengths).toEqual({ [FABLE]: 200000 });
    const asked = calls.filter((call) => call.path.endsWith('preview')).pop()!.body!;
    expect(asked.request).toMatchObject({ model: FABLE, input_tokens: 248000 });
    expect(text()).toContain("Override · 200,000 tokens");
    expect(text()).toContain(
      'Needs 280,000 of 200,000 · 80,000 over'
    );

    await page.run(() => byText(document, 'Use the built-in size')!.click());
    await settle(700);
    // Inherit takes the key away; it does not leave an empty or zero limit behind.
    expect(lastBody('validate').policy.context_lengths).toEqual({});
    expect((document.getElementById(CONTEXT) as HTMLInputElement).value).toBe('');
    expect(text()).toContain(
      'Needs 280,000 of 1,000,000 · 720,000 left'
    );
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('a requested reply fits exactly, then goes one over, and cannot be zero', async () => {
    const page = await openLimits();
    await page.run(() => {
      type(CONTEXT, '200000');
      type('settings-context-check', '199900');
      type('settings-output', '100');
    });
    await settle(700);
    const request = calls.filter((call) => call.path.endsWith('preview')).pop()!.body!.request;
    expect(request).toMatchObject({ input_tokens: 199900, max_output: 100 });
    expect(document.body.textContent).toContain('Needs exactly 200,000 · Fits');
    await page.run(() => type('settings-output', '101'));
    await settle(700);
    expect(document.body.textContent).toContain('Needs 200,001 of 200,000 · 1 over');
    await page.run(() => type('settings-output', '0'));
    expect(document.getElementById('settings-output')?.getAttribute('aria-invalid')).toBe('true');
    expect(document.body.textContent).not.toContain('1 over');
    page.unmount();
  });

  test('a conversation size the preview cannot take is named at its own field, not the draft', async () => {
    const page = await openLimits();
    const text = () => document.body.textContent ?? '';
    const CHECK = 'settings-context-check';
    const previews = () => calls.filter((call) => call.path.endsWith('preview'));
    // One past the preview's documented bound on input_tokens, 2,147,483,647.
    await page.run(() => type(CHECK, '2147483648'));
    await settle(700);
    expect(errorOf(CHECK)).toEqual({
      invalid: true,
      error: 'Enter a whole number of tokens from 0 to 2,147,483,647.',
    });
    expect(previews().pop()!.body!.request).not.toHaveProperty('input_tokens');
    // The valid draft still previews: no draft problem is claimed.
    expect(text()).not.toContain('No preview while the draft has a problem.');
    expect(text()).toContain('Inherited · 1,000,000 tokens');

    await page.run(() => type(CHECK, '2147483647'));
    await settle(700);
    expect(errorOf(CHECK).invalid).toBe(false);
    expect(previews().pop()!.body!.request).toMatchObject({ input_tokens: 2147483647 });
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('a preview the plugin cannot answer is not blamed on a valid draft', async () => {
    previewDown = true;
    const page = await openLimits();
    const text = () => document.body.textContent ?? '';
    expect(calls.some((call) => call.path.endsWith('preview'))).toBe(true);
    expect(text()).not.toContain('No preview while the draft has a problem.');
    expect(text()).not.toContain('The plugin turned the draft away.');
    expect(text()).toContain('Preview unavailable');
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('the running floor has the reader’s decimal mark', async () => {
    const floor = running.min_five_hour_left_percent;
    running.min_five_hour_left_percent = 12.5;
    const page = await openSettings();
    try {
      expect(document.body.textContent).toContain('Running · 12.5% floor');
      await act(() => i18n.changeLanguage('ru'));
      expect(document.body.textContent).toContain('В работе · порог 12,5%');
    } finally {
      page.unmount();
      running.min_five_hour_left_percent = floor;
      await i18n.changeLanguage('en');
    }
  });

  test('restoring defaults stages the whole policy and keeps the page’s own preferences', async () => {
    const page = await openLimits();
    await page.run(() => type(POLL, '17'));
    await settle(700);
    const before = localStorage.getItem('quota-pilot.uiState');
    await page.run(() => byText(document, 'Reset draft to defaults')!.click());
    await page.run(() => byText(document, 'Reset draft')!.click());
    await settle(700);
    expect(lastBody('validate').policy).toEqual(DEFAULTS);
    expect(localStorage.getItem('quota-pilot.uiState')).toBe(before);
    expect(writes()).toEqual([]);
    page.unmount();
  });
});

describe('the finder reaches any setting from the search', () => {
  const searched = (search: string, onSearch: (text: string) => void, tab = 'all') => {
    const live = normalizeQuotaPilotSnapshot(snapshot)!;
    return function Searched() {
      const editor = usePolicyEditor(true, 'boot-1');
      return createElement(QuotaSettings, {
        snapshot: live,
        editor,
        tab,
        search,
        onSearch,
        choice: '',
        onChoice: () => {},
      });
    };
  };

  test('a found field opens its section, takes focus and is announced', async () => {
    const asked: string[] = [];
    const page = await mount(createElement(searched('longest', (text) => asked.push(text))));
    await settle(700);
    await page.run(() => byText(document, 'Quota and waiting · Longest rest')!.click());
    await settle(100);
    expect(document.activeElement?.id).toBe(LONGEST);
    expect(asked).toEqual(['']);
    const live = [...document.querySelectorAll('[aria-live="polite"]')].map((el) => el.textContent);
    expect(live).toContain('Longest rest, in Quota and waiting.');
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('help text is found by a number and its unit as they are typed', async () => {
    const page = await openSettings();
    const typed = (text: string) =>
      page.run(() => {
        const search = document.querySelector<HTMLInputElement>('input[name="search"]')!;
        search.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          search,
          text
        );
        search.dispatchEvent(new Event('keyup', { bubbles: true }));
      });
    await typed('10 seconds');
    expect(Boolean(byText(document, 'Quota and waiting · Rest after two failures within'))).toBe(
      true
    );
    expect(document.body.textContent).not.toContain('No setting matches');
    await typed('10 parsecs');
    expect(document.body.textContent).toContain('No setting matches');
    try {
      await act(() => i18n.changeLanguage('zh-TW'));
      await typed('25 分鐘');
      expect(Boolean(byText(document, '額度和等待 · 多久讀一次額度'))).toBe(true);
    } finally {
      await act(() => i18n.changeLanguage('en'));
    }
    page.unmount();
  });

  test('the transfer mode is found and takes focus', async () => {
    const page = await mount(createElement(searched('providers', () => {})));
    await settle(700);
    await page.run(() =>
      byText(document, 'Accounts and models · Across providers and low-quota reminders')!.click()
    );
    await settle(100);
    expect(document.activeElement?.id).toBe('settings-transfer-mode');
    page.unmount();
  });

  test('a setting the filtered provider leaves no model for says why, not a dead link', async () => {
    // Codex registered no model while Claude did: the Codex tab has nothing to edit.
    const filtered = 'No models for Codex. Choose another provider.';
    for (const [query, found] of [
      ['account order', 'Accounts and models · Account order'],
      ['replacement models', 'Accounts and models · Replacement models'],
      ['context limit', 'Quota and waiting · Context limit'],
    ]) {
      const page = await mount(createElement(searched(query, () => {}, 'codex')));
      await settle(700);
      expect(byText(document, found)).toBeUndefined();
      // Claude has models, so the cause is the filter, and the way out is another provider.
      expect(document.body.textContent).toContain(`${found}: ${filtered}`);
      expect(document.body.textContent).not.toContain('No models yet');
      page.unmount();
    }
    // Each section says the same cause; the context card does not speak of ordering.
    const page = await mount(createElement(searched('', () => {}, 'codex')));
    await settle(700);
    expect(document.body.textContent).toContain(filtered);
    await page.run(() => byText(document, 'Quota and waiting')!.click());
    await settle(100);
    expect(document.body.textContent).toContain(
      `There is no model to set a context limit for. ${filtered}`
    );
    expect(document.body.textContent).not.toContain('nothing to order');
    expect(document.body.textContent).not.toContain('Applies to');
    page.unmount();
  });
});

describe('Local tools: examples to copy on your own machine, sent nowhere (ticket 37)', () => {
  const openLocal = async () => {
    const page = await openSettings();
    await page.run(() => byText(document, 'Local tools')!.click());
    await settle(100);
    return page;
  };
  const text = () => document.body.textContent ?? '';
  /** Requests the Local tools section could have caused: anything but the page's own reads. */
  const sentSince = (count: number) =>
    calls.slice(count).filter((call) => !(call.method === 'GET' && /snapshot$/.test(call.path)));

  test('Claude Code’s steps use the band’s own titles, say what 0 does and keep the cache TTL apart (P2-10)', async () => {
    const page = await openLocal();
    const from = calls.length;
    expect(text()).toContain('In Claude Code, open /config.');
    expect(text()).toContain('Set Suggest a handoff at (% of context) to 60.');
    expect(text()).toContain('Set Ask before a switch above (tokens) to 100000.');

    await page.run(() => type('local-handoffAt', '0'));
    await page.run(() => type('local-confirmColdAbove', '0'));
    expect(text()).toContain('Set Suggest a handoff at (% of context) to 0.');
    expect(text()).toContain('Set Ask before a switch above (tokens) to 0.');
    expect(text()).toContain('0 turns suggestions off');
    expect(text()).toContain('0 always asks');
    // A value the band would not keep is named at its field, and no step gives it.
    await page.run(() => type('local-handoffAt', '150'));
    expect(document.getElementById('local-handoffAt-error')?.textContent).toBe(
      'A whole number from 0 to 100.'
    );
    expect(text()).not.toContain('to 150.');

    // No lifetime is set until one is chosen; then it is one env key, in JSON of its own.
    expect(document.getElementById('local-cache-json')).toBeNull();
    expect(text()).toContain('Remove CLAUDE_CODE_PROMPT_CACHE_TTL');
    expect(text()).toContain('CLAUDE_CONFIG_DIR');
    await page.run(() => choose(document.getElementById('local-cacheTtl'), '1h'));
    expect(JSON.parse(document.getElementById('local-cache-json')!.textContent!)).toEqual({
      env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' },
    });
    expect(text()).toContain('Remove CLAUDE_CODE_PROMPT_CACHE_TTL');
    // The handoff prompt stays a file of the reader's: where it goes and how to undo it.
    await page.run(() => choose(document.getElementById('local-handoffPrompt'), 'local_file'));
    expect(text()).toContain('quota-band/handoff-prompt.md');
    expect(text()).toContain('Remove the file');
    // Connecting and undoing it are the README's to explain; the page says where.
    expect(text()).toContain('follow step 3 of the cliproxy-kit README');
    expect(text()).toContain('see “Update and uninstall” there');
    expect(text()).not.toContain('scripts/');
    expect(sentSince(from)).toEqual([]);
    page.unmount();
  });

  test('the agents’ query: models optional, a blank floor is no verdict, a window asks schema 2 (N4)', async () => {
    const page = await openLocal();
    const from = calls.length;
    await page.run(() => document.getElementById('client-pool')!.click());
    const command = () => document.getElementById('local-pool-command')?.textContent ?? null;
    expect(command()).toBe('quota-pool');
    expect(document.getElementById('local-pool-install')).not.toBeNull();
    // One name for each window the accounts hold, as the Ledger names it, and the week only once.
    const windows = document.getElementById('local-pool-window') as HTMLSelectElement;
    expect([...windows.options].map((option) => option.text)).toEqual([
      'Weekly',
      '5-hour',
      '30-day',
      'Weekly Fable',
    ]);
    expect(text()).toContain('remove ~/.local/bin/quota-pool');
    await page.run(() => type('local-pool-floor', '25'));
    expect(command()).toBeNull();
    expect(document.getElementById('local-pool-floor-error')?.textContent).toBe(
      'Choose a model first.'
    );
    const box = (name: string) =>
      [...document.querySelectorAll<HTMLLabelElement>('#local-pool-models label')]
        .find((label) => label.textContent === name)!
        .querySelector('input')!;
    await page.run(() => box('Opus 5.5').click());
    expect(command()).toBe('quota-pool --model claude-opus-5-5 --floor 25');
    await page.run(() => type('local-pool-floor', ''));
    expect(command()).toBe('quota-pool --model claude-opus-5-5');
    await page.run(() => type('local-pool-floor', '0'));
    expect(command()).toBe('quota-pool --model claude-opus-5-5 --floor 0');
    await page.run(() => choose(document.getElementById('local-pool-window'), '30d'));
    expect(command()!.split('\n')[0]).toBe(
      'quota-pool --schema-version 2 --model claude-opus-5-5 --window 30d --floor 0'
    );
    expect(command()).not.toContain('\n');
    expect(text()).toContain('QUOTA_POOL_URL and QUOTA_POOL_KEY');
    expect(text()).toContain('each selected model, window and floor in the JSON');
    expect(sentSince(from)).toEqual([]);
    page.unmount();
  });

  test('Codex and Gemini are set up apart, and a client choice turns no other off', async () => {
    const page = await openLocal();
    const from = calls.length;
    await page.run(() => document.getElementById('client-codex')!.click());
    expect(document.querySelectorAll('[aria-labelledby^="local-card"]')).toHaveLength(1);
    expect(text()).not.toContain('<thread');
    expect(text()).toContain('QUOTA_POOL_URL');
    expect(text()).toContain('QUOTA_POOL_KEY');
    expect(document.getElementById('local-codex-setup')?.textContent).toBe('./setup install --link');
    await page.run(() => type('local-thread', 'bad;echo'));
    expect(document.getElementById('local-thread-error')).not.toBeNull();
    expect(document.getElementById('local-codex-read')).toBeNull();
    await page.run(() => type('local-thread', 'my.thread'));
    expect(document.getElementById('local-codex-read')?.textContent).toBe(
      "quota-session show --session 'codex:my.thread'"
    );
    await page.run(() => choose(document.getElementById('local-codex'), 'switch'));
    await page.run(() => type('local-account', 'bad;echo'));
    expect(document.getElementById('local-account-error')).not.toBeNull();
    expect(document.getElementById('local-codex-action')).toBeNull();
    await page.run(() => type('local-account', 'abcd0123456789ef'));
    expect(text()).toContain("quota-session switch abcd0123456789ef --session 'codex:my.thread'");
    await page.run(() => choose(document.getElementById('local-codex'), 'codex_statusline'));
    expect(text()).toContain('setup install --codex --link');
    expect(text()).toContain("quota-session show --session 'codex:my.thread'");
    expect(text()).toContain('setup doctor');
    expect(text()).toContain('setup remove --codex');
    expect(text()).not.toContain('quota-session switch');
    await page.run(() => document.getElementById('client-gemini')!.click());
    // Gemini CLI through the proxy is its own part: two variables with placeholders, never a key,
    // a command or an expansion, then /auth.
    const env = document.getElementById('local-gemini-env')?.textContent ?? '';
    expect(env).toBe('GOOGLE_GEMINI_BASE_URL="<proxy address>"\nGEMINI_API_KEY="<client key>"');
    expect(env).not.toMatch(/\$|`|\bexport\b/);
    expect(text()).toContain('Run /auth and choose Use Gemini API key');
    expect(text()).toContain('Send a request and check for it under Gemini in Usage.');
    expect(document.getElementById('local-pool-install')).toBeNull();
    expect(text()).toContain('remove both lines and change /auth');
    expect(text()).toContain('Sign in with Google bypasses the proxy');
    await page.run(() => document.getElementById('client-codex')!.click());
    await page.run(() => choose(document.getElementById('local-codex'), 'watch'));
    expect(text()).toContain("quota-session watch --session 'codex:my.thread'");
    expect(sentSince(from)).toEqual([]);
    expect(document.getElementById('local-gemini')).toBeNull();
    page.unmount();
  });

  test('restoring the policy defaults leaves the local choices, and none asks for a key or an address', async () => {
    const page = await openLocal();
    await page.run(() => type('local-handoffAt', '75'));
    await page.run(() => choose(document.getElementById('local-cacheTtl'), '5m'));
    // The reset is offered beside the settings it resets, in the other sections.
    await page.run(() => byText(document, 'Accounts and models')!.click());
    await page.run(() => byText(document, 'Reset draft to defaults')!.click());
    await page.run(() => byText(document, 'Reset draft')!.click());
    await settle(700);
    expect(lastBody('validate').policy).toEqual(DEFAULTS);
    await page.run(() => byText(document, 'Local tools')!.click());
    expect((document.getElementById('local-handoffAt') as HTMLInputElement).value).toBe('75');
    expect((document.getElementById('local-cacheTtl') as HTMLSelectElement).value).toBe('5m');
    // Every field here is a number, a choice or a model: none takes a key, an address or a path.
    const fields = [
      ...document.querySelectorAll<HTMLInputElement>('[aria-labelledby^="local-card"] input'),
    ];
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) expect(['text', 'checkbox']).toContain(field.type);
    expect(
      document.querySelector('[aria-labelledby^="local-card"] input[type="password"]')
    ).toBeNull();
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('the finder reaches a local setting and focuses it', async () => {
    const page = await openSettings();
    await page.run(() => {
      const search = document.querySelector<HTMLInputElement>('input[name="search"]')!;
      search.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        search,
        'cache'
      );
      search.dispatchEvent(new Event('keyup', { bubbles: true }));
    });
    await page.run(() => byText(document, 'Local tools · Prompt cache lifetime')!.click());
    await settle(100);
    expect(document.activeElement?.id).toBe('local-cacheTtl');
    page.unmount();
  });
});

const selector = 'sel-' + 'a'.repeat(24);
const unlabelled = 'sel-' + 'f'.repeat(24);
const payer = (field: string, row = 0) =>
  document.getElementById(`settings-payer-${row}-${field}`)!;

const findPayers = async (page: Awaited<ReturnType<typeof openSettings>>) => {
  await page.run(() => {
    const search = document.querySelector<HTMLInputElement>('input[name="search"]')!;
    search.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      search,
      'claude_extra_usage'
    );
    search.dispatchEvent(new Event('keyup', { bubbles: true }));
  });
  await page.run(() => byText(document, 'Accounts and models · Claude extra usage')!.click());
  expect(document.activeElement?.id).toBe('settings-payer-add');
};

describe('Claude extra usage in Settings', () => {
  test('only the chosen scope reaches a draft, with separate permissions and no write', async () => {
    payerSupport = true;
    const page = await openSettings();
    expect(Boolean(byText(document, 'Add rule'))).toBe(true);
    expect(lastBody('validate').policy).toEqual(running);
    expect(calls.some((call) => call.path.endsWith('/selectors'))).toBe(false);
    await findPayers(page);
    const add = byText(document, 'Add rule')!;
    expect(add).toBeTruthy();
    await page.run(() => add.click());
    await settle(400);
    expect(document.activeElement).toBe(payer('model'));
    expect(document.body.textContent).toContain('Identify this client');
    expect(document.body.textContent).toContain('Studio');
    expect((payer('payer_scope') as HTMLSelectElement).value).toBe('');
    await page.run(() => choose(payer('model'), FABLE));
    await settle();
    await page.run(() => choose(payer('account_reference'), 'acc_lab'));
    await page.run(() => choose(payer('payer_scope'), selector));
    for (const flag of ['automatic', 'manual']) {
      expect(payer(flag).getAttribute('aria-checked')).toBe('false');
      await page.run(() => payer(flag).click());
    }
    await page.run(() => payer('automatic').click());
    await settle(400);
    expect(lastBody('validate').policy.claude_extra_usage).toEqual([
      {
        model: FABLE,
        account_reference: 'acc_lab',
        mode: 'standard',
        payer_scope: selector,
        manual: true,
        automatic: false,
      },
    ]);
    expect(JSON.stringify(lastBody('validate'))).not.toContain('private-fixture');
    expect(writes()).toEqual([]);
    page.unmount();
  });

  /** The rule fields marked wrong now, by id, with their words. */
  const marked = () =>
    [...document.querySelectorAll('[aria-invalid="true"]')].map(({ id }) => [
      id.replace('settings-payer-', ''),
      errorOf(id).error,
    ]);

  test('a new rule marks a field only once it was left', async () => {
    payerSupport = true;
    const page = await openSettings();
    await findPayers(page);
    await page.run(() => byText(document, 'Add rule')!.click());
    await settle(400);
    expect(document.activeElement?.id).toBe(payer('model').id);
    expect(marked()).toEqual([]);
    expect(document.body.textContent).not.toContain('Check the marked fields');
    expect(document.body.textContent).not.toContain('Go to the');
    expect(document.body.textContent).not.toContain('Choose a verified client.');
    // The window losing focus leaves the field where it was.
    await page.run(() =>
      payer('model').dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    );
    expect(marked()).toEqual([]);
    await page.run(() => payer('account_reference').focus());
    expect(marked()).toEqual([['0-model', 'Choose a model.']]);
    expect(document.body.textContent).toContain('Check the marked fields');
    expect(Boolean(byText(document, 'Go to the problem'))).toBe(true);
    await page.run(() => payer('payer_scope').focus());
    await page.run(() => payer('payer_scope').blur());
    expect(marked()).toEqual([
      ['0-model', 'Choose a model.'],
      ['0-account_reference', 'Choose an account.'],
      ['0-payer_scope', 'Choose a verified client.'],
    ]);
    expect(document.body.textContent?.match(/Choose a verified client\./g)).toHaveLength(1);
    page.unmount();
  });

  test('Save on an unfinished rule marks its empty fields and goes to the first', async () => {
    payerSupport = true;
    const page = await openSettings();
    await findPayers(page);
    await page.run(() => byText(document, 'Add rule')!.click());
    await page.run(() => choose(payer('model'), FABLE));
    await settle(400);
    expect(marked()).toEqual([]);
    await page.run(() => byText(document, 'Quota and waiting')!.click());
    const save = () => byText(document, 'Save') as HTMLButtonElement;
    expect(save().disabled).toBe(false);
    await page.run(() => save().click());
    expect(marked()).toEqual([
      ['0-account_reference', 'Choose an account.'],
      ['0-payer_scope', 'Choose a verified client.'],
    ]);
    expect(document.activeElement?.id).toBe(payer('account_reference').id);
    // Pressed again, it goes there again: it never waits for a field without saying which.
    await page.run(() => payer('payer_scope').focus());
    await page.run(() => save().click());
    expect(document.activeElement?.id).toBe(payer('account_reference').id);
    expect(writes()).toEqual([]);
    page.unmount();
  });

  /** Presses the mouse on an element, which takes the focus, and lets go of it over another one. */
  const pressDown = (page: Awaited<ReturnType<typeof openSettings>>, on: HTMLElement) =>
    page.run(() => {
      on.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      on.focus();
    });
  const release = (page: Awaited<ReturnType<typeof openSettings>>, over: HTMLElement) =>
    page.run(() => over.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })));

  test('a press that leaves an empty field moves nothing before it ends, and then takes effect', async () => {
    payerSupport = true;
    const page = await openSettings();
    await findPayers(page);
    await page.run(() => byText(document, 'Add rule')!.click());
    await settle(400);
    const save = byText(document, 'Save')!;
    const before = document.body.innerHTML;
    await pressDown(page, save);
    // An error or a button drawn now would move Save from under the pointer.
    expect(document.body.innerHTML).toBe(before);
    await release(page, save);
    await page.run(() => save.click());
    expect(marked()).toEqual([
      ['0-model', 'Choose a model.'],
      ['0-account_reference', 'Choose an account.'],
      ['0-payer_scope', 'Choose a verified client.'],
    ]);
    expect(document.activeElement?.id).toBe(payer('model').id);

    await page.run(() => byText(document, 'Discard')!.click());
    await page.run(() => byText(document, 'Add rule')!.click());
    await settle(400);
    // Let go of elsewhere, the press clicks nothing: the field was left all the same.
    await pressDown(page, byText(document, 'Save')!);
    expect(marked()).toEqual([]);
    await release(page, document.body);
    await settle();
    expect(marked()).toEqual([['0-model', 'Choose a model.']]);
    page.unmount();
  });

  test('pressing Remove on the rule being filled in leaves the next rule unmarked', async () => {
    payerSupport = true;
    const page = await openSettings();
    await findPayers(page);
    await page.run(() => byText(document, 'Add rule')!.click());
    await page.run(() => byText(document, 'Add rule')!.click());
    await settle(400);
    await page.run(() => payer('account_reference', 0).focus());
    const remove = byText(document, 'Remove rule 1')!;
    await pressDown(page, remove);
    await release(page, remove);
    await page.run(() => remove.click());
    await settle(400);
    expect(Boolean(payer('model', 1))).toBe(false);
    expect(errorOf(payer('account_reference').id).invalid).toBe(false);
    page.unmount();
  });

  test.each(['saved', 'new'])(
    'a model change that empties the account of a %s rule marks it only once left or saved',
    async (kind) => {
      payerSupport = true;
      if (kind === 'saved') payerRows = [runningRule()];
      const page = await openSettings();
      await findPayers(page);
      if (kind === 'new') {
        await page.run(() => byText(document, 'Add rule')!.click());
        await page.run(() => choose(payer('model'), FABLE));
        await settle();
        await page.run(() => payer('account_reference').focus());
        await page.run(() => choose(payer('account_reference'), 'acc_lab'));
        await page.run(() => payer('payer_scope').focus());
        await page.run(() => choose(payer('payer_scope'), selector));
      }
      const account = () => payer('account_reference') as HTMLSelectElement;
      const changeModel = async (model: string) => {
        await page.run(() => payer('model').focus());
        await page.run(() => choose(payer('model'), model));
        await settle(400);
        expect(account().value).toBe('');
      };
      const missing = [['0-account_reference', 'Choose an account.']];
      await settle(400);
      expect(account().value).toBe('acc_lab');
      expect(marked()).toEqual([]);

      await changeModel('claude-opus-5-5');
      expect(marked()).toEqual([]);
      await page.run(() => account().focus());
      expect(marked()).toEqual([]);
      await page.run(() => account().blur());
      expect(marked()).toEqual(missing);
      // The account was empty and marked already: another model does not take that back.
      await changeModel(FABLE);
      expect(marked()).toEqual(missing);

      await page.run(() => choose(account(), 'acc_lab'));
      await changeModel('claude-opus-5-5');
      expect(marked()).toEqual([]);
      await page.run(() => byText(document, 'Save')!.click());
      expect(marked()).toEqual(missing);
      expect(document.activeElement?.id).toBe(account().id);
      expect(writes()).toEqual([]);
      page.unmount();
    }
  );

  test('removing a rule keeps the ones after it unmarked, and leaving Settings marks nothing', async () => {
    payerSupport = true;
    payerRows = [runningRule()];
    const page = await openSettings();
    await page.run(() => byText(document, 'Add rule')!.click());
    await settle(400);
    await page.run(() => byText(document, 'Remove rule 1')!.click());
    await settle(400);
    expect(Boolean(payer('model', 1))).toBe(false);
    // Focus went to the rule that took the removed one's place, not off it.
    expect(document.activeElement?.id).toBe(payer('model').id);
    expect(errorOf(payer('account_reference').id).invalid).toBe(false);
    expect(errorOf(payer('payer_scope').id).invalid).toBe(false);
    page.unmount();
  });

  /** Removes the first rule as a pointer does, leaving the field that has focus, then takes it back. */
  const removeFirstAndUndo = async (page: Awaited<ReturnType<typeof openSettings>>) => {
    const button = byText(document, 'Remove rule 1')!;
    await page.run(() => button.focus());
    await page.run(() => button.click());
    await settle(400);
    await page.run(() => byText(document, 'Undo')!.click());
    await settle(400);
  };

  test('Undo of a removed new rule marks only the field that was left', async () => {
    payerSupport = true;
    const page = await openSettings();
    await findPayers(page);
    await page.run(() => byText(document, 'Add rule')!.click());
    await settle(400);
    await removeFirstAndUndo(page);
    expect(marked()).toEqual([['0-model', 'Choose a model.']]);
    expect(Boolean(byText(document, 'Go to the problem'))).toBe(true);
    page.unmount();
  });

  test('Undo of a removed rule returns a new rule after it with its untouched fields unmarked', async () => {
    payerSupport = true;
    payerRows = [runningRule()];
    const page = await openSettings();
    await page.run(() => byText(document, 'Add rule')!.click());
    await settle(400);
    await removeFirstAndUndo(page);
    expect((payer('model', 0) as HTMLSelectElement).value).toBe(FABLE);
    expect(marked()).toEqual([['1-model', 'Choose a model.']]);
    page.unmount();
  });

  test('a lost association stays inactive and replacement needs new permission', async () => {
    payerSupport = true;
    payerRows = [
      {
        account_reference: 'acc_lab',
        model: FABLE,
        mode: 'standard',
        payer_scope: 'sel-' + '0'.repeat(24),
        manual: false,
        automatic: true,
      },
    ];
    const page = await openSettings();
    expect(document.body.textContent).toContain('Choose a verified client.');
    expect((payer('manual') as HTMLButtonElement).disabled).toBe(true);
    expect((payer('automatic') as HTMLButtonElement).disabled).toBe(false);
    await page.run(() => choose(payer('payer_scope'), selector));
    expect(payer('automatic').getAttribute('aria-checked')).toBe('false');
    expect(document.body.textContent).toContain('No active permission');
    await page.run(() => payer('manual').click());
    await page.run(() => byText(document, 'Discard')!.click());
    expect(document.body.textContent).toContain('Choose a verified client.');
    expect((payer('payer_scope') as HTMLSelectElement).value).toBe(payerRows[0].payer_scope);
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('compiler errors focus the first field across sections, including a duplicate row', async () => {
    payerSupport = true;
    const page = await openSettings();
    expect(Boolean(byText(document, 'Add rule'))).toBe(true);
    expect(lastBody('validate').policy).toEqual(running);
    expect(calls.some((call) => call.path.endsWith('/selectors'))).toBe(false);
    await findPayers(page);
    const add = byText(document, 'Add rule')!;
    await page.run(() => add.click());
    await settle(400);
    await page.run(() => byText(document, 'Save')!.click());
    expect(errorOf(payer('account_reference').id).invalid).toBe(true);
    await page.run(() => byText(document, 'Quota and waiting')!.click());
    await page.run(() => byText(document, 'Go to the first of 3 problems')!.click());
    expect(document.activeElement).toBe(payer('model'));
    for (const i of [0, 1]) {
      if (i) await page.run(() => byText(document, 'Add rule')!.click());
      await page.run(() => choose(payer('model', i), FABLE));
      await settle();
      await page.run(() => choose(payer('account_reference', i), 'acc_lab'));
      await page.run(() => choose(payer('payer_scope', i), selector));
    }
    await settle(400);
    await page.run(() => byText(document, 'Go to the problem')!.click());
    expect(document.activeElement).toBe(payer('model', 1));
    expect(errorOf(payer('model', 1).id).error).toContain('already have a rule');
    await page.run(() => choose(payer('payer_scope', 1), unlabelled));
    await settle(400);
    expect(document.querySelector('[aria-invalid="true"]')).toBeNull();
    await page.run(() => byText(document, 'Discard')!.click());
    expect(payer('model')).toBeNull();
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('a rule names its model, account and client, with a code only to tell twins apart', async () => {
    payerSupport = true;
    payerRows = [runningRule()];
    twinLabels = true;
    const page = await openSettings();
    const options = (field: string) =>
      [...payer(field).querySelectorAll('option')].map((option) => option.textContent);
    expect(options('model')).toContain('Fable 5.2');
    expect(options('model').join()).not.toContain('claude-');
    expect(options('account_reference')).toEqual([
      'Choose…',
      'a••• · …cc_lab',
      'a••• · …_other',
    ]);
    expect(options('payer_scope')).toEqual(['Choose…', 'Studio', unlabelled]);
    page.unmount();
    // Nothing to tell apart: the label alone. A reference no list holds is never shown.
    twinLabels = false;
    payerRows = [{ ...runningRule(), account_reference: 'acc_gone' }];
    const next = await openSettings();
    expect(options('account_reference')).toEqual(['Choose…', 'Missing account', 'a•••']);
    next.unmount();
  });

  const runningRule = () => ({
    account_reference: 'acc_lab',
    model: FABLE,
    mode: 'standard' as const,
    payer_scope: selector,
    manual: false,
    automatic: true,
  });

  test('a duplicate lands on the repeated row, never on a blank row before it', async () => {
    payerSupport = true;
    const page = await openSettings();
    await findPayers(page);
    for (let i = 0; i < 4; i++)
      await page.run(() => byText(document, 'Add rule')!.click());
    for (const i of [0, 3]) {
      await page.run(() => choose(payer('model', i), FABLE));
      await settle();
      await page.run(() => choose(payer('account_reference', i), 'acc_lab'));
      await page.run(() => choose(payer('payer_scope', i), selector));
    }
    await settle(400);
    // Rows 1 and 2 are blank and alike, but a row with its own problem is never compared.
    expect(errorOf(payer('model', 3).id).error).toContain('already have a rule');
    expect(errorOf(payer('model', 2).id).error).toBe('Choose a model.');
    for (const n of [3, 2]) await page.run(() => byText(document, `Remove rule ${n}`)!.click());
    await settle(400);
    expect(errorOf(payer('model', 1).id).error).toContain('already have a rule');
    // A permission makes the repeat another rule for the same scope: still that row's error.
    await page.run(() => payer('manual', 1).click());
    await settle(400);
    expect(lastBody('validate').policy.claude_extra_usage?.[1].manual).toBe(true);
    expect(errorOf(payer('model', 1).id).error).toContain('already have a rule');
    expect(errorOf(payer('model').id).invalid).toBe(false);
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('removing the last rule keeps the editor and moves focus to its add button', async () => {
    payerSupport = true;
    payerRows = [runningRule()];
    const page = await openSettings();
    await page.run(() => byText(document, 'Remove rule 1')!.click());
    expect(payer('model')).toBeNull();
    expect(document.activeElement?.id).toBe('settings-payer-add');
    page.unmount();
  });

  test('a search over a hand-edited rule with a number in a field finds nothing and breaks nothing', async () => {
    payerSupport = true;
    payerRows = [{ ...runningRule(), model: 5 as unknown as string }];
    const page = await openSettings();
    expect((payer('model') as HTMLSelectElement).value).toBe('5');
    await page.run(() => {
      const search = document.querySelector<HTMLInputElement>('input[name="search"]')!;
      search.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        search,
        'no-such-setting'
      );
      search.dispatchEvent(new Event('keyup', { bubbles: true }));
    });
    expect(payer('model')).not.toBeNull();
    expect(byText(document, 'Choose model · 1')).toBeUndefined();
    page.unmount();
  });

  test('a field the plugin answers beyond the six is kept, never blamed on config.yaml', async () => {
    payerSupport = true;
    // A newer plugin's running rule with a field this page does not know (the schema read path).
    payerRows = [{ ...runningRule(), note: 'from-a-newer-plugin' } as PayerRule];
    const page = await openSettings();
    expect(document.body.textContent).not.toContain('config.yaml holds the unexpected field');
    expect((payer('payer_scope') as HTMLSelectElement).value).toBe(selector);
    await page.run(() => choose(payer('payer_scope'), unlabelled));
    await settle(400);
    expect(lastBody('validate').policy.claude_extra_usage?.[0]).toMatchObject({
      note: 'from-a-newer-plugin',
      payer_scope: unlabelled,
    });
    expect(writes()).toEqual([]);
    page.unmount();
  });

  test('an unread account view says so and never calls the account missing', async () => {
    payerSupport = true;
    modelViewDown = true;
    payerRows = [runningRule()];
    const page = await openSettings();
    const text = document.body.textContent;
    expect(text).toContain("Account list unavailable");
    expect(text).not.toContain('Choose a verified account');
    expect((payer('automatic') as HTMLButtonElement).disabled).toBe(false);
    page.unmount();
  });

  test('an unread selector listing says so and never calls the association lost', async () => {
    payerSupport = true;
    selectorsDown = true;
    payerRows = [runningRule()];
    const page = await openSettings();
    const text = document.body.textContent;
    expect(text).toContain('Client list unavailable');
    await page.run(() => payer('automatic').click());
    await settle(400);
    expect(lastBody('validate').policy.claude_extra_usage?.[0].automatic).toBe(false);
    expect((payer('automatic') as HTMLButtonElement).disabled).toBe(true);
    selectorsDown = false;
    await page.run(() => byText(document, 'Retry')!.click());
    await settle();
    expect(text).not.toContain('Choose a verified client.');
    expect((payer('automatic') as HTMLButtonElement).disabled).toBe(false);
    page.unmount();
  });
});

test('signing in again after a refused request keeps edits without saving them', async () => {
  const page = await openLimits();
  try {
    await page.run(() => type(POLL, '27'));
    await settle();
    globalThis.fetch = (async () => new Response(null, { status: 401 })) as unknown as typeof fetch;
    await page.run(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(document.body.textContent).toContain('Key rejected');
    expect(document.getElementById(POLL) === null).toBe(true);
    globalThis.fetch = plugin;
    await page.run(() => submitKey('new-test-key'));
    await settle();
    await page.run(() => byText(document, 'Quota and waiting')!.click());
    expect((document.getElementById(POLL) as HTMLInputElement).value).toBe('27');
    expect(writes()).toEqual([]);
  } finally {
    page.unmount();
  }
});

describe('Leaving the page while a save is unresolved', () => {
  const headers = { ETag: '"a"', 'X-CPA-SERVER-ID': 'lab' };
  let dropWrite = true;
  let readsDown = false;
  let filePolicy: Effective | null = null;
  /** The plugin, behind a host that tags its file and answers or drops the conditional write. */
  const host = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://lab.invalid');
    const method = init?.method ?? 'GET';
    const settings = '/v8/management/config/plugins/configs/quota-pilot';
    if (method === 'PUT') {
      if (dropWrite) throw new TypeError('Failed to fetch');
      filePolicy = JSON.parse(String(init?.body));
      return Response.json({ status: 'ok' }, { headers });
    }
    if (readsDown && method === 'GET' && url.pathname.endsWith('/quota-pilot/schema'))
      return Response.json({ error: 'unavailable' }, { status: 503 });
    if (method === 'GET' && url.pathname === settings && filePolicy)
      return Response.json({ policy: filePolicy }, { headers: { ...headers, ETag: '"b"' } });
    const answer = await plugin(input, init);
    const body = await answer.json();
    // The digest names the policy: only the running interval compiles to the running digest.
    if (url.pathname.endsWith('/quota-pilot/validate') && body.valid)
      body.digest =
        body.effective.idle_poll_minutes === running.idle_poll_minutes
          ? snapshot.policy.digest
          : 'edited';
    return Response.json(body, { status: answer.status, headers });
  }) as typeof fetch;
  const leaving = () => {
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    return leave.defaultPrevented;
  };
  const saveInterval = async () => {
    globalThis.fetch = host;
    const page = await openLimits();
    await page.run(() => type(POLL, '17'));
    await settle();
    expect(leaving()).toBe(true);
    await page.run(() => byText(document, 'Save')!.click());
    await settle(100);
    return page;
  };
  beforeEach(() => {
    dropWrite = true;
    readsDown = false;
    filePolicy = null;
  });

  test('a dropped write still asks before the edit can be lost', async () => {
    const page = await saveInterval();
    try {
      readsDown = true;
      expect(document.body.textContent).toContain('Checking…');
      expect(byText(document, 'Settings●Unsaved changes')).toBeFalsy();
      expect(leaving()).toBe(true);
      await settleUntil('Couldn’t confirm the change.');
      expect(document.body.textContent).toContain('Couldn’t confirm the change.');
      expect(leaving()).toBe(true);
    } finally {
      page.unmount();
    }
  });

  test('a write the file holds lets the page go while it waits to apply', async () => {
    dropWrite = false;
    const page = await saveInterval();
    try {
      expect(document.body.textContent).toContain('Saved. Waiting for the proxy.');
      expect(leaving()).toBe(false);
      // The plugin takes longer than every automatic check to load the file it holds.
      await settleUntil('Couldn’t confirm the change.');
      expect(document.body.textContent).toContain('Couldn’t confirm the change.');
      expect(leaving()).toBe(false);
      readsDown = true;
      await page.run(() => byText(document, 'Check again')!.click());
      await settle(800);
      expect(leaving()).toBe(false);
    } finally {
      page.unmount();
    }
  });
});

describe('A setting saved elsewhere while this page edits it', () => {
  const conflict = () => document.querySelector('[role="group"].compare') as HTMLElement;
  /** Another editor's save, which the running proxy now answers with. */
  const savedElsewhere = async (page: Awaited<ReturnType<typeof openSettings>>) => {
    policyStatus = { ...snapshot.policy, digest: 'elsewhere', load: 2 };
    await page.run(() => document.dispatchEvent(new Event('visibilitychange')));
    await settle(700);
  };

  test('an account order names its accounts, never their references', async () => {
    const previous = running.account_order;
    try {
      const page = await openSettings();
      await page.run(() => choose(byLabel(document, 'Order for Claude'), 'listed'));
      await settle();
      const mine = lastBody('validate').policy.account_order.claude;
      const accounts = mine.by === 'listed' ? [...mine.accounts] : [];
      running.account_order = { claude: { by: 'listed', accounts: [...accounts].reverse() } };
      await savedElsewhere(page);
      const [first, second] = accounts.map(
        (reference) =>
          decisionWith(false).serving.rows.find((row) => row.account_reference === reference)!.label
      );
      const text = conflict().textContent;
      expect(text).toContain('Account order · Claude');
      expect(text).toContain(`Saved · ${second}, ${first}`);
      expect(text).toContain(`Your edit · ${first}, ${second}`);
      expect(text).not.toContain('acc_');
      page.unmount();
    } finally {
      running.account_order = previous;
    }
  });

  test('a replacement order names its models', async () => {
    const previous = running.fallback_map;
    try {
      const page = await openSettings();
      await page.run(() => byText(document, 'Try the Fable example')!.click());
      await page.run(() => byText(document, 'Apply to the draft')!.click());
      await settle();
      running.fallback_map = {
        [`claude:${FABLE}`]: [{ provider: 'claude', model: 'claude-sonnet-5-6', mode: 'auto' }],
      };
      await savedElsewhere(page);
      const text = conflict().textContent;
      expect(text).toContain('Fable 5.2');
      expect(text).toContain('Saved · Claude · Sonnet 5.6 · Automatic');
      expect(text).toContain(
        'Your edit · Claude · Opus 5.5 · Automatic / Codex · gpt-6.3-astra · Ask in Claude Code'
      );
      expect(text).not.toContain('claude-');
      page.unmount();
    } finally {
      running.fallback_map = previous;
    }
  });

  test('an extra usage rule names its model, account and client', async () => {
    payerSupport = true;
    const rule = {
      account_reference: 'acc_lab',
      model: FABLE,
      mode: 'standard' as const,
      payer_scope: selector,
      manual: false,
      automatic: true,
    };
    payerRows = [rule];
    const page = await openSettings();
    await page.run(() => payer('manual').click());
    await settle();
    payerRows = [{ ...rule, automatic: false, payer_scope: unlabelled }];
    await savedElsewhere(page);
    const text = conflict().textContent;
    expect(text).toContain('Claude extra usage');
    const [{ label }] = decisionWith(false).serving.rows;
    expect(text).toContain(`Your edit · Fable 5.2 · ${label} · Studio · `);
    expect(text).toContain(`Saved · Fable 5.2 · ${label} · ${unlabelled} · `);
    expect(text).not.toContain('acc_');
    expect(text).not.toContain('claude-');
    page.unmount();
  });
});

test('Local tools offers no reset of a draft it does not show, and keeps the focus', async () => {
  const page = await openSettings();
  await page.run(() => byText(document, 'Local tools')!.click());
  expect(Boolean(byText(document, 'Reset draft to defaults'))).toBe(false);
  await page.run(() => byText(document, 'Accounts and models')!.click());
  await page.run(() => byText(document, 'Reset draft to defaults')!.click());
  expect(document.body.textContent).toContain('Reset all models and rules');
  await page.run(() => byText(document, 'Local tools')!.click());
  expect(document.body.textContent).not.toContain('Reset all models and rules');
  await page.run(() => byText(document, 'Accounts and models')!.click());
  await page.run(() => byText(document, 'Cancel')!.click());
  await page.run(() => choose(byLabel(document, 'Order for Claude'), 'most_left'));
  await page.run(() => byText(document, 'Local tools')!.click());
  const discard = byText(document, 'Discard')!;
  await page.run(() => discard.focus());
  await page.run(() => discard.click());
  expect(document.activeElement?.textContent).toBe('Local tools');
  page.unmount();
});

test('a control asked for stays in place while the cards above it load', async () => {
  payerSupport = true;
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  const seen: string[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) {
    seen.push(this.id);
  };
  const page = await openSettings();
  root.append(page.host);
  try {
    await findPayers(page);
    const asked = seen.length;
    expect(seen[seen.length - 1]).toBe('settings-payer-add');
    // A card above it draws its content.
    await page.run(() => root.prepend(document.createElement('p')));
    expect(seen.length).toBeGreaterThan(asked);
    // The reader takes over: nothing moves the page again.
    await page.run(() => root.dispatchEvent(new Event('wheel')));
    const left = seen.length;
    await page.run(() => root.prepend(document.createElement('p')));
    expect(seen).toHaveLength(left);
  } finally {
    Element.prototype.scrollIntoView = original;
    page.unmount();
  }
});
