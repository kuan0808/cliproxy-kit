import { mount, withDom } from './setup/dom';

import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { act, createElement } from 'react';
import type { AccountFacts, Policy, World } from '@/features/quota/accountChoice';
import { Flow } from '@/features/quota/components/settings/Flow';
import type { Goto } from '@/features/quota/components/settings/goto';
import {
  answersOf,
  canDrop,
  codexNow,
  freeSteps,
  keyOf,
  othersStop,
  pathOf,
  pathsOf,
  stepState,
  withoutOwn,
  withoutPath,
  withStep,
} from '@/features/quota/settingsRules';
import type { SettingsState } from '@/features/quota/settingsStore';
import i18n from '@/i18n';
import type { Target } from '@/types/policy.gen';
import {
  account,
  FABLE,
  NOW,
  OPUS,
  PLAIN,
  rule,
  SIGNED_OUT,
  SPENT,
  worldWith,
} from './fixtures/accountChoice';
import { clientsOf, deskOf, OTHER, schemaWith, snapshotWith } from './fixtures/settingsDesk';

setDefaultTimeout(30_000);
withDom();

const SONNET = 'claude-sonnet-5-6';
const SOL = 'gpt-6-sol';
const ASTRA = 'gpt-6.3-astra';
const fable = keyOf('claude', FABLE);
const to = (model: string): Target =>
  model.startsWith('claude')
    ? { provider: 'claude', model, mode: 'auto' }
    : { provider: 'codex', model, mode: 'ask' };
const map = (fallback_map: Policy['fallback_map'], more: Partial<Policy> = {}): Policy => ({
  ...PLAIN,
  ...more,
  fallback_map,
});
const mode = (p: Policy, next: Policy['transfer']['mode']): Policy => ({
  ...p,
  transfer: { mode: next, remind_below_percent: 0 },
});
const codex = (more: Partial<AccountFacts> = {}) => account('x', more, 'codex');
const world = (accounts = [account('a'), account('b'), codex()]): World => ({
  ...worldWith(accounts),
  models: { claude: [FABLE, OPUS, SONNET], codex: [ASTRA, SOL] },
});
const off = (p: Policy, provider: 'claude' | 'codex', ...names: string[]): Policy => ({
  ...p,
  accounts_in_use: {
    ...p.accounts_in_use,
    [provider]: {
      accounts: Object.fromEntries(names.map((x) => [`acc_${x}`, { in_use: false }])),
      when_used_up: 'stop',
    },
  },
});

describe('the paths', () => {
  test('one for every entry and every model somebody pays for, patterns after the models', () => {
    const p = map(
      {
        'claude:*': [to(OPUS)],
        'claude:claude-opus-*': [to(SONNET)],
        'claude:claude-gone-1': [],
        [keyOf('codex', ASTRA)]: [to(SOL)],
        'google:gemini-9': [to(SOL)],
      },
      { claude_extra_usage: [rule('a'), rule('a', { model: OPUS, automatic: false })] }
    );
    expect(pathsOf(world(), p).map((path) => path.key)).toEqual([
      fable,
      keyOf('codex', ASTRA),
      'claude:claude-gone-1',
      'claude:claude-opus-*',
      'claude:*',
    ]);
    // Nobody may pay by a rule that allows neither, so it brings no path.
    const none = map({}, { claude_extra_usage: [rule('a', { automatic: false })] });
    expect(pathsOf(world(), none)).toEqual([]);
  });

  test('the models without one are offered, also one a pattern covers', () => {
    const p = map({ [fable]: [], 'claude:*': [to(OPUS)] });
    const offered = (fresh?: string) => withoutPath(world(), p, fresh).map(({ model }) => model);
    expect(offered()).toEqual([OPUS, SONNET, ASTRA, SOL]);
    expect(offered(keyOf('claude', OPUS))).toEqual([SONNET, ASTRA, SOL]);
  });

  test('a model nothing can replace is not offered, unless a pattern has steps for it', () => {
    const one = { ...world(), models: { claude: [], codex: [ASTRA] } };
    expect(withoutPath(one, map({}))).toEqual([]);
    expect(withoutPath(one, map({ 'codex:*': [] }))).toEqual([]);
    expect(withoutPath(one, map({ 'codex:*': [to(SOL)] })).map(({ model }) => model)).toEqual([
      ASTRA,
    ]);
    const alone = { ...world(), models: { claude: [FABLE], codex: [] } };
    expect(withoutPath(alone, map({}))).toEqual([]);
  });

  test('a model under a pattern starts as its copy, and gives it back', () => {
    const p = map({ 'claude:*': [to(OPUS), to(ASTRA)] });
    expect(pathOf(p, fable)).toMatchObject({ source: 'claude:*', steps: [to(OPUS), to(ASTRA)] });
    // The pattern leads to the model itself there, which is no step.
    expect(pathOf(p, keyOf('claude', OPUS)).steps).toEqual([to(ASTRA)]);
    const own = withStep(p, pathOf(p, fable), to(SONNET));
    expect(own.fallback_map).toEqual({
      'claude:*': [to(OPUS), to(ASTRA)],
      [fable]: [to(OPUS), to(ASTRA), to(SONNET)],
    });
    expect(withoutOwn(own, fable)).toEqual(p);
  });

  test('an empty list is a path without steps that can go, whatever a pattern says', () => {
    const p = map({ 'claude:*': [to(OPUS)], [fable]: [] });
    const path = pathOf(p, fable);
    expect([path.steps, canDrop(p, path)]).toEqual([[], true]);
    expect(canDrop(p, pathOf(p, 'claude:*'))).toBe(false);
    // Paid for and empty without a pattern, the row would be there again at once.
    const paid = map({ [fable]: [] }, { claude_extra_usage: [rule('a')] });
    expect(canDrop(paid, pathOf(paid, fable))).toBe(false);
  });

  test('"Other models stop" is left out only when both providers have a pattern for all', () => {
    expect(othersStop(map({}))).toBe(true);
    expect(othersStop(map({ 'claude:*': [] }))).toBe(true);
    expect(othersStop(map({ 'claude:*': [], 'codex:*': [] }))).toBe(false);
  });

  test('a new step is a model of the same provider, and for Claude also Codex; at most eight', () => {
    const p = map({ [fable]: [to(OPUS)] });
    expect(freeSteps(world(), pathOf(p, fable)).map((step) => step.model)).toEqual([
      SONNET,
      ASTRA,
      SOL,
    ]);
    expect(freeSteps(world(), pathOf(p, keyOf('codex', ASTRA))).map((step) => step.model)).toEqual([
      SOL,
    ]);
    const eight = Array.from({ length: 8 }, (_, i) => to(`claude-old-${i}`));
    expect(freeSteps(world(), pathOf(map({ [fable]: eight }), fable))).toEqual([]);
  });

  test('the mode of a step follows from where it leads', () => {
    let p = withStep(PLAIN, pathOf(PLAIN, fable), { provider: 'claude', model: OPUS });
    p = withStep(p, pathOf(p, fable), { provider: 'codex', model: ASTRA });
    expect(p.fallback_map[fable]).toEqual([to(OPUS), to(ASTRA)]);
  });
});

describe('what a step says', () => {
  const p = map({ [fable]: [to(OPUS), to(ASTRA)] });
  const path = pathOf(p, fable);
  const said = (stop: string, more: { offer?: string; after?: number } = {}, step = to(ASTRA)) => ({
    [fable]: [{ ...step, stop, offer: '', after: 0, ...more }],
  });
  const state = (
    answers: Parameters<typeof stepState>[4],
    step = to(ASTRA),
    w: World | null = world(),
    policy = p
  ) => stepState(w, policy, path, step, answers, NOW);

  test.each([
    ['runs by itself', said('', {}, to(OPUS)), to(OPUS), 'auto', null],
    ['asks first', said('', { offer: 'offered' }), to(ASTRA), 'ask', 'ask'],
    ['transfer_manual', said('transfer_manual'), to(ASTRA), 'skipped', 'mode'],
    ['transfer_off', said('transfer_off'), to(ASTRA), 'skipped', 'mode'],
    ['target_used_up', said('target_used_up', {}, to(OPUS)), to(OPUS), 'skipped', 'spent'],
    ['an offer that is used up', said('', { offer: 'used_up' }), to(ASTRA), 'skipped', 'spent'],
    ['context_unknown', said('context_unknown'), to(ASTRA), 'context', 'context'],
    ['target_unread', said('target_unread', {}, to(OPUS)), to(OPUS), 'auto', 'unread'],
    ['target_unchecked', said('target_unchecked'), to(ASTRA), 'ask', 'unchecked'],
    ['behind one that always runs', said('', { after: 1 }), to(ASTRA), 'ask', 'after'],
    ['something this page does not know', said('crossing_new'), to(ASTRA), 'skipped', 'other'],
  ] as const)('%s', (_, answers, step, says, why) => {
    expect(state(answers, step)).toEqual({ says, why });
  });

  test('nobody takes it: no account, all off, or accounts without that model', () => {
    const answers = said('target_unserved');
    const why = (w: World, policy = p) => state(answers, to(ASTRA), w, policy);
    expect(why(world([account('a')]))).toEqual({ says: 'skipped', why: 'none' });
    expect(why(world(), off(p, 'codex', 'x'))).toEqual({ says: 'skipped', why: 'off' });
    expect(why(world())).toEqual({ says: 'skipped', why: 'unserved' });
  });

  test('used up while somebody pays for that model when it is asked for', () => {
    const extra = { on: true, limit: 5000, used: 0, currency: 'USD', spent: false, ready: true };
    const w = world([account('a', { ...SPENT, extra }), codex()]);
    const pays = { ...p, claude_extra_usage: [rule('a', { model: OPUS })] };
    expect(state(said('target_used_up', {}, to(OPUS)), to(OPUS), w, pays)).toEqual({
      says: 'paid',
      why: 'paid',
    });
  });

  test('the plugin is asked only about what it runs; before that the accounts say it', () => {
    const w = world();
    const snapshot = snapshotWith(said('transfer_off'));
    expect(answersOf(snapshot, schemaWith(p), w, p, NOW)).toBe(snapshot.config.fallbackMap);
    expect(answersOf(snapshot, schemaWith(p), w, mode(p, 'off'), NOW)).toBeNull();
    const old = snapshotWith(said(''), { digest: 'before' });
    expect(answersOf(old, schemaWith(p), w, p, NOW)).toBeNull();

    expect(state(null)).toEqual({ says: 'ask', why: 'ask' });
    expect(state(null, to(ASTRA), w, mode(p, 'manual')).why).toBe('mode');
    expect(state(null, to(ASTRA), world([account('a'), codex(SPENT)])).why).toBe('spent');
    expect(state(null, to(ASTRA), w, off(p, 'codex', 'x')).why).toBe('off');
    // Without a reading nothing is claimed about anybody.
    expect(state(null, to(ASTRA), null)).toEqual({ says: 'ask', why: 'ask' });
    expect(state(null, to(OPUS), null)).toEqual({ says: 'auto', why: null });
  });

  test('"Switching to Codex" says what it means now', () => {
    expect(codexNow(world(), PLAIN, NOW)).toBe('suggest');
    expect(codexNow(world(), mode(PLAIN, 'manual'), NOW)).toBe('manual');
    expect(codexNow(world(), mode(PLAIN, 'off'), NOW)).toBe('off');
    expect(codexNow(world([account('a')]), PLAIN, NOW)).toBe('none');
    expect(codexNow(world(), off(PLAIN, 'codex', 'x'), NOW)).toBe('asleep');
    // Used up is not the same as nobody there.
    expect(codexNow(world([codex(SPENT)]), PLAIN, NOW)).toBe('suggest');
    expect(codexNow(null, PLAIN, NOW)).toBe('suggest');
  });
});

describe('on the page', () => {
  let page: Awaited<ReturnType<typeof mount>> | undefined;
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
  });
  const text = (el: Element | null | undefined) =>
    el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const button = (name: string) => {
    const all = [...document.querySelectorAll('button')];
    const found = all.find((el) => (el.getAttribute('aria-label') ?? text(el)).startsWith(name));
    if (!found) throw new Error(`no "${name}" in ${all.map(text).join(' | ')}`);
    return found;
  };
  const press = (name: string) => page!.run(() => button(name).click());
  const wait = (ms: number) => act(() => Bun.sleep(ms));
  const path = (key: string) => document.querySelector(`[data-chain="${key}"]`);
  const steps = () => [...document.querySelectorAll('[data-step]')].map(text);

  async function open(
    p: Policy,
    w: World | null = world(),
    {
      goto = null,
      state,
      answers,
      ...more
    }: {
      goto?: Goto | null;
      rejected?: boolean;
      state?: Partial<SettingsState>;
      answers?: Parameters<typeof snapshotWith>[0];
    } = {}
  ) {
    const desk = deskOf(p, w, {
      schema: schemaWith(p, {
        rejection: more.rejected ? { path: 'policy.x', code: 'no' } : undefined,
      }),
      ...state,
    });
    let arrivals = 0;
    const went: Goto[] = [];
    page = await mount(
      createElement(Flow, {
        store: desk.store,
        snapshot: answers ? snapshotWith(answers) : null,
        clients: clientsOf({ last: NOW }),
        now: NOW,
        goto,
        onArrive: () => arrivals++,
        onGo: (next: Goto) => went.push(next),
      })
    );
    return { ...desk, went, arrived: () => arrivals };
  }

  test('a path reads from the model to the end', async () => {
    await open(map({ [fable]: [to(OPUS), to(ASTRA)] }));
    expect(steps()).toEqual(['Opus 5.5Automatic', 'gpt-6.3-astraAsks first']);
    expect(text(path(fable))).toContain('Stops');
    expect(document.body.textContent).toContain('Other modelsStop when they run out.');
  });

  test('a model being added is written with its first step, and gone without one', async () => {
    const { changes, policy } = await open(PLAIN);
    await press('Set up another model');
    await press('Fable 5.2');
    await wait(1900);
    expect(path(fable)).not.toBeNull();
    expect(changes).toEqual([]);
    // The list of replacements is open by now. Closing it without a choice takes the row away.
    expect(document.querySelector('dialog')?.getAttribute('aria-label') ?? '').toBe(
      'When Fable 5.2 runs out, use'
    );
    await press('Close');
    await wait(400);
    expect([path(fable), changes]).toEqual([null, []]);

    await press('Set up another model');
    await press('Fable 5.2');
    await wait(1900);
    await press('gpt-6.3-astra');
    expect(policy().fallback_map).toEqual({ [fable]: [to(ASTRA)] });
  });

  test('a model under a pattern is written at once, as its copy', async () => {
    const { policy } = await open(map({ 'claude:*': [to(OPUS)] }));
    expect(path(fable)).toBeNull();
    await press('Set up another model');
    await press('Fable 5.2');
    expect(policy().fallback_map[fable]).toEqual([to(OPUS)]);
  });

  test('a step is moved by key, and removed; the last one leaves a row that can go', async () => {
    const { policy } = await open(map({ 'claude:*': [to(SONNET)], [fable]: [to(OPUS), to(SOL)] }));
    const first = path(fable)!.querySelector<HTMLElement>('[data-step]')!;
    await page!.run(() =>
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    );
    await wait(400);
    expect(policy().fallback_map[fable]).toEqual([to(SOL), to(OPUS)]);
    for (const name of ['1. ', '1. ']) {
      await page!.run(() =>
        [...path(fable)!.querySelectorAll('button')]
          .find((el) => el.getAttribute('aria-label')?.startsWith(name))!
          .click()
      );
      await press('Remove');
      await wait(400);
    }
    expect(policy().fallback_map[fable]).toEqual([]);
    await press('Remove this row');
    expect(policy().fallback_map).toEqual({ 'claude:*': [to(SONNET)] });
  });

  test('a step is dragged to another place', async () => {
    const { policy, changes } = await open(map({ [fable]: [to(OPUS), to(ASTRA), to(SOL)] }));
    const hops = [...path(fable)!.querySelectorAll<HTMLElement>('[data-flip]')];
    // The test document lays nothing out: each step is 100 wide and stands at its place.
    const sizes = (el: HTMLElement, all: Record<string, () => number>) =>
      Object.entries(all).forEach(([name, get]) => Object.defineProperty(el, name, { get }));
    for (const el of hops) {
      sizes(el, {
        offsetWidth: () => 100,
        offsetLeft: () => (Number(el.style.getPropertyValue('--at')) - 1) * 100,
      });
      el.getAnimations = () => [];
      el.animate = () => ({ cancel() {} }) as Animation;
    }
    sizes(hops[0].parentElement!, { clientWidth: () => 300 });
    let t = 0;
    const point = (name: string, target: EventTarget, clientX: number) => {
      const buttons = name === 'pointerup' ? 0 : 1;
      const more = { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX, buttons };
      const event = new PointerEvent(name, more);
      Object.defineProperty(event, 'timeStamp', { value: (t += 1000) });
      return page!.run(() => void target.dispatchEvent(event));
    };
    await point('pointerdown', hops[0].querySelector('[data-step]')!, 50);
    // Past the middle of the second step, and not past that of the third.
    await point('pointermove', window, 130);
    expect(changes).toEqual([]);
    await point('pointerup', window, 130);
    expect(policy().fallback_map).toEqual({ [fable]: [to(ASTRA), to(OPUS), to(SOL)] });
    await wait(700);
    expect(steps().map((step) => step.slice(0, 8))).toEqual(['gpt-6.3-', 'Opus 5.5', 'gpt-6-so']);
  });

  test('"Switching to Codex" keeps the rest of the policy', async () => {
    const p = map(
      { 'google:gemini-9': [to(SOL)], [fable]: [to(ASTRA)] },
      { transfer: { mode: 'suggest', remind_below_percent: 20 } }
    );
    const { policy } = await open(p);
    await press('Switching to Codex');
    await press('Off');
    // The store takes the reminder out, which cannot stand beside "Off".
    expect(policy()).toEqual({ ...p, transfer: { mode: 'off', remind_below_percent: 20 } });
    await wait(400);
    expect(steps()).toEqual(['gpt-6.3-astraSkipped, switching is off']);
    await press('1. gpt-6.3-astra');
    expect(document.body.textContent).toContain('“Switching to Codex” is “Off” now');
  });

  test.each([
    ['nobody is signed in there', [account('a')], 'Skipped, no Codex account'],
    ['its accounts are off', [account('a'), codex()], 'Skipped, accounts are off'],
    ['its accounts have run out', [account('a'), codex(SPENT)], 'Skipped, used up'],
  ])('a step says itself why it is skipped: %s', async (_, accounts, says) => {
    const p = map({ [fable]: [to(ASTRA)] });
    await open(says === 'Skipped, accounts are off' ? off(p, 'codex', 'x') : p, world(accounts));
    expect(steps()).toEqual([`gpt-6.3-astra${says}`]);
  });

  test.each([
    ['en', 'Skipped, no account serves it'],
    ['zh-TW', '會跳過，沒有帳號提供這個模型'],
    ['zh-CN', '会跳过，没有账号提供这个模型'],
    ['ru', 'Пропускается, модель не обслуживается'],
  ])('a step that no account in use serves says so, seen and read out: %s', async (lang, says) => {
    await i18n.changeLanguage(lang);
    try {
      const step = { ...to(ASTRA), stop: 'target_unserved', offer: '', after: 0 };
      await open(map({ [fable]: [to(ASTRA)] }), world(), { answers: { [fable]: [step] } });
      const button = path(fable)!.querySelector('[data-step]')!;
      expect([steps(), button.getAttribute('aria-label')]).toEqual([
        [`gpt-6.3-astra${says}`],
        `1. gpt-6.3-astra, ${says}`,
      ]);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test.each([
    ['en', 'Skipped'],
    ['zh-TW', '會跳過'],
    ['zh-CN', '会跳过'],
    ['ru', 'Пропускается'],
  ])('a signed-out account is not called used up at once: %s', async (lang, says) => {
    await i18n.changeLanguage(lang);
    try {
      await open(map({ [fable]: [to(ASTRA)] }), world([account('a'), codex(SIGNED_OUT)]));
      const button = path(fable)!.querySelector<HTMLElement>('[data-step]')!;
      expect([steps(), button.getAttribute('aria-label')]).toEqual([
        [`gpt-6.3-astra${says}`],
        `1. gpt-6.3-astra, ${says}`,
      ]);
      await page!.run(() => button.click());
      expect(text(document.querySelector('dialog .menuNote'))).toBe(says);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('who pays by itself comes first and leads to extra usage; on a press it is a line', async () => {
    const extra = { on: true, limit: 5000, used: 0, currency: 'USD', spent: false, ready: true };
    const w = world([account('a', { extra }), account('b', { extra }), codex()]);
    const p = map(
      { [fable]: [to(OPUS)] },
      { claude_extra_usage: [rule('a'), rule('b', { automatic: false, manual: true })] }
    );
    const { went } = await open(p, w);
    expect(text(path(fable))).toContain('a••• paysPays by itself');
    expect(text(path(fable))).toContain('b••• pays only when you press “Prefer” in Claude Code');
    await press('Extra usage');
    expect(went).toEqual([{ part: 'extra' }]);
  });

  test('allowed but not able to pay is a line with the reason', async () => {
    const p = map({}, { claude_extra_usage: [rule('a')] });
    await open(p, world([account('a', SIGNED_OUT), account('b')]));
    expect(document.querySelector('[data-chain] button b')).toBeNull();
    expect(text(path(fable))).toContain('a•••');
  });

  test('while the file is refused nobody pays, and the path says so', async () => {
    const extra = { on: true, limit: 5000, used: 0, currency: 'USD', spent: false, ready: true };
    await open(map({}, { claude_extra_usage: [rule('a')] }), world([account('a', { extra })]), {
      rejected: true,
    });
    expect(text(path(fable))).not.toContain('Pays by itself');
    expect(text(path(fable))).toContain(i18n.t('quota_settings.payer_suspended'));
  });

  test.each([
    ['pays', rule('a', { model: OPUS }), false, 'Skipped, not paid for here'],
    [
      'has a client key that is gone',
      rule('a', { model: OPUS, payer_scope: OTHER }),
      false,
      'Skipped, used up',
    ],
    ['stands in a refused file', rule('a', { model: OPUS }), true, 'Skipped, used up'],
  ])('a used-up step whose permission %s', async (_, permission, rejected, says) => {
    const extra = { on: true, limit: 5000, used: 0, currency: 'USD', spent: false, ready: true };
    const p = map({ [fable]: [to(OPUS)] }, { claude_extra_usage: [permission] });
    await open(p, world([account('a', { ...SPENT, extra })]), { rejected });
    expect(steps()).toEqual([`Opus 5.5${says}`]);
  });

  test('a link to a model nothing can replace leads to the title', async () => {
    const alone = { ...world(), models: { claude: [], codex: [ASTRA] } };
    const model = keyOf('codex', ASTRA);
    await open(PLAIN, alone, { goto: { part: 'models', model } });
    await wait(50);
    expect([path(model), text(document.activeElement)]).toEqual([null, 'When a model runs out']);
  });

  test('a model being added goes again when its last replacement is no longer served', async () => {
    const { bring } = await open(PLAIN);
    await press('Set up another model');
    await press('Fable 5.2');
    expect(path(fable)).not.toBeNull();
    await page!.run(() => bring({ world: { ...world(), models: { claude: [FABLE], codex: [] } } }));
    await wait(1900);
    expect(path(fable)).toBeNull();
  });

  test('a link that comes before the settings or the accounts are read waits for them', async () => {
    const { bring, arrived } = await open(PLAIN, null, {
      goto: { part: 'models', model: fable },
      state: { policy: null },
    });
    await wait(20);
    await page!.run(() => bring({ policy: PLAIN }));
    await wait(20);
    expect([arrived(), path(fable)]).toEqual([0, null]);
    await page!.run(() => bring({ world: world() }));
    await wait(20);
    expect(arrived()).toBe(1);
    expect(path(fable)).not.toBeNull();
  });

  test('a link with a model leads to its path, or starts one', async () => {
    await open(map({ [fable]: [to(OPUS)] }), world(), { goto: { part: 'models', model: fable } });
    await wait(50);
    expect(document.activeElement?.closest('[data-chain]')?.getAttribute('data-chain')).toBe(fable);
    page!.unmount();
    await open(PLAIN, world(), { goto: { part: 'models', model: fable } });
    await wait(50);
    expect(path(fable)).not.toBeNull();
  });

  test('before the accounts are read the paths stay usable', async () => {
    await open(map({ [fable]: [to(OPUS)] }), null);
    expect(steps()).toEqual(['Opus 5.5Automatic']);
  });
});
