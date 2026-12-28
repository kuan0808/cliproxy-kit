/** The page with a made-up proxy and plugin behind it, and what a person sees and does on it. */

import { afterAll, afterEach, beforeAll, beforeEach, setSystemTime } from 'bun:test';
import { createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from '@/App';
import i18n from '@/i18n';
import { submitKey } from '@/services/api/client';
import type { Policy } from '@/features/quota/accountChoice';
import type { Order } from '@/types/policy.gen';
import policySchema from '../../../plugin/policy/schema.json';
import { FABLE, NOW, OPUS, PLAIN } from '../fixtures/accountChoice';
import { withDom } from './dom';

const SETTINGS = '/v8/management/config/plugins/configs/quota-pilot';
const digest = (value: unknown) => Bun.hash(JSON.stringify(value)).toString(16).padStart(64, '0');
export const windowOf = (kind: string, left: number, reset: string | null) => ({
  kind,
  remaining: left / 100,
  ...(reset && { reset_at: `2026-12-${reset}:00Z` }),
});

/** What the proxy holds and how it answers. Each test starts from a new one. */
const start = () => ({
  file: PLAIN,
  running: PLAIN,
  load: 1,
  tag: '"a"',
  /** Every policy a write sent. */
  writes: [] as Policy[],
  /** How long the plugin takes to run a write; null for never. */
  lag: 5 as number | null,
  /** How long every answer takes, in ms. */
  slow: 0,
  /** What happens to the next writes, one entry each. */
  fates: [] as ('failing' | 'forbidden' | (() => void))[],
  /** The accounts, in the plugin's order. */
  claude: ['c', 'a', 'b'],
  codex: ['e', 'f'],
  codexModels: ['gpt-6.3-astra'],
  /** The built-in context sizes; an older plugin tells none. */
  sizes: undefined as Record<string, number> | undefined,
  /** What the snapshot says besides about one of them. */
  more: {} as Record<string, object>,
  /** No file was taken since the start: the shipped settings run, and nothing has a digest. */
  untaken: false,
  /** No choice of accounts was read since the start either. */
  unread: false,
  /** Why the plugin refuses the file; what runs is `running`. */
  rejection: null as null | { path: string; code: string },
  /** What the plugin lists as gone from the proxy. */
  removed: [] as { reference: string; label: string }[],
  /** Observed products beside the two providers. */
  observed: undefined as object | undefined,
  /** The client keys used so far; null where the listing cannot be read. */
  selectors: null as null | { selector: string; last_request: string }[],
  /** What it says besides when one model is asked for. */
  view: undefined as object | undefined,
  /** Status of every answer of the plugin, and of the snapshot alone. */
  status: 200,
  snapshotStatus: 200,
  sequence: 0,
  asked: [] as URL[],
});
export let proxy = start();

/** The plugin takes no policy with a name it does not know, and hands none to the page. */
const KNOWN = [...Object.keys(PLAIN), 'accounts_in_use', 'claude_extra_usage'];
const unknownIn = (policy: Policy) => Object.keys(policy).some((name) => !KNOWN.includes(name));

/** Another page, or a hand in the file. */
export const elsewhere = (policy: Policy) => {
  proxy.file = proxy.running = policy;
  proxy.rejection = null;
  proxy.untaken = proxy.unread = false;
  proxy.tag = `"elsewhere-${proxy.load++}"`;
};

const WEEKS: Record<string, [number, string]> = {
  a: [54, '28T09:00'],
  b: [79, '29T14:00'],
  c: [12, '25T16:00'],
  d: [97, '30T11:00'],
  e: [52, '26T18:20'],
  f: [78, '29T16:20'],
};
const FIVES: Record<string, [number, string]> = {
  a: [63, '23T22:30'],
  b: [88, '23T23:50'],
  c: [36, '23T21:10'],
  d: [100, '24T01:00'],
};
const credential = (name: string, i: number) => ({
  id: `${name}@example.com.json`,
  reference: `acc_${name}`,
  email: `${name}@example.com`,
  label: `${name}•••`,
  order: i + 1,
  tier: 1,
  sessions: 1,
  absent: FIVES[name] ? [] : ['5h'],
  windows: [
    windowOf('7d', ...WEEKS[name]),
    ...(FIVES[name] ? [windowOf('5h', ...FIVES[name])] : []),
  ],
  ...proxy.more[name],
});
/** In the order the plugin tries them: his own list, or the one the test gave. */
const providerOf = (provider: 'claude' | 'codex', models: string[]) => {
  const order = proxy.running.account_order[provider] as Order | undefined;
  const place = (name: string) => {
    const at = order?.by === 'listed' ? order.accounts.indexOf(`acc_${name}`) : 0;
    return at < 0 ? Infinity : at;
  };
  const names = [...proxy[provider]].sort((x, y) => place(x) - place(y) || 0);
  const uses = Object.values(proxy.running.accounts_in_use?.[provider]?.accounts ?? {});
  const removed = provider === 'claude' ? proxy.removed : [];
  const choice = (removed.length > 0 || uses.some((use) => !use.in_use)) && {
    limited: true,
    removed,
  };
  return {
    health: 'healthy',
    models,
    ...(proxy.sizes && {
      context_built_in: Object.fromEntries(
        Object.entries(proxy.sizes).filter(([model]) => models.includes(model))
      ),
    }),
    credentials: names.map(credential),
    ...(choice && { choice }),
  };
};

const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://lab.invalid');
  const path = url.pathname;
  proxy.asked.push(url);
  if (proxy.slow) await wait(proxy.slow);
  const headers = { ETag: proxy.tag, 'X-CPA-SERVER-ID': 'test' };
  if (path.endsWith('/quota-pilot/snapshot')) {
    const status = proxy.snapshotStatus !== 200 ? proxy.snapshotStatus : proxy.status;
    if (status !== 200) return Response.json({ error: 'unavailable' }, { status });
    const { claude, codex, running, load, observed, rejection } = proxy;
    return Response.json({
      schema_version: 1,
      boot_id: 'boot',
      sequence: ++proxy.sequence,
      generated_at: new Date(NOW).toISOString(),
      policy: {
        ...(!proxy.untaken && { digest: digest(running) }),
        load,
        ...(rejection && { rejection }),
      },
      providers: {
        ...(claude.length && { claude: providerOf('claude', [FABLE, OPUS]) }),
        ...(codex.length && { codex: providerOf('codex', proxy.codexModels) }),
      },
      observed,
      ...(proxy.unread && { accounts_unread: true }),
      ...(url.searchParams.has('model') && proxy.view),
    });
  }
  if (proxy.status !== 200)
    return Response.json({ error: 'unavailable' }, { status: proxy.status });
  if (path.endsWith('/quota-pilot/selectors') && proxy.selectors)
    return Response.json({ selectors: proxy.selectors });
  if (path === `${SETTINGS}/policy` && init?.method === 'PUT') {
    const wanted = JSON.parse(String(init.body)) as Policy;
    const fate = proxy.fates.shift();
    if (typeof fate === 'function') fate();
    if (fate === 'forbidden') return new Response(null, { status: 403 });
    if (fate === 'failing') return Response.json({ error: 'write failed' }, { status: 500 });
    if (new Headers(init.headers).get('If-Match') !== proxy.tag)
      return Response.json({ error: 'precondition_failed' }, { status: 412 });
    proxy.writes.push(wanted);
    proxy.file = wanted;
    proxy.tag = `"revision-${proxy.writes.length}"`;
    const mine = proxy;
    if (proxy.lag !== null)
      setTimeout(() => {
        mine.running = mine.file;
        mine.rejection = null;
        mine.untaken = mine.unread = false;
        mine.load++;
      }, proxy.lag);
    return Response.json({ status: 'ok' }, { headers: { ...headers, ETag: proxy.tag } });
  }
  if (path === SETTINGS) return Response.json({ enabled: true, policy: proxy.file }, { headers });
  if (path.endsWith('/schema'))
    return Response.json(
      {
        schema: policySchema,
        active: {
          ...(!proxy.untaken && { digest: digest(proxy.running) }),
          load: proxy.load,
          effective: proxy.running,
          rejection: proxy.rejection,
          file: proxy.rejection && !unknownIn(proxy.file) ? proxy.file : null,
        },
        defaults: { policy: PLAIN },
        server: { boot_id: 'boot' },
        capabilities: {
          options: { claude_extra_usage: true, 'transfer.remind_below_percent': true },
        },
      },
      { headers }
    );
  if (path.endsWith('/validate')) {
    const { policy } = JSON.parse(String(init?.body)) as { policy: Policy };
    if (unknownIn(policy)) {
      const errors = [{ path: 'policy', code: 'unknown_field' }];
      return Response.json({ valid: false, warnings: [], errors }, { status: 422 });
    }
    const names = Object.keys(policy.accounts_in_use?.claude?.accounts ?? {});
    const wrong = names.find((name) => !name.startsWith('acc_'));
    if (wrong) {
      const errors = [{ path: 'policy.accounts_in_use.claude.accounts', code: 'invalid_name' }];
      return Response.json({ valid: false, warnings: [], errors }, { status: 422 });
    }
    return Response.json({ valid: true, digest: digest(policy), effective: policy, errors: [] });
  }
  return Response.json({ error: 'not_found' }, { status: 404 });
};

/** Rows are this high here, and the provider's own list starts this far down. */
export const ROW = 80;
const TOP = 300;
/** How long the message of a change stays, in place of its nine seconds. */
export const STAYS_MS = 400;

const undo: (() => void)[] = [];
let page: Root | undefined;
export const ask = { answer: false, asked: [] as string[], opened: [] as string[] };

/** The test document lays nothing out: a row stands where the grid puts it. */
const placeOf = (el: HTMLElement) => ((parseFloat(el.style.gridRow) || 1) - 1) * ROW;
const heightOf = (el: HTMLElement) => {
  if (el.dataset.flip) return ROW;
  const rows = [...el.querySelectorAll<HTMLElement>('[data-flip]')];
  return Math.max(ROW / 2, ...rows.map((row) => placeOf(row) + ROW));
};

/** Gives a test file a document with this page's proxy. The clock stands at NOW; timers run. */
export function withSettingsPage() {
  // Before the document goes, so what was replaced in it is put back into it.
  afterAll(() => undo.forEach((restore) => restore()));
  withDom();
  beforeAll(() => {
    // The page runs by itself here, as in a browser: its reads and timers go on between two looks.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    const { prototype } = HTMLElement;
    const own = Object.getOwnPropertyDescriptors(prototype);
    const { matchMedia, getComputedStyle, setTimeout: later, fetch } = globalThis;
    const { confirm, open } = window;
    const measure = (name: string, get: (el: HTMLElement) => number) =>
      Object.defineProperty(prototype, name, {
        configurable: true,
        get(this: HTMLElement) {
          return get(this);
        },
      });
    measure('offsetTop', (el) => (el.dataset.flip ? placeOf(el) : 0));
    measure('offsetLeft', () => 0);
    for (const name of ['offsetWidth', 'clientWidth']) measure(name, () => 300);
    for (const name of ['offsetHeight', 'clientHeight']) measure(name, heightOf);
    prototype.getBoundingClientRect = function (this: HTMLElement) {
      const at = new DOMMatrixReadOnly(this.style.transform || 'none');
      return new DOMRect(at.m41, TOP + this.offsetTop + at.m42, 300, this.offsetHeight);
    };
    Object.assign(prototype, { animate: () => ({ cancel() {} }), scrollIntoView() {} });
    // Everything the page asks for stands on the element, and the real one takes some 20 ms.
    globalThis.getComputedStyle = ((el: HTMLElement) => el.style) as never;
    globalThis.matchMedia = ((query: string) => ({
      matches: query.includes('reduced-motion'),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as never;
    globalThis.setTimeout = ((run: () => void, ms?: number) =>
      later(run, ms === 9000 ? STAYS_MS : ms)) as never;
    window.confirm = (question) => {
      ask.asked.push(question ?? '');
      return ask.answer;
    };
    window.open = (url) => {
      ask.opened.push(String(url));
      return null;
    };
    globalThis.fetch = answer as typeof fetch;
    undo.push(() => {
      const sizes = ['offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight'] as const;
      const calls = ['getBoundingClientRect', 'animate', 'scrollIntoView'] as const;
      for (const name of ['offsetTop', 'offsetLeft', ...sizes, ...calls] as const) {
        // What was inherited is so again: left here, it would hide what a later file replaces.
        if (own[name]) Object.defineProperty(prototype, name, own[name]);
        else Reflect.deleteProperty(prototype, name);
      }
      Object.assign(globalThis, { matchMedia, getComputedStyle, setTimeout: later, fetch });
      Object.assign(window, { confirm, open });
    });
  });
  beforeEach(async () => {
    setSystemTime(NOW);
    proxy = start();
    Object.assign(ask, { answer: false, asked: [], opened: [] });
    await i18n.changeLanguage('en');
    localStorage.clear();
    submitKey('test-key');
  });
  afterEach(async () => {
    page?.unmount();
    page = undefined;
    // What it still had to finish is done while there is a document.
    await wait(5);
    // The click that would still be swallowed after a drag, so the next test's is not.
    window.dispatchEvent(new MouseEvent('click'));
    document.body.innerHTML = '';
    setSystemTime();
  });
}

/** Without the marks that keep a time on one line. */
const bare = (text: string) => text.replace(/\u2060/g, '').replace(/\u00a0/g, ' ');
export const plain = (el: Element | null | undefined) => bare(el?.textContent ?? '');
/** What a screen reader says of it. */
export const named = (el: Element) => bare(el.getAttribute('aria-label') ?? el.textContent!.trim());

// ---------- hands ----------

export const wait = (ms: number) => Bun.sleep(ms);
/** An action, and what the page makes of it at once. */
export async function run(action: () => void) {
  action();
  await wait(5);
}
/** Waits for something the page shows, and says what it shows if that never comes. */
export async function until(what: () => unknown, limit = 3000) {
  const end = performance.now() + limit;
  while (!what() && performance.now() < end) await wait(10);
  if (!what()) throw new Error(`waited for ${what}: ${document.body.textContent}`);
}
/** Renders in the page's own root element, in place of what was there. */
export async function show(element: ReactElement) {
  page?.unmount();
  document.body.innerHTML = '<div id="root"></div>';
  page = createRoot(document.getElementById('root')!);
  page.render(element);
  await until(() => document.getElementById('root')!.childElementCount);
}
export function openPage(view: 'settings' | 'ledger' | 'usage' = 'settings') {
  localStorage.setItem('quota-pilot.uiState', JSON.stringify({ view }));
  return show(createElement(App));
}
/** The page with the settings and the accounts on it. */
export async function openSettings() {
  await openPage();
  await until(() => part('claude') || part('codex') || button('Open the account page'));
}
export const button = (name: string | RegExp, from: ParentNode = document) =>
  [...from.querySelectorAll<HTMLElement>('button')].find((el) => {
    return typeof name === 'string' ? named(el) === name : name.test(named(el));
  })!;
export const press = (el: HTMLElement) =>
  run(() => {
    el.focus();
    el.click();
  });
export async function keyOn(el: EventTarget, key: string, more: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more });
  await run(() => void el.dispatchEvent(event));
  return event.defaultPrevented;
}
/** React is loaded before there is a document here, and then learns of a new text by the key. */
export async function type(field: HTMLInputElement, value: string) {
  field.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
  await run(() => void field.dispatchEvent(new Event('keyup', { bubbles: true })));
}

// ---------- eyes ----------

export const part = (provider = 'claude') =>
  document.querySelector<HTMLElement>(`[data-part="${provider}"]`)!;
export const row = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-flip]')].find((el) =>
    el.querySelector('strong')!.textContent!.startsWith(name)
  )!;
/** What presses a row. */
export const cover = (name: string) => row(name).querySelector<HTMLElement>('button.cover')!;
export const toggle = (name: string) => row(name).querySelector<HTMLElement>('[role="switch"]')!;
/** The accounts from top to bottom; the ones not in use after a bar. */
export const layout = (provider = 'claude') => {
  const rows = [...part(provider).querySelectorAll<HTMLElement>('[data-flip]')]
    .sort((x, y) => placeOf(x) - placeOf(y))
    .map((el) => [el.querySelector('strong')!.textContent![0], 'on' in el.dataset] as const);
  const names = (on: boolean) => rows.flatMap(([name, is]) => (is === on ? name : [])).join('');
  return `${names(true)}|${names(false)}`;
};
export const note = () => [...document.querySelectorAll('.note p span')].map(plain).join(' ');
export const dialog = () => document.querySelector<HTMLElement>('dialog[open]');
/** What has the focus, by what a screen reader would say first. */
export const focused = () =>
  document.activeElement === document.body ? '' : named(document.activeElement!);
/** Presses a row and waits for its choices. */
export async function menuOf(name: string) {
  await press(cover(name));
  return dialog()!;
}
