import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { act, createElement } from 'react';
import i18n from '@/i18n';
import { QuotaSettings } from '@/features/quota/components/QuotaSettings';
import { usePolicyEditor, type PolicyEditor } from '@/features/quota/hooks/usePolicyEditor';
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
 * The proxy, on this machine alone, with config.yaml's `plugins.configs.quota-pilot` as it reads
 * it: the four fields the planning scenarios 5 and 6 hold (floor 31, interval 12, the flat Fable
 * string and Astra's context), beside the host's own keys and a made-up value no export may carry.
 */
const LEGACY = {
  min_five_hour_left_percent: 31,
  fallback_map: { 'claude-fable-5-2': 'claude-opus-5-5' },
  idle_poll_minutes: 12,
  context_lengths: { 'gpt-6.3-astra': 272000 },
};
const HOST_KEYS = {
  enabled: true,
  priority: 0,
  store: { version: 'v0.0.0-test' },
  token: 'not-a-real-secret',
};
const SETTINGS_PATH = '/v8/management/config/plugins/configs/quota-pilot';

let file: Record<string, unknown> = {};
let status: Record<string, unknown> = {};
let host: string | null = '8.1.21';
/** `route`: no settings route on this proxy (a bare 404), as on a proxy before the v8 one. */
let settingsRead: 'file' | 'route' | 'down' = 'file';
let validateDown = false;
let calls: { method: string; path: string }[] = [];

const legacyStatus = { present: false, mode: 'legacy' };
const realFetch = globalThis.fetch;

const proxy = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input), 'http://lab.invalid');
  const method = init?.method ?? 'GET';
  calls.push({ method, path: url.pathname });
  const headers: Record<string, string> = host ? { 'X-CPA-VERSION': host } : {};
  const json = (value: unknown, code = 200, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), { status: code, headers: { ...headers, ...extra } });
  if (method === 'GET' && url.pathname === SETTINGS_PATH) {
    if (settingsRead === 'route') return new Response('404 page not found', { status: 404 });
    if (settingsRead === 'down') return json({ error: 'read_failed' }, 500);
    return json(structuredClone(file), 200, { ETag: '"f00d"' });
  }
  const route = url.pathname.replace('/v0/management/quota-pilot/', '');
  if (method === 'GET' && route === 'snapshot')
    return url.searchParams.has('model')
      ? json(rawModelView)
      : json({ ...rawSnapshot, policy: status });
  if (method === 'GET' && route === 'schema')
    return json({
      active: status,
      capabilities: { options: { transfer: false }, save: false },
      defaults: { digest: 'ffff', policy: DEFAULTS },
      schema: {},
      server: { boot_id: 'boot-1', version: '0.5.0' },
    });
  if (method === 'POST' && route === 'validate' && validateDown)
    return json({ error: 'validate_failed' }, 500);
  if (method === 'POST' && (route === 'validate' || route === 'preview')) {
    const draft = JSON.parse(String(init?.body)).policy as Effective;
    // This build runs transfer only at its default, as the plugin's compiler says.
    return draft.transfer.mode === 'suggest'
      ? json({ valid: true, digest: 'abcdef0123456789', warnings: [], errors: [] })
      : json(
          {
            valid: false,
            warnings: [],
            errors: [{ path: 'policy.transfer.mode', code: 'unsupported' }],
          },
          422
        );
  }
  return json({ error: 'not_found' }, 404);
}) as typeof fetch;

const settle = (ms = 400) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const byText = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('button')].find(
    (el) => el.textContent?.trim() === text
  );
const text = () => document.body.textContent ?? '';
/** The YAML an open export shows, read back by a parser of its own. */
const shown = () => {
  const yaml = document.querySelector('pre')?.textContent;
  return yaml ? (Bun.YAML.parse(yaml) as { plugins: { configs: Record<string, unknown> } }) : null;
};
const settingsIn = (doc: ReturnType<typeof shown>) =>
  doc?.plugins.configs['quota-pilot'] as Record<string, unknown>;

/** Settings as the page draws it; `editor` is its draft, for edits no control here makes yet. */
let editor: PolicyEditor;
const openSettings = async () => {
  const live = normalizeQuotaPilotSnapshot({ ...rawSnapshot, policy: status })!;
  function Page() {
    editor = usePolicyEditor(true, 'boot-1');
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
  const page = await mount(createElement(Page));
  await settle(700);
  return page;
};
const openExport = async (
  page: Awaited<ReturnType<typeof openSettings>>,
  name: 'Export current settings (backup)' | 'Export draft'
) => {
  if (byText('Close')) await page.run(() => byText('Close')!.click());
  await page.run(() => byText(name)!.click());
  await settle();
};
/** Every request the page sent but reads of what runs and the plugin's two checks. */
const others = () =>
  calls.filter(
    (call) =>
      !(
        call.method === 'GET' &&
        /^\/v0\/management\/quota-pilot\/(snapshot|schema)$/.test(call.path)
      ) &&
      !(
        call.method === 'POST' &&
        /^\/v0\/management\/quota-pilot\/(validate|preview)$/.test(call.path)
      )
  );

beforeAll(async () => {
  await i18n.changeLanguage('en');
});
beforeEach(() => {
  file = { ...HOST_KEYS, ...structuredClone(LEGACY) };
  status = legacyStatus;
  host = '8.1.21';
  settingsRead = 'file';
  validateDown = false;
  calls = [];
  globalThis.fetch = proxy;
  localStorage.clear();
  submitKey('test-key');
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  document.body.innerHTML = '';
  await i18n.changeLanguage('en');
});

describe('Settings exports the settings in the file and the draft, and saves nothing', () => {
  test('on the reported 8.1.21 the tab is export only and says what it lacks (P2-9)', async () => {
    const page = await openSettings();
    expect(text()).toContain(
      'Export only on CLIProxyAPI 8.1.21: this page has not verified that a save here would be checked against the file as it is written, or that the plugin would then run it.'
    );
    expect(text()).toContain('Same as the shipped defaults · Export only');
    expect(
      [...document.querySelectorAll('button')].some((b) => /save/i.test(b.textContent ?? ''))
    ).toBe(false);
    page.unmount();
  });

  test('scenarios 5 and 6: a changed transfer setting reaches only the draft, and each export reads alone (P1-2)', async () => {
    const page = await openSettings();
    await page.run(() =>
      editor.change((policy) => ({ ...policy, transfer: { ...policy.transfer, mode: 'off' } }))
    );
    await settle(700);

    await openExport(page, 'Export current settings (backup)');
    // Exactly the four fields as the file holds them: no policy, no default, no host key.
    expect(settingsIn(shown())).toEqual(LEGACY);
    expect(document.querySelector('pre')?.textContent).not.toContain('not-a-real-secret');
    expect(text()).not.toMatch(/upgrade/i);
    expect(text()).toContain(
      "The plugin settings as the proxy's file holds them now: min_five_hour_left_percent, fallback_map, idle_poll_minutes, context_lengths"
    );

    await openExport(page, 'Export draft');
    const draft = settingsIn(shown());
    expect(Object.keys(draft)).toEqual(['policy']);
    expect((draft.policy as Effective).transfer.mode).toBe('off');
    expect((draft.policy as Effective).version).toBe(1);
    // This build cannot run the change yet: the export says so rather than promising it applies.
    expect(text()).toContain('This plugin turns the draft away (1 problem)');

    // Reads only: the plugin's subtree, by its own path, and never a write.
    expect(others()).toEqual([{ method: 'GET', path: SETTINGS_PATH }]);
    page.unmount();
  });

  test('the draft says where it goes, what it replaces, what it needs and how to check it took effect', async () => {
    const page = await openSettings();
    await openExport(page, 'Export draft');
    const said = text();
    expect(said).toContain('Put this at plugins.configs.quota-pilot.policy in config.yaml');
    expect(said).toContain('such as enabled, which stay as they are');
    expect(said).toContain(
      'The policy replaces the four fields min_five_hour_left_percent, fallback_map, idle_poll_minutes, context_lengths: export the backup first, then delete them in the same edit.'
    );
    expect(said).toContain('A policy needs quota-pilot 0.5.0 or later');
    expect(said).toContain('the top of Settings should say: Running: a policy, revision abcdef01.');
    expect(said).toContain('a restart would interrupt every request in flight');
    expect(said).toContain('Exporting saves nothing');
    expect(said).not.toMatch(/upgrade/i);
    expect(others()).toEqual([]);
    page.unmount();
  });

  test('each of the four panel edits in legacy mode reaches the next backup and leaves the draft (N6)', async () => {
    const page = await openSettings();
    expect(text()).toContain('Each save there applies on its own and leaves this draft as it is.');
    await openExport(page, 'Export draft');
    const before = settingsIn(shown());

    const edits: [keyof typeof LEGACY, unknown][] = [
      ['min_five_hour_left_percent', 40],
      ['fallback_map', { 'claude-fable-5-2': 'codex:gpt-6.3-astra' }],
      ['idle_poll_minutes', 5],
      ['context_lengths', { 'gpt-6.3-astra': 200000 }],
    ];
    for (const [field, value] of edits) {
      // Plugin settings saves one field to the file, by itself.
      file = { ...file, [field]: value };
      await openExport(page, 'Export current settings (backup)');
      expect(settingsIn(shown())[field]).toEqual(value);
      await openExport(page, 'Export draft');
      expect(settingsIn(shown())).toEqual(before);
    }
    expect(others().every((call) => call.method === 'GET' && call.path === SETTINGS_PATH)).toBe(
      true
    );
    page.unmount();
  });

  test('after adoption the backup is the file’s policy with a stale flat field, and the old form comes back with the fields', async () => {
    const policy = { version: 1, idle_poll_minutes: 15 };
    // A cached panel form saved a flat field after the policy was adopted by file.
    file = { ...HOST_KEYS, policy, min_five_hour_left_percent: 30 };
    status = {
      present: true,
      mode: 'policy',
      digest: 'd1d1d1d1d1d1',
      ignored_fields: ['min_five_hour_left_percent'],
    };
    let page = await openSettings();
    expect(text()).toContain('Plugin settings no longer edits the four fields');
    expect(text()).toContain(
      'The plugin settings also hold min_five_hour_left_percent in the earlier format.'
    );
    await openExport(page, 'Export current settings (backup)');
    expect(settingsIn(shown())).toEqual({ policy, min_five_hour_left_percent: 30 });
    page.unmount();

    // Rolled back: the four fields again, no policy.
    file = { ...HOST_KEYS, ...structuredClone(LEGACY) };
    status = legacyStatus;
    page = await openSettings();
    expect(text()).toContain(
      'The four fields in Plugin settings keep working and stay editable there'
    );
    await openExport(page, 'Export current settings (backup)');
    expect(settingsIn(shown())).toEqual(LEGACY);
    page.unmount();
  });

  test('the backup copies a hand-edited payer typo exactly', async () => {
    // Values the bundled schema turns away (plugin/policy/schema.json): a dotted model name and a
    // reference one character short. Only the plugin judges them; a backup keeps them as written.
    const typo = {
      account_reference: 'acc_x',
      model: 'claude-opus-5.5',
      mode: 'standard',
      payer_scope: 'sel-' + 'a'.repeat(24),
      automatic: true,
    };
    file = { policy: { version: 1, claude_extra_usage: [typo] } };
    const page = await openSettings();
    await openExport(page, 'Export current settings (backup)');
    expect(settingsIn(shown())).toEqual(file);
    // A list the schema turns away (expected_array, expected_object) is a value too: copied as is.
    for (const list of [null, 'none', [typo, 'claude-opus-5-5']]) {
      file = { policy: { version: 1, claude_extra_usage: list } };
      await openExport(page, 'Export current settings (backup)');
      expect(settingsIn(shown())).toEqual(file);
    }
    page.unmount();
  });

  test('the backup keeps exact payer rows or withholds a copy with unexpected fields in full', async () => {
    const row = {
      account_reference: 'acc_lab',
      model: 'claude-opus-5-5',
      mode: 'standard',
      payer_scope: 'sel-' + 'a'.repeat(24),
      manual: true,
    };
    file = { policy: { version: 1, claude_extra_usage: [row] } };
    const page = await openSettings();
    await openExport(page, 'Export current settings (backup)');
    expect(settingsIn(shown())).toEqual(file);
    await openExport(page, 'Export draft');
    // A misspelled permission is a field no rule has (plugin/policy/schema.json: payer_rule has
    // additionalProperties false): no copy, and the refusal names the rule and the field.
    const misspelled = { ...row, automatc: 'private-fixture' };
    file = { policy: { version: 1, claude_extra_usage: [row, misspelled] } };
    await openExport(page, 'Export current settings (backup)');
    expect(text()).not.toContain('private-fixture');
    expect(shown()).toBeNull();
    expect(text()).toContain(
      'Claude extra usage rule 2 in config.yaml holds the unexpected field automatc; correct or remove that field in the YAML file'
    );
    await page.run(() => i18n.changeLanguage('zh-TW'));
    await settle();
    expect(text()).toContain('第 2 條規則有不認得的欄位 automatc');
    await page.run(() => i18n.changeLanguage('en'));
    page.unmount();
  });

  test('a proxy without the settings route gives no backup, and nothing stands in for one', async () => {
    host = '8.0.66';
    settingsRead = 'route';
    const page = await openSettings();
    expect(text()).toContain('Export only on CLIProxyAPI 8.0.66');
    await openExport(page, 'Export current settings (backup)');
    expect(text()).toContain(
      "No exact backup: the plugin settings could not be read from the proxy (this proxy has no route that reads one plugin's settings). Nothing stands in for them here."
    );
    expect(document.querySelector('pre')).toBeNull();
    expect(byText('Download backup')).toBeUndefined();

    settingsRead = 'down';
    await openExport(page, 'Export current settings (backup)');
    expect(text()).toContain(
      'No exact backup: the plugin settings could not be read from the proxy (the proxy answered: read_failed).'
    );
    expect(document.querySelector('pre')).toBeNull();
    page.unmount();
  });

  test('a proxy with the whole conditional-write contract still only exports, and one that names no version says so', async () => {
    host = '8.1.23';
    let page = await openSettings();
    expect(text()).toContain('Export only on CLIProxyAPI 8.1.23');
    await openExport(page, 'Export current settings (backup)');
    await openExport(page, 'Export draft');
    expect(others().every((call) => call.method === 'GET')).toBe(true);
    page.unmount();

    host = null;
    page = await openSettings();
    expect(text()).toContain('Export only on a CLIProxyAPI that did not report its version');
    page.unmount();
  });

  test('Download saves the backup as a file and frees its URL only after the click; the draft has no Download', async () => {
    const events: string[] = [];
    let saved: { name: string; blob: Blob } | null = null;
    const blobs = new Map<string, Blob>();
    const { createObjectURL, revokeObjectURL } = URL;
    const anchorClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = (blob: Blob) => {
      const url = `blob:lab/${blobs.size}`;
      blobs.set(url, blob);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      events.push(`revoke ${url}`);
    };
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      events.push(`click ${this.getAttribute('href')}`);
      saved = { name: this.download, blob: blobs.get(this.getAttribute('href')!)! };
    };
    try {
      const page = await openSettings();
      await openExport(page, 'Export current settings (backup)');
      await page.run(() => byText('Download backup')!.click());
      // A browser that reads the URL after the click returns still finds it.
      expect(events).toEqual(['click blob:lab/0']);
      await settle(1100);
      expect(events).toEqual(['click blob:lab/0', 'revoke blob:lab/0']);
      const file = saved as { name: string; blob: Blob } | null;
      expect(file?.name).toBe('quota-pilot-backup.yaml');
      const doc = Bun.YAML.parse(await file!.blob.text()) as {
        plugins: { configs: Record<string, unknown> };
      };
      expect(doc.plugins.configs['quota-pilot']).toEqual(LEGACY);

      await openExport(page, 'Export draft');
      expect(byText('Copy')).toBeDefined();
      expect(
        [...document.querySelectorAll('button')].some((b) => /download/i.test(b.textContent ?? ''))
      ).toBe(false);
      page.unmount();
    } finally {
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;
      HTMLAnchorElement.prototype.click = anchorClick;
    }
  });

  test('a failed check of the draft says so, and never that the plugin is still checking', async () => {
    validateDown = true;
    const page = await openSettings();
    await openExport(page, 'Export draft');
    expect(text()).toContain(
      'The plugin could not check the draft (the proxy answered: validate_failed), so it is not known whether it would run it.'
    );
    expect(text()).not.toContain('still checking');
    page.unmount();
  });

  test('Copied speaks of the draft that was copied: an edit after it shows Copy again', async () => {
    const clipboard: string[] = [];
    const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (yaml: string) => void clipboard.push(yaml) },
    });
    try {
      const page = await openSettings();
      await page.run(() =>
        editor.change((policy) => ({ ...policy, transfer: { ...policy.transfer, mode: 'off' } }))
      );
      await settle();
      await openExport(page, 'Export draft');
      await page.run(() => byText('Copy')!.click());
      expect(byText('Copied')).toBeDefined();
      expect(clipboard).toEqual([document.querySelector('pre')!.textContent!]);

      await page.run(() => byText('Undo')!.click());
      await settle();
      expect(document.querySelector('pre')!.textContent).not.toBe(clipboard[0]);
      expect(byText('Copied')).toBeUndefined();
      expect(byText('Copy')).toBeDefined();
      page.unmount();
    } finally {
      if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  test('a file that sets none of the plugin settings backs up as none', async () => {
    file = { ...HOST_KEYS };
    status = { present: false, mode: 'unconfigured', digest: 'ffff' };
    const page = await openSettings();
    await openExport(page, 'Export current settings (backup)');
    expect(settingsIn(shown())).toEqual({});
    expect(text()).toContain(
      "The proxy's file sets none of the plugin settings, so the shipped defaults run."
    );
    page.unmount();
  });
});
