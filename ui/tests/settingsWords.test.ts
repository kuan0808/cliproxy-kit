import { describe, expect, test } from 'bun:test';
import i18n from '@/i18n';
import locale from '@/i18n/locales/en.json';
import {
  comeBack,
  everyOne,
  forget,
  leave,
  lend,
  onlyThis,
  orderBy,
  turnOn,
  type AccountFacts,
  type Policy,
  type World,
} from '@/features/quota/accountChoice';
import {
  amountsText,
  effects,
  elseText,
  noteLines,
  paidText,
  turnText,
  unpaidText,
  voiceOf,
} from '@/features/quota/settingsWords';
import type { Clients } from '@/features/quota/hooks/usePayerSelectors';
import type { Note, NoteKind } from '@/features/quota/settingsStore';
import {
  account,
  EXTRA,
  FABLE,
  FRIDAY,
  NOW,
  OPUS,
  PLAIN,
  REMOVED,
  rule,
  SIGNED_OUT,
  SPENT,
  TONIGHT,
  without,
  worldWith,
} from './fixtures/accountChoice';
import { clientsOf, OTHER } from './fixtures/settingsDesk';

const voice = (language = 'en') => voiceOf(i18n.getFixedT(language), language, NOW);
const en = voice();
/** The times stay on one line with spaces that do not break, which nobody can read in a test. */
const plain = (text: string) => text.replace(/\u00a0/g, ' ').replace(/\u2060/g, '');

const [a, b, c] = ['a', 'b', 'c'].map((name) => account(name));
const three = [a, b, c];
const out = account('a', SPENT);
const outs = [out, b, c];
const names = (letters: string) => [...letters].map((x) => `acc_${x}`);
const own = (letters: string, p = PLAIN) => orderBy(p, 'claude', 'listed', names(letters));
const paying = (...rules: ReturnType<typeof rule>[]): Policy => ({
  ...PLAIN,
  claude_extra_usage: rules,
});
/** What the message says once the plugin runs `next`. */
const said = (accounts: AccountFacts[], base: Policy, next: Policy, w?: World) =>
  effects(en, w ?? worldWith(accounts, next), base, next, KEYS, NOW).map(({ text }) => plain(text));
const off = (accounts: AccountFacts[], p: Policy, letter: string, back: number | null = null) =>
  leave(worldWith(accounts), p, `acc_${letter}`, back, NOW);
const chain = (...steps: [string, string, ('auto' | 'ask')?][]): Policy => ({
  ...PLAIN,
  fallback_map: {
    [`claude:${FABLE}`]: steps.map(([provider, model, mode = 'auto']) => ({
      provider,
      model,
      mode,
    })),
  },
});
const w3 = worldWith(three);
const gone = account('x', { ...REMOVED, label: '' });
const extra = (name: string, more: Partial<AccountFacts> = {}) =>
  account(name, { extra: EXTRA, ...more });
const manual = { manual: true, automatic: false };
const other = rule('a', { payer_scope: OTHER });
const KEYS = clientsOf({ last: NOW }, { selector: OTHER, last: NOW });

const whenOut = 'When Fable 5.2 runs out';
type Case = [
  what: string,
  accounts: AccountFacts[],
  base: Policy,
  next: Policy,
  says: string[],
  world?: World,
];
const lentB = lend(worldWith(outs), without('bc'), ['acc_b'], TONIGHT, NOW);
const bFriday = comeBack(w3, PLAIN, 'acc_b', FRIDAY, NOW);
const withGone = own('xabc', without('x', 'stop', 'abcx'));
/** c••• signed in after b••• was left out. */
const waiting = without('b', 'stop', 'ab');
const reminded: Policy = { ...PLAIN, transfer: { mode: 'suggest', remind_below_percent: 20 } };
const both = [rule('a'), rule('a', { model: OPUS })];
const opus = chain(['claude', OPUS]);
const sized = { ...PLAIN, context_lengths: { [FABLE]: 200_000 } };
const noneElse = 'When a••• runs out, no other account takes over.';
const usesAc = 'Claude uses a•••, c•••. New sessions start on a•••.';
const usesAll = 'Claude uses a•••, b•••, c•••. New sessions start on a•••.';

const cases: Case[] = [
  // Who is used.
  ['one is left out', three, PLAIN, off(three, PLAIN, 'b'), [usesAc]],
  [
    'one is left out until a day',
    three,
    PLAIN,
    off(three, PLAIN, 'b', FRIDAY),
    [usesAc, 'b••• comes back by itself Fri, 12/25, 16:00.'],
  ],
  [
    'one is left out, and the plugin has not said where new sessions start',
    three,
    PLAIN,
    off(three, PLAIN, 'b'),
    ['b••• is not used until you turn it on.'],
    w3,
  ],
  ['one is in use again, likewise', three, without('b'), PLAIN, ['b••• stays in use.'], w3],
  [
    'no day to come back any more',
    three,
    bFriday,
    off(three, PLAIN, 'b'),
    ['b••• is not used until you turn it on.'],
  ],
  ['all', three, without('bc'), everyOne(without('bc'), 'claude'), [usesAll]],
  [
    'only one',
    three,
    PLAIN,
    onlyThis(w3, PLAIN, 'acc_a', NOW),
    ['Claude uses only a•••.', noneElse],
  ],
  [
    'only one, and another comes back on Friday',
    three,
    bFriday,
    onlyThis(w3, bFriday, 'acc_a', NOW),
    [
      'Claude uses only a•••.',
      'Until Fri, 12/25, 16:00, no other account takes over when a••• runs out.',
    ],
  ],
  [
    'only one, and the others take over',
    three,
    without('', 'others'),
    onlyThis(w3, without('', 'others'), 'acc_a', NOW),
    ['Claude uses only a•••.'],
  ],
  [
    'one session moves',
    [a, account('b', { sessions: 1 }), c],
    PLAIN,
    off(three, PLAIN, 'b'),
    [
      usesAc,
      '1 session on b••• moves with its next message. That message uses a little extra quota.',
    ],
  ],
  [
    'several sessions move',
    [a, account('b', { sessions: 3 }), c],
    PLAIN,
    off(three, PLAIN, 'b'),
    [
      usesAc,
      '3 sessions on b••• move with their next message. That message uses a little extra quota.',
    ],
  ],
  [
    'one is gone from the proxy',
    [...three, gone],
    withGone,
    forget(worldWith([...three, gone]), withGone, 'acc_x', NOW),
    ['Missing account is off the list.'],
  ],
  [
    'the last one that was off is in use, and one that waited is off',
    three,
    waiting,
    turnOn(w3, waiting, 'acc_b', NOW),
    [
      'Claude uses a•••, b•••. New sessions start on a•••.',
      'c••• is not used until you turn it on.',
    ],
  ],
  // Nobody, or others for them.
  [
    'all are off',
    three,
    without('bc'),
    without('abc'),
    ['Claude has stopped: all accounts are off.'],
  ],
  [
    'all are off until a day',
    three,
    without('bc'),
    comeBack(w3, without('bc'), 'acc_a', FRIDAY, NOW),
    ['Claude has stopped: all accounts are off.', 'a••• comes back by itself Fri, 12/25, 16:00.'],
  ],
  [
    'the last that can serve is left out',
    outs,
    without('c'),
    without('bc'),
    ['Claude has stopped: no account that is on can serve now.'],
  ],
  [
    'the last that can serve is left out, and another takes over',
    outs,
    without('c', 'others'),
    without('bc', 'others'),
    ['Claude goes on with b•••, c••• until a••• is back.'],
  ],
  [
    'the others take over',
    three,
    without('c'),
    without('c', 'others'),
    ['When all Claude accounts in use run out, the ones that are off take over.'],
  ],
  [
    'the others stay off',
    three,
    without('c', 'others'),
    without('c'),
    ['When all Claude accounts in use run out, the ones that are off stay off.'],
  ],
  [
    'the others take over at once',
    outs,
    without('bc'),
    without('bc', 'others'),
    [
      'Claude goes on with b•••, c••• until a••• is back.',
      'From now on this happens whenever no account in use can serve.',
    ],
  ],
  [
    'one takes over this once',
    outs,
    without('bc'),
    lentB,
    [
      'Claude uses b••• until 22:30, then a••• again.',
      'Only this once. After that, the ones that are off stay off.',
    ],
  ],
  [
    'one that took over stays',
    outs,
    lentB,
    turnOn(worldWith(outs), lentB, 'acc_b', NOW),
    ['b••• stays in use.'],
  ],
  // The order.
  [
    'by what is left',
    [b, a, c],
    PLAIN,
    orderBy(PLAIN, 'claude', 'most_left', []),
    [
      'New Claude sessions start on b•••, then a•••, c•••.',
      'The order is now “Most quota left first”.',
    ],
  ],
  [
    'his own',
    [c, a, b],
    PLAIN,
    own('cab'),
    ['New Claude sessions start on c•••, then a•••, b•••.', 'The order is now your own.'],
  ],
  [
    'his own, another way',
    [b, a, c],
    own('abc'),
    own('bac'),
    ['New Claude sessions start on b•••, then a•••, c•••.'],
  ],
  ['his own, and the plugin has not said so', three, own('abc'), own('bac'), ['Applied'], w3],
  // Replacement models.
  ['a replacement', three, PLAIN, opus, [`${whenOut}: switch to Opus 5.5.`]],
  [
    'two replacements',
    [...three, account('z', {}, 'codex')],
    PLAIN,
    chain(['claude', OPUS], ['codex', 'gpt-6.3-astra', 'ask']),
    [`${whenOut}: switch to Opus 5.5, or else ask first, then gpt-6.3-astra.`],
  ],
  [
    'a replacement nobody can serve is not promised',
    three,
    PLAIN,
    chain(['claude', OPUS], ['codex', 'gpt-6.3-astra', 'ask']),
    [`${whenOut}: switch to Opus 5.5.`],
  ],
  ['no replacement', three, opus, PLAIN, [`${whenOut}, requests stop.`]],
  [
    'a replacement after somebody who pays',
    [extra('a'), b, c],
    paying(rule('a')),
    { ...opus, claude_extra_usage: [rule('a')] },
    [
      'When all usable accounts run out of Fable 5.2, a••• pays by itself.',
      `${whenOut}: switch to Opus 5.5.`,
    ],
  ],
  [
    'Codex only by hand',
    three,
    PLAIN,
    { ...PLAIN, transfer: { mode: 'manual', remind_below_percent: 0 } },
    ['Switching to Codex: Only by hand.'],
  ],
  [
    'Codex off, and the reminder with it',
    three,
    reminded,
    { ...PLAIN, transfer: { mode: 'off', remind_below_percent: 0 } },
    ['Switching to Codex: Off.', 'No more reminder when quota is low.'],
  ],
  // Paying.
  [
    'one pays by itself',
    [extra('a'), b, c],
    PLAIN,
    paying(rule('a')),
    ['When all usable accounts run out of Fable 5.2, a••• pays by itself.'],
  ],
  [
    'a second one pays after it',
    [extra('a'), extra('b'), c],
    paying(rule('a')),
    paying(rule('a'), rule('b')),
    [
      'When all usable accounts run out of Fable 5.2, a••• pays by itself. When a••• reaches the monthly limit, b••• pays.',
    ],
  ],
  [
    'another one pays first',
    [extra('b'), extra('a'), c],
    own('abc', paying(rule('a'), rule('b'))),
    own('bac', paying(rule('a'), rule('b'))),
    [
      'New Claude sessions start on b•••, then a•••, c•••.',
      'b••• is now the first to pay for Fable 5.2.',
    ],
  ],
  [
    'one pays when he presses',
    [extra('a'), b, c],
    PLAIN,
    paying(rule('a', manual)),
    [`${whenOut}, it stops. Press “Prefer”, and a••• pays for the next message only.`],
  ],
  [
    'one pays when he presses, else the replacements',
    [extra('a'), b, c],
    opus,
    { ...opus, claude_extra_usage: [rule('a', manual)] },
    [
      `${whenOut}, the replacement models follow in their order. Press “Prefer”, and a••• pays for the next message only.`,
    ],
  ],
  [
    'one pays when he presses, else another by itself',
    [extra('a'), extra('b'), c],
    paying(rule('b')),
    paying(rule('b'), rule('a', manual)),
    [`${whenOut}, b••• pays by itself. Press “Prefer”, and a••• pays for the next message only.`],
  ],
  [
    'one pays for one client key, another for another key',
    [extra('a'), extra('b'), c],
    paying(other),
    paying(other, rule('b')),
    ['When all usable accounts run out of Fable 5.2, b••• pays by itself.'],
  ],
  [
    'one pays when he presses, another by itself for another key',
    [extra('a'), extra('b'), c],
    paying(other),
    paying(other, rule('b', manual)),
    [`${whenOut}, it stops. Press “Prefer”, and b••• pays for the next message only.`],
  ],
  [
    'one pays from now on for its client key, whoever pays for another key',
    [extra('a', SPENT), extra('b', SPENT)],
    paying(other),
    paying(other, rule('b')),
    ['b••• pays for Fable 5.2 from now on.'],
  ],
  [
    'the order changes, and each pays for a client key of its own as before',
    [extra('b'), extra('a'), c],
    own('abc', paying(other, rule('b'))),
    own('bac', paying(other, rule('b'))),
    ['New Claude sessions start on b•••, then a•••, c•••.'],
  ],
  [
    'another one pays first for both client keys, which is said once',
    [extra('b'), extra('a'), c],
    own('abc', paying(other, rule('a'), rule('b'), { ...other, account_reference: 'acc_b' })),
    own('bac', paying(other, rule('a'), rule('b'), { ...other, account_reference: 'acc_b' })),
    [
      'New Claude sessions start on b•••, then a•••, c•••.',
      'b••• is now the first to pay for Fable 5.2.',
    ],
  ],
  [
    'the replacements change, and each client key has a payer of its own before them',
    [extra('a'), extra('b'), c],
    paying(other, rule('b')),
    { ...opus, claude_extra_usage: [other, rule('b')] },
    [
      'When all usable accounts run out of Fable 5.2, a••• pays by itself.',
      'When all usable accounts run out of Fable 5.2, b••• pays by itself.',
      `${whenOut}: switch to Opus 5.5.`,
    ],
  ],
  [
    'the last that can serve is left out, and each client key has a payer of its own',
    [extra('a', SPENT), extra('b', SPENT), c],
    paying(other, rule('b')),
    { ...without('c'), claude_extra_usage: [other, rule('b')] },
    ['a••• pays for Fable 5.2 now, b••• pays for Fable 5.2 now. Other Claude models have stopped.'],
  ],
  [
    'every model is paid for, but not for the same client key',
    [extra('a', SPENT), extra('b', SPENT), c],
    paying(other, rule('b', { model: OPUS })),
    { ...without('c'), claude_extra_usage: [other, rule('b', { model: OPUS })] },
    ['a••• pays for Fable 5.2 now, b••• pays for Opus 5.5 now. Other Claude models have stopped.'],
  ],
  [
    'one pays for one model for both client keys, which is said once',
    [extra('a', SPENT), extra('b', SPENT), c],
    paying(other, rule('a')),
    { ...without('c'), claude_extra_usage: [other, rule('a')] },
    ['a••• pays for Fable 5.2 now. Other Claude models have stopped.'],
  ],
  [
    'one pays from now on',
    [extra('a', SPENT)],
    PLAIN,
    paying(rule('a')),
    ['a••• pays for Fable 5.2 from now on.'],
  ],
  [
    'one pays no longer',
    [extra('a'), b, c],
    paying(rule('a')),
    PLAIN,
    ['a••• no longer pays for Fable 5.2.'],
  ],
  [
    'one that is off may pay',
    [extra('a'), b, c],
    without('a'),
    { ...without('a'), claude_extra_usage: [rule('a')] },
    ['a••• is off and does not pay.'],
  ],
  [
    'one that pays is left out',
    [extra('a'), b, c],
    paying(rule('a')),
    off(three, paying(rule('a')), 'a'),
    ['Claude uses b•••, c•••. New sessions start on b•••.', 'a••• does not pay while it is off.'],
  ],
  [
    'one that pays by itself is back',
    [extra('a'), b, c],
    { ...without('a'), claude_extra_usage: [rule('a')] },
    paying(rule('a')),
    [usesAll, 'a••• is on and pays by itself again when Fable 5.2 runs out.'],
  ],
  [
    'one that pays when he presses is back',
    [extra('a'), b, c],
    { ...without('a'), claude_extra_usage: [rule('a', manual)] },
    paying(rule('a', manual)),
    [usesAll, 'a••• is on and can pay again when you press “Prefer”.'],
  ],
  [
    'the last that can serve is left out, and one model is paid for',
    [extra('a', SPENT), b],
    { ...without('', 'stop', 'ab'), claude_extra_usage: [rule('a')] },
    { ...without('b', 'stop', 'ab'), claude_extra_usage: [rule('a')] },
    ['a••• pays for Fable 5.2 now. Other Claude models have stopped.'],
  ],
  [
    'the last that can serve is left out, and every model is paid for',
    [extra('a', SPENT), b],
    paying(...both),
    { ...without('b', 'stop', 'ab'), claude_extra_usage: both },
    ['a••• pays for Fable 5.2, Opus 5.5 now.'],
  ],
  // Numbers.
  [
    'a number',
    three,
    PLAIN,
    { ...PLAIN, idle_poll_minutes: 20 },
    ['Read quota every: 20 minutes.'],
  ],
  [
    'two numbers',
    three,
    PLAIN,
    { ...PLAIN, idle_poll_minutes: 20, min_five_hour_left_percent: 5 },
    ['2 numbers changed.'],
  ],
  [
    'a reminder',
    three,
    PLAIN,
    reminded,
    ['You are reminded when every account has less than 20% left.'],
  ],
  ['no reminder', three, reminded, PLAIN, ['No more reminder when quota is low.']],
  ['a context size', three, PLAIN, sized, ['Context size of Fable 5.2: 200,000 tokens.']],
  ['the built-in context size', three, sized, PLAIN, ['Context size of Fable 5.2: Built in.']],
  ['nothing', three, PLAIN, PLAIN, ['Same as before.']],
];

describe('what a change did', () => {
  for (const [what, accounts, base, next, says, world] of cases)
    test(what, () => expect(said(accounts, base, next, world)).toEqual(says));

  test('every sentence there is has a case', () => {
    const all = cases.flatMap(([, , , , says]) => says).join('\n');
    const missing = Object.entries(locale.quota_choice).filter(([key, text]) => {
      if (!key.startsWith('eff_')) return false;
      const parts = text.split(/\{\{\w+\}\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      return !new RegExp(parts.join('.+')).test(all);
    });
    expect(missing).toEqual([]);
  });

  test('a stop is red, and nothing else is', () => {
    const tones = (base: Policy, next: Policy) =>
      effects(en, worldWith(three, next), base, next, KEYS, NOW).map(({ tone }) => tone);
    expect(tones(PLAIN, without('abc'))).toEqual(['stop']);
    expect(tones(PLAIN, without('b'))).toEqual([undefined]);
  });
});

describe('about paying', () => {
  const w = worldWith([
    extra('a'),
    extra('b', SIGNED_OUT),
    extra('c', { cannot: { why: 'disabled', until: null } }),
    extra('d', { extra: { ...EXTRA, on: false } }),
    extra('e', { extra: { ...EXTRA, spent: true, used: 5000 } }),
    extra('f'),
    extra('g'),
  ]);
  const unpaid = (p: Policy, letters: string, world = w) =>
    unpaidText(en, world, p, names(letters), NOW).map(plain);

  test('why somebody does not pay', () => {
    expect(unpaid(PLAIN, 'a')).toEqual([]);
    expect(unpaid(PLAIN, 'bcde')).toEqual([
      'b••• is signed out and does not pay',
      'c••• is off on the proxy and does not pay',
      'd••• has no extra usage and does not pay',
      'e••• has reached its monthly limit and does not pay',
    ]);
  });

  test('the same reason is one sentence', () => {
    const none = without('afg', 'stop', 'abcdefg');
    expect(unpaid(none, 'afa')).toEqual(['a•••, f••• are off and do not pay']);
    const back = comeBack(w, comeBack(w, none, 'acc_a', FRIDAY, NOW), 'acc_f', FRIDAY, NOW);
    expect(unpaid(back, 'afg')).toEqual([
      'a•••, f••• are off and do not pay until Fri, 12/25, 16:00',
      'g••• is off and does not pay',
    ]);
  });

  test('one that only takes over does not pay', () => {
    const lender = worldWith([out, extra('b'), c]);
    expect(unpaid(lentB, 'b', lender)).toEqual(['b••• only takes over for now and does not pay']);
  });

  test('the monthly limit', () => {
    expect(plain(amountsText(en, w, PLAIN, 'acc_a'))).toBe(
      'Monthly limit USD 50.00, used USD 12.40'
    );
    expect(amountsText(en, w, PLAIN, 'acc_d')).toBe(
      'Extra usage is off at Claude, so it cannot pay'
    );
    expect(amountsText(en, w3, PLAIN, 'acc_a')).toBe('');
    const open = worldWith([extra('a', { extra: { ...EXTRA, limit: null } })]);
    expect(amountsText(en, open, PLAIN, 'acc_a')).toBe('');
  });

  test('what happens else, whose turn it is, and who pays now', () => {
    expect(elseText(en, w, PLAIN, FABLE, NOW)).toBe('it stops');
    expect(elseText(en, w, opus, FABLE, NOW)).toBe('the replacement models follow in their order');
    expect(elseText(en, w, paying(rule('a')), FABLE, NOW)).toBe('a••• pays by itself');
    const any = { ...PLAIN, fallback_map: { 'claude:*': opus.fallback_map[`claude:${FABLE}`] } };
    expect(elseText(en, w, any, FABLE, NOW)).toBe('the replacement models follow in their order');

    expect(turnText(en, w, paying(rule('a')), FABLE, NOW)).toBe('');
    expect(turnText(en, w, paying(rule('g'), rule('f'), rule('a')), FABLE, NOW)).toBe(
      ' When a••• reaches the monthly limit, f•••, g••• pays.'
    );

    expect(paidText(en, w, paying(rule('a')), NOW)).toEqual([]);
    expect(paidText(en, worldWith([extra('a', SPENT)]), paying(...both), NOW)).toEqual([
      'a••• pays for Fable 5.2, Opus 5.5 now',
    ]);
  });
});

describe('the message', () => {
  const people = [account('a', { sessions: 1 }), b, c];
  const next = off(people, PLAIN, 'a', FRIDAY);
  const note = (kind: NoteKind, more: Partial<Note> = {}): Note => ({
    id: 1,
    kind,
    from: PLAIN,
    to: next,
    world: worldWith(people, next),
    offers: null,
    ...more,
  });
  const lines = (n: Note, v = en) =>
    noteLines(v, n, null, KEYS, NOW).map(({ text }) => plain(text));
  const what = [
    'Claude uses b•••, c•••. New sessions start on b•••.',
    'a••• comes back by itself Fri, 12/25, 16:00.',
    '1 session on a••• moves with its next message. That message uses a little extra quota.',
  ];

  test('in Traditional Chinese, without a stray space', () => {
    expect(lines(note('done'), voice('zh-TW'))).toEqual([
      'Claude 用 b•••、c•••，新對話優先用 b•••。',
      'a••• 在 12/25（週五）16:00 自動恢復。',
      'a••• 上有 1 個對話，下一則訊息會換帳號，那一則會多用一點額度。',
    ]);
    // A model that stands for others has a Chinese name, which would leave spaces around it.
    const steps = opus.fallback_map[`claude:${FABLE}`];
    const all = { ...PLAIN, fallback_map: { 'claude:*': steps } };
    const [line] = lines(note('done', { to: all, world: worldWith(people, all) }), voice('zh-TW'));
    expect(line).toMatch(/用完時，自動換 Opus 5\.5。$/);
    expect(line).not.toMatch(/[\u4e00-\u9fff，。、] +[\u4e00-\u9fff]/);
  });

  test('says first what is special about it, and never more than four lines', () => {
    expect(lines(note('done'))).toEqual(what);
    expect(lines(note('undone'))).toEqual(['Undone.', ...what]);
    expect(lines(note('elsewhere'))).toEqual([
      'Another page changed something too. Together:',
      ...what,
    ]);
    expect(lines(note('undone', { stay: 'free' }))).toEqual([
      'Undone.',
      'Paying stays off.',
      ...what.slice(0, 2),
    ]);
    expect(lines(note('unpaid', { stay: 'paid' }))).toEqual(['Paying stays as it is.']);
  });

  test('claims nothing about accounts it does not know', () => {
    expect(lines(note('done', { world: null }))).toEqual(['Applied']);
    expect(lines(note('back', { world: null }))).toEqual([]);
  });

  test('somebody is back', () => {
    const back = { reference: 'acc_a', at: NOW - 60_000 };
    expect(lines(note('back', { back }))).toEqual(['a••• is in use again since 20:04.']);
  });

  test('only a write that did not happen says that nothing was changed', () => {
    const kinds: NoteKind[] = [
      'failed',
      'not_saved',
      'refused',
      'conflict',
      'unconfirmed',
      'other_server',
    ];
    const words = kinds.map((kind) => lines(note(kind)).join());
    expect(words[0]).toBe('The proxy did not answer. Nothing was changed.');
    for (const text of words.slice(3)) expect(text).not.toMatch(/nothing was changed/i);
    expect(new Set(words).size).toBe(kinds.length);
    expect(words[3]).toBe(
      'The settings were changed somewhere else at the same moment, so this change was not saved. Try again.'
    );
    // Every message is there in every language.
    for (const language of ['en', 'zh-TW', 'zh-CN', 'ru'])
      for (const kind of kinds)
        expect(lines(note(kind), voice(language)).join()).not.toMatch(/^$|quota_/);
  });

  test('a refused change names the setting', () => {
    const problem = { path: 'policy.idle_poll_minutes', code: 'out_of_range' };
    const [text] = lines(note('rejected', { problem }));
    expect(text).toContain('Read quota every');
  });
});

describe('a permission whose client key is gone', () => {
  const says = (accounts: AccountFacts[], base: Policy, next: Policy, clients: Clients) =>
    effects(en, worldWith(accounts, next), base, next, clients, NOW).map((l) => plain(l.text));
  const [ONLY_OTHER, UNREAD] = [
    clientsOf({ selector: OTHER, last: NOW }),
    { status: 'unread', retry: () => {} } as Clients,
  ];

  test('is not said to pay when the last account that serves goes', () => {
    const accounts = [extra('a', SPENT), extra('b', SPENT), c];
    const [base, next] = [paying(rule('a')), { ...without('c'), claude_extra_usage: [rule('a')] }];
    expect(says(accounts, base, next, ONLY_OTHER).join(' ')).not.toContain('pays');
    // An unread list says nothing about any client key.
    expect(says(accounts, base, next, UNREAD).join(' ')).toContain('a••• pays for Fable 5.2 now');
  });

  test('is not said to pay before the replacements, nor when its account is back', () => {
    const base = { ...without('a'), claude_extra_usage: [rule('a')] };
    const next = { ...chain(['claude', OPUS]), claude_extra_usage: [rule('a')] };
    const accounts = [extra('a'), b, c];
    expect(says(accounts, base, next, ONLY_OTHER).join(' ')).not.toContain('pays');
    expect(says(accounts, base, next, KEYS).join(' ')).toContain('a••• pays by itself');
  });

  test('is still said to have ended', () => {
    expect(says([extra('a'), b, c], paying(rule('a')), PLAIN, ONLY_OTHER)).toEqual([
      'a••• no longer pays for Fable 5.2.',
    ]);
  });
});

describe('a step whose context size nobody knows is where the plugin stops', () => {
  const HOUSE = 'house-coder';
  const accounts = [...three, account('z', {}, 'codex')];
  const world = (sizes?: Record<string, number>): World => ({
    ...worldWith(accounts),
    models: { claude: [FABLE, OPUS], codex: [HOUSE, 'gpt-6.3-astra'] },
    sizes,
  });
  const BUILT_IN = { [FABLE]: 1_000_000, [OPUS]: 1_000_000, 'gpt-6.3-astra': 272_000 };
  const path = chain(['codex', HOUSE, 'ask'], ['claude', OPUS]);
  const promised = `${whenOut}: ask first, then ${HOUSE}, or else switch to Opus 5.5.`;

  test.each<[string, World, Policy['context_lengths'], string, string]>([
    [
      'it is not promised, nor is what is behind it',
      world(BUILT_IN),
      {},
      `${whenOut}, requests stop.`,
      'it stops',
    ],
    [
      'with a size of his own it is promised',
      world(BUILT_IN),
      { [HOUSE]: 128_000 },
      promised,
      'the replacement models follow in their order',
    ],
    [
      'while the plugin tells no sizes it is promised',
      world(),
      {},
      promised,
      'the replacement models follow in their order',
    ],
  ])('%s', (_, w, context_lengths, message, otherwise) => {
    const next = { ...path, context_lengths };
    expect(said(accounts, { ...PLAIN, context_lengths }, next, w)).toEqual([message]);
    expect(elseText(en, w, next, FABLE, NOW)).toBe(otherwise);
  });

  test('what comes before it is still promised', () => {
    const next = chain(['claude', OPUS], ['codex', HOUSE, 'ask']);
    expect(said(accounts, PLAIN, next, world(BUILT_IN))).toEqual([
      `${whenOut}: switch to Opus 5.5.`,
    ]);
  });

  test('his size for the plain name counts for the name with a suffix', () => {
    const w = { ...world(BUILT_IN), models: { claude: [FABLE], codex: ['House-Coder[1m]'] } };
    const next = {
      ...chain(['codex', 'House-Coder[1m]', 'ask']),
      context_lengths: { [HOUSE]: 128_000 },
    };
    expect(elseText(en, w, next, FABLE, NOW)).toBe('the replacement models follow in their order');
  });
});
