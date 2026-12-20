import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { act, createElement, useState } from 'react';
import i18n from '@/i18n';
import { QuotaSettings } from '@/features/quota/components/QuotaSettings';
import { usePolicyEditor, type PolicyEditor } from '@/features/quota/hooks/usePolicyEditor';
import { chooseEach, differences } from '@/features/quota/settingsSave';
import { submitKey } from '@/services/api/client';
import { normalizeQuotaPilotSnapshot } from '@/services/api/quotaPilot';
import type { Effective } from '@/types/policy.gen';
import { rawModelView } from './fixtures/quotaPilotModelView';
import { DEFAULTS } from './fixtures/quotaPilotPolicy';
import { rawSnapshot } from './fixtures/quotaPilotSnapshot';
import { mount, withDom } from './setup/dom';

withDom();
// Each test drives the page through several reads and waits, as a person would.
setDefaultTimeout(30000);

/**
 * A temporary host as CLIProxyAPI 8.1.23 answers the config v8 API: the whole config.yaml as one
 * document, a strong tag of it on every read and write, a conditional PUT that answers 412 when
 * the tag no longer matches or the file changed while it was written, and a server id on each
 * answer. Beside it, a plugin that loads the stanza only when `deliver` says the host reloaded.
 * Every value is made up.
 */
const SETTINGS_PATH = '/v8/management/config/plugins/configs/quota-pilot';
const POLICY_PATH = `${SETTINGS_PATH}/policy`;
const RUNNING: Effective = { ...structuredClone(DEFAULTS), idle_poll_minutes: 12 };
const rule = {
  account_reference: 'acc_lab',
  model: 'claude-opus-5-5',
  mode: 'standard' as const,
  payer_scope: 'sel-' + 'a'.repeat(24),
  manual: false,
  automatic: true,
};
const withRule = (policy: Effective) => ({ ...policy, claude_extra_usage: [rule] });
const PROBLEM = { path: 'policy.recovery.max_rest_minutes', code: 'out_of_range' };

let doc: Record<string, unknown> = {};
let server = 'srv-1';
let boot = 'boot-1';
let saveOffered = true;
/** The plugin offers Claude extra usage rules, so Settings draws their editor. */
let payerOption = false;
let weakTag = false;
/** Runs inside the next PUT, after its precondition held and before it writes. */
let duringWrite: (() => void) | null = null;
/**
 * The next PUT gets no answer: `after` the write landed, `before` it reached the file, or `late`:
 * the host still holds it and writes it when `landLate` runs.
 */
let dropAnswer: 'after' | 'before' | 'late' | 'timeout' | null = null;
let landLate: (() => void) | null = null;
/** The next read of the plugin settings answers only once this settles. */
let slowRead: Promise<void> | null = null;
/** The next schema read answers only once this settles. */
let slowSchema: Promise<void> | null = null;
/** The next PUT is answered with this status and named error, after `meddle` changes the file. */
let answerWrite: { status: number; error: string; meddle?: () => void } | null = null;
/** The plugin turns its next loads away. */
let rejectLoads = false;
let plugin: {
  mode: string;
  digest: string;
  present: boolean;
  load: number;
  rejection: typeof PROBLEM | null;
  effective: Effective | null;
} = { mode: 'unconfigured', digest: '', present: false, load: 0, rejection: null, effective: null };
let calls: { method: string; path: string; ifMatch?: string; body?: unknown }[] = [];

const stable = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(stable).join(',')}]`
    : value && typeof value === 'object'
      ? `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`)
          .join(',')}}`
      : JSON.stringify(value);
const hex = (text: string) => Bun.hash(text).toString(16).padStart(16, '0');
const digestOf = (policy: unknown) => hex(stable(policy)).repeat(4);
const tag = () => `"${hex(JSON.stringify(doc))}"`;
const configs = () => (doc.plugins as { configs: Record<string, unknown> }).configs;
const stanza = () => configs()['quota-pilot'] as Record<string, unknown> | undefined;
const setStanza = (value: Record<string, unknown>) => {
  configs()['quota-pilot'] = value;
};
/** A policy as the plugin runs it: each top-level setting a file leaves out takes its default. */
const filled = (policy: Effective): Effective => ({ ...structuredClone(DEFAULTS), ...policy });
/** The six fields a payer rule has (plugin/policy/schema.json, payer_rule). */
const PAYER_FIELDS = ['account_reference', 'model', 'mode', 'payer_scope', 'manual', 'automatic'];
/**
 * What the plugin turns away, as plugin/policy decodes it: a transfer mode it cannot run, a reading
 * interval out of range; a payer list that is no list, a rule that is no mapping, a field no rule
 * has, a model off the schema's pattern, a mode other than standard or a permission that is not
 * true or false.
 */
const payerProblemsOf = (list: unknown) => {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return [{ path: 'policy.claude_extra_usage', code: 'expected_array' }];
  return list.flatMap((row: unknown, i) => {
    const path = `policy.claude_extra_usage[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row))
      return [{ path, code: 'expected_object' }];
    const rule = row as Record<string, unknown>;
    if (Object.keys(rule).some((key) => !PAYER_FIELDS.includes(key)))
      return [{ path, code: 'unknown_field' }];
    return [
      ...(/^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(rule.model))
        ? []
        : [{ path: `${path}.model`, code: 'invalid_name' }]),
      ...(rule.mode === 'standard' ? [] : [{ path: `${path}.mode`, code: 'invalid_choice' }]),
      ...['manual', 'automatic']
        .filter((key) => key in rule && typeof rule[key] !== 'boolean')
        .map((key) => ({ path: `${path}.${key}`, code: 'expected_boolean' })),
    ];
  });
};
const problemsOf = (policy: Effective) => {
  const full = filled(policy);
  return [
    ...payerProblemsOf(full.claude_extra_usage),
    ...(full.transfer.mode === 'suggest'
      ? []
      : [{ path: 'policy.transfer.mode', code: 'unsupported' }]),
    ...(full.idle_poll_minutes >= 1 && full.idle_poll_minutes <= 60
      ? []
      : [{ path: 'policy.idle_poll_minutes', code: 'out_of_range' }]),
  ];
};
const validPolicy = (policy: Effective) => problemsOf(policy).length === 0;
const FLAT = ['min_five_hour_left_percent', 'fallback_map', 'idle_poll_minutes', 'context_lengths'];
/** The fields of the earlier format the plugin settings hold. */
const flatOf = (settings: Record<string, unknown> | undefined) =>
  Object.fromEntries(Object.entries(settings ?? {}).filter(([key]) => FLAT.includes(key)));
/** The plugin's conversion of the earlier fields: each value kept as written. */
const convertedOf = (flat: Record<string, unknown>) =>
  filled({
    ...(flat.min_five_hour_left_percent !== undefined
      ? { min_five_hour_left_percent: flat.min_five_hour_left_percent }
      : {}),
    ...(flat.idle_poll_minutes !== undefined ? { idle_poll_minutes: flat.idle_poll_minutes } : {}),
  } as Effective);
/** What the next conversion answer says about the earlier fallback_map, and whether they run. */
let convertFlags: {
  code: string;
  key: string;
  source?: string;
  models?: string[];
  blocking?: boolean;
}[] = [];
/** The next conversion answer's outcome rows beyond the first. */
let convertRows: Record<string, unknown>[] = [];
let legacyRuns = true;

/** The host reloaded the file and handed the plugin its settings. */
const deliver = () => {
  plugin.load++;
  const policy = stanza()?.policy as Effective | undefined;
  if (rejectLoads || (policy && !validPolicy(policy))) {
    plugin.rejection = PROBLEM;
    return;
  }
  const flat = flatOf(stanza());
  if (!policy && Object.keys(flat).length > 0) {
    plugin = {
      ...plugin,
      mode: 'legacy',
      digest: '',
      present: false,
      rejection: null,
      effective: null,
    };
    return;
  }
  plugin = policy
    ? {
        ...plugin,
        mode: 'policy',
        digest: digestOf(policy),
        present: true,
        rejection: null,
        effective: policy,
      }
    : {
        ...plugin,
        mode: 'unconfigured',
        digest: '',
        present: false,
        rejection: null,
        effective: null,
      };
};

const status = () => ({
  mode: plugin.mode,
  digest: plugin.digest,
  present: plugin.present,
  load: plugin.load,
  ...(plugin.rejection ? { rejection: plugin.rejection } : {}),
  ...(plugin.present ? { ignored_fields: Object.keys(flatOf(stanza())) } : {}),
});

/** The snapshot, with one Claude model so the editor's controls are drawn. */
const snapshotNow = () => ({
  ...rawSnapshot,
  boot_id: boot,
  providers: {
    ...rawSnapshot.providers,
    claude: { ...rawSnapshot.providers.claude, models: ['claude-opus-5-5'] },
  },
  policy: status(),
});

const realFetch = globalThis.fetch;
const host = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input), 'http://lab.invalid');
  const method = init?.method ?? 'GET';
  const sent = new Headers(init?.headers);
  const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
  calls.push({ method, path: url.pathname, ifMatch: sent.get('If-Match') ?? undefined, body });
  const headers = { 'X-CPA-VERSION': '8.1.23', 'X-CPA-SERVER-ID': server };
  const json = (value: unknown, code = 200, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), { status: code, headers: { ...headers, ...extra } });
  const etag = () => ({ ETag: weakTag ? `W/${tag()}` : tag() });

  if (url.pathname === SETTINGS_PATH || url.pathname === POLICY_PATH) {
    if (method === 'GET') {
      if (!stanza()) return json({ error: 'not_found' }, 404, etag());
      const answer = json(structuredClone(stanza()), 200, etag());
      if (slowRead) {
        const wait = slowRead;
        slowRead = null;
        await wait;
      }
      return answer;
    }
    if (method === 'PUT') {
      if (answerWrite) {
        const { status: code, error, meddle } = answerWrite;
        answerWrite = null;
        meddle?.();
        return json({ error }, code, etag());
      }
      if (sent.get('If-Match') !== tag())
        return json({ error: 'precondition_failed' }, 412, etag());
      if (duringWrite) {
        duringWrite();
        duringWrite = null;
        // The file changed between the check and the write: the CAS write refuses it.
        return json({ error: 'precondition_failed' }, 412, etag());
      }
      const write = () => {
        if (url.pathname === POLICY_PATH) setStanza({ ...stanza(), policy: structuredClone(body) });
        else setStanza(structuredClone(body) as Record<string, unknown>);
      };
      if (dropAnswer === 'timeout') {
        dropAnswer = null;
        throw new DOMException('The operation timed out.', 'TimeoutError');
      }
      if (dropAnswer === 'before' || dropAnswer === 'late') {
        if (dropAnswer === 'late') landLate = write;
        dropAnswer = null;
        throw new TypeError('Failed to fetch');
      }
      write();
      if (dropAnswer === 'after') {
        dropAnswer = null;
        throw new TypeError('Failed to fetch');
      }
      return json({ status: 'ok', 'config-version': 8, 'server-id': server }, 200, etag());
    }
  }
  const route = url.pathname.replace('/v0/management/quota-pilot/', '');
  if (method === 'GET' && route === 'snapshot')
    return url.searchParams.has('model') ? json(rawModelView) : json(snapshotNow());
  if (method === 'GET' && route === 'schema' && slowSchema) {
    const wait = slowSchema;
    slowSchema = null;
    await wait;
  }
  if (method === 'GET' && route === 'schema')
    return json({
      active: {
        ...status(),
        // The plugin names a running policy only: none while the four fields or the defaults run.
        ...(plugin.mode === 'policy' ? { effective: plugin.effective } : {}),
        ...(plugin.mode === 'legacy'
          ? { converted: { policy: convertedOf(flatOf(stanza())), flags: convertFlags } }
          : {}),
      },
      capabilities: {
        options: { transfer: false, claude_extra_usage: payerOption },
        save: saveOffered,
      },
      defaults: { digest: digestOf(DEFAULTS), policy: DEFAULTS },
      schema: {},
      server: { boot_id: boot, version: '0.5.0' },
    });
  if (method === 'POST' && route === 'convert') {
    const sent = body as { settings: Record<string, unknown>; policy: Effective };
    const same = (a: unknown, b: unknown) => stable(a) === stable(b);
    return json({
      running: legacyRuns && plugin.mode === 'legacy' && same(sent.settings, flatOf(stanza())),
      legacy: sent.settings,
      policy: convertedOf(sent.settings),
      flags: convertFlags,
      outcomes: [
        {
          provider: 'claude',
          model: 'claude-opus-5-5',
          legacy: [],
          policy: [],
          same: true,
        },
        ...convertRows,
      ],
    });
  }
  if (method === 'POST' && (route === 'validate' || route === 'preview')) {
    const draft = (body as { policy: Effective }).policy;
    const checked = {
      valid: true,
      digest: digestOf(filled(draft)),
      effective: filled(draft),
      warnings: [],
      errors: [],
    };
    return validPolicy(draft)
      ? json(
          route === 'preview'
            ? { ...checked, preview: { decision: decisionUnder(draft) } }
            : checked
        )
      : json({ valid: false, warnings: [], errors: problemsOf(draft) }, 422);
  }
  return json({ error: 'not_found' }, 404);
}) as typeof fetch;

/** The plugin's pick under `policy`: b••• then a•••, or a••• first with most quota left first. */
const decisionUnder = (policy: Effective) => {
  const decision = structuredClone(rawModelView.preview);
  if (policy.account_order?.claude?.by === 'most_left') {
    decision.rows.reverse();
    decision.rows.forEach((row: Record<string, unknown>, index: number) =>
      Object.assign(row, { order: index + 1, chosen: index === 0 })
    );
  }
  return decision;
};

/** config.yaml with `quota-pilot` holding `settings`, beside keys no save may touch. */
const fileWith = (settings: Record<string, unknown> | undefined) => {
  doc = {
    port: 8317,
    'remote-management': { 'allow-remote': false },
    plugins: {
      configs: {
        'other-plugin': { enabled: true, mode: 'made-up' },
        ...(settings ? { 'quota-pilot': settings } : {}),
      },
    },
  };
};

const settle = (ms = 60) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (el) => el.textContent?.trim() === text
  );
const text = () => document.body.textContent ?? '';
const writes = () => calls.filter((call) => call.method === 'PUT');
/**
 * Watches every change the page draws from now on and returns the pairs of texts that were on
 * screen together at any moment, as `a + b`.
 */
const watch = (...pairs: [string, string][]) => {
  const both: string[] = [];
  const look = () =>
    pairs
      .filter(([a, b]) => text().includes(a) && text().includes(b))
      .forEach(([a, b]) => both.includes(`${a} + ${b}`) || both.push(`${a} + ${b}`));
  const observer = new MutationObserver(look);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => {
    look();
    observer.disconnect();
    return both;
  };
};
const short = (policy: unknown) => digestOf(policy).slice(0, 8);

let editor: PolicyEditor;
/** The next snapshot poll: the snapshot and App's `running`, its boot and policy status, read again. */
let poll: () => void = () => {};
type Page = Awaited<ReturnType<typeof mount>>;
const openSettings = async () => {
  const read = () => normalizeQuotaPilotSnapshot(snapshotNow())!;
  const running = () => `${boot}|${JSON.stringify(status())}`;
  function Settings() {
    const [now, setNow] = useState(running);
    const [live, setLive] = useState(read);
    poll = () => {
      setLive(read());
      setNow(running());
    };
    editor = usePolicyEditor(true, now);
    return createElement(QuotaSettings, {
      snapshot: live,
      editor,
      tab: 'all',
      search: '',
      onSearch: () => {},
      choice: '',
      onChoice: () => {},
    });
  }
  const page = await mount(createElement(Settings));
  await settle(300);
  return page;
};
const click = async (page: Page, name: string) => {
  const target = button(name);
  if (!target) throw new Error(`no button ${name}`);
  expect(target.disabled).toBe(false);
  await page.run(() => target.click());
  await settle();
};
const edit = async (page: Page, change: (policy: Effective) => Effective) => {
  await page.run(() => editor.change(change));
  // The plugin checks a draft once it rests.
  await settle(350);
};
/** Changes the draft, reviews it and confirms the one write. */
const save = async (page: Page, change: (policy: Effective) => Effective) => {
  await edit(page, change);
  await click(page, 'Review changes');
  expect(text()).toContain('Review before saving');
  await click(page, 'Confirm save');
};
const idle = (minutes: number) => (policy: Effective) => ({
  ...policy,
  idle_poll_minutes: minutes,
});

beforeAll(async () => {
  await i18n.changeLanguage('en');
});
beforeEach(() => {
  fileWith({ enabled: true, priority: 0, policy: structuredClone(RUNNING) });
  server = 'srv-1';
  boot = 'boot-1';
  saveOffered = true;
  payerOption = false;
  weakTag = false;
  duringWrite = null;
  dropAnswer = null;
  landLate = null;
  slowRead = null;
  slowSchema = null;
  answerWrite = null;
  rejectLoads = false;
  convertFlags = [];
  convertRows = [];
  legacyRuns = true;
  plugin = {
    mode: 'unconfigured',
    digest: '',
    present: false,
    load: 0,
    rejection: null,
    effective: null,
  };
  deliver();
  calls = [];
  globalThis.fetch = host;
  localStorage.clear();
  submitKey('test-key');
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  document.body.innerHTML = '';
  await i18n.changeLanguage('en');
});

describe('Settings saves the policy through one conditional write and then only reads', () => {
  test('scenario 4: one child write under the tag read, locked while pending, applied only once the plugin runs it', async () => {
    const page = await openSettings();
    expect(text()).toContain('Saves on CLIProxyAPI 8.1.23 write only the policy');
    const readTag = tag();
    await save(page, idle(20));

    // Exactly one write, of the policy alone, conditional on the tag the review read.
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({ path: POLICY_PATH, ifMatch: readTag });
    const sent = { ...RUNNING, idle_poll_minutes: 20 };
    expect(writes()[0].body).toEqual(sent);
    expect(stanza()).toEqual({ enabled: true, priority: 0, policy: sent });
    expect(doc.port).toBe(8317);
    expect(configs()['other-plugin']).toEqual({ enabled: true, mode: 'made-up' });
    expect(text()).toContain(
      `The file is saved; the plugin does not run revision ${short(sent)} yet.`
    );
    expect(text()).toContain(`Still running: revision ${short(RUNNING)}.`);

    // Pending: a transfer ban and every other change are turned away, whatever asks.
    expect(editor.locked).toBe(true);
    const fieldset = document.querySelector('fieldset');
    expect(fieldset?.disabled).toBe(true);
    expect(fieldset?.querySelector('select')).toBeTruthy();
    // The transfer control itself is out of reach too.
    expect(document.querySelector('#settings-transfer-mode')?.closest('fieldset')?.disabled).toBe(
      true
    );
    await page.run(() => {
      editor.change((policy) => ({ ...policy, transfer: { ...policy.transfer, mode: 'off' } }));
      editor.undo();
      editor.discard();
      editor.restoreDefaults();
    });
    await settle(350);
    expect(editor.history?.draft).toEqual(sent);
    expect(button('Review changes')?.disabled).toBe(true);

    // A recheck before the plugin loaded the file reads and stays pending.
    await click(page, 'Check again');
    expect(text()).toContain('the plugin does not run revision');
    deliver();
    const before = calls.length;
    await click(page, 'Check again');
    expect(calls.slice(before).every((call) => call.method !== 'PUT')).toBe(true);
    expect(writes()).toHaveLength(1);
    expect(text()).toContain(`Checked the file and the plugin: revision ${short(sent)} runs.`);
    // What runs says the same before the next snapshot arrives.
    expect(text()).toContain(`Running: a policy, revision ${short(sent)}`);
    expect(editor.locked).toBe(false);
    expect(editor.previous).toMatchObject({ server: 'srv-1', policy: RUNNING });
    page.unmount();
  });

  test('once the Running card shows the saved revision the save reads as applied without a click; never both at once', async () => {
    const page = await openSettings();
    await save(page, idle(20));
    const sent = { ...RUNNING, idle_poll_minutes: 20 };
    const pending = `The file is saved; the plugin does not run revision ${short(sent)} yet.`;
    const runs = `Running: a policy, revision ${short(sent)}`;
    // A snapshot with nothing new: the banner and Check again stay.
    await page.run(() => poll());
    await settle(300);
    expect(text()).toContain(pending);
    expect(text()).toContain('Saved, not running yet');
    await click(page, 'Check again');
    expect(text()).toContain(pending);

    const seen = watch([pending, runs], ['Saved, not running yet', runs]);
    deliver();
    await page.run(() => poll());
    await settle(300);
    expect(seen()).toEqual([]);
    expect(text()).toContain(runs);
    expect(text()).toContain(`Checked the file and the plugin: revision ${short(sent)} runs.`);
    expect(editor.save.phase).toBe('applied');
    expect(editor.locked).toBe(false);
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('a restart that runs the saved revision checks the save at once, whatever its load count', async () => {
    const page = await openSettings();
    await save(page, idle(20));
    const sent = { ...RUNNING, idle_poll_minutes: 20 };
    const pending = `The file is saved; the plugin does not run revision ${short(sent)} yet.`;
    const runs = `Running: a policy, revision ${short(sent)}`;
    expect(text()).toContain(pending);

    // The new boot counts its loads from zero: its first one is no higher than the save's.
    const seen = watch([pending, runs], ['Saved, not running yet', runs]);
    boot = 'boot-2';
    plugin.load = 0;
    deliver();
    await page.run(() => poll());
    await settle(300);
    expect(seen()).toEqual([]);
    expect(text()).toContain(runs);
    expect(text()).toContain(
      'The proxy restarted after the save, so Settings cannot say what runs.'
    );
    expect(text()).not.toContain('Checked the file and the plugin');
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('a rejected load while the review is open is never counted as this save: the review opens again, then pending until a load after the write', async () => {
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    rejectLoads = true;
    deliver();
    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(0);
    expect(editor.save.phase).toBe('review');
    expect(text()).toContain('Review before saving');

    rejectLoads = false;
    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(1);
    expect(editor.save.phase).toBe('pending');
    expect(text()).not.toContain('Reason: policy.recovery.max_rest_minutes: out_of_range.');
    await click(page, 'Check again');
    expect(editor.save.phase).toBe('pending');
    deliver();
    await click(page, 'Check again');
    const sent = { ...RUNNING, idle_poll_minutes: 20 };
    expect(text()).toContain(`Checked the file and the plugin: revision ${short(sent)} runs.`);
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('what runs changes between the review and Confirm save: nothing is written, and the review opens again with fresh rows and says so', async () => {
    // The file holds another policy the plugin has not loaded yet.
    setStanza({ ...stanza(), policy: { ...RUNNING, idle_poll_minutes: 30 } });
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    expect(text()).not.toContain('Nothing was saved');
    const before = editor.save as Extract<PolicyEditor['save'], { phase: 'review' }>;
    expect(before.review?.schema.active.effective?.idle_poll_minutes).toBe(12);
    deliver();
    await click(page, 'Confirm save');

    expect(writes()).toHaveLength(0);
    expect(editor.save.phase).toBe('review');
    expect(text()).toContain(
      'Nothing was saved: what runs changed since this review. Check the changes again.'
    );
    const save = editor.save as Extract<PolicyEditor['save'], { phase: 'review' }>;
    expect(save.review?.schema.active.effective?.idle_poll_minutes).toBe(30);
    page.unmount();
  });

  test('what runs changed and the file read after it fails: the review opens again and says what runs changed, never that it could not be read', async () => {
    setStanza({ ...stanza(), policy: { ...RUNNING, idle_poll_minutes: 30 } });
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    deliver();
    slowRead = Promise.reject(new TypeError('Failed to fetch'));
    slowRead.catch(() => {});
    await click(page, 'Confirm save');

    expect(writes()).toHaveLength(0);
    expect(editor.save.phase).toBe('review');
    expect(text()).toContain(
      'Nothing was saved: what runs changed since this review. Check the changes again.'
    );
    expect(text()).not.toContain('could not be read just before the write');
    const save = editor.save as Extract<PolicyEditor['save'], { phase: 'review' }>;
    expect(save.review?.schema.active.effective?.idle_poll_minutes).toBe(30);
    page.unmount();
  });

  test('the read before the write fails: nothing is written, the review stays open with the failure, and Confirm save tries again', async () => {
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    slowSchema = Promise.reject(new TypeError('Failed to fetch'));
    slowSchema.catch(() => {});
    await click(page, 'Confirm save');

    expect(writes()).toHaveLength(0);
    expect(editor.save.phase).toBe('review');
    expect(text()).toContain(
      'Nothing was saved: what runs could not be read just before the write (the proxy cannot be reached).'
    );
    expect(text()).toContain('Review before saving');

    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(1);
    expect(editor.save.phase).toBe('pending');
    expect(text()).not.toContain('Nothing was saved');
    page.unmount();
  });

  test('scenario 13: a rejection keeps what ran, and Revert puts it back through another conditional write', async () => {
    const page = await openSettings();
    rejectLoads = true;
    await save(page, idle(20));
    deliver();
    await click(page, 'Check again');
    const old = short(RUNNING);
    const sent = { ...RUNNING, idle_poll_minutes: 20 };
    expect(text()).toContain(
      `The plugin did not run revision ${short(sent)}; it still runs revision ${old}.`
    );
    expect(text()).toContain('Reason: policy.recovery.max_rest_minutes: out_of_range.');
    expect(plugin).toMatchObject({ mode: 'policy', digest: digestOf(RUNNING) });
    expect(text()).not.toContain('Checked the file and the plugin');
    await page.run(() => editor.change(idle(40)));
    expect(editor.history?.draft).toEqual(sent);

    rejectLoads = false;
    // Back from the revert's review returns to the rejection, its reason and its draft.
    await click(page, `Revert to revision ${old}`);
    expect(text()).toContain('Review before saving');
    await click(page, 'Back to editing');
    expect(editor.save.phase).toBe('rejected');
    expect(text()).toContain('Reason: policy.recovery.max_rest_minutes: out_of_range.');
    expect(button('Fix and save again')).toBeTruthy();
    expect(editor.locked).toBe(true);
    expect(editor.history?.draft).toEqual(sent);
    expect(writes()).toHaveLength(1);

    await click(page, `Revert to revision ${old}`);
    expect(text()).toContain('Review before saving');
    const tagNow = tag();
    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({ path: POLICY_PATH, ifMatch: tagNow, body: RUNNING });
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain(`Checked the file and the plugin: revision ${old} runs.`);
    expect(stanza()).toEqual({ enabled: true, priority: 0, policy: RUNNING });
    page.unmount();
  });

  test('a revert the proxy refuses returns to the rejection with its reason; the draft stays as it was', async () => {
    const page = await openSettings();
    rejectLoads = true;
    await save(page, idle(20));
    deliver();
    await click(page, 'Check again');
    const old = short(RUNNING);
    const sent = { ...RUNNING, idle_poll_minutes: 20 };
    await click(page, `Revert to revision ${old}`);
    answerWrite = { status: 403, error: 'forbidden' };
    await click(page, 'Confirm save');

    expect(writes()).toHaveLength(2);
    expect(editor.save.phase).toBe('rejected');
    expect(text()).toContain('Reason: policy.recovery.max_rest_minutes: out_of_range.');
    expect(text()).toContain(
      'The revert was not saved: the proxy refused it (HTTP 403: forbidden), and the file is as it was.'
    );
    expect(text()).not.toContain('Not saved: the proxy refused it');
    expect(button(`Revert to revision ${old}`)).toBeTruthy();
    expect(button('Fix and save again')).toBeTruthy();
    expect(editor.locked).toBe(true);
    expect(editor.history?.draft).toEqual(sent);
    expect(stanza()?.policy).toEqual(sent);
    page.unmount();
  });

  test('Fix after a rejection opens the version the file holds for editing', async () => {
    const page = await openSettings();
    rejectLoads = true;
    await save(page, idle(20));
    deliver();
    await click(page, 'Check again');
    await click(page, 'Fix and save again');
    expect(editor.locked).toBe(false);
    expect(editor.history?.draft).toEqual({ ...RUNNING, idle_poll_minutes: 20 });
    expect(text()).toContain('The draft holds the version the file has.');
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('a snapshot poll that sees only the load and the rejection keeps the Fix draft and its base', async () => {
    const page = await openSettings();
    rejectLoads = true;
    await save(page, idle(20));
    deliver();
    await click(page, 'Check again');
    await click(page, 'Fix and save again');
    const held = { ...RUNNING, idle_poll_minutes: 20 };

    await page.run(() => poll());
    await settle(300);
    expect(editor.history?.draft).toEqual(held);
    expect(text()).toContain('The draft holds the version the file has.');

    await edit(page, idle(25));
    deliver();
    await page.run(() => poll());
    await settle(300);
    expect(editor.history?.draft).toEqual({ ...RUNNING, idle_poll_minutes: 25 });
    expect(editor.baseMoved).toBe(false);
    await page.run(() => editor.discard());
    expect(editor.history?.draft).toEqual(held);
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('another party writes and is rejected while Check again reads: never called this save rejected', async () => {
    const page = await openSettings();
    await save(page, idle(20));
    deliver();
    let release = () => {};
    slowSchema = new Promise<void>((resolve) => (release = resolve));
    await click(page, 'Check again');
    const other = { ...RUNNING, transfer: { ...RUNNING.transfer, mode: 'off' as const } };
    setStanza({ ...stanza(), policy: other });
    deliver();
    await page.run(() => release());
    await settle();

    expect(editor.save.phase).toBe('unverified');
    expect(text()).toContain(
      'The file changed again after the save, so Settings cannot say what runs.'
    );
    expect(text()).not.toContain('Reason: policy.recovery.max_rest_minutes: out_of_range.');
    expect(button(`Revert to revision ${short(RUNNING)}`)).toBeUndefined();
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('a slow review that answers after Back and a second review never fills the second one', async () => {
    const page = await openSettings();
    await edit(page, idle(20));
    let release = () => {};
    slowRead = new Promise<void>((resolve) => (release = resolve));
    await click(page, 'Review changes');
    expect(text()).toContain('Review before saving');
    await click(page, 'Back to editing');
    expect(editor.save.phase).toBe('idle');

    await edit(page, idle(30));
    await click(page, 'Review changes');
    const rows = () => [...document.querySelectorAll('dl')].map((dl) => dl.textContent ?? '');
    expect(rows().some((row) => row.endsWith('Now12After30'))).toBe(true);
    // The first review's read answers now, for the draft that asked for 20.
    await page.run(() => release());
    await settle(200);
    expect(rows().some((row) => row.endsWith('Now12After30'))).toBe(true);
    expect(rows().some((row) => row.includes('After20'))).toBe(false);

    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(1);
    expect(writes()[0].body).toEqual({ ...RUNNING, idle_poll_minutes: 30 });
    expect(editor.history?.draft.idle_poll_minutes).toBe(30);
    page.unmount();
  });

  test('a file changed before the write, in an unrelated field: one 412, nothing written, no retry, the draft frozen', async () => {
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    doc.port = 9000;
    await click(page, 'Confirm save');
    await settle(300);
    expect(writes()).toHaveLength(1);
    expect(stanza()?.policy).toEqual(RUNNING);
    expect(text()).toContain('Nothing was saved.');
    await page.run(() => editor.change(idle(30)));
    expect(editor.history?.draft.idle_poll_minutes).toBe(20);

    await click(page, 'Reload');
    await settle(350);
    expect(editor.locked).toBe(false);
    expect(editor.history?.draft).toEqual(RUNNING);
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('a file changed while it was written: the write is refused once, the other edit stays', async () => {
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    duringWrite = () => setStanza({ ...stanza(), priority: 5 });
    await click(page, 'Confirm save');
    await settle(300);
    expect(writes()).toHaveLength(1);
    expect(stanza()).toEqual({ enabled: true, priority: 5, policy: RUNNING });
    expect(text()).toContain('The file changed after Settings read it, so nothing was saved.');
    page.unmount();
  });

  test('a write without an answer is read before anything else and never sent again', async () => {
    let page = await openSettings();
    dropAnswer = 'after';
    await save(page, idle(20));
    // The file holds exactly what was sent: pending, checked like any other write.
    expect(text()).toContain('the plugin does not run revision');
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('Checked the file and the plugin');
    expect(writes()).toHaveLength(1);
    page.unmount();

    calls = [];
    page = await openSettings();
    dropAnswer = 'before';
    await save(page, idle(25));
    expect(text()).toContain('The file did not hold this save when last read');
    expect(editor.save.phase).toBe('uncertain');
    expect(editor.locked).toBe(true);
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('no answer and the file still as read: uncertain and locked, never "not saved"; a late write is caught by the check', async () => {
    const page = await openSettings();
    const readTag = tag();
    dropAnswer = 'late';
    await save(page, idle(25));
    // The host still holds the write: the file has the tag the review read.
    expect(tag()).toBe(readTag);
    expect(editor.save.phase).toBe('uncertain');
    expect(text()).toContain('The file did not hold this save when last read');
    expect(text()).not.toContain('did not reach the file');
    expect(editor.locked).toBe(true);
    await page.run(() => editor.change(idle(40)));
    expect(editor.history?.draft.idle_poll_minutes).toBe(25);
    expect(button('Review changes')?.disabled).toBe(true);

    const before = calls.length;
    await click(page, 'Check again');
    expect(editor.save.phase).toBe('uncertain');
    expect(calls.slice(before).every((call) => call.method !== 'PUT')).toBe(true);

    // It lands after that read: the next check reports it through verification.
    landLate!();
    await click(page, 'Check again');
    const sent = { ...RUNNING, idle_poll_minutes: 25 };
    expect(text()).toContain(`The file is saved; the plugin does not run revision ${short(sent)}`);
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain(`Checked the file and the plugin: revision ${short(sent)} runs.`);
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('reload from an unanswered save, then the late write lands before the next review: the review starts from it and saves on its tag', async () => {
    const page = await openSettings();
    dropAnswer = 'late';
    await save(page, idle(25));
    expect(editor.save.phase).toBe('uncertain');
    await click(page, 'Reload');
    await settle(350);
    expect(editor.locked).toBe(false);

    // The held write lands and the plugin loads it, before the next review reads the file.
    landLate!();
    deliver();
    const lateTag = tag();
    await edit(page, idle(30));
    await click(page, 'Review changes');
    // What the file holds and what runs is the late write: the review compares with it.
    const rows = [...document.querySelectorAll('dl')].map((dl) => dl.textContent ?? '');
    expect(rows.some((row) => row.endsWith('Now25After30'))).toBe(true);
    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({
      path: POLICY_PATH,
      ifMatch: lateTag,
      body: { ...RUNNING, idle_poll_minutes: 30 },
    });
    expect(editor.save.phase).toBe('pending');
    expect(stanza()?.policy).toMatchObject({ idle_poll_minutes: 30 });
    page.unmount();
  });

  test('reload from an unanswered save, then the late write lands between the review and Confirm: one conditional write, 412, frozen', async () => {
    const page = await openSettings();
    dropAnswer = 'late';
    await save(page, idle(25));
    expect(editor.save.phase).toBe('uncertain');
    await click(page, 'Reload');
    await settle(350);
    expect(editor.locked).toBe(false);
    expect(editor.history?.draft).toEqual(RUNNING);

    await edit(page, idle(30));
    await click(page, 'Review changes');
    const reviewTag = tag();
    landLate!();
    await click(page, 'Confirm save');
    await settle(300);
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({ path: POLICY_PATH, ifMatch: reviewTag });
    expect(text()).toContain('The file changed after Settings read it, so nothing was saved.');
    expect(editor.locked).toBe(true);
    // The late write is what the file holds; the frozen save was not sent again.
    expect(stanza()?.policy).toMatchObject({ idle_poll_minutes: 25 });
    expect(writes()).toHaveLength(2);
    page.unmount();
  });

  test('a write the proxy refuses is not saved once the file reads as it was: the reason shows and the draft unlocks', async () => {
    const answers: [number, string][] = [
      [401, 'management key refused'],
      [422, 'policy not accepted'],
    ];
    for (const [code, error] of answers) {
      fileWith({ enabled: true, priority: 0, policy: structuredClone(RUNNING) });
      submitKey('test-key');
      calls = [];
      const page = await openSettings();
      answerWrite = { status: code, error };
      await save(page, idle(25));
      const put = calls.findIndex((call) => call.method === 'PUT');
      expect(writes()).toHaveLength(1);
      // The one re-read after the answer, and nothing sent again.
      expect(calls.slice(put + 1).some((call) => call.path === SETTINGS_PATH)).toBe(true);
      expect(calls.slice(put + 1).every((call) => call.method !== 'PUT')).toBe(true);
      expect(text()).toContain(`Not saved: the proxy refused it (HTTP ${code}: ${error})`);
      expect(text()).not.toMatch(/no answer/i);
      expect(editor.locked).toBe(false);
      expect(editor.history?.draft.idle_poll_minutes).toBe(25);
      expect(stanza()?.policy).toEqual(RUNNING);
      page.unmount();
    }
  });

  test('a refused write while the file changed is never called not saved: it goes to the frozen comparison', async () => {
    const page = await openSettings();
    answerWrite = {
      status: 403,
      error: 'forbidden',
      meddle: () => setStanza({ ...stanza(), priority: 5 }),
    };
    await save(page, idle(25));
    expect(text()).not.toContain('Not saved');
    expect(['conflict', 'unverified']).toContain(editor.save.phase);
    expect(editor.locked).toBe(true);
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('a 500 or a timeout leaves the save uncertain and locked; the 500 shows its status, not "no answer"', async () => {
    let page = await openSettings();
    answerWrite = { status: 500, error: 'internal error' };
    await save(page, idle(25));
    expect(editor.save.phase).toBe('uncertain');
    expect(editor.locked).toBe(true);
    expect(text()).toContain('The proxy answered HTTP 500: internal error');
    expect(text()).not.toMatch(/no answer/i);
    expect(writes()).toHaveLength(1);
    page.unmount();

    calls = [];
    page = await openSettings();
    dropAnswer = 'timeout';
    await save(page, idle(26));
    expect(editor.save.phase).toBe('uncertain');
    expect(editor.locked).toBe(true);
    expect(text()).toContain('The save got no answer');
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('Reload drops the frozen draft at once: nothing can review or write it before the file is read again', async () => {
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    setStanza({ ...stanza(), policy: { ...RUNNING, idle_poll_minutes: 45 } });
    deliver();
    await click(page, 'Confirm save');
    expect(editor.save.phase).toBe('conflict');
    expect(writes()).toHaveLength(0);

    let release = () => {};
    slowSchema = new Promise<void>((resolve) => (release = resolve));
    await click(page, 'Reload');
    expect(editor.history).toBeNull();
    expect(button('Review changes')).toBeUndefined();
    await page.run(() => {
      editor.review();
      editor.change(idle(21));
    });
    await settle();
    expect(editor.save.phase).toBe('idle');
    expect(writes()).toHaveLength(0);

    await page.run(() => release());
    await settle(350);
    expect(editor.history?.draft).toEqual({ ...RUNNING, idle_poll_minutes: 45 });
    expect(editor.dirty).toBe(false);
    page.unmount();
  });

  test('no false success: a later edit of the file, a restart or another proxy leaves the save unverified', async () => {
    const cases: [string, () => void][] = [
      [
        'The file changed again after the save, so Settings cannot say what runs.',
        () => setStanza({ ...stanza(), policy: { ...RUNNING, idle_poll_minutes: 30 } }),
      ],
      [
        'The proxy restarted after the save, so Settings cannot say what runs.',
        () => (boot = 'boot-2'),
      ],
      [
        'Another proxy answered after the save, so Settings cannot say what runs.',
        () => (server = 'srv-2'),
      ],
    ];
    for (const [said, meddle] of cases) {
      fileWith({ enabled: true, priority: 0, policy: structuredClone(RUNNING) });
      server = 'srv-1';
      boot = 'boot-1';
      deliver();
      calls = [];
      const page = await openSettings();
      await save(page, idle(20));
      meddle();
      deliver();
      await click(page, 'Check again');
      expect(text()).toContain(said);
      expect(text()).not.toContain('Checked the file and the plugin');
      expect(editor.locked).toBe(true);
      expect(writes()).toHaveLength(1);
      page.unmount();
    }
  });

  test('repeated concurrent edits: each save reads the file again, a stale one is refused, a reload saves', async () => {
    const page = await openSettings();
    await save(page, idle(20));
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('Checked the file and the plugin');

    // Plugin settings saves a sibling; the next review reads the new tag and keeps it.
    setStanza({ ...stanza(), priority: 3 });
    await save(page, idle(21));
    expect(writes()).toHaveLength(2);
    expect(stanza()).toMatchObject({ priority: 3, policy: { idle_poll_minutes: 21 } });
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('Checked the file and the plugin');

    // Another editor saves between this review and its confirmation.
    await edit(page, idle(22));
    await click(page, 'Review changes');
    setStanza({ ...stanza(), policy: { ...RUNNING, idle_poll_minutes: 45 } });
    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(3);
    expect(text()).toContain('nothing was saved');
    expect(stanza()?.policy).toMatchObject({ idle_poll_minutes: 45 });
    deliver();

    await click(page, 'Reload');
    await settle(350);
    expect(editor.history?.draft.idle_poll_minutes).toBe(45);
    await save(page, idle(23));
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('Checked the file and the plugin');
    expect(writes()).toHaveLength(4);
    expect(stanza()).toMatchObject({ priority: 3, policy: { idle_poll_minutes: 23 } });
    page.unmount();
  });
});

describe('a first policy on an empty stanza is a deliberate adoption that can return to absence', () => {
  test('the parent write keeps every sibling, needs the copy or a choice, and Revert proves rollback', async () => {
    const original = { enabled: true, priority: 0 };
    fileWith(structuredClone(original));
    deliver();
    calls = [];
    const page = await openSettings();
    expect(text()).toContain('The first save adopts a policy beside the keys already there.');
    await edit(page, idle(20));
    await click(page, 'Review changes');
    expect(text()).toContain('A first policy changes where settings are edited');
    expect(text()).toContain('The plugin settings hold enabled, priority now, and no policy.');
    expect(Bun.YAML.parse(document.querySelector('pre')?.textContent ?? '')).toMatchObject({
      plugins: { configs: { 'quota-pilot': original } },
    });
    expect(button('Confirm save')?.disabled).toBe(true);
    const skip = [...document.querySelectorAll('label')]
      .find((label) => label.textContent === 'Save without downloading this copy')!
      .querySelector('input')!;
    await page.run(() => skip.click());
    const readTag = tag();
    await click(page, 'Confirm save');

    const sent = { ...RUNNING, idle_poll_minutes: 20 };
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      path: SETTINGS_PATH,
      ifMatch: readTag,
      body: { ...original, policy: sent },
    });
    expect(configs()['other-plugin']).toEqual({ enabled: true, mode: 'made-up' });

    rejectLoads = true;
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain(
      `The plugin did not run revision ${short(sent)}; it still runs the shipped defaults.`
    );
    rejectLoads = false;
    await click(page, 'Revert to the shipped defaults');
    expect(text()).toContain('Put back the plugin settings without a policy');
    // The revert removes the policy: its review must not say it adds one, nor list it as kept.
    expect(text()).toContain(
      'Writes plugins.configs.quota-pilot in config.yaml once, as it was before the policy (enabled, priority)'
    );
    expect(text()).not.toContain('adding policy');
    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({ path: SETTINGS_PATH, body: original });
    // Pending: the rejected policy never ran, so the head must not say the plugin runs it.
    expect(text()).toContain(
      'The file is saved without the policy; the plugin has not loaded it yet.'
    );
    expect(text()).not.toContain('still runs the policy');
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('no policy is left, and the shipped defaults run');
    // Back to absence: the stanza as it was, key for key, with no policy.
    expect(stanza()).toEqual(original);
    expect(plugin).toMatchObject({ mode: 'unconfigured', present: false });
    page.unmount();
  });

  test('Revert to absence is refused when a key beside the policy changed since; Back keeps the rejection', async () => {
    const original = { enabled: true, priority: 0 };
    fileWith(structuredClone(original));
    deliver();
    calls = [];
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    const skip = [...document.querySelectorAll('label')]
      .find((label) => label.textContent === 'Save without downloading this copy')!
      .querySelector('input')!;
    await page.run(() => skip.click());
    await click(page, 'Confirm save');
    rejectLoads = true;
    deliver();
    await click(page, 'Check again');
    expect(editor.save.phase).toBe('rejected');

    // Plugin settings changes a sibling after the adoption was written.
    setStanza({ ...stanza(), priority: 5 });
    await click(page, 'Revert to the shipped defaults');
    expect(text()).toContain('The plugin settings changed after the policy was added.');
    // The comparison: the file's value now, and the one the revert would put back.
    expect(
      [...document.querySelectorAll('dl')].some((dl) => dl.textContent === 'priorityNow5After0')
    ).toBe(true);
    expect(button('Confirm save')?.disabled).toBe(true);
    await page.run(() => editor.confirm());
    await settle();
    expect(writes()).toHaveLength(1);
    expect(stanza()?.priority).toBe(5);

    await click(page, 'Back to editing');
    expect(editor.save.phase).toBe('rejected');
    expect(text()).toContain('Reason: policy.recovery.max_rest_minutes: out_of_range.');
    expect(button('Revert to the shipped defaults')).toBeTruthy();
    expect(editor.locked).toBe(true);
    page.unmount();
  });

  test('a policy the plugin never ran checked offers no revert, only the fix', async () => {
    const modes: [string, typeof PROBLEM | null][] = [
      ['safe', PROBLEM],
      ['unconfigured', null],
    ];
    for (const [mode, rejection] of modes) {
      fileWith({ enabled: true, priority: 0, policy: structuredClone(RUNNING) });
      plugin = { ...plugin, mode, digest: '', present: true, rejection, effective: null };
      calls = [];
      const page = await openSettings();
      await save(page, idle(20));
      expect(writes()[0]).toMatchObject({ path: POLICY_PATH });
      rejectLoads = true;
      deliver();
      await click(page, 'Check again');
      expect(editor.save.phase).toBe('rejected');
      expect(text()).toContain('No earlier version was verified running here');
      expect(
        [...document.querySelectorAll('button')].some((el) => el.textContent?.startsWith('Revert'))
      ).toBe(false);
      await page.run(() => editor.revert());
      await settle();
      expect(editor.save.phase).toBe('rejected');
      expect(text()).not.toContain('without a policy');
      expect(writes()).toHaveLength(1);

      await click(page, 'Fix and save again');
      expect(editor.locked).toBe(false);
      expect(editor.history?.draft).toEqual({ ...RUNNING, idle_poll_minutes: 20 });
      expect(writes()).toHaveLength(1);
      page.unmount();
      rejectLoads = false;
    }
  });

  test('Download keeps the copy and frees its URL only after the click', async () => {
    fileWith({ enabled: true });
    deliver();
    const { createObjectURL, revokeObjectURL } = URL;
    const anchorClick = HTMLAnchorElement.prototype.click;
    const events: string[] = [];
    let saved = '';
    URL.createObjectURL = (blob: Blob) => {
      void blob.text().then((yaml) => (saved = yaml));
      return 'blob:lab/0';
    };
    URL.revokeObjectURL = (url: string) => void events.push(`revoke ${url}`);
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      events.push(`click ${this.download}`);
    };
    try {
      const page = await openSettings();
      await edit(page, idle(20));
      await click(page, 'Review changes');
      await click(page, 'Download backup');
      expect(events[0]).toBe('click quota-pilot-backup.yaml');
      expect(Bun.YAML.parse(saved)).toMatchObject({
        plugins: { configs: { 'quota-pilot': { enabled: true } } },
      });
      expect(button('Confirm save')?.disabled).toBe(false);
      await settle(1200);
      expect(events).toEqual(['click quota-pilot-backup.yaml', 'revoke blob:lab/0']);
      page.unmount();
    } finally {
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;
      HTMLAnchorElement.prototype.click = anchorClick;
    }
  });
});

describe('anything not verifiable stays export only and writes nothing', () => {
  const cases: [string, () => void, string][] = [
    [
      'a plugin that does not offer saving',
      () => (saveOffered = false),
      'Export only on CLIProxyAPI 8.1.23',
    ],
    [
      'a weak tag',
      () => (weakTag = true),
      'the proxy gave its file no tag to check a save against',
    ],
    [
      'fields of the earlier format beside a policy',
      () => fileWith({ enabled: true, idle_poll_minutes: 12, policy: structuredClone(RUNNING) }),
      'the file still holds idle_poll_minutes of the earlier format beside the policy',
    ],
    [
      'no stanza',
      () => fileWith(undefined),
      'config.yaml has no plugins.configs.quota-pilot to write into',
    ],
  ];
  for (const [name, arrange, said] of cases)
    test(name, async () => {
      arrange();
      const page = await openSettings();
      expect(text()).toContain(said);
      expect(button('Review changes')).toBeUndefined();
      expect(writes()).toHaveLength(0);
      if (!saveOffered) expect(calls.some((call) => call.path === SETTINGS_PATH)).toBe(false);
      page.unmount();
    });
});

describe('after a conflict the draft is compared with the file and saved only on a new confirmation', () => {
  const listed = { by: 'listed' as const, accounts: ['claude:bob-ref', 'claude:alice-ref'] };
  const ORDER = 'How Claude accounts are chosen';
  const INTERVAL = 'Read quota every';
  const COMPARE = 'The file changed too; nothing is saved yet';
  const ELSEWHERE = 'Other settings in the file changed';
  const panel = (title: string) =>
    document.querySelector<HTMLElement>(`[role="group"][aria-label="${title}"]`);
  const keep = async (page: Page, setting: string, value: 'file' | 'draft') => {
    const select = document.querySelector<HTMLSelectElement>(
      `select[aria-label="Keep for ${setting}"]`
    );
    if (!select) throw new Error(`no choice for ${setting}`);
    await page.run(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
        select,
        value
      );
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const escape = (page: Page, from: HTMLElement) =>
    page.run(() =>
      from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    );
  const mostLeft = (policy: Effective) => ({
    ...policy,
    account_order: { ...policy.account_order, claude: { by: 'most_left' as const } },
  });
  /** The second writer: a listed order and a 15 minute interval, not yet loaded by the plugin. */
  const secondWriter = () =>
    setStanza({
      ...stanza(),
      policy: {
        ...RUNNING,
        idle_poll_minutes: 15,
        account_order: { ...RUNNING.account_order, claude: listed },
      },
    });

  test('payer rules compare as one list even at equal counts, then save only against the new tag', async () => {
    const page = await openSettings();
    await edit(page, withRule);
    await click(page, 'Review changes');
    expect(text()).toContain(rule.payer_scope);
    expect(text()).toContain('Automatic preference · On');
    expect(writes()).toHaveLength(0);
    const other = { ...rule, payer_scope: 'sel-' + 'b'.repeat(24), automatic: false };
    setStanza({ ...stanza(), policy: { ...RUNNING, claude_extra_usage: [other] } });
    const reviewed = tag();
    await click(page, 'Confirm save');
    await settle(300);
    const compared = panel(COMPARE)!;
    expect(compared.querySelectorAll('select')).toHaveLength(1);
    expect(compared.textContent).toContain(other.payer_scope);
    expect(compared.textContent).toContain(rule.payer_scope);
    await keep(page, 'Claude extra usage', 'draft');
    await click(page, 'Apply choices');
    expect(writes()).toHaveLength(1);
    await click(page, 'Review changes');
    await click(page, 'Confirm save');
    expect(writes()[1]).toMatchObject({
      path: POLICY_PATH,
      ifMatch: reviewed,
      body: withRule(RUNNING),
    });
    expect(editor.locked).toBe(true);
    expect(text()).toContain('the plugin does not run revision');
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('Checked the file and the plugin');
    expect(writes()).toHaveLength(2);
    page.unmount();
  });

  test('a hand-edited payer typo never blocks a save: its error shows at the field, and the fix saves against the file', async () => {
    payerOption = true;
    const page = await openSettings();
    await edit(page, withRule);
    await click(page, 'Review changes');
    // Someone edits the YAML by hand with a typo; the plugin turns its reload away.
    const typo = { ...rule, model: 'claude-opus-5.5' };
    setStanza({ ...stanza(), policy: { ...RUNNING, claude_extra_usage: [typo] } });
    deliver();
    await click(page, 'Confirm save');
    await settle(300);
    expect(panel(COMPARE)!.textContent).toContain('claude-opus-5.5');
    await keep(page, 'Claude extra usage', 'file');
    await click(page, 'Apply choices');
    await settle(350);
    const model = document.getElementById('settings-payer-0-model') as HTMLSelectElement;
    expect(model.value).toBe('claude-opus-5.5');
    expect(model.getAttribute('aria-invalid')).toBe('true');
    const error = () => document.getElementById('settings-payer-0-model-error')?.textContent;
    expect(error()).toBe('Check Exact Claude model (invalid_name).');
    await page.run(() => i18n.changeLanguage('zh-TW'));
    expect(error()).toBe('請檢查「完整 Claude 模型名稱」（invalid_name）。');
    await page.run(() => i18n.changeLanguage('en'));
    await page.run(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
        model,
        rule.model
      );
      model.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle(350);
    expect(document.querySelector('[aria-invalid="true"]')).toBeNull();
    const onDisk = tag();
    await click(page, 'Review changes');
    await click(page, 'Confirm save');
    expect(writes()[writes().length - 1]).toMatchObject({
      path: POLICY_PATH,
      ifMatch: onDisk,
      body: { ...RUNNING, claude_extra_usage: [{ ...typo, model: rule.model, automatic: false }] },
    });
    page.unmount();
  });

  test('hand-edited rules of any shape show as written in the comparison, never break it', async () => {
    payerOption = true;
    const page = await openSettings();
    await edit(page, withRule);
    await click(page, 'Review changes');
    // A YAML `- ` with nothing after it is null; a rule can hold a number or a word in any field.
    const odd = { ...rule, model: 5, mode: 'fast', manual: 'yes' };
    setStanza({ ...stanza(), policy: { ...RUNNING, claude_extra_usage: [null, odd] } });
    deliver();
    await click(page, 'Confirm save');
    await settle(300);
    const compared = panel(COMPARE)!.textContent;
    expect(compared).toContain('payer rules: 2 / null / acc_lab · 5 · fast · ');
    expect(compared).toContain('Switch by hand · yes · Automatic preference · On');
    await keep(page, 'Claude extra usage', 'file');
    await click(page, 'Apply choices');
    await settle(350);
    expect(document.getElementById('settings-payer-0-model')).toBeNull();
    expect(text()).toContain('policy.claude_extra_usage[0]');
    expect(text()).toContain('expected_object');
    expect(writes()).toHaveLength(0);
    page.unmount();
  });

  test('each wrong field of a hand-edited rule is named, and its mode is never editable', async () => {
    payerOption = true;
    const page = await openSettings();
    await edit(page, withRule);
    await click(page, 'Review changes');
    // YAML reads `manual: yes` as the word yes; an omitted permission is off (plugin/policy).
    const odd = {
      account_reference: rule.account_reference,
      model: 5,
      mode: 'fast',
      payer_scope: rule.payer_scope,
      manual: 'yes',
    };
    setStanza({ ...stanza(), policy: { ...RUNNING, claude_extra_usage: [odd] } });
    deliver();
    await click(page, 'Confirm save');
    await settle(300);
    await keep(page, 'Claude extra usage', 'file');
    await click(page, 'Apply choices');
    await settle(350);
    const model = document.getElementById('settings-payer-0-model') as HTMLSelectElement;
    expect(model.value).toBe('5');
    const manual = document.getElementById('settings-payer-0-manual')!;
    const automatic = document.getElementById('settings-payer-0-automatic')!;
    expect(manual.getAttribute('aria-checked')).toBe('false');
    expect(manual.textContent).toBe('Switch by handyes');
    expect(automatic.getAttribute('aria-checked')).toBe('false');
    expect(automatic.textContent).toBe('Automatic preferenceOff');
    expect(document.getElementById('settings-payer-0-model-error')?.textContent).toBe(
      'Check Exact Claude model (invalid_name). Only standard mode can pay this way (invalid_choice), and Settings cannot change the mode. Remove this rule, or correct its mode in the YAML file. Check Switch by hand (expected_boolean).'
    );
    expect(document.getElementById('settings-payer-0-mode')).toBeNull();
    await page.run(() => i18n.changeLanguage('zh-TW'));
    expect(document.getElementById('settings-payer-0-model-error')?.textContent).toContain(
      '只有標準模式能這樣付費（invalid_choice）'
    );
    await page.run(() => i18n.changeLanguage('en'));
    expect(writes()).toHaveLength(0);
    page.unmount();
  });

  test('a misspelled payer field blocks saving and names itself until the file is corrected', async () => {
    const misspelled = { ...rule, automatc: true };
    setStanza({ ...stanza(), policy: { ...RUNNING, claude_extra_usage: [rule, misspelled] } });
    deliver();
    const page = await openSettings();
    expect(text()).toContain(
      'Export only on CLIProxyAPI 8.1.23: Claude extra usage rule 2 in config.yaml holds the unexpected field automatc, which a save would drop; correct or remove that field in the YAML file.'
    );
    expect(text()).not.toContain('could not be read');
    await page.run(() => i18n.changeLanguage('zh-TW'));
    expect(text()).toContain('第 2 條規則有不認得的欄位 automatc，儲存會把它丟掉');
    await page.run(() => i18n.changeLanguage('en'));
    // Corrected by hand: the host reloads it, and Settings reads and saves as usual.
    setStanza({ ...stanza(), policy: { ...RUNNING, claude_extra_usage: [rule] } });
    deliver();
    await page.run(() => poll());
    await settle(400);
    expect(text()).not.toContain('automatc');
    await edit(page, idle(20));
    const onDisk = tag();
    await click(page, 'Review changes');
    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      path: POLICY_PATH,
      ifMatch: onDisk,
      body: { ...idle(20)(RUNNING), claude_extra_usage: [rule] },
    });
    page.unmount();
  });

  test('a payer list that is no list blocks nothing and leaves no rows to edit', async () => {
    payerOption = true;
    // Every rule deleted by hand, the key left: YAML reads it as null and the plugin turns it away.
    setStanza({ ...stanza(), policy: { ...RUNNING, claude_extra_usage: null } });
    deliver();
    const page = await openSettings();
    await edit(page, (policy) => ({
      ...policy,
      claude_extra_usage: 'none' as unknown as Effective['claude_extra_usage'],
    }));
    expect(document.getElementById('settings-payer-0-model')).toBeNull();
    expect(text()).toContain('policy.claude_extra_usage');
    expect(text()).toContain('expected_array');
    await edit(page, (policy) => {
      const next = idle(20)(policy);
      delete next.claude_extra_usage;
      return next;
    });
    const onDisk = tag();
    await click(page, 'Review changes');
    await click(page, 'Confirm save');
    expect(writes()[0]).toMatchObject({
      path: POLICY_PATH,
      ifMatch: onDisk,
      body: idle(20)(RUNNING),
    });
    page.unmount();
  });

  test('scenario 3: two fields, Escape keeps the banner, nothing is written until a fresh confirmation', async () => {
    const page = await openSettings();
    await edit(page, (policy) => idle(20)(mostLeft(policy)));
    await click(page, 'Review changes');
    secondWriter();
    const fileTag = tag();
    await click(page, 'Confirm save');
    await settle(300);
    expect(writes()).toHaveLength(1);

    // The file and what runs were read at once, each on its own; the draft is kept and locked.
    const file = stanza()!.policy;
    expect(text()).toContain('The file changed after Settings read it, so nothing was saved.');
    expect(text()).toContain(
      `The file now holds revision ${short(file)}; the plugin runs revision ${short(RUNNING)}.`
    );
    expect(editor.locked).toBe(true);
    expect(editor.history?.draft).toMatchObject({
      idle_poll_minutes: 20,
      account_order: { claude: { by: 'most_left' } },
    });
    const compared = panel(COMPARE)!;
    expect(compared).toBeTruthy();
    // Each row: what the draft was saved against, the file and the draft; a list is one value.
    expect(compared.textContent).toContain(`${INTERVAL}Original12File15Draft20`);
    expect(compared.textContent).toContain(
      `${ORDER}OriginalEarliest reset first` +
        'Order for Opus 5.5: b•••, a•••' +
        'FileMy own order: claude:bob…, a•••' +
        'Order for Opus 5.5: b•••, a•••' +
        'DraftMost quota left first' +
        'Order for Opus 5.5: a•••, b•••'
    );
    expect(compared.querySelectorAll('select')).toHaveLength(2);
    expect(button('Apply choices')?.disabled).toBe(true);

    // Escape closes the comparison; the banner stays with Compare, and focus returns to it.
    await keep(page, ORDER, 'file');
    await escape(page, compared);
    expect(panel(COMPARE)).toBeNull();
    expect(text()).toContain('The file changed after Settings read it, so nothing was saved.');
    expect(document.activeElement?.textContent).toBe('Compare versions');
    // Checking again reads what runs anew: the plugin has loaded the file since.
    deliver();
    await click(page, 'Check again');
    await settle(300);
    expect(text()).toContain(
      `The file now holds revision ${short(file)}; the plugin runs revision ${short(file)}.`
    );
    expect(writes()).toHaveLength(1);

    await click(page, 'Compare versions');
    expect(button('Apply choices')?.disabled).toBe(true);
    await keep(page, ORDER, 'file');
    await keep(page, INTERVAL, 'draft');
    await click(page, 'Apply choices');
    expect(writes()).toHaveLength(1);
    expect(editor.locked).toBe(false);
    expect(text()).toContain('Compared again. Review the changes before saving');
    expect(editor.history?.draft).toEqual({
      ...RUNNING,
      idle_poll_minutes: 20,
      account_order: { ...RUNNING.account_order, claude: listed },
    });

    // One fresh confirmation, one conditional write against the file as compared.
    await click(page, 'Review changes');
    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({ path: POLICY_PATH, ifMatch: fileTag });
    expect(stanza()?.policy).toMatchObject({
      idle_poll_minutes: 20,
      account_order: { claude: listed },
    });
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('Checked the file and the plugin');
    page.unmount();
  });

  test('a file that leaves settings out is compared as the plugin runs it, defaults filled in', async () => {
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    setStanza({ ...stanza(), policy: { version: 1, idle_poll_minutes: 15 } });
    await click(page, 'Confirm save');
    await settle(300);
    const compared = panel(COMPARE)!;
    expect(compared.querySelectorAll('select')).toHaveLength(1);
    expect(compared.textContent).toContain(`${INTERVAL}Original12File15Draft20`);
    await keep(page, INTERVAL, 'draft');
    await click(page, 'Apply choices');
    // The draft is whole, as every draft is: the file's settings as they run, and the choice.
    expect(editor.history?.draft).toEqual({ ...DEFAULTS, idle_poll_minutes: 20 });
    page.unmount();
  });

  test('a second writer before the new confirmation makes a new conflict, never a write over it', async () => {
    const page = await openSettings();
    await edit(page, (policy) => idle(20)(mostLeft(policy)));
    await click(page, 'Review changes');
    secondWriter();
    await click(page, 'Confirm save');
    await settle(300);
    await keep(page, ORDER, 'draft');
    await keep(page, INTERVAL, 'draft');
    await click(page, 'Apply choices');

    // Between the review and its confirmation: refused by the file's tag, compared again.
    await click(page, 'Review changes');
    setStanza({
      ...stanza(),
      policy: { ...(stanza()!.policy as Effective), idle_poll_minutes: 30 },
    });
    await click(page, 'Confirm save');
    await settle(300);
    expect(writes()).toHaveLength(2);
    expect(stanza()?.policy).toMatchObject({ idle_poll_minutes: 30 });
    expect(panel(COMPARE)?.textContent).toContain(`${INTERVAL}Original15File30Draft20`);

    // Between the choices and the review: the review compares again and sends nothing.
    await keep(page, ORDER, 'draft');
    await keep(page, INTERVAL, 'file');
    await click(page, 'Apply choices');
    setStanza({ ...stanza(), priority: 7 });
    await click(page, 'Review changes');
    await settle(300);
    expect(editor.save.phase).toBe('conflict');
    expect(writes()).toHaveLength(2);
    expect(panel(COMPARE)?.textContent).toContain(
      'Also changed beside the policy, kept as the file has them: priority.'
    );
    page.unmount();
  });

  test('scenario 21: only another part of the file changed, so one confirmation saves the same draft against the new tag', async () => {
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    doc.port = 9000;
    await click(page, 'Confirm save');
    await settle(300);
    expect(writes()).toHaveLength(1);
    expect(text()).toContain(
      'Other settings in config.yaml changed; the Quota Pilot settings did not.'
    );
    const shown = panel(ELSEWHERE)!;
    expect(shown.textContent).toContain(`${INTERVAL}File12Draft20`);
    expect(editor.history?.draft.idle_poll_minutes).toBe(20);

    // Dismissed or checked again, it sends nothing.
    await escape(page, shown);
    expect(panel(ELSEWHERE)).toBeNull();
    await click(page, 'Check again');
    await settle(300);
    expect(writes()).toHaveLength(1);

    // A further change before the confirmation is a new conflict.
    await click(page, 'Compare versions');
    doc.port = 9001;
    await click(page, 'Confirm save draft');
    await settle(300);
    expect(writes()).toHaveLength(2);
    expect(writes()[1].ifMatch).not.toBe(tag());
    expect(panel(ELSEWHERE)).toBeTruthy();

    const now = tag();
    await click(page, 'Confirm save draft');
    expect(writes()).toHaveLength(3);
    expect(writes()[2]).toMatchObject({ path: POLICY_PATH, ifMatch: now });
    expect(stanza()?.policy).toMatchObject({ idle_poll_minutes: 20 });
    expect(doc.port).toBe(9001);
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('Checked the file and the plugin');
    page.unmount();
  });

  test('a changed copy of the plugin settings asks again for its backup, even with the same meaning', async () => {
    fileWith({ enabled: true, priority: 0 });
    deliver();
    calls = [];
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    const skip = () =>
      [...document.querySelectorAll('label')]
        .find((label) => label.textContent === 'Save without downloading this copy')!
        .querySelector('input')!;
    await page.run(() => skip().click());
    // The same plugin settings, spelled otherwise: no policy either way.
    setStanza({ enabled: true, priority: '0' });
    await click(page, 'Confirm save');
    await settle(300);
    expect(writes()).toHaveLength(1);
    expect(panel(COMPARE)?.textContent).toContain(
      'Also changed beside the policy, kept as the file has them: priority.'
    );
    await keep(page, INTERVAL, 'draft');
    await click(page, 'Apply choices');
    await click(page, 'Review changes');
    expect(skip().checked).toBe(false);
    expect(button('Confirm save')?.disabled).toBe(true);
    await page.run(() => editor.confirm());
    await settle();
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('a first policy whose plugin settings are exactly as copied keeps that choice through one confirmation', async () => {
    fileWith({ enabled: true, priority: 0 });
    deliver();
    calls = [];
    const page = await openSettings();
    await edit(page, idle(20));
    await click(page, 'Review changes');
    await page.run(() =>
      [...document.querySelectorAll('label')]
        .find((label) => label.textContent === 'Save without downloading this copy')!
        .querySelector('input')!
        .click()
    );
    doc.port = 9000;
    await click(page, 'Confirm save');
    await settle(300);
    expect(panel(ELSEWHERE)?.textContent).toContain(
      'The copy of the plugin settings you kept or skipped before still matches the file.'
    );
    const now = tag();
    await click(page, 'Confirm save draft');
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({ path: SETTINGS_PATH, ifMatch: now });
    page.unmount();
  });
});

describe('Undo puts back only the version a checked save replaced, through another reviewed write', () => {
  test('after a checked save, Undo reviews the previous policy and writes it once', async () => {
    const page = await openSettings();
    await save(page, idle(20));
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('Checked the file and the plugin');
    const back = `Undo this save: put back revision ${short(RUNNING)}`;
    await click(page, back);
    expect(text()).toContain('Review before saving');
    expect(writes()).toHaveLength(1);
    await click(page, 'Confirm save');
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({ path: POLICY_PATH, body: RUNNING });
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain(`revision ${short(RUNNING)} runs`);
    page.unmount();
  });

  test('Undo is not offered after a restart, on another server or once the file changed what runs', async () => {
    const cases: (() => void)[] = [
      () => (boot = 'boot-2'),
      () => (server = 'srv-2'),
      () => {
        setStanza({ ...stanza(), policy: { ...RUNNING, idle_poll_minutes: 45 } });
        deliver();
      },
    ];
    for (const meddle of cases) {
      fileWith({ enabled: true, priority: 0, policy: structuredClone(RUNNING) });
      server = 'srv-1';
      boot = 'boot-1';
      deliver();
      calls = [];
      const page = await openSettings();
      await save(page, idle(20));
      deliver();
      await click(page, 'Check again');
      expect(editor.undoable).not.toBeNull();
      meddle();
      await page.run(() => poll());
      await settle(300);
      expect(editor.undoable).toBeNull();
      await page.run(() => editor.undoSave());
      await settle();
      expect(editor.save.phase).not.toBe('review');
      expect(writes()).toHaveLength(1);
      page.unmount();
    }
  });
});

describe('the comparison after a conflict', () => {
  test('a model key with a dot is one setting, and choosing the draft can take a setting out', () => {
    const step = { provider: 'codex', model: 'gpt-6.2-sol', mode: 'auto' as const };
    const original: Effective = {
      ...structuredClone(RUNNING),
      context_lengths: { 'gpt-6.3-astra': 9 },
    };
    const file: Effective = {
      ...structuredClone(original),
      fallback_map: { 'codex:gpt-6.3-astra': [step] },
      context_lengths: { 'gpt-6.3-astra': 8 },
    };
    const draft: Effective = { ...structuredClone(original), context_lengths: {} };
    const rows = differences(original, file, draft);
    expect(rows.map((row) => [row.path, row.original, row.file, row.draft])).toEqual([
      ['context_lengths.gpt-6.3-astra', 9, 8, undefined],
      ['fallback_map.codex:gpt-6.3-astra', undefined, [step], undefined],
    ]);
    expect(chooseEach(file, rows, { [rows[0].path]: 'draft' })).toBeNull();
    const next = chooseEach(file, rows, {
      [rows[0].path]: 'draft',
      [rows[1].path]: 'file',
    });
    expect(next?.context_lengths).toEqual({});
    expect(next?.fallback_map).toEqual({ 'codex:gpt-6.3-astra': [step] });
  });
});

describe('the earlier four fields convert only after an informed review, with a verified way back', () => {
  const EARLIER = { enabled: true, min_five_hour_left_percent: 31, idle_poll_minutes: 12 };
  const CONVERTED = convertedOf(EARLIER);
  const CONVERT = 'Confirm conversion and save';
  const check = (label: string) =>
    [...document.querySelectorAll('label')]
      .find((el) => el.textContent === label)
      ?.querySelector('input') ?? null;
  /** Download clicks that saved a file, with the browser's download stubbed. */
  let downloads = 0;
  const { createObjectURL, revokeObjectURL } = URL;
  let anchorClick: () => void;
  beforeEach(() => {
    downloads = 0;
    anchorClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = () => 'blob:lab/0';
    URL.revokeObjectURL = () => {};
    HTMLAnchorElement.prototype.click = () => {
      downloads++;
    };
  });
  afterEach(() => {
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    HTMLAnchorElement.prototype.click = anchorClick;
  });
  const earlier = async (settings: Record<string, unknown> = EARLIER) => {
    fileWith(structuredClone(settings));
    deliver();
    calls = [];
    return openSettings();
  };

  test('both formats side by side; Back sends nothing; a click alone is not a saved copy; one parent write; Undo restores every field', async () => {
    const page = await earlier();
    expect(text()).toContain('Running: the four fields in Plugin settings');
    expect(text()).toContain('The draft starts from the four fields as they run, converted.');
    expect(editor.history?.draft).toEqual(CONVERTED);

    // Cancel: nothing is written and the earlier fields keep running.
    await click(page, 'Review changes');
    expect(text()).toContain('Convert the earlier settings');
    await click(page, 'Back to editing');
    expect(writes()).toHaveLength(0);
    expect(stanza()).toEqual(EARLIER);

    await click(page, 'Review changes');
    const [old, next] = [...document.querySelectorAll('pre')].map((pre) =>
      Bun.YAML.parse(pre.textContent ?? '')
    );
    expect(old).toEqual({
      plugins: {
        configs: { 'quota-pilot': { min_five_hour_left_percent: 31, idle_poll_minutes: 12 } },
      },
    });
    expect(next).toMatchObject({ plugins: { configs: { 'quota-pilot': { policy: CONVERTED } } } });
    expect(text()).toContain('Once a model is used up on every account');
    expect(text()).toContain('A session header alone no longer proves who called');
    expect(text()).toContain('restore this backup');
    expect(button(CONVERT)?.disabled).toBe(true);
    // Download alone never unlocks: the copy may have failed or been cancelled unseen.
    await page.run(() => button('Download backup')!.click());
    expect(downloads).toBe(1);
    expect(button(CONVERT)?.disabled).toBe(true);
    await page.run(() => check('The copy is saved')!.click());
    expect(button(CONVERT)?.disabled).toBe(false);
    const readTag = tag();
    await click(page, CONVERT);

    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      path: SETTINGS_PATH,
      ifMatch: readTag,
      body: { enabled: true, policy: CONVERTED },
    });
    expect(configs()['other-plugin']).toEqual({ enabled: true, mode: 'made-up' });
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('the four fields are converted');
    expect(plugin.mode).toBe('policy');

    // The way back: the original stanza, every field, and the four fields running again.
    await click(page, 'Undo this save: put back the four fields');
    expect(text()).toContain('the four fields run again and Plugin settings edits them again');
    await click(page, 'Confirm save');
    expect(writes()[1]).toMatchObject({ path: SETTINGS_PATH, body: EARLIER });
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('no policy is left, and the four fields run again');
    expect(stanza()).toEqual(EARLIER);
    expect(plugin.mode).toBe('legacy');
    page.unmount();
  });

  test('a conversion reads as applied once the Running card shows its revision, without a click', async () => {
    const page = await earlier();
    await click(page, 'Review changes');
    await page.run(() => button('Download backup')!.click());
    await page.run(() => check('The copy is saved')!.click());
    await click(page, CONVERT);
    const next = short(CONVERTED);
    const pending = `The file is saved; the plugin does not run revision ${next} yet.`;
    const runs = `Running: a policy, revision ${next}`;
    expect(text()).toContain(pending);
    expect(text()).toContain('Running: the four fields in Plugin settings');

    const seen = watch([pending, runs], ['Saved, not running yet', runs]);
    deliver();
    await page.run(() => poll());
    await settle(300);
    expect(seen()).toEqual([]);
    expect(text()).toContain(runs);
    expect(text()).toContain(
      `Checked the file and the plugin: the four fields are converted, and revision ${next} runs.`
    );
    expect(writes()).toHaveLength(1);
    page.unmount();
  });

  test('a payer rule in a conversion needs the same backup choice and verified activation', async () => {
    const page = await earlier();
    const base = tag();
    await edit(page, withRule);
    await click(page, 'Review changes');
    expect(button(CONVERT)?.disabled).toBe(true);
    expect(text()).toContain(rule.payer_scope);
    expect(writes()).toHaveLength(0);
    await page.run(() => check('Convert without a backup')!.click());
    await click(page, CONVERT);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      path: SETTINGS_PATH,
      ifMatch: base,
      body: { enabled: true, policy: withRule(CONVERTED) },
    });
    expect(plugin.mode).toBe('legacy');
    deliver();
    await click(page, 'Check again');
    expect(plugin.effective?.claude_extra_usage).toEqual([rule]);
    expect(text()).toContain('the four fields are converted');
    page.unmount();
  });

  test('an explicit waiver converts; a rejected policy reverts to the original four fields', async () => {
    const page = await earlier();
    await click(page, 'Review changes');
    await page.run(() => check('Convert without a backup')!.click());
    await click(page, CONVERT);
    expect(writes()).toHaveLength(1);
    rejectLoads = true;
    deliver();
    await click(page, 'Check again');
    expect(editor.save.phase).toBe('rejected');
    rejectLoads = false;
    await click(page, 'Revert to the four fields');
    await click(page, 'Confirm save');
    expect(writes()[1]).toMatchObject({ path: SETTINGS_PATH, body: EARLIER });
    deliver();
    await click(page, 'Check again');
    expect(stanza()).toEqual(EARLIER);
    expect(plugin.mode).toBe('legacy');
    page.unmount();
  });

  test('a file changed after the backup writes nothing and asks for the copy again', async () => {
    const page = await earlier();
    await click(page, 'Review changes');
    await page.run(() => button('Download backup')!.click());
    await page.run(() => check('The copy is saved')!.click());
    // Plugin settings saves another value after the copy was taken.
    setStanza({ ...stanza(), idle_poll_minutes: 15 });
    await click(page, CONVERT);
    expect(editor.save.phase).toBe('conflict');
    expect(text()).toContain('A conversion or a cleanup is not compared setting by setting');
    expect(button('Compare versions')).toBeUndefined();
    expect(stanza()).toEqual({ ...EARLIER, idle_poll_minutes: 15 });
    deliver();
    await click(page, 'Reload');
    await click(page, 'Review changes');
    expect(check('The copy is saved')?.checked).toBe(false);
    expect(check('The copy is saved')?.disabled).toBe(true);
    expect(button(CONVERT)?.disabled).toBe(true);
    page.unmount();
  });

  test('a key a policy cannot say, or fields that do not run, keep the conversion from saving', async () => {
    convertFlags = [{ code: 'ambiguous_key', key: 'cl', blocking: true }];
    let page = await earlier();
    await click(page, 'Review changes');
    expect(text()).toContain('cl: which earlier key ran cannot be told');
    expect(text()).toContain('Fix it in Plugin settings first');
    await page.run(() => check('Convert without a backup')!.click());
    expect(button(CONVERT)?.disabled).toBe(true);
    await page.run(() => editor.confirm('skipped'));
    await settle();
    expect(writes()).toHaveLength(0);
    page.unmount();

    convertFlags = [];
    legacyRuns = false;
    page = await earlier();
    await click(page, 'Review changes');
    expect(text()).toContain('the plugin has not loaded them yet');
    await page.run(() => check('Convert without a backup')!.click());
    expect(button(CONVERT)?.disabled).toBe(true);
    expect(writes()).toHaveLength(0);
    page.unmount();
  });

  test('a chain with a second automatic step shows where the policy goes on and blocks the conversion', async () => {
    convertFlags = [
      {
        code: 'skips_unserved',
        key: 'claude-fable',
        source: 'claude:claude-fable*',
        models: ['claude-opus-5-5', 'claude-sonnet-5-1'],
        blocking: true,
      },
    ];
    convertRows = [
      {
        provider: 'claude',
        model: 'claude-fable-5-2',
        unserved: 'claude-opus-5-5',
        legacy: [{ provider: 'claude', model: 'claude-opus-5-5', kind: 'unserved' }],
        policy: [
          { provider: 'claude', model: 'claude-opus-5-5', kind: 'unserved' },
          { provider: 'claude', model: 'claude-sonnet-5-1', kind: 'auto' },
        ],
        same: false,
      },
    ];
    const page = await earlier();
    await click(page, 'Review changes');
    expect(text()).toContain('if no account serves Opus 5.5');
    expect(text()).toContain(
      '1. No account serves Opus 5.5. 2. Switches to Sonnet 5.1 on its own.'
    );
    expect(text()).toContain(
      'Converting waits: in Plugin settings, change only the entry that leads from Opus 5.5 to Sonnet 5.1'
    );
    await page.run(() => check('Convert without a backup')!.click());
    expect(button(CONVERT)?.disabled).toBe(true);
    expect(writes()).toHaveLength(0);
    page.unmount();
  });

  test('Export draft names what each earlier key becomes, so an export-only build shows it too', async () => {
    saveOffered = false;
    convertFlags = [
      { code: 'covers', key: 'claude-fable', source: 'claude:claude-fable*' },
      { code: 'ambiguous_key', key: 'cl', blocking: true },
    ];
    const page = await earlier();
    await click(page, 'Export draft');
    expect(text()).toContain('The draft is the four fields converted.');
    expect(text()).toContain('claude-fable becomes claude:claude-fable*.');
    expect(text()).toContain('cl: which earlier key ran cannot be told');
    expect(writes()).toHaveLength(0);
    page.unmount();
  });

  test('a value a policy cannot hold stays as written and blocks conversion until edited', async () => {
    const page = await earlier({ enabled: true, idle_poll_minutes: 90 });
    await settle(350);
    expect(editor.history?.draft.idle_poll_minutes).toBe(90);
    expect(text()).toContain('Read quota every: the earlier settings hold 90');
    // Never rounded, clamped or replaced: the draft cannot even be reviewed until it is edited.
    expect(button('Review changes')?.disabled).toBe(true);
    await edit(page, idle(60));
    expect(text()).not.toContain('the earlier settings hold 90');
    await click(page, 'Review changes');
    await page.run(() => check('Convert without a backup')!.click());
    await click(page, CONVERT);
    expect(writes()[0]).toMatchObject({
      body: {
        enabled: true,
        policy: { ...convertedOf({ idle_poll_minutes: 90 }), idle_poll_minutes: 60 },
      },
    });
    page.unmount();
  });

  test('beside a policy, removing the ignored fields needs a saved copy and keeps the policy', async () => {
    const both = { enabled: true, idle_poll_minutes: 30, policy: structuredClone(RUNNING) };
    fileWith(structuredClone(both));
    deliver();
    calls = [];
    const page = await openSettings();
    expect(text()).toContain('also hold idle_poll_minutes in the earlier format');
    await click(page, 'Remove ignored fields');
    expect(text()).toContain('Removes idle_poll_minutes and nothing else.');
    await click(page, 'Back to editing');
    expect(writes()).toHaveLength(0);

    await click(page, 'Remove ignored fields');
    expect(button('Confirm removal and save')?.disabled).toBe(true);
    await page.run(() => button('Download backup')!.click());
    expect(button('Confirm removal and save')?.disabled).toBe(true);
    await page.run(() => check('The copy is saved')!.click());
    await click(page, 'Confirm removal and save');
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      path: SETTINGS_PATH,
      body: { enabled: true, policy: RUNNING },
    });
    deliver();
    await click(page, 'Check again');
    expect(text()).toContain('the ignored fields are gone');
    expect(plugin).toMatchObject({ mode: 'policy', digest: digestOf(RUNNING) });
    page.unmount();
  });

  test('a cleanup, whose revision already runs, waits for a reload without saying it does not run', async () => {
    fileWith({ enabled: true, idle_poll_minutes: 30, policy: structuredClone(RUNNING) });
    deliver();
    calls = [];
    const page = await openSettings();
    const runs = `Running: a policy, revision ${short(RUNNING)}`;
    const seen = watch(
      [`does not run revision ${short(RUNNING)} yet`, runs],
      ['Saved, not running yet', runs]
    );
    await click(page, 'Remove ignored fields');
    await page.run(() => button('Download backup')!.click());
    await page.run(() => check('The copy is saved')!.click());
    await click(page, 'Confirm removal and save');
    expect(writes()).toHaveLength(1);
    expect(text()).toContain(
      `The file is saved. The plugin has not reloaded it yet; revision ${short(RUNNING)} still runs, and what it enforces does not change.`
    );
    expect(text()).toContain('Saved; reload pending');
    expect(text()).toContain(runs);

    // A snapshot with nothing new: it keeps waiting, and Check again still reads.
    await page.run(() => poll());
    await settle(300);
    await click(page, 'Check again');
    expect(editor.save.phase).toBe('pending');
    expect(text()).toContain('Saved; reload pending');

    deliver();
    await page.run(() => poll());
    await settle(300);
    expect(seen()).toEqual([]);
    expect(text()).toContain('the ignored fields are gone');
    expect(editor.save.phase).toBe('applied');
    expect(writes()).toHaveLength(1);
    page.unmount();
  });
});
