import { afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { act, createElement } from 'react';
import i18n from '@/i18n';
import { QuotaSettings } from '@/features/quota/components/QuotaSettings';
import { usePolicyEditor, type PolicyEditor } from '@/features/quota/hooks/usePolicyEditor';
import { submitKey } from '@/services/api/client';
import type { Effective, PayerRule } from '@/types/policy.gen';
import { DEFAULTS } from './fixtures/quotaPilotPolicy';
import { mount, withDom } from './setup/dom';

withDom();
// These wait on real timers, which a loaded machine runs late.
setDefaultTimeout(30_000);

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
let boot = 'boot';
let server = 'test';
let rejected = false;
let rejection = problem;
/** The rejected file's policy as the plugin hands it to edit; null when Settings cannot hold it. */
let fileDraft: unknown = null;
let payers = false;
let conflict = false;
let blocked = false;
/** The proxy answers the write with a 500 and leaves the file as it was. */
let failing = false;
/** The connection drops before the proxy writes, as when it restarts. */
let dropped = false;
let lost = false;
let writes = 0;
let schemaReads = 0;
let validations = 0;
let tag = '"a"';
const requests: { path: string; tag: string | null; redirect?: RequestRedirect }[] = [];
let readStatus = 200;
let editor: PolicyEditor;
const settle = (ms = 350) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const settleUntil = async (text: string, limit = 20000) => {
  const end = Date.now() + limit;
  while (!document.body.textContent?.includes(text) && Date.now() < end) await settle(100);
};
const text = () => document.body.textContent ?? '';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});
beforeEach(() => {
  submitKey('test-key');
  file = fresh();
  running = DEFAULTS;
  rejected = conflict = lost = payers = blocked = failing = dropped = false;
  rejection = problem;
  fileDraft = null;
  load = 1;
  boot = 'boot';
  server = 'test';
  writes = 0;
  validations = 0;
  tag = '"a"';
  requests.length = 0;
  readStatus = 200;
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const stanza = file.plugins.configs['quota-pilot'];
    const headers = { ETag: tag, 'X-CPA-SERVER-ID': server };
    if (path === root && init.method === 'GET') return Response.json(stanza, { headers });
    if (init.method === 'PUT') {
      writes++;
      requests.push({
        path,
        tag: new Headers(init.headers).get('If-Match'),
        redirect: init.redirect,
      });
      if (blocked) return new Response(null, { status: 403 });
      if (failing) return Response.json({ error: 'write failed' }, { status: 500 });
      if (dropped) throw new TypeError('Failed to fetch');
      if (conflict) return Response.json({ error: 'precondition_failed' }, { status: 412 });
      stanza.policy = JSON.parse(String(init.body));
      tag = '"revision-' + writes + '"';
      if (lost) throw new Error('connection dropped');
      return Response.json({ status: 'ok' }, { headers });
    }
    if (path.endsWith('/schema')) {
      schemaReads++;
      if (readStatus !== 200)
        return Response.json({ error: 'private-reason' }, { status: readStatus });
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
          server: { boot_id: boot },
          capabilities: { options: { fallback_map: true, claude_extra_usage: payers } },
        },
        { headers }
      );
    }
    if (path.endsWith('/validate')) {
      validations++;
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

test('without reminder support the field stays hidden and an Off save omits its value', async () => {
  const page = await open();
  try {
    expect(!!document.getElementById('settings-field-transfer-remind-below-percent')).toBe(false);
    await page.run(() =>
      editor.change((draft) => ({
        ...draft,
        transfer: { mode: 'off', remind_below_percent: 20 },
      }))
    );
    await settle();
    await clickSave(page);
    expect(writes).toBe(1);
    const sent = file.plugins.configs['quota-pilot'].policy.transfer;
    expect(sent).toEqual<Partial<Effective['transfer']>>({ mode: 'off' });
  } finally {
    page.unmount();
  }
});

// The plugin compiles a missing threshold to 0 (plugin/policy/schema.json), so an Off file
// without one is the running policy and needs no more requests than the full form.
test('a saved Off file without its threshold opens as the running policy', async () => {
  running = { ...DEFAULTS, transfer: { mode: 'off', remind_below_percent: 0 } };
  const opened = async (policy: typeof DEFAULTS) => {
    file.plugins.configs['quota-pilot'].policy = policy;
    validations = 0;
    const page = await open();
    const seen = { validations, dirty: editor.dirty, phase: editor.save.phase };
    page.unmount();
    return seen;
  };
  const full = await opened(running);
  const omitted = await opened({
    ...DEFAULTS,
    transfer: { mode: 'off' },
  } as unknown as typeof DEFAULTS);
  expect(omitted).toEqual(full);
  expect(omitted).toEqual({ validations: full.validations, dirty: false, phase: 'idle' });
});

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
  expect(text()).toContain('Applied');
  expect(editor.dirty).toBe(false);
  expect(writes).toBe(1);
  page.unmount();
});

test('a new rejection explains why and keeps the draft editable', async () => {
  rejected = true;
  fileDraft = DEFAULTS;
  const page = await save();
  expect(editor.save.phase).toBe('pending');
  load++;
  await settle(860);
  expect(text()).toContain('First rest exceeds Longest rest');
  expect(text()).not.toContain('above_max_rest');
  expect(editor.history!.draft).toEqual(policy);
  expect(editor.locked).toBe(false);
  page.unmount();
});

test('a write the proxy failed says it was not saved, keeps saying so and waits for Save', async () => {
  failing = true;
  const page = await save();
  try {
    await settle(860);
    const notSaved = 'Couldn’t save. The file is unchanged. Try again.';
    expect(text()).toContain(notSaved);
    expect(text()).not.toContain('File changed');
    expect(editor.history!.draft).toEqual(policy);
    expect(file).toEqual(fresh());
    await page.run(() => editor.retry());
    await settle();
    expect(text()).toContain(notSaved);
    expect(writes).toBe(1);
    failing = false;
    const again = button('Save')!;
    await page.run(() => {
      again.click();
      again.click();
    });
    expect(writes).toBe(2);
    expect(file.plugins.configs['quota-pilot'].policy).toEqual(policy);
  } finally {
    page.unmount();
  }
});

test('a restart that dropped the write before it landed says not saved on the new boot', async () => {
  dropped = true;
  const page = await save();
  try {
    expect(text()).toContain('Checking…');
    boot = 'next';
    await settle(860);
    expect(text()).toContain('Couldn’t save. The file is unchanged. Try again.');
    expect(text()).not.toContain('File changed');
    expect(editor.history!.draft).toEqual(policy);
    expect(file).toEqual(fresh());
    await settle();
    expect(writes).toBe(1);
    dropped = false;
    const again = button('Save')!;
    await page.run(() => {
      again.click();
      again.click();
    });
    expect(writes).toBe(2);
    expect(file.plugins.configs['quota-pilot'].policy).toEqual(policy);
  } finally {
    page.unmount();
  }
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

test('after losing the response, automatic checks only read', async () => {
  lost = true;
  const page = await save();
  expect(text()).toContain('Checking…');
  running = policy;
  load++;
  await settle(860);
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
    'Rejected. Previous settings still active. Read quota every · Out of range.'
  );
  expect(text()).toContain(
    'Permission suspended. Recheck settings.'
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
  expect(text()).toContain('Applied');
  expect(text()).not.toContain('Permission suspended.');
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
    'Rejected. Previous settings still active. Plugin settings · Expected names with values.'
  );
  expect(text()).toContain('Permission suspended.');
  await page.run(() => button('Repair settings')!.click());
  expect(text()).toContain('Saving replaces unreadable rules with this draft.');
  expect(writes).toBe(0);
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

test('editing after this tab’s save is rejected compares later reads with the rejected file', async () => {
  const page = await save();
  try {
    rejected = true;
    fileDraft = policy;
    load++;
    await settle(860);
    expect(editor.save.phase).toBe('rejected');
    expect(editor.from).toBe('file');
    await page.run(() => editor.change((draft) => ({ ...draft, idle_poll_minutes: 45 })));
    await settle();
    await page.run(() => editor.retry());
    await settle();
    expect(editor.conflict).toBeUndefined();
    expect(text()).not.toContain('File changed');
    expect(editor.history!.draft).toEqual({ ...policy, idle_poll_minutes: 45 });
    await page.run(() => button('Undo')!.click());
    expect(editor.history!.draft).toEqual(policy);
    await page.run(() => editor.change((draft) => ({ ...draft, idle_poll_minutes: 45 })));
    await page.run(() => button('Discard')!.click());
    expect(editor.history!.draft).toEqual(policy);
    expect(writes).toBe(1);
  } finally {
    page.unmount();
  }
});

const button = (name: string, root: ParentNode = document) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent === name);

test('a bar control that goes once pressed hands focus to the result, or to the reset', async () => {
  const page = await open();
  try {
    const change = async () => {
      await page.run(() => editor.change(() => policy));
      await settle();
    };
    const press = async (name: string) => {
      button(name)!.focus();
      await page.run(() => button(name)!.click());
    };
    // Discard leaves nothing to say.
    await change();
    await press('Discard');
    expect(button('Discard')).toBeUndefined();
    expect(document.activeElement?.textContent).toBe('Reset draft to defaults');

    await change();
    await press('Save');
    const result = document.querySelector('[role="status"]');
    expect(button('Save')).toBeUndefined();
    expect(document.activeElement).toBe(result);
    running = policy;
    load++;
    await settleUntil('Applied');
    expect(document.activeElement).toBe(result);
    expect(result!.textContent).toContain('Applied');
  } finally {
    page.unmount();
  }
});

test('an unread response offers Retry before a model, with no defaults or raw errors', async () => {
  readStatus = 503;
  const page = await open();
  try {
    expect(document.querySelectorAll('select').length).toBe(0);
    expect(text()).not.toContain('private-reason');
    expect(text()).not.toContain('15\u00a0min');
    readStatus = 200;
    await page.run(() => button('Retry')!.click());
    await settle();
    expect(text()).toContain('No models yet');
    expect(text()).toContain('10\u00a0min');
    expect(document.querySelector('#settings-model')).toBeNull();
    expect(writes).toBe(0);
  } finally {
    page.unmount();
  }
});

test('after losing a reply a reopened tab reads the pending file and follows a new boot', async () => {
  lost = true;
  const page = await save();
  page.unmount();
  const again = await open();
  try {
    expect(text()).toContain('Waiting for the proxy');
    expect(text()).not.toContain('Unsaved changes');
    expect(text()).toContain('10\u00a0min');
    running = policy;
    boot = 'next';
    await settle(850);
    expect(text()).toContain('Applied');
    expect(text()).toContain('90\u00a0min');
    expect(writes).toBe(1);
  } finally {
    again.unmount();
  }
});

test('a second tab changes two shared fields and one unrelated setting during editing', async () => {
  const page = await open();
  try {
    await page.run(() => editor.change(() => ({ ...policy, min_five_hour_left_percent: 12 })));
    await settle();
    const second = {
      ...DEFAULTS,
      idle_poll_minutes: 60,
      min_five_hour_left_percent: 5,
      recovery: { ...DEFAULTS.recovery, first_rest_minutes: 9 },
    };
    file.plugins.configs['quota-pilot'].policy = running = second;
    load++;
    await page.run(() => button('Save')!.click());
    expect(writes).toBe(0);
    expect(text()).toContain('Use saved value');
    expect(document.activeElement?.getAttribute('role')).toBe('group');
    expect(document.activeElement?.textContent).toContain('Keep edit');
    await page.run(() => button('Use saved value')!.click());
    expect(button('Save')?.disabled ?? true).toBe(true);
    await page.run(() => button('Keep edit')!.click());
    await settle();
    await clickSave(page);
    expect(file.plugins.configs['quota-pilot'].policy).toEqual({
      ...second,
      idle_poll_minutes: 90,
    });
  } finally {
    page.unmount();
  }
});

test('Undo applied change validates the prior policy and sends one fresh conditional save', async () => {
  const page = await save();
  try {
    running = policy;
    load++;
    await settle(850);
    const undo = button('Undo applied change');
    expect(!!undo).toBe(true);
    await page.run(() => {
      undo!.click();
      undo!.click();
    });
    expect(writes).toBe(2);
    expect(file).toEqual(fresh());
    expect(requests).toEqual([
      { path: root + '/policy', tag: '"a"', redirect: 'error' },
      { path: root + '/policy', tag: '"revision-1"', redirect: 'error' },
    ]);
    expect(text()).toContain('Waiting for the proxy');
    running = DEFAULTS;
    load++;
    await settle(850);
    expect(text()).toContain('Applied');
    expect(writes).toBe(2);
  } finally {
    page.unmount();
  }
});

test('forbidden writes keep the edit visible and do not retry', async () => {
  const page = await open();
  try {
    await page.run(() => editor.change(() => policy));
    await settle();
    blocked = true;
    await clickSave(page);
    expect(text()).toContain('Can’t save. Check your permissions.');
    expect(button('Discard')?.disabled).toBe(false);
    await settle(850);
    expect(writes).toBe(1);
    expect(file).toEqual(fresh());
  } finally {
    page.unmount();
  }
});

test('a different server blocks submission until the original server is back', async () => {
  const page = await open();
  try {
    await page.run(() => editor.change(() => policy));
    await settle();
    server = 'foreign';
    await page.run(() => button('Save')!.click());
    expect(text()).toContain('Different proxy');
    expect(writes).toBe(0);
    server = 'test';
    await page.run(() => button('Retry')!.click());
    await settle();
    expect(text()).not.toContain('Different proxy');
    expect(writes).toBe(0);
    await clickSave(page);
    expect(file.plugins.configs['quota-pilot'].policy).toEqual(policy);
  } finally {
    page.unmount();
  }
});

test('a partial active object and forbidden access never show default controls or issue writes', async () => {
  running = {} as typeof DEFAULTS;
  const page = await open();
  try {
    expect(text()).toContain('Couldn’t read settings');
    expect(text()).not.toContain('floor ·');
    running = DEFAULTS;
    readStatus = 403;
    await page.run(() => button('Retry')!.click());
    expect(text()).toContain('Access denied');
    expect(!!button('Save')).toBe(false);
    expect(writes).toBe(0);
  } finally {
    page.unmount();
  }
});

test('a lost reply stops after twelve checks, then Check again only reads', async () => {
  lost = true;
  const page = await save();
  try {
    const before = schemaReads;
    await settleUntil('Couldn’t confirm the change.');
    expect(schemaReads - before).toBe(12);
    expect(text()).toContain('Couldn’t confirm the change');
    expect(!!button('Save')).toBe(false);
    running = policy;
    load++;
    await page.run(() => button('Check again')!.click());
    await settle(850);
    expect(text()).toContain('Applied');
    expect(writes).toBe(1);
  } finally {
    page.unmount();
  }
}, 16000);

test('a no-op edit and Undo of an unsaved edit never write', async () => {
  const page = await open();
  try {
    await page.run(() => editor.change(() => ({ ...DEFAULTS })));
    expect(!!button('Save')).toBe(false);
    await page.run(() => editor.change(() => policy));
    await page.run(() => button('Undo')!.click());
    await settle();
    expect(text()).not.toContain('Unsaved changes');
    expect(writes).toBe(0);
  } finally {
    page.unmount();
  }
});

test('an old boot is never written without review, even if settings are identical', async () => {
  const page = await open();
  try {
    await page.run(() => editor.change(() => policy));
    await settle();
    boot = 'second';
    await page.run(() => button('Save')!.click());
    expect(text()).toContain('File changed');
    expect(writes).toBe(0);
    await clickSave(page);
    expect(file.plugins.configs['quota-pilot'].policy).toEqual(policy);
  } finally {
    page.unmount();
  }
});

test('a later snapshot cannot clear an unresolved choice about another field', async () => {
  const page = await open();
  try {
    await page.run(() => editor.change(() => policy));
    await settle();
    file.plugins.configs['quota-pilot'].policy = running = { ...DEFAULTS, idle_poll_minutes: 60 };
    load++;
    await page.run(() => button('Save')!.click());
    expect(!!button('Keep edit')).toBe(true);
    file.plugins.configs['quota-pilot'].policy = running = {
      ...running,
      min_five_hour_left_percent: 50,
    };
    load++;
    await page.run(() => editor.retry());
    expect(!!button('Keep edit')).toBe(true);
    expect(writes).toBe(0);
    await page.run(() => button('Keep edit')!.click());
    await settle();
    await clickSave(page);
    expect(file.plugins.configs['quota-pilot'].policy).toEqual({
      ...policy,
      min_five_hour_left_percent: 50,
    });
  } finally {
    page.unmount();
  }
});

test('two open tabs cannot overwrite each other after a delayed apply', async () => {
  const first = await open();
  const second = await open();
  const interval = '#settings-field-idle-poll-minutes';
  const enter = (host: HTMLElement, value: string) => {
    const input = host.querySelector<HTMLInputElement>(interval)!;
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('keyup', { bubbles: true }));
  };
  try {
    await first.run(() => button('Quota and waiting', first.host)!.click());
    await second.run(() => button('Quota and waiting', second.host)!.click());
    await first.run(() => enter(first.host, '90'));
    await second.run(() => enter(second.host, '60'));
    await settle();
    await first.run(() => button('Save', first.host)!.click());
    await second.run(() => button('Save', second.host)!.click());
    expect(file.plugins.configs['quota-pilot'].policy).toEqual(policy);
    expect(writes).toBe(1);
    expect(second.host.textContent).toContain('File changed');
    running = policy;
    load++;
    await settle(850);
    expect(first.host.textContent).toContain('Applied');
    await second.run(() => button('Save', second.host)!.click());
    expect(second.host.textContent).toContain('Saved · 90');
    expect(second.host.textContent).toContain('Your edit · 60');
    await second.run(() => button('Use saved value', second.host)!.click());
    expect(second.host.querySelector<HTMLInputElement>(interval)?.value).toBe('90');
    expect(writes).toBe(1);
  } finally {
    first.unmount();
    second.unmount();
  }
});

test('a new server cannot confirm an outstanding save even with the expected policy', async () => {
  const page = await save();
  try {
    running = policy;
    server = 'other';
    load++;
    await settle(860);
    expect(text()).toContain('Different proxy');
    expect(text()).not.toContain('Applied');
    expect(!!button('Save')).toBe(false);
    expect(writes).toBe(1);
  } finally {
    page.unmount();
  }
});

test('a rejected file opens the exact field and keeps the other settings when repaired', async () => {
  rejected = true;
  rejection = { path: 'policy.idle_poll_minutes', code: 'out_of_range' };
  fileDraft = file.plugins.configs['quota-pilot'].policy = {
    ...DEFAULTS,
    min_five_hour_left_percent: 30,
    idle_poll_minutes: 0,
  };
  const page = await open();
  try {
    await page.run(() => button('Go to the problem')!.click());
    const input = document.activeElement as HTMLInputElement;
    expect(input.id).toBe('settings-field-idle-poll-minutes');
    expect(input.value).toBe('0');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(writes).toBe(0);
    await page.run(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '91');
      input.dispatchEvent(new Event('keyup', { bubbles: true }));
    });
    await settle();
    await clickSave(page);
    expect(file.plugins.configs['quota-pilot'].policy).toEqual({
      ...DEFAULTS,
      min_five_hour_left_percent: 30,
      idle_poll_minutes: 91,
    });
  } finally {
    page.unmount();
  }
});

test('the action row names pending and applied without a competing unsaved label in each locale', async () => {
  for (const [lang, dirty, saving, waiting, applied] of [
    ['en', 'Unsaved changes', 'Save', 'Saved. Waiting for the proxy.', 'Applied'],
    ['zh-TW', '尚未儲存', '儲存', '已儲存，等待套用', '已生效'],
    ['zh-CN', '尚未保存', '保存', '已保存，等待应用', '已生效'],
    ['ru', 'Есть несохранённые изменения', 'Сохранить', 'Сохранено. Ждём применения.', 'Применено'],
  ]) {
    await i18n.changeLanguage(lang);
    file = fresh();
    running = DEFAULTS;
    const before = writes;
    const page = await open();
    try {
      await page.run(() => editor.change(() => policy));
      await settle();
      expect(text()).toContain(dirty);
      await page.run(() => button(saving)!.click());
      expect(text()).toContain(waiting);
      expect(text()).not.toContain(dirty);
      running = policy;
      load++;
      await settle(850);
      expect(text()).toContain(applied);
      expect(writes).toBe(before + 1);
    } finally {
      page.unmount();
      await i18n.changeLanguage('en');
    }
  }
}, 12000);

test('a weak file tag denies a write and leaves Discard available', async () => {
  tag = 'W/"a"';
  const page = await open();
  try {
    await page.run(() => editor.change(() => policy));
    await settle();
    await page.run(() => button('Save')!.click());
    expect(text()).toContain('Can’t save');
    expect(!!button('Discard')).toBe(true);
    expect(writes).toBe(0);
  } finally {
    page.unmount();
  }
});

test('a repaired file awaiting reload takes precedence over the prior rejection on reopen', async () => {
  rejected = true;
  fileDraft = { ...DEFAULTS, idle_poll_minutes: 0 };
  file.plugins.configs['quota-pilot'].policy = policy;
  const page = await open();
  try {
    expect(text()).toContain('Waiting for the proxy');
    expect(text()).not.toContain('Rejected.');
    rejected = false;
    load++;
    running = policy;
    await settle(850);
    expect(text()).toContain('Applied');
    expect(writes).toBe(0);
  } finally {
    page.unmount();
  }
});

test('a later forbidden read replaces a stale Applied result', async () => {
  const page = await save();
  try {
    running = policy;
    load++;
    await settle(850);
    expect(text()).toContain('Applied');
    readStatus = 403;
    await page.run(() => editor.retry());
    expect(text()).toContain('Access denied');
    expect(text()).not.toContain('Applied');
    expect(writes).toBe(1);
  } finally {
    page.unmount();
  }
});
