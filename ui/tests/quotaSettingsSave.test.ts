import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { act, createElement } from 'react';
import i18n from '@/i18n';
import { QuotaSettings } from '@/features/quota/components/QuotaSettings';
import { usePolicyEditor, type PolicyEditor } from '@/features/quota/hooks/usePolicyEditor';
import { submitKey } from '@/services/api/client';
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
let running = DEFAULTS;
let load = 1;
let rejected = false;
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
  rejected = conflict = lost = false;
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
      return Response.json({
        active: { digest: digest(running), load, effective: running, rejection: rejected && problem },
        defaults: { policy: DEFAULTS },
        server: { boot_id: 'boot' },
        capabilities: { options: { fallback_map: true } },
      }, { headers });
    }
    if (path.endsWith('/validate')) {
      const { policy: draft } = JSON.parse(String(init.body));
      return Response.json({ valid: true, digest: digest(draft), effective: draft, errors: [] });
    }
    throw new Error('unexpected request');
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  document.body.innerHTML = '';
});

async function save() {
  function Settings() {
    editor = usePolicyEditor(true, 'boot');
    return createElement(QuotaSettings, {
      snapshot: null, editor, tab: 'all', search: '', onSearch: () => {}, choice: '', onChoice: () => {},
    });
  }
  const page = await mount(createElement(Settings));
  await settle();
  await page.run(() => editor.change(() => policy));
  await settle();
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Save')!;
  await page.run(() => { button.click(); button.click(); });
  expect(writes).toBe(1);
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
