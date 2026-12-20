import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { act, createElement } from 'react';
import i18n from '@/i18n';
import { QuotaSettings } from '@/features/quota/components/QuotaSettings';
import { usePolicyEditor, type PolicyEditor } from '@/features/quota/hooks/usePolicyEditor';
import { submitKey } from '@/services/api/client';
import type { PayerRule } from '@/types/policy.gen';
import { DEFAULTS } from './fixtures/quotaPilotPolicy';
import { mount, withDom } from './setup/dom';

withDom();

const root = '/v8/management/config/plugins/configs/quota-pilot';
const realFetch = globalThis.fetch;
const policy = { ...DEFAULTS, idle_poll_minutes: 90 };
const problem = { path: 'policy.recovery.first_rest_minutes', code: 'above_max_rest' };
const digest = (value: unknown) => Bun.hash(JSON.stringify(value)).toString(16).padStart(64, '0');
const fresh = () => ({
  server: { port: 8081 },
  plugins: { configs: { 'quota-pilot': { enabled: true, note: 'keep me', policy: DEFAULTS } } },
});
let file = fresh();
let running: typeof DEFAULTS = DEFAULTS;
let load = 1;
let rejected = false;
let rejection = problem;
/** The rejected file's policy as the plugin hands it to edit; null when Settings cannot hold it. */
let fileDraft: unknown = null;
let payers = false;
let conflict = false;
let lost = false;
let writes = 0;
let editor: PolicyEditor;
const settle = (ms = 350) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const text = () => document.body.textContent ?? '';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});
beforeEach(() => {
  submitKey('test-key');
  file = fresh();
  running = DEFAULTS;
  rejected = conflict = lost = payers = false;
  rejection = problem;
  fileDraft = null;
  load = 1;
  writes = 0;
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const stanza = file.plugins.configs['quota-pilot'];
    const headers = { ETag: '"a"', 'X-CPA-SERVER-ID': 'test' };
    if (path === root && init.method === 'GET') return Response.json(stanza, { headers });
    if (init.method === 'PUT') {
      writes++;
      expect(path).toBe(root + '/policy');
      expect(new Headers(init.headers).get('If-Match')).toBe('"a"');
      if (conflict) return Response.json({ error: 'precondition_failed' }, { status: 412 });
      stanza.policy = JSON.parse(String(init.body));
      if (lost) throw new Error('connection dropped');
      return Response.json({ status: 'ok' }, { headers });
    }
    if (path.endsWith('/schema')) {
      return Response.json(
        {
          active: {
            digest: digest(running),
            load,
            effective: running,
            rejection: rejected && rejection,
            file: rejected ? fileDraft : null,
          },
          defaults: { policy: DEFAULTS },
          server: { boot_id: 'boot' },
          capabilities: { options: { fallback_map: true, claude_extra_usage: payers } },
        },
        { headers }
      );
    }
    if (path.endsWith('/validate')) {
      const { policy: draft } = JSON.parse(String(init.body));
      // plugin/policy/schema.json: idle_poll_minutes runs from 1 to 1440, and a listed order's
      // accounts are unique, else the order is none the schema knows.
      const errors = [];
      if (draft.idle_poll_minutes < 1)
        errors.push({ path: 'policy.idle_poll_minutes', code: 'out_of_range' });
      const listed: string[] = draft.account_order?.claude?.accounts ?? [];
      if (new Set(listed).size < listed.length)
        errors.push({ path: 'policy.account_order[0]', code: 'invalid_order' });
      if (errors.length)
        return Response.json({ valid: false, warnings: [], errors }, { status: 422 });
      return Response.json({ valid: true, digest: digest(draft), effective: draft, errors: [] });
    }
    if (path.endsWith('/selectors')) return Response.json({ selectors: [] });
    if (path.includes('/quota-pilot/snapshot'))
      return Response.json({ error: 'unavailable' }, { status: 503 });
    throw new Error('unexpected request');
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  document.body.innerHTML = '';
});

async function open() {
  function Settings() {
    editor = usePolicyEditor(true, 'boot');
    return createElement(QuotaSettings, {
      snapshot: null, editor, tab: 'all', search: '', onSearch: () => {}, choice: '', onChoice: () => {},
    });
  }
  const page = await mount(createElement(Settings));
  await settle();
  return page;
}

async function clickSave(page: Awaited<ReturnType<typeof open>>) {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Save')!;
  await page.run(() => { button.click(); button.click(); });
  expect(writes).toBe(1);
}

async function save() {
  const page = await open();
  await page.run(() => editor.change(() => policy));
  await settle();
  await clickSave(page);
  return page;
}

test('Save writes only the checked policy once and waits for the applied digest', async () => {
  const page = await save();
  const expected = fresh();
  expected.plugins.configs['quota-pilot'].policy = policy;
  expect(file).toEqual(expected);
  expect(text()).toContain('Waiting for the proxy');
  expect(editor.locked).toBe(true);
  load++;
  await settle(860);
  expect(editor.save.phase).toBe('pending');
  running = policy;
  await settle(860);
  expect(text()).toContain('Saved and applied');
  expect(editor.dirty).toBe(false);
  expect(writes).toBe(1);
  page.unmount();
});

test('a new rejection explains why and keeps the draft editable', async () => {
  rejected = true;
  const page = await save();
  expect(editor.save.phase).toBe('pending');
  load++;
  await settle(860);
  expect(text()).toContain('Longer than the longest rest');
  expect(text()).not.toContain('above_max_rest');
  expect(editor.history!.draft).toEqual(policy);
  expect(editor.locked).toBe(false);
  page.unmount();
});

test('a concurrent edit is never overwritten or silently retried', async () => {
  conflict = true;
  const page = await save();
  expect(editor.save.phase).toBe('conflict');
  expect(file).toEqual(fresh());
  expect(editor.history!.draft).toEqual(policy);
  expect(editor.locked).toBe(false);
  page.unmount();
});

test('after losing the response, checking again only reads', async () => {
  lost = true;
  const page = await save();
  expect(editor.save.phase).toBe('unconfirmed');
  running = policy;
  load++;
  await page.run(() => editor.recheck());
  expect(editor.save.phase).toBe('applied');
  expect(writes).toBe(1);
  page.unmount();
});

// Payer rules running, then idle_poll_minutes: 0 written into the file by hand: the reload is
// turned away and the rules are suspended. The schema answers what plugin/operations_test.go
// (TestARejectedReloadKeepsPayerRulesToEdit) checks the plugin answers for that file.
const rule: PayerRule = {
  model: 'claude-opus-5-5',
  account_reference: 'acc_SyntheticPayer',
  mode: 'standard',
  payer_scope: 'sel-0123456789abcdef01234567',
  manual: false,
  automatic: true,
};

test('saving after a rejected reload writes back the payer rules the file holds', async () => {
  payers = rejected = true;
  running = { ...DEFAULTS, idle_poll_minutes: 12, claude_extra_usage: [rule] };
  const edited = { ...running, idle_poll_minutes: 0 };
  file.plugins.configs['quota-pilot'].policy = edited;
  fileDraft = edited;
  rejection = { path: 'policy.idle_poll_minutes', code: 'out_of_range' };
  const page = await open();
  expect(editor.from).toBe('file');
  expect(editor.history!.draft).toEqual(edited);
  expect(text()).toContain(
    'Not applied. Read quota every · Out of range. Correct the draft and save again.'
  );
  expect(text()).toContain(
    'Suspended. None of these rules runs until the settings load without a problem.'
  );

  await page.run(() => editor.change((draft) => ({ ...draft, idle_poll_minutes: 30 })));
  await settle();
  await clickSave(page);
  const saved = { ...running, idle_poll_minutes: 30 };
  expect(file.plugins.configs['quota-pilot']).toEqual({
    ...fresh().plugins.configs['quota-pilot'],
    policy: saved,
  });

  // The next load takes the file and runs its rules again.
  running = saved;
  rejected = false;
  load++;
  await settle(860);
  expect(text()).toContain('Saved and applied');
  expect(text()).not.toContain('Suspended.');
  expect(editor.history!.draft.claude_extra_usage).toEqual([rule]);
  page.unmount();
});

test('a rejected file with no policy to read leaves the last good one, rules included, to save', async () => {
  payers = rejected = true;
  running = { ...DEFAULTS, idle_poll_minutes: 12, claude_extra_usage: [rule] };
  (file.plugins.configs['quota-pilot'] as Record<string, unknown>).policy = [1];
  rejection = { path: 'policy', code: 'expected_object' };
  const page = await open();
  expect(editor.from).toBe('active');
  expect(editor.history!.draft).toEqual(running);
  expect(text()).toContain(
    "Not applied. Plugin settings · Expected names with values. Write it as name: value lines. This page cannot show all of the file's settings as written, so saving replaces them with what it shows."
  );
  expect(text()).toContain('Suspended.');
  await clickSave(page);
  expect(file.plugins.configs['quota-pilot'].policy).toEqual(running);
  page.unmount();
});

// plugin/operations_test.go (TestARejectedDraftKeepsAnInvalidAccountOrder) checks the plugin hands
// this file over with its order as written.
test('a rejected draft keeps a repeated account reference, so no save drops the order', async () => {
  rejected = true;
  const order = { by: 'listed' as const, accounts: ['acc_a1', 'acc_b2', 'acc_b2'] };
  const edited = { ...DEFAULTS, idle_poll_minutes: 0, account_order: { claude: order } };
  file.plugins.configs['quota-pilot'].policy = edited;
  fileDraft = edited;
  rejection = { path: 'policy.idle_poll_minutes', code: 'out_of_range' };
  const page = await open();
  expect(editor.history!.draft.account_order).toEqual({ claude: order });

  await page.run(() => editor.change((draft) => ({ ...draft, idle_poll_minutes: 30 })));
  await settle();
  expect(text()).toContain('Account order › entry 1 · Not a known order.');
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Save')!;
  expect(button.disabled).toBe(true);
  await page.run(() => button.click());
  expect(writes).toBe(0);
  expect(file.plugins.configs['quota-pilot'].policy).toEqual(edited);
  page.unmount();
});
