import { mount, withDom } from './setup/dom';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from 'bun:test';
import { act, createElement } from 'react';
import type { AccountFacts, Policy, World } from '@/features/quota/accountChoice';
import { ExtraUsage } from '@/features/quota/components/settings/ExtraUsage';
import type { Goto } from '@/features/quota/components/settings/goto';
import type { Clients } from '@/features/quota/hooks/usePayerSelectors';
import {
  clientTimes,
  inPayOrder,
  judge,
  MOST_RULES,
  payable,
  payableModels,
  stopPaying,
  type Serves,
  type Wish,
} from '@/features/quota/settingsExtra';
import type { SettingsState } from '@/features/quota/settingsStore';
import { voiceOf } from '@/features/quota/settingsWords';
import i18n from '@/i18n';
import { quotaPilotApi } from '@/services/api';
import { submitKey } from '@/services/api/client';
import { normalizeQuotaPilotModelView } from '@/services/api/quotaPilot';
import type { PayerRule } from '@/types/policy.gen';
import {
  account,
  EXTRA,
  FABLE,
  FRIDAY,
  NOW,
  OPUS,
  PLAIN,
  rule,
  SIGNED_OUT,
  SPENT,
  without,
  worldWith,
} from './fixtures/accountChoice';
import { clientsOf, deskOf, OTHER, schemaWith, snapshotWith } from './fixtures/settingsDesk';
import { rawModelView } from './fixtures/quotaPilotModelView';

setDefaultTimeout(30_000);
withDom();

const SEL = rule('a').payer_scope;
const EARLIER = NOW - 3 * 3_600_000;
const ONE = clientsOf({ last: NOW });
const TWO = clientsOf({ selector: OTHER, last: NOW }, { last: EARLIER });
const NONE = clientsOf();
const LOADING: Clients = { status: 'loading', retry: () => {} };
const UNREAD: Clients = { status: 'unread', retry: () => {} };

const has = (name: string, more: Partial<AccountFacts> = {}) =>
  account(name, { extra: EXTRA, ...more });
const all = (a: Partial<AccountFacts> = {}) => worldWith([has('a', a), has('b'), has('c')]);
const paying = (p: Policy, ...rules: PayerRule[]): Policy => ({ ...p, claude_extra_usage: rules });

describe('a permission', () => {
  const wish: Wish = { account: 'acc_a', model: FABLE, when: 'automatic', client: SEL };
  const say = (
    more: Partial<Wish> = {},
    { w = all(), p = PLAIN, clients = ONE, serves = 'yes' as Serves } = {}
  ) => judge(w, p, { ...wish, ...more }, clients, serves, NOW);

  test('is one account, one exact model, one client key and one time to pay', () => {
    expect(say()).toMatchObject({ kind: 'ready', next: paying(PLAIN, rule('a')), was: null });
    expect(say({ when: 'manual' })).toMatchObject({
      next: paying(PLAIN, rule('a', { manual: true, automatic: false })),
    });
  });

  test('with two client keys only the one he chose is ever written', () => {
    expect(say({ client: '' }, { clients: TWO }).kind).toBe('choose_client');
    for (const client of [SEL, OTHER]) {
      const verdict = say({ client }, { clients: TWO });
      if (verdict.kind !== 'ready') throw new Error(verdict.kind);
      expect(verdict.next.claude_extra_usage).toEqual([rule('a', { payer_scope: client })]);
    }
    // One the plugin does not name is no choice either.
    expect(say({ client: 'sel-000000000000000000000000' }, { clients: TWO }).kind).toBe(
      'choose_client'
    );
  });

  test.each([
    ['no client key was used yet', { clients: NONE }, 'no_client'],
    ['the client keys cannot be read', { clients: UNREAD }, 'clients_unread'],
    ['the client keys are being read', { clients: LOADING }, 'clients_loading'],
    ['it exists as it is', { p: paying(PLAIN, rule('a')) }, 'twice'],
    ['extra usage is off at Claude', { w: all({ extra: { ...EXTRA, on: false } }) }, 'not_on'],
    ['the account does not serve the model', { serves: 'no' as Serves }, 'no_account'],
    ['that is being read', { serves: 'loading' as Serves }, 'serves_loading'],
    ['that cannot be read', { serves: 'unread' as Serves }, 'serves_unread'],
  ])('is not given when %s', (_, given, kind) => {
    expect(say({}, given)).toEqual({ kind } as never);
  });

  test.each([
    ['is off', { p: without('a') }, 'off'],
    ['only takes over for now', { w: all(), p: without('a', 'others') }, 'lent'],
    ['is signed out', { w: all(SIGNED_OUT) }, 'login'],
    ['is off on the proxy', { w: all({ cannot: { why: 'disabled', until: null } }) }, 'disabled'],
    ['has reached its limit', { w: all({ extra: { ...EXTRA, spent: true } }) }, 'spent'],
  ])('is not given to an account that %s', (_, given: { w?: World; p?: Policy }, why) => {
    // It takes over only once the ones in use cannot go on.
    const w = why === 'lent' ? worldWith([has('a'), has('b', SPENT), has('c', SPENT)]) : given.w;
    expect(say({}, { ...given, ...(w && { w }) })).toEqual({ kind: 'unpaid', why } as never);
  });

  test('is not given before an account and a model are chosen', () => {
    expect([say({ account: '' }).kind, say({ model: '' }).kind]).toEqual(['choose', 'choose']);
  });

  test('is given on an unknown reading, which the plugin reads again before it pays', () => {
    expect(say({}, { w: all({ extra: null }) }).kind).toBe('ready');
  });

  test('changes the time to pay in the rule that is there, and keeps what it does not know', () => {
    const first = rule('b');
    const both = { ...rule('a', { manual: true }), added_later: 'x' } as PayerRule;
    const p = paying(PLAIN, first, both);
    // With both permissions it counts as "Automatically".
    expect(say({}, { p }).kind).toBe('twice');
    expect(say({ when: 'manual' }, { p })).toMatchObject({
      was: 'automatic',
      next: paying(PLAIN, first, { ...both, manual: true, automatic: false }),
    });
  });

  test('starts at once only when nothing else can go on', () => {
    const at = (w: World, more: Partial<Wish> = {}) => {
      const verdict = say(more, { w });
      return verdict.kind === 'ready' && verdict.atOnce;
    };
    const spent = worldWith([has('a', SPENT), has('b', SPENT)]);
    expect([at(all()), at(spent), at(spent, { when: 'manual' })]).toEqual([false, true, false]);
  });

  test('starts at once for its own client key, whoever pays for another one', () => {
    const w = worldWith([has('a', SPENT), has('b', SPENT)]);
    const p = paying(PLAIN, rule('a', { payer_scope: OTHER }));
    expect(say({ account: 'acc_b' }, { w, p, clients: TWO })).toMatchObject({ atOnce: true });
    // For the same key the first in the order pays, and b only after it.
    expect(say({ account: 'acc_b', client: OTHER }, { w, p, clients: TWO })).toMatchObject({
      atOnce: false,
    });
  });

  test('is one of as many as the plugin takes', () => {
    const many = Array.from({ length: MOST_RULES }, (_, i) =>
      rule('b', { model: `claude-x-${i}` })
    );
    expect(say({}, { p: paying(PLAIN, ...many) }).kind).toBe('full');
  });

  test('ends alone or with the others; one that allows nothing stays in the file', () => {
    const [a, b] = [rule('a'), rule('b')];
    const still = rule('c', { automatic: false });
    const p = paying(PLAIN, a, still, b);
    expect(stopPaying(p, [a])).toEqual(paying(PLAIN, still, b));
    expect(stopPaying(p, [a, b])).toEqual(paying(PLAIN, still));
    expect('claude_extra_usage' in stopPaying(paying(PLAIN, a), [a])).toBe(false);
  });

  test('the list is in the order the accounts pay, and offers those in use first', () => {
    const p = paying(PLAIN, rule('c'), rule('a', { model: OPUS }), rule('b'));
    expect(inPayOrder(all(), p).map((r) => r.account_reference)).toEqual([
      'acc_a',
      'acc_b',
      'acc_c',
    ]);
    const gone = has('d', { cannot: { why: 'removed', until: null } });
    const w = worldWith([...all().accounts, gone]);
    expect(payable(w, without('a'), NOW).map((a) => a.reference)).toEqual([
      'acc_b',
      'acc_c',
      'acc_a',
    ]);
  });

  test('offers used-up accounts in the order of the account list, the first to return first', () => {
    const out = (until: number) => ({ cannot: { why: '5h', until }, fiveLeft: 0 }) as const;
    const w = worldWith([has('a', out(NOW + 3e6)), has('b', out(NOW + 1e6)), has('c')]);
    const by = { ...PLAIN, credential_order: { claude: { by: 'weekly_reset' } } } as Policy;
    expect(payable(w, by, NOW).map((a) => a.reference)).toEqual(['acc_c', 'acc_b', 'acc_a']);
  });

  test('takes no alias', () => {
    const w = { ...all(), models: { claude: [FABLE, 'Fable[1m]', 'claude-*'], codex: [] } };
    expect(payableModels(w)).toEqual([FABLE]);
  });
});

test('two client keys of the same minute are still told apart', () => {
  const v = voiceOf(i18n.t, 'en', NOW);
  const minute = Math.floor(NOW / 60_000) * 60_000;
  const texts = (...lasts: (number | null)[]) => [
    ...clientTimes(
      v,
      clientsOf(...lasts.map((last, i) => ({ selector: `${SEL.slice(0, -1)}${i}`, last })))
    ).values(),
  ];
  expect(new Set(texts(minute, minute + 5000)).size).toBe(2);
  expect(new Set(texts(minute, minute)).size).toBe(2);
  expect(new Set(texts(null, null)).size).toBe(2);
});

describe('on the page', () => {
  let page: Awaited<ReturnType<typeof mount>> | undefined;
  let served: string[];
  const view = () => {
    const [row] = rawModelView.preview.rows;
    return normalizeQuotaPilotModelView({
      ...rawModelView,
      serving: {
        ...rawModelView.serving,
        rows: served.map((x) => ({
          id: `claude-${x}.json`,
          label: `${x}•••`,
          status: 'serving',
          account_reference: `acc_${x}`,
        })),
      },
      preview: {
        ...rawModelView.preview,
        rows: served.map((x) => ({ ...row, auth_id: `claude-${x}.json` })),
      },
    })!;
  };
  const undo: (() => void)[] = [];
  beforeAll(async () => {
    await i18n.changeLanguage('en');
    submitKey('test-key');
    const spy = spyOn(quotaPilotApi, 'getModelView').mockImplementation(async () => view());
    undo.push(() => spy.mockRestore());
  });
  afterAll(() => undo.forEach((restore) => restore()));
  beforeEach(() => {
    served = ['a', 'b', 'c'];
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
  });

  const text = (el: Element | null | undefined) =>
    el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const buttons = () => [...document.querySelectorAll('button')];
  const button = (name: string) => {
    const found = buttons().find((el) => (el.getAttribute('aria-label') ?? text(el)) === name);
    if (!found) throw new Error(`no "${name}" in ${buttons().map(text).join(' | ')}`);
    return found;
  };
  const press = (name: string) => page!.run(() => button(name).click());
  const flip = () => page!.run(() => document.querySelector<HTMLElement>('[role=switch]')!.click());
  const title = () => text(document.querySelector('header p'));
  const panel = () => document.querySelector('dialog');
  const rows = () => [...document.querySelectorAll('li')].map(text);
  const wait = (ms: number) => act(() => Bun.sleep(ms));
  const choose = async (question: string, answer: string) => {
    const group = document.querySelector(`[role=radiogroup][aria-label="${question}"]`)!;
    const label = [...group.querySelectorAll('label')].find((el) => text(el) === answer)!;
    await page!.run(() => label.querySelector('input')!.click());
    await wait(20);
  };
  const allow = () => button('Allow paying');

  async function open(
    p: Policy = PLAIN,
    w: World | null = all(),
    clients = ONE,
    more: Partial<SettingsState> & { stale?: string[]; goto?: Goto } = {}
  ) {
    const { stale, goto = null, ...state } = more;
    const desk = deskOf(p, w, state);
    let arrivals = 0;
    page = await mount(
      createElement(ExtraUsage, {
        store: desk.store,
        snapshot: snapshotWith({}, { stale }),
        clients,
        now: NOW,
        goto,
        onArrive: () => arrivals++,
        onGo: () => {},
      })
    );
    return { ...desk, arrived: () => arrivals };
  }

  test('off is one line and a switch, and the switch only asks', async () => {
    const { changes } = await open();
    expect([title(), rows()]).toEqual(['Off. Quota Pilot never chooses to pay.', []]);
    await flip();
    expect(text(panel())).toContain('Choose an account and a model first.');
    expect([allow().disabled, changes]).toEqual([true, []]);
    // The first answer to "When to pay" is the one that pays only on a press.
    expect(document.querySelector<HTMLInputElement>('input[name=when]:checked')).toBe(
      document.querySelector('input[name=when]')
    );
  });

  test('paying is allowed for exactly what was chosen, with its price beside the button', async () => {
    const { changes } = await open();
    await flip();
    await choose('Choose one account', 'b•••');
    await choose('Choose one model', 'Fable 5.2');
    await choose('When to pay', 'Automatically when used up');
    const says = text(panel());
    expect(says).toContain('b••• pays and it goes on at once, before any other model.');
    expect(says).toContain('The owner of b••• pays, at Claude’s API prices');
    expect(says).toContain('Only for Claude Code with this client key, last used');
    expect(says).toContain('USD 50.00');
    expect(says).not.toContain('It starts paying right now.');
    expect(changes).toEqual([]);
    await page!.run(() => allow().click());
    expect(changes).toEqual([paying(PLAIN, rule('b'))]);
    await wait(400);
    expect(panel()).toBeNull();
    expect(title()).toBe('The account’s owner pays.');
    expect(rows()[0]).toContain('b•••Fable 5.2Automatically when used up');
  });

  test('two client keys are a question of its own, and the answer is what is written', async () => {
    const { changes } = await open(PLAIN, worldWith([has('a')]), TWO);
    await flip();
    // The only account is chosen already.
    await choose('Choose one model', 'Fable 5.2');
    const keys = [...document.querySelectorAll<HTMLInputElement>('input[name=client]')];
    expect([keys.length, keys.some((el) => el.checked), allow().disabled]).toEqual([
      2,
      false,
      true,
    ]);
    await page!.run(() => keys[1].click());
    await wait(20);
    await page!.run(() => allow().click());
    expect(changes).toEqual([
      paying(PLAIN, rule('a', { payer_scope: SEL, manual: true, automatic: false })),
    ]);
  });

  test.each([
    ['another client key', TWO, true],
    ['a client key that is gone', ONE, false],
  ])('a permission for %s never says who pays for this one', async (_, clients, asks) => {
    const w = worldWith([has('a'), has('b')]);
    await open(paying(PLAIN, rule('a', { payer_scope: OTHER })), w, clients);
    await press('Allow another one');
    await choose('Choose one account', 'b•••');
    await choose('Choose one model', 'Fable 5.2');
    const pick = async (at: number) => {
      const keys = [...document.querySelectorAll<HTMLInputElement>('input[name=client]')];
      await page!.run(() => keys[at].click());
      await wait(20);
    };
    if (asks) await pick(1);
    expect(text(panel())).toContain('have run out of Fable 5.2, it stops. Press “Prefer”');
    expect(text(panel())).toContain('and b••• pays for the next message only');
    await choose('When to pay', 'Automatically when used up');
    expect(text(panel())).toContain('b••• pays and it goes on at once');
    expect(text(panel())).not.toContain('a••• pays');
    expect(text(panel())).not.toContain('reaches the monthly limit');
    if (!asks) return;
    // For the key of a's own permission a does pay first, and b after it.
    await pick(0);
    expect(text(panel())).toContain('a••• pays and it goes on at once');
    expect(text(panel())).toContain('When a••• reaches the monthly limit, b••• pays.');
  });

  test('without a client key, or with an unread list, nothing can be allowed', async () => {
    await open(PLAIN, all(), NONE);
    await flip();
    expect(text(panel())).toContain(i18n.t('quota_settings.payer_hint'));
    expect(allow().disabled).toBe(true);
    page!.unmount();
    let again = 0;
    await open(PLAIN, all(), { status: 'unread', retry: () => again++ });
    await flip();
    expect(text(panel())).toContain(i18n.t('quota_settings.payer_selectors_unread'));
    expect(allow().disabled).toBe(true);
    await press(i18n.t('quota_settings.retry'));
    expect(again).toBe(1);
  });

  test('an account that is off can be turned on from here, which allows nothing yet', async () => {
    const { policy } = await open(without('a'));
    await flip();
    await choose('Choose one account', 'a•••');
    await choose('Choose one model', 'Fable 5.2');
    expect(text(panel())).toContain(
      'a••• is off and does not pay. Turn it on first, then it can pay.'
    );
    await press('Turn on a•••');
    expect(policy().claude_extra_usage).toBeUndefined();
    expect(allow().disabled).toBe(false);
  });

  test('an account that does not serve the model cannot pay for it', async () => {
    served = ['b'];
    await open();
    await flip();
    await choose('Choose one account', 'a•••');
    await choose('Choose one model', 'Fable 5.2');
    expect(text(panel())).toContain(i18n.t('quota_settings.payer_no_account'));
    expect(allow().disabled).toBe(true);
  });

  test('while the accounts of the model cannot be read, nothing can be allowed', async () => {
    const down = spyOn(quotaPilotApi, 'getModelView').mockRejectedValue(new Error('503'));
    try {
      await open();
      await flip();
      await choose('Choose one account', 'a•••');
      await choose('Choose one model', 'Fable 5.2');
      expect(text(panel())).toContain('Account list unavailable.');
      expect(allow().disabled).toBe(true);
    } finally {
      down.mockImplementation(async () => view());
    }
  });

  test('an old reading is marked, and none is said to be none', async () => {
    await open(PLAIN, worldWith([has('a')]), ONE, { stale: ['claude-a.json'] });
    await flip();
    await choose('Choose one model', 'Fable 5.2');
    expect(text(panel())).toContain(i18n.t('quota_ledger.extra_last'));
    expect(allow().disabled).toBe(false);
    page!.unmount();
    await open(PLAIN, worldWith([account('a')]));
    await flip();
    await choose('Choose one model', 'Fable 5.2');
    expect(text(panel())).toContain(i18n.t('quota_ledger.extra_unread'));
    expect(allow().disabled).toBe(false);
  });

  test('it says when paying would start at once', async () => {
    await open(PLAIN, worldWith([has('a', SPENT)]));
    await flip();
    await choose('Choose one model', 'Fable 5.2');
    await choose('When to pay', 'Automatically when used up');
    expect(text(panel())).toContain('It starts paying right now.');
  });

  test('an allowed one can be changed, and says from what to what', async () => {
    const { changes } = await open(paying(PLAIN, rule('a')));
    await press('Allow another one');
    await choose('Choose one account', 'a•••');
    await choose('Choose one model', 'Fable 5.2');
    expect(text(panel())).toContain(
      'a••• is now set to “Automatically when used up” for Fable 5.2. After this change: '
    );
    await press('Change to “Only when I press”');
    expect(changes).toEqual([paying(PLAIN, rule('a', { manual: true, automatic: false }))]);
    // Its row says what is pressed and for how long, which the choice in the panel need not.
    expect(rows()[0]).toContain('Only when I press “Prefer”, for the next message');
  });

  test('the switch stops all of it, and what stopped stands ready to be allowed again', async () => {
    const p = paying(PLAIN, rule('a'), rule('b'));
    const { policy } = await open(p);
    await flip();
    expect([policy(), title(), rows()]).toEqual([PLAIN, 'Off. Quota Pilot never chooses to pay.', []]);
    await flip();
    await wait(20);
    const chosen = [...document.querySelectorAll<HTMLInputElement>('dialog input:checked')];
    expect(chosen.map((el) => text(el.parentElement))).toEqual([
      'a•••',
      'Fable 5.2',
      'Automatically when used up',
    ]);
  });

  test('"Stop paying" ends one', async () => {
    const { policy } = await open(paying(PLAIN, rule('a'), rule('b')));
    await press('Stop paying');
    expect(policy()).toEqual(paying(PLAIN, rule('b')));
  });

  test('a row says why its account does not pay now', async () => {
    const lent = without('ab');
    lent.accounts_in_use!.claude!.accounts.acc_a = {
      in_use: false,
      back_at: new Date(FRIDAY).toISOString(),
    };
    await open(paying(lent, rule('a'), rule('b'), rule('c')));
    expect(rows()[0]).toContain('a••• is off and does not pay until');
    expect(rows()[1]).toContain('b••• is off and does not pay');
    expect(rows()[2]).toContain('Automatically when used up');
    page!.unmount();
    await open(paying(without('a'), rule('a')));
    expect(title()).toBe('No allowed account pays now.');
  });

  test('a client key that is gone can only be stopped', async () => {
    const gone = rule('a', { payer_scope: OTHER });
    const { policy } = await open(paying(PLAIN, gone, rule('b')));
    expect(rows()[0]).toContain(i18n.t('quota_settings.payer_inactive'));
    expect(rows()[0]).not.toContain('Automatically');
    await press('Stop paying');
    expect(policy()).toEqual(paying(PLAIN, rule('b')));
  });

  test('an unread list of client keys says nothing about any of them', async () => {
    await open(paying(PLAIN, rule('a')), all(), UNREAD);
    expect(rows()[0]).toContain('Automatically when used up');
    expect(document.body.textContent).toContain(i18n.t('quota_settings.payer_selectors_unread'));
  });

  test('whom it counts for stands once when it is the same, else at each', async () => {
    const scope = (list: string[]) =>
      list.filter((row) => row.includes('Only for Claude Code with this client key')).length;
    await open(paying(PLAIN, rule('a'), rule('b')), all(), TWO);
    expect([scope(rows().slice(0, 2)), scope(rows().slice(2))]).toEqual([0, 1]);
    page!.unmount();
    await open(paying(PLAIN, rule('a'), rule('b', { payer_scope: OTHER })), all(), TWO);
    expect([scope(rows().slice(0, 2)), scope(rows().slice(2))]).toEqual([2, 0]);
  });

  test('while the settings file is refused, nobody pays', async () => {
    const p = paying(PLAIN, rule('a'));
    const rejection = { path: 'policy.idle_poll_minutes', code: 'out_of_range' };
    await open(p, all(), ONE, { schema: schemaWith(p, { rejection }) });
    expect(title()).toBe(i18n.t('quota_settings.payer_suspended'));
  });

  test('without a Claude account there is nothing to switch, and an older plugin has no such part', async () => {
    await open(PLAIN, worldWith([]));
    expect(title()).toBe('Sign in to a Claude account first.');
    expect(document.querySelector('[role=switch]')).toBeNull();
    page!.unmount();
    const schema = schemaWith(PLAIN, { options: { claude_extra_usage: false } });
    await open(PLAIN, all(), ONE, { schema });
    expect(document.querySelector('[data-part]')).toBeNull();
  });

  test('a link leads to it', async () => {
    await open(PLAIN, all(), ONE, { goto: { part: 'extra' } });
    await wait(20);
    expect(text(document.activeElement)).toBe('Extra usage');
  });

  test('a link that comes before the settings are read waits for them', async () => {
    const schema = schemaWith(PLAIN);
    const { bring, arrived } = await open(PLAIN, all(), ONE, {
      policy: null,
      schema: null,
      goto: { part: 'extra' },
    });
    await wait(20);
    expect(arrived()).toBe(0);
    await page!.run(() => bring({ policy: PLAIN, schema }));
    await wait(20);
    expect([arrived(), text(document.activeElement)]).toEqual([1, 'Extra usage']);
  });
});
