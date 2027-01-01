import {
  cover,
  dialog,
  elsewhere,
  focused,
  keyOn,
  layout,
  menuOf,
  note,
  openPage,
  openSettings,
  named,
  part,
  plain,
  press,
  proxy,
  button,
  ROW,
  row,
  run,
  show,
  toggle,
  type,
  until,
  wait,
  windowOf,
  withSettingsPage,
} from './setup/settingsPage';

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createElement } from 'react';
import { Accounts } from '@/features/quota/components/settings/Accounts';
import { DeskContext } from '@/features/quota/components/settings/context';
import {
  comeBack,
  lend,
  setWhenUsedUp,
  type AccountFacts,
  type Policy,
  type World,
} from '@/features/quota/accountChoice';
import { createSettingsStore } from '@/features/quota/settingsStore';
import i18n from '@/i18n';
import {
  account,
  at,
  EXTRA,
  FRIDAY,
  NOW,
  PLAIN,
  REMOVED,
  rule,
  SIGNED_OUT,
  SPENT,
  TONIGHT,
  without,
  worldWith,
} from './fixtures/accountChoice';
import { clientsOf } from './fixtures/settingsDesk';
import heldBack from './fixtures/heldBack.json';

withSettingsPage();
// These wait on real timers, which a loaded machine runs late.
setDefaultTimeout(30_000);

// ---------- what it says, drawn from facts ----------

/** The part "Accounts" alone, for these accounts under this policy. */
async function draw(accounts: AccountFacts[], policy: Policy = PLAIN, more: Partial<World> = {}) {
  const world = { ...worldWith(accounts), ...more };
  const value = { store: createSettingsStore(), now: NOW, leaveFor: () => {} };
  await show(
    createElement(
      DeskContext.Provider,
      { value },
      createElement(Accounts, { world, policy, clients: clientsOf({ last: NOW }) })
    )
  );
}

const [a, b, c] = ['a', 'b', 'c'].map((name) => account(name, { fiveResetAt: TONIGHT }));
const abc = (more: Partial<AccountFacts>) => [
  account('a', { fiveResetAt: TONIGHT, ...more }),
  b,
  c,
];
const status = (name: string) => row(name).querySelector('small')!;
const tagOf = (name: string) => row(name).querySelector('em.tag')?.textContent;
const lines = (name: string) =>
  [...row(name).querySelectorAll('[data-kind]')].map((line) => {
    const large = line.hasAttribute('data-minor') ? '' : '*';
    const [kind, left, time] = ['.kind', 'b', '.lane em'].map((what) =>
      plain(line.querySelector(what))
    );
    return `${large}${kind} ${left}${time && ` ${time}`}`;
  });
/** What there is to press on a row: its choices, the grip that moves it, and the switch. */
const handles = (name: string) =>
  [
    cover(name) && 'menu',
    !row(name).hasAttribute('data-fixed') && 'grip',
    toggle(name) && `switch ${toggle(name).getAttribute('aria-checked') === 'true' ? 'on' : 'off'}`,
  ]
    .filter(Boolean)
    .join(', ');
const strip = () => part().querySelector<HTMLElement>('.trouble');

describe('what a row says', () => {
  const BOTH = ['5-hour 80% left resets Today 22:30', '*Weekly 50% left resets 12/28 10:37'];
  const lent = (until: number | null) =>
    lend(worldWith([a, b, c]), without('a'), ['acc_a'], until, NOW);
  const filled = setWhenUsedUp(worldWith([a, b, c]), without('a'), 'claude', 'others', NOW);
  const cases: [
    what: string,
    accounts: AccountFacts[],
    policy: Policy,
    says: { small: string; stop?: true; handles: string; lines?: string[] },
  ][] = [
    [
      'switched off on the proxy',
      abc({ cannot: { why: 'disabled', until: null } }),
      PLAIN,
      { small: 'Off on the proxy', stop: true, handles: 'menu', lines: [] },
    ],
    [
      'signed out',
      abc(SIGNED_OUT),
      PLAIN,
      { small: 'Signed out', stop: true, handles: 'menu, grip, switch on', lines: [] },
    ],
    [
      '5 hours used up: that line is the large one',
      abc(SPENT),
      PLAIN,
      {
        small: '5-hour used up',
        stop: true,
        handles: 'menu, grip, switch on',
        lines: ['*5-hour 0% left resets Today 22:30', 'Weekly 50% left resets 12/28 10:37'],
      },
    ],
    [
      '5 hours used up, and left out with a time: the time is what counts',
      abc(SPENT),
      comeBack(worldWith([a, b, c]), PLAIN, 'acc_a', FRIDAY, NOW),
      { small: 'Back Fri 16:00', handles: 'menu, grip, switch off' },
    ],
    [
      'week used up: the week stays large',
      abc({
        cannot: { why: '7d', until: at('28T09:00') },
        week: { left: 0, resetAt: at('28T09:00') },
      }),
      PLAIN,
      {
        small: 'Weekly used up',
        stop: true,
        handles: 'menu, grip, switch on',
        lines: ['5-hour 80% left resets Today 22:30', '*Weekly 0% left resets 12/28 09:00'],
      },
    ],
    [
      'held back by the proxy',
      abc({ cannot: { why: 'cooling', until: null } }),
      PLAIN,
      { small: 'Proxy cooldown', stop: true, handles: 'menu, grip, switch on', lines: BOTH },
    ],
    [
      'new, waiting',
      [a, b, c],
      without('b', 'stop', 'bc'),
      { small: 'New, not used yet', handles: 'menu, grip, switch off', lines: BOTH },
    ],
    [
      'nobody knows who it is, and it waits',
      abc({ reference: '' }),
      without('b', 'stop', 'bc'),
      { small: 'Not identified yet, so it waits', handles: '', lines: BOTH },
    ],
    [
      'nobody knows who it is, and nothing is off: its normal line',
      abc({ reference: '', sessions: 2 }),
      PLAIN,
      { small: 'In use by 2 sessions', handles: '', lines: BOTH },
    ],
    [
      'off until a time',
      [a, b, c],
      comeBack(worldWith([a, b, c]), PLAIN, 'acc_a', FRIDAY, NOW),
      { small: 'Back Fri 16:00', handles: 'menu, grip, switch off', lines: BOTH },
    ],
    [
      'off, with sessions still on it',
      abc({ sessions: 2 }),
      without('a'),
      { small: '2 sessions still here', handles: 'menu, grip, switch off', lines: BOTH },
    ],
    [
      'off',
      [a, b, c],
      without('a'),
      { small: 'Not used for now', handles: 'menu, grip, switch off' },
    ],
    [
      'lent until a time',
      abc({ sessions: 2 }),
      lent(TONIGHT),
      { small: 'Until 22:30, 2 sessions', handles: 'menu, grip, switch off', lines: BOTH },
    ],
    [
      'lent, without sessions',
      [a, b, c],
      lent(TONIGHT),
      { small: 'Until 22:30', handles: 'menu, grip, switch off' },
    ],
    [
      'filling in until the first one is back',
      [a, account('b', SPENT), account('c', SPENT)],
      filled,
      { small: 'Until 22:30', handles: 'menu, grip, switch off' },
    ],
    [
      'filling in, and nobody knows until when: its sessions',
      [account('a', { sessions: 1 }), account('b', SIGNED_OUT), account('c', SIGNED_OUT)],
      filled,
      { small: 'In use by 1 session', handles: 'menu, grip, switch off' },
    ],
    [
      'rests after failures: it is no stop',
      abc({ cannot: { why: 'rest', until: at('23T20:15'), failures: 3 } }),
      PLAIN,
      { small: 'Resting until 20:15 · 3 failures', handles: 'menu, grip, switch on', lines: BOTH },
    ],
    [
      'in use',
      abc({ sessions: 1 }),
      PLAIN,
      { small: 'In use by 1 session', handles: 'menu, grip, switch on' },
    ],
    ['no sessions', [a, b, c], PLAIN, { small: 'No sessions', handles: 'menu, grip, switch on' }],
  ];
  test.each(cases)('%s', async (_, accounts, policy, says) => {
    await draw(accounts, policy);
    expect(plain(status('a•••'))).toBe(says.small);
    expect(status('a•••').dataset.tone).toBe(says.stop && 'stop');
    expect(handles('a•••')).toBe(says.handles);
    if (says.lines) expect(lines('a•••')).toEqual(says.lines);
  });

  test('removed from the proxy, and still named', async () => {
    await draw([a, b, account('c', { ...REMOVED, label: '' })], without('c'));
    expect(plain(status('Missing'))).toBe('Removed from proxy');
    expect(status('Missing').dataset.tone).toBe('stop');
    expect(plain(row('Missing').querySelector('.gone')!)).toBe(
      'This account is no longer on the proxy.Remove from list'
    );
    expect(handles('Missing')).toBe('menu');
  });

  test('in the place of the lines: what to do about it', async () => {
    const beside = () => plain(row('a•••').querySelector('.gone'));
    await draw(abc({ cannot: { why: 'disabled', until: null } }));
    expect(beside()).toBe('Switch it on in the proxy’s account page first.Open the account page');
    await draw(abc(SIGNED_OUT));
    expect(beside()).toBe('Signed out. Sign it in again on the proxyOpen the account page');
  });

  test('one sentence for a screen reader', async () => {
    const said = () => named(cover('a•••'));
    await draw([account('a', { sessions: 2, fiveResetAt: TONIGHT }), b]);
    expect(said()).toBe(
      'a•••, new sessions start here, 5-hour left 80%, Resets Today 22:30, ' +
        'Weekly left 50%, Resets 12/28 10:37, In use by 2 sessions'
    );
    await draw([a, b], without('b', 'stop', 'ab'));
    expect(said()).toStartWith('a•••, the only one in use, ');
    await draw([a, b], without('a', 'stop', 'ab'));
    expect(said()).toStartWith('a•••, not used for now, ');
  });
});

describe('the figures of a row', () => {
  const limit = (kind: string, left: number, resetAt: number | null = null, stale = false) => ({
    kind,
    left,
    resetAt,
    stale,
  });
  const one = (...limits: AccountFacts['limits']) => draw(abc({ limits }));

  test('a reset within the hour still gives its clock and a later one includes the date', async () => {
    await i18n.changeLanguage('zh-TW');
    await one(limit('5h', 25, at('23T20:39')), limit('7d', 64, at('27T21:00')));
    const clocks = lines('a•••');
    expect(clocks[0]).toContain('今天 20:39 重設');
    expect(clocks[1]).toContain('12/27 週日 21:00 重設');
    expect(named(cover('a•••'))).toContain('12/27 週日 21:00 重設');
  });

  test('uses the Ledger levels at each threshold and preserves positive fractions', async () => {
    const levels = () =>
      [...row('a•••').querySelectorAll<HTMLElement>('[data-kind]')].map((el) => el.dataset.level);
    await one(limit('7d', 70, FRIDAY), limit('5h', 30, TONIGHT));
    expect(levels()).toEqual(['medium', 'high']);
    await one(limit('7d', 29.4, FRIDAY), limit('5h', 0.2, TONIGHT));
    expect(lines('a•••')).toEqual([
      '5-hour <1% left resets Today 22:30',
      '*Weekly 29% left resets 12/25 16:00',
    ]);
    expect(levels()).toEqual(['low', 'low']);
    expect(row('a•••').querySelector('[data-out]')).toBeNull();
  });

  test('not read yet: a dash, an empty bar, and nothing on the scale', async () => {
    await one();
    expect(lines('a•••')).toEqual(['5-hour —', '*Weekly —']);
    expect(row('a•••').querySelector('.ring')).toBeNull();
    expect(row('a•••').querySelector<HTMLElement>('.pill')!.style.getPropertyValue('--left')).toBe(
      '0'
    );
    expect(named(cover('a•••'))).toContain('Weekly left quota unknown');
  });

  test('a stale reading and an unknown reset say so', async () => {
    await one(limit('7d', 40, null, true), limit('5h', 60, TONIGHT));
    const [five, week] = row('a•••').querySelectorAll('[data-kind]');
    expect(plain(week.querySelector('.bar small')!)).toBe('stale');
    expect(plain(week.querySelector('.lane em')!)).toBe('Reset unknown');
    expect([week, five].map((line) => !!line.querySelector('.ring'))).toEqual([false, true]);
    // The same words for both lines stand there once.
    await one(limit('7d', 40, null, true), limit('5h', 60, null, true));
    expect(lines('a•••')).toEqual(['5-hour 60% left', '*Weekly 40% left Reset unknown']);
    // As in the Ledger: a limit nobody has used yet has no reset to come.
    await one(limit('7d', 40, FRIDAY), limit('5h', 100));
    expect(lines('a•••')).toEqual(['5-hour 100% left No reset pending', '*Weekly 40% left resets 12/25 16:00']);
  });

  test('a limit the provider does not have is left out', async () => {
    await draw([account('e', {}, 'codex'), account('f', {}, 'codex')]);
    expect(lines('e•••')).toHaveLength(1);
    expect(lines('e•••')[0]).toStartWith('*Weekly 50%');
    // With neither of the two, its longest one stands there.
    const other = { absent: ['5h', '7d'], limits: [limit('8h', 70), limit('30d', 40, FRIDAY)] };
    await draw([account('e', other, 'codex'), account('f', {}, 'codex')]);
    expect(lines('e•••')).toEqual(['*30-day 40% left resets 12/25 16:00']);
  });
});

describe('the tags', () => {
  const tags = () => ['a•••', 'b•••', 'c•••'].map(tagOf);
  test('who is first, who is next, and who stands alone', async () => {
    await draw([a]);
    expect(tagOf('a•••')).toBeUndefined();
    await draw([a, b, c]);
    expect(tags()).toEqual(['New sessions', 'Next', undefined]);
    await draw([a, b, c], without('bc'));
    expect(tags()).toEqual(['Only this one', undefined, undefined]);
  });

  test('the first is the first that can take a request, wherever it stands', async () => {
    const own: Policy = {
      ...PLAIN,
      account_order: { claude: { by: 'listed', accounts: ['acc_a', 'acc_b', 'acc_c'] } },
    };
    await draw(abc(SPENT), own);
    expect(layout()).toBe('abc|');
    expect(tags()).toEqual([undefined, 'New sessions', 'Next']);
  });
});

describe('when a provider has stopped', () => {
  const stop = (more: Partial<AccountFacts>, policy = without('bc')) => draw(abc(more), policy);
  const week = { week: { left: 0, resetAt: FRIDAY } };
  const cases: [string, Partial<AccountFacts>, string, string][] = [
    [
      '5 hours',
      SPENT,
      'a••• has used up its 5-hour quota, resets Today 22:30.',
      'Use b•••, c••• until 22:30',
    ],
    [
      'the week',
      { ...week, cannot: { why: '7d', until: FRIDAY } },
      'a••• has used up its weekly quota, resets 12/25 16:00.',
      'Use b•••, c••• until Fri 16:00',
    ],
    [
      'held back',
      { cannot: { why: 'cooling', until: at('23T20:35') } },
      'The proxy holds a••• back. It is tried again 20:35.',
      'Use b•••, c••• until 20:35',
    ],
    [
      'held back, and nobody knows until when: no time is promised',
      { cannot: { why: 'cooling', until: null } },
      'a•••, Proxy cooldown',
      'Use b•••, c••• until you change it back',
    ],
    [
      'signed out',
      SIGNED_OUT,
      'a••• is signed out. Sign it in again on the proxy.',
      'Use b•••, c••• instead',
    ],
  ];
  test.each(cases)('%s', async (_, more, why, help) => {
    await stop(more);
    expect(plain(strip()!.querySelector('p')!)).toBe(`Claude has stopped${why}`);
    expect(plain(strip()!.querySelector('button')!)).toBe(help);
    expect(strip()!.dataset.tone).toBeUndefined();
  });

  test('the one that is back first is named; without help there is no button', async () => {
    const later = { ...SPENT, cannot: { why: '5h', until: at('23T23:50') } } as const;
    await draw([account('a', later), account('b', SPENT)]);
    expect(plain(strip()!)).toBe(
      'Claude has stoppedb••• has used up its 5-hour quota, resets Today 22:30.'
    );
  });

  test('more than two others are counted', async () => {
    await draw([account('a', SPENT), b, c, account('d')], without('bcd', 'stop', 'abcd'));
    expect(plain(strip()!.querySelector('button')!)).toBe('Use the other 3 until 22:30');
  });

  test('all off: the plate says so, and who comes back by itself', async () => {
    await draw([a, b, c], without('abc'));
    const plate = () => part().querySelector('.none')!;
    expect([strip(), plain(plate())]).toEqual([
      null,
      'Claude has stoppedAll its accounts are off.Use all',
    ]);
    await draw([a, b, c], comeBack(worldWith([a, b, c]), without('abc'), 'acc_b', FRIDAY, NOW));
    expect(plain(plate().querySelector('p')!)).toBe(
      'Claude has stoppedAll its accounts are off. b••• is back Fri, 12/25, 16:00.'
    );
  });

  test('while an account pays, that comes first', async () => {
    await draw(abc({ ...SPENT, extra: EXTRA }), {
      ...without('bc'),
      claude_extra_usage: [rule('a')],
    });
    expect(strip()!.dataset.tone).toBe('pay');
    expect(plain(strip()!.querySelector('p')!)).toBe(
      'a••• pays for Fable 5.2 nowOther Claude models have stopped: ' +
        'a••• has used up its 5-hour quota, resets Today 22:30.'
    );
  });

  test('a choice that could not be read stands over both providers', async () => {
    await draw([a, b, account('e', {}, 'codex')], PLAIN, { unread: true });
    const all = document.querySelectorAll('.trouble');
    expect([...all].map(plain)).toEqual([
      'Your choice of accounts could not be read. Every account is used now.' +
        'Correct the settings file, or choose here again.',
    ]);
    expect(all[0].closest('[data-part]')).toBeNull();
  });
});

describe('the frame of a provider', () => {
  const foot = () => part().querySelector('[data-foot]')!;
  test('without an account off there is no foot, no strip and no row beside the plate', async () => {
    await draw([a, b, c]);
    expect([foot().hasAttribute('inert'), strip(), layout()]).toEqual([true, null, 'abc|']);
    await draw([a, b, c], without('c'));
    expect(foot().hasAttribute('inert')).toBe(false);
    expect(plain(foot().querySelector('[data-out]')!)).toBe(
      'If all in use run out, othersstay off'
    );
  });

  test('one account: nothing to choose, and how to get a second', async () => {
    await draw([a, account('e', {}, 'codex'), account('f', {}, 'codex')]);
    expect(plain(part().querySelector('.solo')!)).toBe(
      'Sign in a second Claude account to choose an order here.Open the account page'
    );
    expect([button(/^Order for Claude/), button(/^Order for Codex/)].map(Boolean)).toEqual([
      false,
      true,
    ]);
    expect(row('a•••').hasAttribute('data-fixed')).toBe(true);
  });

  test('says it in Traditional Chinese', async () => {
    await i18n.changeLanguage('zh-TW');
    await draw([account('a', SPENT), b, c], without('bc'));
    expect(plain(strip()!)).toBe(
      'Claude 停下來了a••• 的 5 小時額度用完，今天 22:30 重設。先用 b•••、c••• 到 22:30'
    );
    expect(tagOf('b•••')).toBeUndefined();
    expect(plain(status('b•••'))).toBe('先不用');
  });
});

// ---------- the choices of an account ----------

describe('the choices of an account', () => {
  const spentA = { windows: [windowOf('7d', 54, '28T09:00'), windowOf('5h', 0, '23T22:30')] };
  /** What the open menu offers, group by group; the chosen one with a star. */
  const offered = () =>
    [...dialog()!.querySelectorAll('[role="group"]')].map((group) =>
      [...group.querySelectorAll('button, .place > span')].map(
        (el) => `${el.getAttribute('aria-pressed') === 'true' ? '*' : ''}${plain(el)}`
      )
    );
  const setup = async (policy: Policy, more: typeof proxy.more = {}) => {
    elsewhere(policy);
    proxy.more = more;
    await openSettings();
  };
  const UNTIL = [
    'Until the 5-hour resetToday 22:30',
    'Until the weekly reset12/28 09:00',
    'Until I turn it on',
  ];
  const BACK = ['At the 5-hour resetToday 22:30', 'At the weekly reset12/28 09:00'];

  test('in use, not the first', async () => {
    await setup(PLAIN);
    await menuOf('a');
    expect(offered()).toEqual([
      ['Use this one first', 'Only this one', 'Order 2 / 3', 'Earlier', 'Later'],
      UNTIL,
    ]);
    expect(focused()).toBe('Use this one first');
  });

  test('the first, and the only one in use', async () => {
    await setup(PLAIN);
    await menuOf('c');
    expect(offered()[0]).toEqual(['Only this one', 'Order 1 / 3', 'Earlier', 'Later']);
    expect(button('Earlier').getAttribute('aria-disabled')).toBe('true');
    await keyOn(button('Close', dialog()!), 'Escape');
    await run(() => dialog()!.dispatchEvent(new Event('cancel', { cancelable: true })));
    await until(() => !dialog());
    await press(toggle('a'));
    await until(note);
    await press(toggle('b'));
    await menuOf('c');
    expect(offered()[0]).toEqual(['Use all']);
  });

  test('off: turning it on comes first, and the chosen time is marked', async () => {
    await setup(without('a'));
    await menuOf('a');
    expect(offered()).toEqual([
      ['Turn on', 'Use this one first', 'Only this one'],
      [...BACK, '*When I turn it on'],
    ]);
    expect(focused()).toBe('Turn on');
    // Choosing its time does not turn it on.
    await press(button(/^At the weekly reset/));
    await until(() => proxy.writes.length);
    expect(proxy.writes[0].accounts_in_use!.claude.accounts.acc_a).toEqual({
      in_use: false,
      back_at: '2026-12-28T09:00:00Z',
    });
    await menuOf('a');
    expect(offered()[1]).toEqual([BACK[0], `*${BACK[1]}`, 'When I turn it on']);
  });

  test('lent: keep using it after that time', async () => {
    await setup(without('bc'), { a: spentA });
    await press(button(/^Use c•••, b••• until 22:30/));
    expect(focused()).toBe('Claude');
    expect(layout()).toBe('cba|');
    await menuOf('c');
    expect(offered()[0][0]).toBe('Keep using it after 22:30');
    await press(button('Keep using it after 22:30'));
    await until(() => proxy.writes.length === 2);
    expect(proxy.writes[1].accounts_in_use!.claude.accounts.acc_c).toEqual({ in_use: true });
  });

  // The accounts as the plugin's own snapshot says them (plugin/core/accounts_test.go).
  const [, bRef, cRef] = heldBack.map((one) => one.reference);
  const held = async (credentials: object[]) => {
    proxy.claude = ['a', 'b', 'c'];
    const accounts = Object.fromEntries(
      heldBack.map((one) => [one.reference, { in_use: one.use === 'on' }])
    );
    await setup(
      { ...PLAIN, accounts_in_use: { claude: { accounts, when_used_up: 'stop' } } },
      Object.fromEntries(heldBack.map((one, i) => [one.id, credentials[i]]))
    );
    return accounts;
  };

  test('held back, with a time: the others are lent until it is tried again', async () => {
    const accounts = await held(heldBack);
    expect(plain(strip()!.querySelector('p')!)).toBe(
      'Claude has stoppedThe proxy holds a••• back. It is tried again 20:35.'
    );
    await press(button('Use b•••, c••• until 20:35'));
    await until(() => proxy.writes.length);
    const until2035 = { in_use: false, used_until: '2026-12-23T20:35:00Z' };
    expect(proxy.writes[0].accounts_in_use!.claude.accounts).toEqual({
      ...accounts,
      [bRef]: until2035,
      [cRef]: until2035,
    });
  });

  test('held back, and an older plugin gives no time: the button says that it stays', async () => {
    await held(heldBack.map((one) => ({ ...one, held_until: undefined })));
    expect(plain(strip()!.querySelector('p')!)).toBe('Claude has stoppeda•••, Proxy cooldown');
    await press(button('Use b•••, c••• until you change it back'));
    await until(() => proxy.writes.length);
    // Everyone is in use then, which needs no entry.
    expect(proxy.writes[0].accounts_in_use?.claude).toBeUndefined();
  });

  test('filling in by the rule: keep using it as well', async () => {
    await setup(without('bc', 'others'), { a: spentA });
    await menuOf('b');
    expect(offered()[0][0]).toBe('Keep using it after 22:30');
  });

  test('a reset nobody knows makes no item', async () => {
    await setup(PLAIN, { a: { windows: [windowOf('7d', 54, null)] } });
    await menuOf('a');
    expect(offered()[1]).toEqual(['Until I turn it on']);
  });

  test('switched off on the proxy, and nobody knows who it is', async () => {
    // The plugin cannot say that z is gone while it does not know who b is.
    await setup(without('z', 'stop', 'acz'), {
      a: { reason: 'disabled', unavailable: true },
      b: { reference: undefined },
    });
    await menuOf('a');
    expect(plain(dialog()!.querySelector('.menuNote')!)).toBe(
      'Switch it on in the proxy’s account page first.Open the account page'
    );
    expect(offered()).toEqual([]);
    await run(() => dialog()!.dispatchEvent(new Event('cancel', { cancelable: true })));
    await until(() => !dialog());
    expect(cover('b')).toBeNull();
    expect([layout(), !!button('Remove from list')]).toEqual(['c|ab', false]);
  });

  test('removed from the proxy: only out of the list', async () => {
    proxy.removed = [{ reference: 'acc_z', label: 'z•••' }];
    await setup(without('z', 'stop', 'abcz'));
    const menu = await menuOf('z');
    expect([...menu.querySelectorAll('.item')].map(plain)).toEqual(['Remove from list']);
    await press(button('Remove from list', menu));
    await until(() => proxy.writes.length);
    expect(proxy.writes[0].accounts_in_use).toBeUndefined();
  });

  test('removed from the list, with motion: the menu is gone for good, the focus is not', async () => {
    const { matchMedia } = globalThis;
    globalThis.matchMedia = ((query: string) => ({
      ...matchMedia(query),
      matches: false,
    })) as never;
    try {
      proxy.removed = [{ reference: 'acc_z', label: 'z•••' }];
      await setup(without('z', 'stop', 'abcz'));
      await press(button('Remove from list', await menuOf('z')));
      await until(() => !row('z'));
      await until(() => focused() === 'Claude');
      expect(dialog()).toBeNull();
      await until(() => button('Undo'));
      await press(button('Undo'));
      await until(() => row('z'));
      await wait(300);
      expect(dialog()).toBeNull();
    } finally {
      globalThis.matchMedia = matchMedia;
    }
  });

  test('earlier and later: the menu stays open, and the press keeps its focus', async () => {
    await setup(PLAIN);
    await menuOf('a');
    await press(button('Earlier'));
    expect([layout(), focused()]).toEqual(['acb|', 'Earlier']);
    expect(button('Earlier').getAttribute('aria-disabled')).toBe('true');
    expect(plain(dialog()!.querySelector('.place')!)).toStartWith('Order 1 / 3');
    await until(() => proxy.writes.length);
    expect(proxy.writes[0].account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_a', 'acc_c', 'acc_b'],
    });
  });

  test('use this one first turns it on when it was off', async () => {
    await setup(without('b'));
    await menuOf('b');
    await press(button('Use this one first'));
    await until(() => layout() === 'bca|');
  });

  test('use this one first keeps the displayed order of blocked accounts', async () => {
    proxy.claude = ['a', 'b', 'c', 'd'];
    await setup(without('d', 'stop', 'abcd'), {
      b: { windows: [windowOf('7d', 0, '25T16:00')] },
      c: { windows: [windowOf('7d', 0, '23T22:30')] },
    });
    expect(layout()).toBe('acb|d');
    await menuOf('d');
    await press(button('Use this one first'));
    await until(() => proxy.writes.length);
    expect(proxy.writes[0].account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_d', 'acc_a', 'acc_c', 'acc_b'],
    });
  });

  test('its plan stands beside the name, and the focus goes back to the row', async () => {
    await setup(PLAIN, { a: { plan: 'Max 20x' } });
    const menu = await menuOf('a');
    expect(plain(menu.querySelector('h2')!)).toBe('a••• Max 20x');
    await press(button('Close', menu));
    await until(() => !dialog());
    await wait(20);
    expect(focused()).toStartWith('a•••, number 2');
  });

  test.each([
    ['the title', () => part().querySelector('h2')!],
    ['the switch of the same row', () => toggle('a')],
  ])('a press that leaves the focus on %s, as in Safari, gives it to the row', async (_, had) => {
    await setup(PLAIN);
    await run(() => had().focus());
    await run(() => cover('a').click());
    await press(button('Close', dialog()!));
    await until(() => !dialog());
    await wait(20);
    expect(focused()).toStartWith('a•••, number 2');
  });
});

// ---------- presses and hands ----------

let hand = { type: 'mouse', x: 0, y: 0, t: 0 };
const PLAIN_OTHERS = setWhenUsedUp(worldWith([a, b, c]), PLAIN, 'claude', 'others', NOW);
const point = (name: string, target: EventTarget, buttons = 1) => {
  const { type, x, y, t } = hand;
  const event = new PointerEvent(name, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: type,
    clientX: x,
    clientY: y,
    buttons,
    button: 0,
  });
  Object.defineProperty(event, 'timeStamp', { value: t });
  return run(() => void target.dispatchEvent(event));
};
/** Takes a row and holds it `rows` further down. */
async function take(name: string, rows: number, type = 'mouse') {
  const { left, top } = row(name).getBoundingClientRect();
  hand = { type, x: left + 20, y: top + ROW / 2, t: 1000 };
  await point('pointerdown', cover(name).querySelector('[data-grip]')!);
  for (const part of [0.5, 1]) {
    hand = { ...hand, y: top + ROW / 2 + rows * ROW * part, t: hand.t + 1000 };
    await point('pointermove', window);
  }
  // "Only this one" waits a moment above the first.
  await wait(200);
}
const drop = () => point('pointerup', window, 0);

describe('a row in the hand', () => {
  test.each(['mouse', 'touch'])('to the first place, by %s', async (type) => {
    await openSettings();
    await take('b', -2, type);
    expect([layout(), tagOf('b'), plain(status('b'))]).toEqual([
      'bca|',
      'New sessions',
      'Higher: only this one',
    ]);
    expect(plain(button(/^Order for Claude/))).toBe('My own order');
    await drop();
    expect(layout()).toBe('bca|');
    await until(note);
    expect(note()).toBe(
      'New Claude sessions start on b•••, then c•••, a•••. The order is now your own.'
    );
    expect(dialog()).toBeNull();
  });

  test('far above the first: only this one', async () => {
    await openSettings();
    await take('a', -3);
    expect([tagOf('a'), plain(status('a'))]).toEqual(['Only this one', 'Let go: only this one']);
    await drop();
    expect(layout()).toBe('a|cb');
    await until(note);
    expect(note()).toStartWith('Claude uses only a•••.');
  });

  test('below the last: not for now, and it can get a day to come back', async () => {
    await openSettings();
    await take('c', 3);
    expect([tagOf('c'), layout()]).toEqual(['Not for now', 'ab|c']);
    expect(plain(status('c'))).toBe('Let go: 1 session moves');
    await drop();
    await until(note);
    expect(layout()).toBe('ab|c');
    expect(button('Leave out until Fri 16:00')).toBeTruthy();
  });

  test('the only one, below the last: its sessions have nowhere to move', async () => {
    await openSettings();
    await take('a', -3);
    await drop();
    await until(note);
    await take('a', 3);
    expect([layout(), plain(status('a'))]).toEqual(['|cab', 'Let go: not for now']);
    await point('pointercancel', window, 0);
  });

  const signedOut = { read_failure: 'refused', read_status: 401 };
  const spent = { windows: [windowOf('7d', 54, '28T09:00'), windowOf('5h', 0, '23T22:30')] };
  const lentBoth = lend(worldWith([a, b, c]), without('bc'), ['acc_b', 'acc_c'], TONIGHT, NOW);
  test.each([
    ['nobody that is left can serve', PLAIN, 'a', { b: signedOut, c: signedOut }, 'not for now'],
    ['one that is left can serve', PLAIN, 'a', { b: signedOut }, '1 session moves'],
    ['it takes over itself', PLAIN_OTHERS, 'a', { b: signedOut, c: signedOut }, 'not for now'],
    ['it is lent beside another', lentBoth, 'b', { a: spent }, '1 session moves'],
    ['it fills in beside another', without('bc', 'others'), 'b', { a: spent }, '1 session moves'],
  ])('below the last while %s', async (_, policy, name, more, says) => {
    proxy.more = more;
    elsewhere(policy);
    await openSettings();
    await take(name, 3);
    expect(layout().split('|')[1]).toContain(name);
    expect(plain(status(name))).toBe(`Let go: ${says}`);
    await point('pointercancel', window, 0);
  });

  test('manual order can reverse two blocked accounts sorted by their return times', async () => {
    proxy.claude = ['a', 'b'];
    proxy.more.a = { windows: [windowOf('7d', 0, '28T09:00')] };
    proxy.more.b = { windows: [windowOf('7d', 0, '25T09:00')] };
    await openSettings();
    expect(layout()).toBe('ba|');
    await keyOn(cover('a'), 'ArrowUp');
    await until(() => proxy.writes.length > 0);
    expect(proxy.writes[0].account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_a', 'acc_b'],
    });
    expect(layout()).toBe('ab|');
  });

  test('by key: up and down, first and last, and the focus stays on the row', async () => {
    await openSettings();
    await run(() => cover('a').focus());
    for (const [key, then] of [
      ['ArrowUp', 'acb|'],
      ['ArrowDown', 'cab|'],
      ['End', 'cba|'],
      ['Home', 'acb|'],
    ]) {
      expect(await keyOn(cover('a'), key)).toBe(true);
      expect(layout()).toBe(then);
      expect(focused()).toStartWith('a•••');
    }
  });

  test('while none is in use, the plate says what to do with it', async () => {
    elsewhere(without('abc'));
    await openSettings();
    await take('a', 0.3);
    expect(plain(part().querySelector('.none p')!)).toBe(
      'Claude has stoppedDrag an account here to go on'
    );
    await point('pointercancel', window, 0);
  });
});

describe('the switch', () => {
  test('off, then until its weekly reset: one step, and one Undo for both', async () => {
    await openSettings();
    await press(toggle('a'));
    expect(layout()).toBe('cb|a');
    expect(toggle('a').getAttribute('aria-checked')).toBe('false');
    await until(() => button('Leave out until Mon 09:00'));
    await press(button('Leave out until Mon 09:00'));
    await until(() => note().includes('comes back by itself'));
    expect(button(/^Leave out until/)).toBeUndefined();
    expect(proxy.file.accounts_in_use!.claude.accounts.acc_a).toEqual({
      in_use: false,
      back_at: '2026-12-28T09:00:00Z',
    });
    await press(button('Undo'));
    await until(() => note().startsWith('Undone.'));
    expect([layout(), proxy.file]).toEqual(['cab|', PLAIN]);
  });

  test('of one that is lent or fills in: a press keeps it in use for good', async () => {
    const spent = { windows: [windowOf('7d', 54, '28T09:00'), windowOf('5h', 0, '23T22:30')] };
    const all = worldWith([a, b, c]);
    for (const policy of [
      lend(all, without('bc'), ['acc_b'], TONIGHT, NOW),
      without('bc', 'others'),
    ]) {
      proxy.more = { a: spent };
      elsewhere(policy);
      await openSettings();
      expect(layout().split('|')[0]).toContain('b');
      expect(toggle('b').getAttribute('aria-checked')).toBe('false');
      const before = proxy.writes.length;
      await press(toggle('b'));
      expect(toggle('b').getAttribute('aria-checked')).toBe('true');
      await until(() => proxy.writes.length > before);
      const { accounts } = proxy.writes[before].accounts_in_use!.claude;
      expect(accounts.acc_b).toEqual({ in_use: true });
    }
  });

  test('on again', async () => {
    elsewhere(without('a'));
    await openSettings();
    await press(toggle('a'));
    expect(layout()).toBe('cab|');
  });

  test('a second press at once on the row that came there is not meant for it', async () => {
    await openSettings();
    const click = (name: string, x: number) =>
      run(
        () =>
          void toggle(name).dispatchEvent(
            new MouseEvent('click', { bubbles: true, detail: 1, clientX: x, clientY: 340 })
          )
      );
    await click('c', 280);
    expect(layout()).toBe('ab|c');
    await click('a', 282);
    expect(layout()).toBe('ab|c');
    // Somewhere else it counts.
    await click('a', 200);
    expect(layout()).toBe('b|ca');
  });

  test('"Use all" and the rule for when all have run out', async () => {
    elsewhere(without('ab'));
    await openSettings();
    const out = part().querySelector<HTMLElement>('[data-out]')!;
    await press(out);
    expect([...dialog()!.querySelectorAll('.item')].map(plain)).toEqual([
      'Stay off',
      'Take over until one is back',
    ]);
    expect(focused()).toBe('Stay off');
    await press(button('Take over until one is back'));
    await until(() => proxy.writes.length);
    expect(proxy.writes[0].accounts_in_use!.claude.when_used_up).toBe('others');
    await until(() => !dialog());
    await press(button('Use all', part()));
    expect([layout(), focused()]).toEqual(['cab|', 'Claude']);
  });

  test('the order menu: his own order starts as the one that is shown', async () => {
    await openSettings();
    await press(button('Order for Claude: Soonest weekly reset'));
    expect([...dialog()!.querySelectorAll('.item')].map(plain)).toEqual([
      'Soonest weekly reset',
      'Most quota left first',
      'My own order',
    ]);
    await press(button('My own order'));
    await until(() => proxy.writes.length);
    expect(proxy.writes[0].account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_c', 'acc_a', 'acc_b'],
    });
    await until(() => !dialog());
    await wait(20);
    expect(focused()).toBe('Order for Claude: My own order');
  });
});

describe('a change that would stop a provider', () => {
  const lastOff = async () => {
    elsewhere(without('ab'));
    await openSettings();
    await press(toggle('c'));
  };
  test('asks first; no leaves everything as it was', async () => {
    await lastOff();
    expect(plain(dialog()!)).toBe(
      'Claude will stopAll accounts are off. New messages will fail and say why.' +
        'Leave it as it isStop Claude'
    );
    expect(focused()).toBe('Leave it as it is');
    await press(button('Leave it as it is'));
    await until(() => !dialog());
    await wait(20);
    expect([layout(), proxy.writes, focused()]).toEqual(['c|ab', [], 'Use c•••']);
  });

  test('yes stops it, and Undo brings it back', async () => {
    await lastOff();
    await press(button('Stop Claude'));
    await until(note);
    expect([layout(), note()]).toEqual(['|cab', 'Claude has stopped: all accounts are off.']);
    await press(button('Undo'));
    await until(() => layout() === 'c|ab');
  });

  test('says who comes back first, and when another page has done its part', async () => {
    elsewhere(comeBack(worldWith([a, b, c]), without('ab'), 'acc_b', FRIDAY, NOW));
    await openSettings();
    await press(toggle('c'));
    expect(plain(dialog()!.querySelector('p')!)).toBe(
      'All accounts are off. New messages will fail and say why. b••• is back Fri, 12/25, 16:00.'
    );
  });

  test('when paying would start with it, that is the question', async () => {
    const extra_usage = {
      state: 'fresh',
      enabled: 'on',
      reason_code: 'extra_usage_some_left',
      amounts: { monthly_limit: 5000, used: 1240, left: 3760, currency: 'USD' },
    };
    proxy.more.a = {
      windows: [windowOf('7d', 54, '28T09:00'), windowOf('5h', 0, '23T22:30')],
      extra_usage,
    };
    elsewhere({ ...without('b'), claude_extra_usage: [rule('a')] });
    await openSettings();
    await press(toggle('c'));
    expect(plain(dialog()!)).toBe(
      'a••• will pay for Fable 5.2No account will be left to use. ' +
        'New messages to other Claude models will fail and say why.Leave it as it isGo on and pay'
    );
  });
});

describe('what cannot be shown', () => {
  test('a choice that could not be read: the first change writes a whole new one', async () => {
    // b is off in the file, beside a name that is none: the plugin reads no half of a choice.
    proxy.file = { ...without('b'), idle_poll_minutes: 25 };
    proxy.file.accounts_in_use!.claude.accounts['b@example.com'] = { in_use: false };
    proxy.rejection = { path: 'policy.accounts_in_use.claude.accounts', code: 'invalid_name' };
    proxy.untaken = proxy.unread = true;
    await openSettings();
    expect(plain(document.querySelector('.trouble')!)).toStartWith('Your choice of accounts');
    expect(layout()).toBe('cab|');
    await press(toggle('a'));
    await until(() => proxy.writes.length);
    expect(proxy.writes[0].accounts_in_use!.claude).toEqual({
      accounts: { acc_a: { in_use: false }, acc_b: { in_use: true }, acc_c: { in_use: true } },
      when_used_up: 'stop',
    });
    expect(proxy.writes[0].idle_poll_minutes).toBe(25);
    await until(() => !document.querySelector('.trouble'));
    expect([layout(), proxy.running]).toEqual(['cb|a', proxy.writes[0]]);
  });

  test('a start with a misspelled name in the file: no press writes over its other settings', async () => {
    const mine = { ...without('b'), idle_poll_minutes: 25 };
    const file = { ...mine, reminder_percent: 5 };
    // The shipped settings run with the file's choice, and the page is not told what else it holds.
    Object.assign(proxy, { file, running: without('b'), untaken: true });
    proxy.rejection = { path: 'policy', code: 'unknown_field' };
    await openSettings();
    const why = 'Holds a name Quota Pilot does not know.';
    const refused = () => note().includes(why);
    // The strip above the accounts says it, so the message does not say it too.
    expect([plain(document.querySelector('.trouble')).includes(why), note()]).toEqual([true, '']);
    await press(toggle('b'));
    await until(() => layout() === 'ca|b' && refused());
    expect([proxy.writes, proxy.file]).toEqual([[], file]);
    expect(button('Undo')).toBeUndefined();
    // Once the name is corrected, the same press counts and keeps the rest.
    elsewhere(mine);
    await openSettings();
    await press(toggle('b'));
    await until(() => proxy.running === proxy.writes[0]);
    expect([layout(), proxy.writes[0].idle_poll_minutes]).toEqual(['cab|', 25]);
  });

  describe('a file that holds something the page cannot show', () => {
    const strip = () => document.querySelector<HTMLElement>('.trouble');
    const text = () => plain(dialog()!.querySelector('p'));
    const KEEPS =
      'The settings file holds something this page cannot show. Repairing replaces all Quota ' +
      'Pilot settings in the file with the ones shown here, and the rest is lost.';
    /** `mine` runs since it was accepted; then a hand wrote a name into the file. */
    const misspelled = (mine: Policy) => {
      const file = { ...mine, idle_poll_minutes: 45, reminder_percent: 5 };
      Object.assign(proxy, { file, running: mine, load: 2 });
      proxy.rejection = { path: 'policy', code: 'unknown_field' };
      return file;
    };
    /** Opens the question of the strip and answers it. */
    const answer = async (name: string) => {
      await press(button('Repair settings', strip()!));
      expect([named(dialog()!), focused()]).toEqual(['Repair settings', 'Leave it as it is']);
      await press(button(name, dialog()!));
      await until(() => !dialog());
    };

    test('after one that was accepted: no change is written over it', async () => {
      const file = misspelled(without('b'));
      await openSettings();
      expect(document.querySelectorAll('.trouble')).toHaveLength(1);
      expect(plain(strip())).toBe(
        'Rejected. Previous settings still active.' +
          'Plugin settings · Holds a name Quota Pilot does not know. ' +
          'Remove it or correct its spelling.Repair settings'
      );
      expect(note()).toBe('');
      await press(toggle('b'));
      await until(() => note().startsWith('Rejected.'));
      expect([layout(), proxy.writes, proxy.file]).toEqual(['ca|b', [], file]);
      expect(strip()).toBeTruthy();
    });

    test('a no writes nothing, a yes writes what the page shows, once', async () => {
      const mine = without('b');
      const file = misspelled(mine);
      await openSettings();
      await answer('Leave it as it is');
      await until(() => focused() === 'Repair settings');
      await wait(100);
      expect([proxy.writes, proxy.file]).toEqual([[], file]);
      await answer('Repair settings');
      await until(() => !strip());
      expect([proxy.writes, proxy.running, layout()]).toEqual([[mine], mine, 'ca|b']);
      await until(() => focused() === 'Settings');
      expect(note()).toBe('');
      // From here on a change counts again.
      await press(toggle('b'));
      await until(() => proxy.writes.length === 2 && note().includes('b•••'));
      expect(layout()).toBe('cab|');
    });

    test('at a start that accepted no file: the same strip and the same way out', async () => {
      misspelled(without('b'));
      proxy.untaken = true;
      await openSettings();
      await answer('Repair settings');
      await until(() => !strip());
      expect([proxy.writes, layout()]).toEqual([[without('b')], 'ca|b']);
    });

    test('with a choice that could not be read either: one strip for both', async () => {
      misspelled(PLAIN);
      proxy.untaken = proxy.unread = true;
      await openSettings();
      expect(document.querySelectorAll('.trouble')).toHaveLength(1);
      expect(plain(strip())).toBe(
        'Your choice of accounts could not be read. Every account is used now.' +
          'Rejected. Previous settings still active. ' +
          'Plugin settings · Holds a name Quota Pilot does not know. ' +
          'Remove it or correct its spelling.Repair settings'
      );
    });

    test('the question names extra usage only when somebody is allowed to pay', async () => {
      const none = { ...rule('a'), manual: false, automatic: false };
      misspelled({ ...PLAIN, claude_extra_usage: [none] });
      await openSettings();
      await press(button('Repair settings'));
      expect(text()).toBe(KEEPS);
      misspelled({ ...PLAIN, claude_extra_usage: [rule('a')] });
      await openSettings();
      await press(button('Repair settings'));
      expect(text()).toBe(`${KEEPS}Your permissions for extra usage count again after that.`);
    });

    test('repair waits for the first account list, even an empty one', async () => {
      misspelled(PLAIN);
      proxy.snapshotStatus = 503;
      await openPage();
      await until(() => button('Retry'));
      expect(!!button('Repair settings')).toBe(false);
      [proxy.snapshotStatus, proxy.claude, proxy.codex] = [200, [], []];
      await press(button('Retry'));
      await until(() => button('Repair settings'));
    });

    test('corrected by hand under the open question: both go, the focus stays', async () => {
      misspelled(PLAIN);
      await openSettings();
      await press(button('Repair settings'));
      elsewhere(PLAIN);
      await run(() => void document.dispatchEvent(new Event('visibilitychange')));
      await until(() => !strip());
      expect([dialog(), proxy.writes]).toEqual([null, []]);
      await until(() => focused() === 'Settings');
    });

    test('a repair that fails says so on another view too, and Try again repeats it', async () => {
      misspelled(PLAIN);
      proxy.fates = ['failing'];
      proxy.slow = 30;
      await openSettings();
      await answer('Repair settings');
      await press(document.getElementById('view-usage')!);
      await until(() => button('Try again'));
      expect(proxy.writes).toEqual([]);
      await press(button('Try again'));
      await until(() => proxy.running === proxy.writes[0]);
      expect(proxy.writes).toEqual([PLAIN]);
      await until(() => !button('Try again'));
    });
  });

  test('loading, then failing, then there after Retry', async () => {
    Object.assign(proxy, { status: 503, slow: 40 });
    await openPage();
    expect(plain(document.querySelector('section .muted'))).toBe('Reading settings…');
    await until(() => button('Retry'));
    const said = plain(document.querySelector('[role="alert"]'));
    expect(said).toBe('Couldn’t read settingsService unavailableRetry');
    expect(document.querySelector('input[type="search"]')).toBeNull();
    // One that fails again keeps the button, and the focus on it.
    const asked = proxy.asked.length;
    await press(button('Retry'));
    await until(() => proxy.asked.length > asked);
    await wait(100);
    expect(focused()).toBe('Retry');
    proxy.status = 200;
    await press(button('Retry'));
    await until(() => document.querySelector('input[type="search"]'));
    // A single retry restores both the saved settings and the account list.
    expect(!!button('Retry')).toBe(false);
    expect(part()).toBeTruthy();
    await until(() => focused() === 'Settings');
  });

  test('paid usage waits for a full reading and survives a failed refresh', async () => {
    const paid = () => document.querySelector('[data-part="extra"] [role="switch"]');
    elsewhere({ ...PLAIN, claude_extra_usage: [rule('a')] });
    proxy.snapshotStatus = 503;
    await openPage();
    await until(() => button('Retry'));
    expect(plain(document.querySelector('section[aria-label="Settings"]'))).toBe(
      'Couldn’t read settingsService unavailableRetry'
    );
    expect(!!document.querySelector('[data-part], input[type="search"]')).toBe(false);
    proxy.snapshotStatus = 200;
    await press(button('Retry'));
    await until(() => part());
    expect(layout()).toBe('cab|');
    expect(paid()?.getAttribute('aria-checked')).toBe('true');
    await until(() => focused() === 'Settings');

    proxy.snapshotStatus = 503;
    await run(() => void document.dispatchEvent(new Event('visibilitychange')));
    await until(() => button('Retry'));
    expect(document.body.textContent).toContain('Last reading · Service unavailable');
    expect(paid()?.getAttribute('aria-checked')).toBe('true');
    expect(proxy.writes).toEqual([]);
  });

  test('a Usage snapshot does not supply the full reading needed to search Settings', async () => {
    await openPage('usage');
    await until(() => document.body.textContent!.includes('Updated'));
    proxy.snapshotStatus = 503;
    await press(document.getElementById('view-settings')!);
    await until(() => button('Retry'));
    expect(plain(document.querySelector('[role="alert"]'))).toStartWith('Couldn’t read settings');
    expect(document.querySelector('[name="search"]')).toBeNull();
    proxy.snapshotStatus = 200;
    await press(button('Retry'));
    await until(() => focused() === 'Settings');
    await type(document.querySelector<HTMLInputElement>('[name="search"]')!, 'a•••');
    await until(() => document.querySelector('section ul li'));
    expect(!!button('Retry')).toBe(false);
  });

  test('a provider that goes away with the focus in it leaves it on the page', async () => {
    await openSettings();
    await run(() => cover('e').focus());
    proxy.codex = [];
    await run(() => void document.dispatchEvent(new Event('visibilitychange')));
    await until(() => !part('codex'));
    await until(() => focused() === 'Settings');
  });

  test('no account at all: where to sign in', async () => {
    [proxy.claude, proxy.codex] = [[], []];
    await openSettings();
    expect(plain(document.querySelector('.empty')!)).toStartWith('No accounts yet');
  });
});
