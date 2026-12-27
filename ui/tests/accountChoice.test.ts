import { describe, expect, test } from 'bun:test';
import * as choice from '@/features/quota/accountChoice';
import type { AccountFacts, Policy, World } from '@/features/quota/accountChoice';
import type { QuotaPilotSnapshot } from '@/types';
import type { AccountUse } from '@/types/policy.gen';
import { normalizeQuotaPilotSnapshot } from '@/services/api/quotaPilot';
import {
  account,
  at,
  EXTRA,
  FABLE,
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
import { rawSnapshot } from './fixtures/quotaPilotSnapshot';
import moments from '../../plugin/core/testdata/accounts-in-use.json';

const abc = worldWith([account('a'), account('b'), account('c')]);
/** a••• has used up its 5 hours. */
const out = worldWith([account('a', SPENT), account('b'), account('c')]);
const uses = (p: Policy) => p.accounts_in_use?.claude?.accounts;
const letters = (accounts: AccountFacts[]) => accounts.map((a) => a.label[0]).join('');
const serve = (w: World, p: Policy, now = NOW) => choice.serving(w, p, 'claude', now);
const takers = (w: World, p: Policy, now = NOW) => letters(choice.takersOf(serve(w, p, now)));

// The plugin's own table of moments (plugin/core/accounts_test.go), so the page never says anything
// else than the plugin of who is in use, or until when.
test.each(moments)('as the plugin has it: $name', ({ entry, at: time, use, until }) => {
  const now = Date.parse(time);
  const accounts = { acc_a: { in_use: true }, acc_b: entry } as Record<string, AccountUse>;
  const p: Policy = {
    ...PLAIN,
    accounts_in_use: { claude: { accounts, when_used_up: 'others' } },
  };
  const [a, b, c] = abc.accounts;
  const standing = (one: AccountFacts) => choice.standing(p, one, now);
  // One the choice does not name waits, also after the other's time has come.
  const newcomer = entry.in_use ? 'on' : 'new';
  expect([a, b, c].map(standing)).toEqual(['on', use as choice.Use, newcomer]);
  expect(standing({ ...c, reference: '' })).toBe(newcomer);
  const ends = until ? Date.parse(until) : null;
  if (use !== 'lent') expect(choice.backAt(p, b, now)).toBe(ends);
  expect(choice.lentUntil(p, b, now)).toBe(use === 'lent' ? ends : null);
});

describe('what a press makes of the settings', () => {
  test('only this one: the others go off, a set time stays and a loan ends', () => {
    expect(uses(choice.onlyThis(abc, PLAIN, 'acc_a', NOW))).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: false },
      acc_c: { in_use: false },
    });
    const until = choice.leave(abc, PLAIN, 'acc_c', FRIDAY, NOW);
    const lent = choice.lend(abc, without('b'), ['acc_b'], TONIGHT, NOW);
    expect(uses(choice.onlyThis(abc, until, 'acc_a', NOW))!.acc_c).toEqual({
      in_use: false,
      back_at: '2026-12-25T16:00:00Z',
    });
    expect(uses(choice.onlyThis(abc, lent, 'acc_a', NOW))!.acc_b).toEqual({ in_use: false });
  });

  test('not for now: until a time that is fixed, or until he turns it on', () => {
    const until = choice.leave(abc, PLAIN, 'acc_c', FRIDAY, NOW);
    expect(uses(until)).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: true },
      acc_c: { in_use: false, back_at: '2026-12-25T16:00:00Z' },
    });
    expect(takers(abc, until)).toBe('ab');
    expect(takers(abc, until, FRIDAY)).toBe('abc');
    expect(uses(choice.leave(abc, PLAIN, 'acc_c', null, NOW))!.acc_c).toEqual({ in_use: false });
    // Never a second too early.
    const late = choice.leave(abc, PLAIN, 'acc_c', FRIDAY + 1, NOW);
    expect(uses(late)!.acc_c).toEqual({ in_use: false, back_at: '2026-12-25T16:00:01Z' });
  });

  test('turn on, and use all', () => {
    expect(uses(choice.turnOn(abc, without('bc'), 'acc_b', NOW))!.acc_b).toEqual({ in_use: true });
    expect(choice.everyOne(without('bc', 'others'), 'claude')).toEqual(PLAIN);
    // Codex keeps its own choice.
    const both = { ...without('b'), accounts_in_use: { ...without('b').accounts_in_use } };
    both.accounts_in_use.codex = { accounts: { acc_x: { in_use: false } }, when_used_up: 'stop' };
    expect(choice.everyOne(both, 'claude').accounts_in_use).toEqual({
      codex: both.accounts_in_use.codex,
    });
  });

  test('use others until a reset: off again after it; without a time from now on', () => {
    const lent = choice.lend(out, without('bc'), ['acc_b', 'acc_c'], TONIGHT, NOW);
    const until = { in_use: false, used_until: '2026-12-23T22:30:00Z' } as const;
    expect(uses(lent)).toEqual({ acc_a: { in_use: true }, acc_b: until, acc_c: until });
    expect(takers(out, lent)).toBe('bc');
    expect(takers(out, lent, TONIGHT)).toBe('a');
    const signedOut = worldWith([account('a', SIGNED_OUT), account('b'), account('c')]);
    const open = choice.lend(signedOut, without('bc'), ['acc_b'], null, NOW);
    expect(uses(open)!.acc_b).toEqual({ in_use: true });
    // "Keep using it": the loan becomes a choice.
    expect(uses(choice.turnOn(out, lent, 'acc_b', NOW))!.acc_b).toEqual({ in_use: true });
  });

  test('others take over when all in use run out', () => {
    const p = choice.setWhenUsedUp(abc, without('bc'), 'claude', 'others', NOW);
    expect(p.accounts_in_use!.claude!.when_used_up).toBe('others');
    expect(serve(out, p).state).toBe('filling');
    expect(takers(out, p)).toBe('bc');
    expect(takers(abc, p)).toBe('a');
    expect(serve(out, without('bc')).state).toBe('out');
  });

  test('dragged: his own order with every account in it, the ones left out last', () => {
    const p = choice.laidOut(abc, PLAIN, 'claude', ['acc_c', 'acc_a'], ['acc_b'], NOW);
    expect(p.account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_c', 'acc_a', 'acc_b'],
    });
    expect(uses(p)!.acc_b).toEqual({ in_use: false });
    expect(takers(abc, p)).toBe('ca');
    // Laid down where it would stand anyway, the order stays an automatic one.
    const same = choice.laidOut(abc, PLAIN, 'claude', ['acc_a', 'acc_b'], ['acc_c'], NOW);
    expect(same.account_order).toEqual({});
    // Dragged up from below, it is in use.
    const up = choice.laidOut(abc, without('bc'), 'claude', ['acc_b', 'acc_a'], ['acc_c'], NOW);
    expect(takers(abc, up)).toBe('ba');
  });

  test('removed from the list: out of the choice and out of his own order', () => {
    const p = choice.orderBy(without('bz', 'stop', 'abcz'), 'claude', 'listed', [
      'acc_z',
      'acc_b',
      'acc_a',
    ]);
    const w = worldWith([...abc.accounts, account('z', REMOVED)]);
    expect(letters(choice.accountsOf(w, p, 'claude'))).toBe('abcz');
    const next = choice.forget(w, p, 'acc_z', NOW);
    expect(Object.keys(uses(next)!)).toEqual(['acc_a', 'acc_b', 'acc_c']);
    expect(next.account_order.claude).toEqual({ by: 'listed', accounts: ['acc_b', 'acc_a'] });
    expect(letters(choice.accountsOf(w, next, 'claude'))).toBe('abc');
    expect(choice.waitingIn(w, without('b'), NOW)).toEqual([]);
  });

  test('a name the plugin does not list as gone: no account, and no press drops it', () => {
    const p = choice.orderBy(without('b', 'stop', 'abcz'), 'claude', 'listed', ['acc_z', 'acc_b']);
    expect(letters(choice.accountsOf(abc, p, 'claude'))).toBe('abc');
    const laid = choice.laidOut(abc, p, 'claude', ['acc_c', 'acc_a'], ['acc_b'], NOW);
    expect(laid.account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_c', 'acc_a', 'acc_b', 'acc_z'],
    });
    expect(uses(laid)!.acc_z).toEqual({ in_use: true });
    expect(uses(choice.leave(abc, p, 'acc_a', null, NOW))!.acc_z).toEqual({ in_use: true });
    // Whoever it is, "only this one" means it too.
    expect(uses(choice.onlyThis(abc, p, 'acc_a', NOW))!.acc_z).toEqual({ in_use: false });
  });

  test('no press changes the policy it was given', () => {
    const p = without('b', 'others');
    const text = JSON.stringify(p);
    choice.leave(out, p, 'acc_c', FRIDAY, NOW);
    choice.laidOut(out, p, 'claude', ['acc_c'], ['acc_a', 'acc_b'], NOW);
    choice.merge(out, PLAIN, p, without('c'), NOW);
    expect(JSON.stringify(p)).toBe(text);
  });
});

describe('special cases', () => {
  test('1: leaving out one that takes over ends the rule, and the others go on until the reset', () => {
    const p = choice.leave(out, without('bc', 'others'), 'acc_b', null, NOW);
    expect(p.accounts_in_use!.claude).toEqual({
      accounts: {
        acc_a: { in_use: true },
        acc_b: { in_use: false },
        acc_c: { in_use: false, used_until: '2026-12-23T22:30:00Z' },
      },
      when_used_up: 'stop',
    });
    expect(takers(out, p)).toBe('c');
    // The same when the rule would only now bring it back.
    const both = worldWith([account('a', SPENT), account('b'), account('c')]);
    expect(takers(both, choice.leave(both, without('c', 'others'), 'acc_b', null, NOW))).toBe('c');
    // Without a time there is no reset to wait for, so the other one is in use.
    const signedOut = worldWith([account('a', SIGNED_OUT), account('b'), account('c')]);
    const open = choice.leave(signedOut, without('bc', 'others'), 'acc_b', null, NOW);
    expect(uses(open)!.acc_c).toEqual({ in_use: true });
  });

  test('2: the last chosen one goes, and those that take over are the chosen ones', () => {
    const p = without('bc', 'others');
    const until = uses(choice.leave(out, p, 'acc_a', FRIDAY, NOW))!;
    expect(until.acc_a).toEqual({ in_use: false, back_at: '2026-12-25T16:00:00Z' });
    expect(until.acc_b).toEqual({ in_use: false, used_until: '2026-12-25T16:00:00Z' });
    const open = uses(choice.leave(out, p, 'acc_a', null, NOW))!;
    expect(open).toEqual({
      acc_a: { in_use: false },
      acc_b: { in_use: true },
      acc_c: { in_use: true },
    });
  });

  test('3: every account in use is no entry, except with a choice for later', () => {
    expect(choice.turnOn(abc, without('b'), 'acc_b', NOW)).toEqual(PLAIN);
    const later = choice.turnOn(abc, without('b', 'others'), 'acc_b', NOW);
    expect(later.accounts_in_use!.claude!.when_used_up).toBe('others');
    expect(serve(out, later).state).toBe('ok');
  });

  test('4: a time that has passed is tidied with the next press, never by itself', () => {
    const p = without('bc');
    p.accounts_in_use!.claude!.accounts = {
      acc_a: { in_use: true },
      acc_b: { in_use: false, back_at: '2026-12-23T20:00:00Z' },
      acc_c: { in_use: false, used_until: '2026-12-23T20:05:00Z' },
    };
    expect(takers(abc, p)).toBe('ab');
    expect(choice.sameChoice(abc, p, without('c'), NOW)).toBe(true);
    expect(uses(choice.comeBack(abc, p, 'acc_a', null, NOW))).toEqual({
      acc_a: { in_use: false },
      acc_b: { in_use: true },
      acc_c: { in_use: false },
    });
    // A change to something else leaves the entry as it was written.
    expect(choice.orderBy(p, 'claude', 'most_left', []).accounts_in_use).toBe(p.accounts_in_use);
  });

  test('5: an account the proxy cannot name is never named, and waits while another is off', () => {
    const w = worldWith([account('a'), account('b'), account('x', { reference: '' })]);
    const p = choice.leave(w, PLAIN, 'acc_b', null, NOW);
    expect(Object.keys(uses(p)!)).toEqual(['acc_a', 'acc_b']);
    expect(takers(w, PLAIN)).toBe('abx');
    expect(takers(w, p)).toBe('a');
    expect(choice.standing(p, w.accounts[2], NOW)).toBe('new');
    expect(choice.laidOut(w, PLAIN, 'claude', ['acc_a', 'acc_b'], [], NOW)).toEqual(PLAIN);
  });

  test('6: two policies that mean the same are one', () => {
    const same = (a: Policy, b: Policy) => choice.sameChoice(abc, a, b, NOW);
    expect(same(PLAIN, { ...PLAIN, accounts_in_use: {} })).toBe(true);
    expect(same(PLAIN, { ...PLAIN, account_order: { claude: { by: 'reset_first' } } })).toBe(true);
    expect(same(PLAIN, without(''))).toBe(true);
    expect(same(PLAIN, without('', 'others'))).toBe(false);
    const rules = [rule('a'), rule('b')];
    expect(
      same(
        { ...PLAIN, claude_extra_usage: rules },
        { ...PLAIN, claude_extra_usage: [...rules].reverse() }
      )
    ).toBe(true);
    const off = (remind_below_percent: number): Policy => ({
      ...PLAIN,
      transfer: { mode: 'off', remind_below_percent },
    });
    expect(same(off(20), off(0))).toBe(true);
    expect(same(PLAIN, without('b'))).toBe(false);
  });
});

describe('who is in use', () => {
  const d = worldWith([...abc.accounts, account('d')]);

  test('an account that signs in later waits while another is off, whatever else is pressed', () => {
    expect(choice.standing(without('b'), d.accounts[3], NOW)).toBe('new');
    expect(takers(d, without('b'))).toBe('ac');
    // Nothing off: it is used at once.
    expect(takers(d, without('', 'others'))).toBe('abcd');
    // Another press does not settle it, and it does not take over either.
    const next = choice.leave(d, without('b', 'others'), 'acc_c', null, NOW);
    expect(uses(next)!.acc_d).toBeUndefined();
    const spent = worldWith([account('a', SPENT), account('b'), account('c'), account('d')]);
    expect(takers(spent, next)).toBe('bc');
    // His own word does.
    expect(uses(choice.turnOn(d, without('b'), 'acc_d', NOW))!.acc_d).toEqual({ in_use: true });
    expect(uses(choice.onlyThis(d, without('b'), 'acc_a', NOW))!.acc_d).toEqual({ in_use: false });
    // In use with nothing off, it is named with the first press.
    const later = choice.leave(d, without('', 'others'), 'acc_b', null, NOW);
    expect(uses(later)!.acc_d).toEqual({ in_use: true });
  });

  test("it still waits when the other's time has come, until he turns it on", () => {
    const p = without('b');
    p.accounts_in_use!.claude!.accounts.acc_b = { in_use: false, back_at: '2026-12-23T20:00:00Z' };
    expect(takers(d, p)).toBe('abc');
    expect(choice.standing(p, d.accounts[3], NOW)).toBe('new');
    // Tidying the time away with another press does not start it.
    expect(uses(choice.setWhenUsedUp(d, p, 'claude', 'stop', NOW))!.acc_d).toEqual({ in_use: false });
    expect(takers(d, choice.turnOn(d, p, 'acc_d', NOW))).toBe('abcd');
    // "Use all" is a change, although everyone it names is used already.
    expect(choice.sameChoice(abc, p, choice.everyOne(p, 'claude'), NOW)).toBe(false);
    expect(takers(d, choice.everyOne(p, 'claude'))).toBe('abcd');
  });

  test('no press on another account starts one that waits: with nobody left off, it is off', () => {
    const w = worldWith([account('a', SPENT), account('b'), account('d'), account('e')]);
    const p = without('b', 'stop', 'ab');
    const waits = { acc_d: { in_use: false }, acc_e: { in_use: false } } as const;
    const on = { in_use: true } as const;

    expect(uses(choice.turnOn(w, p, 'acc_b', NOW))).toEqual({ acc_a: on, acc_b: on, ...waits });
    expect(uses(choice.lend(w, p, ['acc_b'], null, NOW))).toEqual({
      acc_a: on,
      acc_b: on,
      ...waits,
    });
    const lent = choice.lend(w, p, ['acc_b'], TONIGHT, NOW);
    // Lent still leaves it out, so the new ones wait unnamed.
    expect(w.accounts.map((one) => choice.standing(lent, one, NOW))).toEqual([
      'on',
      'lent',
      'new',
      'new',
    ]);
    expect(takers(w, lent)).toBe('b');
    const gone = without('x', 'stop', 'ax');
    expect(uses(choice.forget(w, gone, 'acc_x', NOW))).toEqual({
      acc_a: on,
      acc_b: { in_use: false },
      ...waits,
    });

    // His word on one of them is about that one, and "use all" is about all of them.
    expect(uses(choice.turnOn(w, p, 'acc_d', NOW))).toEqual({
      acc_a: on,
      acc_b: { in_use: false },
      acc_d: on,
    });
    expect(choice.everyOne(p, 'claude')).toEqual(PLAIN);
  });

  test('one that rests is still tried; one switched off on the proxy or gone never', () => {
    const rests = account('a', { cannot: { why: 'rest', until: TONIGHT } });
    const disabled = account('b', { cannot: { why: 'disabled', until: null } });
    const w = worldWith([rests, disabled, account('c')]);
    expect(serve(w, without('c')).state).toBe('ok');
    expect(takers(w, without('c'))).toBe('a');
    expect(takers(w, PLAIN)).toBe('ca');
    expect(serve(w, without('ac', 'others')).state).toBe('filling');
    expect(takers(w, without('ac', 'others'))).toBe('ca');
    expect(serve(w, without('ac')).state).toBe('none');
  });

  test('a reset that has passed ends it, and the one that is back first is named', () => {
    const w = worldWith([
      account('a', { cannot: { why: '7d', until: FRIDAY } }),
      account('b', SPENT),
      account('c'),
    ]);
    const s = serve(w, without('c'));
    expect([s.state, s.spent?.account.label, s.spent?.until]).toEqual(['out', 'b•••', TONIGHT]);
    expect(takers(w, without('c'), TONIGHT)).toBe('b');
  });
});

describe('the order', () => {
  const w = worldWith([
    account('a', { week: { left: 20, resetAt: at('28T09:00') } }),
    account('b', { week: { left: 90, resetAt: at('26T09:00') } }),
    account('c', { week: { left: 60, resetAt: at('27T09:00') }, fiveLeft: 10 }),
    account('d', { week: null }),
  ]);

  test("is the plugin's until he changes what decides it", () => {
    expect(takers({ ...w, ran: PLAIN }, PLAIN)).toBe('abcd');
    // A change to something else is no reason to sort.
    const poll = { ...PLAIN, idle_poll_minutes: 30 };
    expect(takers({ ...w, ran: PLAIN }, poll)).toBe('abcd');
  });

  test('right after a press the page sorts: ready ones by the rule, then not read, then low', () => {
    expect(takers(w, PLAIN)).toBe('badc');
    expect(takers(w, choice.orderBy(PLAIN, 'claude', 'most_left', []))).toBe('badc');
    const listed = choice.orderBy(PLAIN, 'claude', 'listed', ['acc_a', 'acc_c', 'acc_b']);
    expect(takers(w, listed)).toBe('abdc');
    // His own list is shown as he made it.
    expect(letters(choice.ranked(w, listed, 'claude', NOW))).toBe('acbd');
  });
});

describe('who pays', () => {
  const paying = (...rules: ReturnType<typeof rule>[]) => ({
    ...without('c'),
    claude_extra_usage: rules,
  });
  const w = worldWith([
    account('a', { ...SPENT, extra: EXTRA }),
    account('b', { ...SPENT, extra: EXTRA }),
    account('c', { extra: EXTRA }),
  ]);
  const payers = (p: Policy, world = w) =>
    choice.payersOf(world, p, FABLE, NOW).map((r) => r.account_reference.slice(-1));

  // docs: the first in the account order that is allowed to pay; not listed, by credential.
  test('the first in the account order that may pay', () => {
    const p = paying(rule('b'), rule('a'));
    expect(payers(p)).toEqual(['a', 'b']);
    expect(payers(choice.orderBy(p, 'claude', 'listed', ['acc_b', 'acc_a']))).toEqual(['b', 'a']);
    expect(payers(choice.orderBy(p, 'claude', 'listed', ['acc_c', 'acc_b']))).toEqual(['b', 'a']);
    expect(payers(choice.orderBy(p, 'claude', 'listed', ['acc_c']))).toEqual(['a', 'b']);
  });

  test('never one that is off, only takes over, or cannot; and each says why', () => {
    const why = (name: string, p: Policy, more: Partial<AccountFacts> = {}) =>
      choice.unpaidOf(
        worldWith(w.accounts.map((a) => (a.label[0] === name ? { ...a, ...more } : a))),
        p,
        `acc_${name}`,
        NOW
      );
    const p = paying(rule('a'), rule('c'));
    expect(payers(p)).toEqual(['a']);
    expect(why('a', p)).toBeNull();
    expect(why('c', p)).toBe('off');
    expect(why('c', choice.lend(w, p, ['acc_c'], TONIGHT, NOW))).toBe('lent');
    expect(why('c', choice.setWhenUsedUp(w, p, 'claude', 'others', NOW))).toBe('lent');
    expect(why('a', p, SIGNED_OUT)).toBe('login');
    expect(why('a', p, { cannot: { why: 'disabled', until: null } })).toBe('disabled');
    expect(why('a', p, { extra: { ...EXTRA, on: false } })).toBe('gone');
    expect(why('a', p, { extra: { ...EXTRA, spent: true } })).toBe('spent');
    // Nothing known yet is no reason to say it does not.
    expect(why('a', p, { extra: null })).toBeNull();
  });

  test('now: only while every account in use is read as used up, from a current reading', () => {
    const now = (p: Policy, world = w) => choice.payingNow(world, p, NOW).length;
    expect(now(paying(rule('a')))).toBe(1);
    expect(now(paying(rule('a', { automatic: false, manual: true })))).toBe(0);
    expect(now(choice.everyOne(paying(rule('a')), 'claude'))).toBe(0);
    const [a, b, c] = w.accounts;
    const signedOut = worldWith([a, { ...b, ...SIGNED_OUT }, c]);
    expect(now(paying(rule('a')), signedOut)).toBe(0);
    const old = worldWith([{ ...a, extra: { ...EXTRA, ready: false } }, b, c]);
    expect(now(paying(rule('a')), old)).toBe(0);
  });
});

test('a replacement step is passed over with its reason', () => {
  const step = (provider: string, mode: 'auto' | 'ask') => ({ provider, model: 'm', mode });
  const codex = worldWith([...abc.accounts, account('x', {}, 'codex')]);
  const from = `claude:${FABLE}`;
  const skip = (w: World, p: Policy, provider: string) =>
    choice.skipOf(w, p, from, step(provider, 'ask'), NOW);
  expect(skip(codex, PLAIN, 'codex')).toBeNull();
  expect(
    skip(codex, { ...PLAIN, transfer: { mode: 'off', remind_below_percent: 0 } }, 'codex')
  ).toBe('mode');
  expect(skip(abc, PLAIN, 'codex')).toBe('none');
  expect(skip(out, without('bc'), 'claude')).toBe('spent');
  expect(skip(out, without('abc'), 'claude')).toBe('off');
  const p = { ...PLAIN, fallback_map: { [from]: [step('claude', 'auto'), step('codex', 'ask')] } };
  expect(choice.stepsTaken(abc, p, from, NOW).map((s) => s.provider)).toEqual(['claude']);
});

describe('a change that asks first', () => {
  const stops = (w: World, from: Policy, to: Policy) => choice.stops(w, from, to, NOW);

  test('when afterwards nobody can serve and before somebody could', () => {
    expect(stops(abc, without('bc'), without('abc'))).toBe('claude');
    expect(stops(out, PLAIN, without('bc'))).toBe('claude');
    expect(stops(abc, PLAIN, without('bc'))).toBeNull();
    // Stopped already, or others take over at that moment.
    expect(stops(out, without('bc'), without('abc'))).toBeNull();
    expect(stops(out, PLAIN, without('bc', 'others'))).toBeNull();
  });

  test('when who pays right now would stop, unless he ended the paying itself', () => {
    const w = worldWith([account('a', { ...SPENT, extra: EXTRA }), account('b', SPENT)]);
    const p = (off: string): Policy => ({
      ...without(off, 'stop', 'ab'),
      claude_extra_usage: [rule('a')],
    });
    expect(choice.payingNow(w, p(''), NOW)).toHaveLength(1);
    expect(stops(w, p(''), p('a'))).toBe('claude');
    expect(stops(w, p(''), p('b'))).toBeNull();
    expect(stops(w, p(''), { ...p(''), claude_extra_usage: [] })).toBeNull();
  });

  test('when paying stops for one client key, also while another key goes on', () => {
    const paid = (name: string) => account(name, { ...SPENT, extra: EXTRA });
    const p = (off: string): Policy => ({
      ...without(off, 'stop', 'ab'),
      claude_extra_usage: [rule('a'), rule('b', { payer_scope: 'sel-ffffffffffffffffffffffff' })],
    });
    const w = worldWith([paid('a'), paid('b')]);
    expect(stops(w, p(''), p('b'))).toBe('claude');
  });
});

describe('two pages', () => {
  const merge = (base: Policy, mine: Policy, theirs: Policy) =>
    choice.merge(abc, base, mine, theirs, NOW);

  test('both changes stay, per account and per single setting', () => {
    const mine = { ...without('b'), idle_poll_minutes: 30 };
    const theirs = {
      ...choice.leave(abc, PLAIN, 'acc_c', FRIDAY, NOW),
      min_five_hour_left_percent: 5,
      switching: { ...PLAIN.switching, move_after_idle_hours: 3 },
    };
    const both = merge(PLAIN, mine, theirs);
    expect(uses(both)).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: false },
      acc_c: { in_use: false, back_at: '2026-12-25T16:00:00Z' },
    });
    expect([both.idle_poll_minutes, both.min_five_hour_left_percent]).toEqual([30, 5]);
    expect(both.switching.move_after_idle_hours).toBe(3);
  });

  test('turning on the last ones that are off on two pages starts none that waits', () => {
    const w = worldWith([...abc.accounts, account('d')]);
    const both = choice.merge(w, without('bc'), without('c'), without('b'), NOW);
    expect(uses(both)).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: true },
      acc_c: { in_use: true },
      acc_d: { in_use: false },
    });
  });

  test('what this page says of one that waits only by the way gives way to the other page', () => {
    const w = worldWith([account('a'), account('b'), account('d')]);
    const base = without('b', 'stop', 'ab');
    const here = choice.turnOn(w, base, 'acc_b', NOW);
    expect(uses(here)!.acc_d).toEqual({ in_use: false });
    // The other page has turned on the one that waits, or all.
    const there = choice.turnOn(w, base, 'acc_d', NOW);
    expect(takers(w, choice.merge(w, base, here, there, NOW))).toBe('abd');
    expect(takers(w, choice.merge(w, base, here, PLAIN, NOW))).toBe('abd');
    // The same when what was off is taken off the list here.
    const gone = without('x', 'stop', 'ax');
    const forgot = choice.forget(w, gone, 'acc_x', NOW);
    const turned = choice.turnOn(w, gone, 'acc_b', NOW);
    expect(uses(choice.merge(w, gone, forgot, turned, NOW))).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: true },
      acc_d: { in_use: false },
    });
  });

  test('one this page did not know at the press stays as the other page has it', () => {
    const w = worldWith([...abc.accounts, account('d')]);
    // He left out b before d signed in; the other page has left out c, and knows d.
    const there = without('c', 'stop', 'abcd');
    expect(uses(choice.merge(w, PLAIN, without('b'), there, NOW))).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: false },
      acc_c: { in_use: false },
      acc_d: { in_use: true },
    });
    const until = choice.leave(w, PLAIN, 'acc_d', FRIDAY, NOW);
    expect(uses(choice.merge(w, PLAIN, without('b'), until, NOW))).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: false },
      acc_c: { in_use: true },
      acc_d: { in_use: false, back_at: '2026-12-25T16:00:00Z' },
    });
  });

  test('a press on the one that waits itself wins over the other page', () => {
    const w = worldWith([account('a'), account('b'), account('d')]);
    const base = without('b', 'stop', 'ab');
    const there = choice.turnOn(w, base, 'acc_d', NOW);
    const only = choice.onlyThis(w, base, 'acc_a', NOW);
    const left = choice.leave(w, base, 'acc_d', null, NOW);
    const here = choice.turnOn(w, base, 'acc_b', NOW);
    const until = choice.leave(w, here, 'acc_d', FRIDAY, NOW);
    expect(takers(w, choice.merge(w, base, only, there, NOW))).toBe('a');
    expect(takers(w, choice.merge(w, base, left, there, NOW))).toBe('a');
    expect(takers(w, choice.merge(w, base, until, there, NOW))).toBe('ab');
    // And the other way round: turned on here, only named off there.
    expect(takers(w, choice.merge(w, base, there, here, NOW))).toBe('abd');
  });

  test('"use all" turns on what was off here, not what the other page has just switched off', () => {
    const both = merge(without('b'), PLAIN, without('bc'));
    expect(uses(both)).toEqual(uses(without('c')));
  });

  test('a permission to pay the other page has taken back stays gone', () => {
    const base = { ...PLAIN, claude_extra_usage: [rule('a'), rule('b')] };
    const mine = { ...base, claude_extra_usage: [rule('a'), rule('b'), rule('c')] };
    const theirs = { ...PLAIN, claude_extra_usage: [rule('b')] };
    const payers = merge(base, mine, theirs).claude_extra_usage!;
    expect(payers.map((r) => r.account_reference)).toEqual(['acc_b', 'acc_c']);
    expect(merge(base, PLAIN, base).claude_extra_usage).toEqual([]);
  });

  test('a key taken away here is taken away there', () => {
    const map = { 'claude:m': [{ provider: 'claude', model: 'n', mode: 'auto' as const }] };
    const base = { ...PLAIN, fallback_map: map, context_lengths: { m: 5 } };
    const theirs = { ...base, context_lengths: { m: 5, n: 6 } };
    const both = merge(base, PLAIN, theirs);
    expect([both.fallback_map, both.context_lengths]).toEqual([{}, { n: 6 }]);
  });
});

/** Numbers that look random and are the same on every run. */
function* numbers(seed: number) {
  for (let x = seed; ;) {
    x = (x * 48271) % 2147483647;
    yield x / 2147483647;
  }
}

test('600 random presses: nobody who is off serves, and the way back is the way there', () => {
  const random = numbers(20261223);
  const next = () => random.next().value as number;
  const pick = <T,>(from: T[]) => from[Math.floor(next() * from.length)];
  const names = [...'abcdefgh'];
  const troubles: Partial<AccountFacts>[] = [
    {},
    {},
    {},
    SPENT,
    SIGNED_OUT,
    { cannot: { why: 'rest', until: TONIGHT } },
    { cannot: { why: 'cooling', until: null } },
  ];
  let p: Policy = PLAIN;
  let now = NOW;
  let left = 0;
  for (let i = 0; i < 600; i++) {
    const w = worldWith(names.map((name) => account(name, pick(troubles))));
    const ref = `acc_${pick(names)}`;
    const before = p;
    const press = pick(['only', 'leave', 'leave', 'on', 'all', 'lend', 'others', 'stop', 'drag']);
    const back = pick([null, now + 3_600_000, now + 90_000_000]);
    if (press === 'only') p = choice.onlyThis(w, p, ref, now);
    if (press === 'on') p = choice.turnOn(w, p, ref, now);
    if (press === 'all') p = choice.everyOne(p, 'claude');
    if (press === 'lend') p = choice.lend(w, p, [ref], back, now);
    if (press === 'others' || press === 'stop')
      p = choice.setWhenUsedUp(w, p, 'claude', press, now);
    if (press === 'drag') {
      const order = names.map((name) => `acc_${name}`).sort(() => next() - 0.5);
      p = choice.laidOut(w, p, 'claude', order.slice(0, 4), order.slice(4), now);
      expect(order.slice(4)).not.toContain(choice.takersOf(serve(w, p, now))[0]?.reference);
    }
    const s = serve(w, p, now);
    if (press === 'leave') {
      const a = w.accounts.find((one) => one.reference === ref)!;
      p = choice.leave(w, p, ref, back, now);
      expect([i, serve(w, p, now).using.includes(a)]).toEqual([i, false]);
      left++;
    }
    for (const a of choice.takersOf(s)) {
      expect(choice.unable(a, now)).toBe(false);
      const use = choice.standing(press === 'leave' ? before : p, a, now);
      if (use === 'off') expect(s.state).toBe('filling');
      expect(use).not.toBe('new');
    }
    // Written and read again it is the same policy.
    expect(choice.sameChoice(w, p, JSON.parse(JSON.stringify(p)) as Policy, now)).toBe(true);
    // Taken back on top of what another page holds, nothing of the press stays.
    expect(choice.sameChoice(w, choice.merge(w, p, before, p, now), before, now)).toBe(true);
    now += Math.floor(next() * 1_800_000);
  }
  expect(left).toBeGreaterThan(50);
});

describe('what the snapshot says about an account', () => {
  const claude = rawSnapshot.providers.claude;
  const read = (more: object[]): World => {
    const [first] = claude.credentials;
    const credentials = more.map((one, i) => ({
      ...first,
      id: `${i}.json`,
      reason: '',
      unavailable: false,
      windows: [],
      ...one,
    }));
    const raw = { ...rawSnapshot, providers: { claude: { ...claude, credentials } } };
    const snapshot = normalizeQuotaPilotSnapshot(raw) as QuotaPilotSnapshot;
    return choice.worldOf(snapshot, null);
  };
  const window = (kind: string, remaining: number, reset_at = '2026-10-05T00:00:00Z') => ({
    kind,
    remaining,
    reset_at,
    observed_at: '2026-10-03T23:59:00Z',
  });
  const cannot = (one: object) => {
    const [a] = read([one]).accounts;
    return a.cannot && [a.cannot.why, a.cannot.until && new Date(a.cannot.until).toISOString()];
  };

  test('why it cannot serve, and until when', () => {
    expect(cannot({})).toBeNull();
    expect(cannot({ reason: 'disabled' })).toEqual(['disabled', null]);
    expect(cannot({ read_failure: 'refused', read_status: 401 })).toEqual(['login', null]);
    expect(cannot({ read_failure: 'network' })).toBeNull();
    expect(cannot({ reason: 'cooling down on some model' })).toEqual(['cooling', null]);
    expect(
      cannot({ reason: 'cooling down on some model', held_until: '2026-10-04T00:30:00Z' })
    ).toEqual(['cooling', '2026-10-04T00:30:00.000Z']);
    expect(cannot({ rest: { until: '2026-10-04T00:05:00Z', moments: 2 } })).toEqual([
      'rest',
      '2026-10-04T00:05:00.000Z',
    ]);
    const five = window('5h', 0, '2026-10-04T02:00:00Z');
    expect(cannot({ windows: [five] })).toEqual(['5h', '2026-10-04T02:00:00.000Z']);
    // Both have to reset, so the later one counts; one model's own week stops nobody.
    expect(cannot({ windows: [five, window('7d', 0)] })).toEqual([
      '7d',
      '2026-10-05T00:00:00.000Z',
    ]);
    expect(cannot({ windows: [window('7d_fable', 0)] })).toBeNull();
    expect(cannot({ windows: [{ ...five, stale: true }] })).toBeNull();
  });

  test('two sign-ins of one account are one, and one that works is enough', () => {
    const { accounts } = read([
      { reason: 'disabled', sessions: 1, reference: 'acc_a' },
      { same_as: '0.json', sessions: 2 },
    ]);
    expect(accounts).toHaveLength(1);
    expect([accounts[0].sessions, accounts[0].cannot]).toEqual([3, null]);
  });

  test('extra usage: on, off, reached, and not known', () => {
    const extra = (reason_code: string, enabled: string, stale = false) =>
      read([{ extra_usage: { enabled, left: 'some', reason_code, reason: '', stale } }]).accounts[0]
        .extra;
    expect(extra('extra_usage_some_left', 'on')).toMatchObject({ on: true, ready: true });
    expect(extra('extra_usage_some_left', 'on', true)).toMatchObject({ on: true, ready: false });
    expect(extra('extra_usage_used_up', 'on')).toMatchObject({ spent: true, ready: false });
    expect(extra('extra_usage_off', 'off')).toMatchObject({ on: false });
    expect(extra('extra_usage_absent', 'unknown')).toMatchObject({ on: false });
    expect(extra('extra_usage_unread', 'unknown')).toBeNull();
  });

  test('for the eye: every limit of the account with its age, the plan, and what it does not have', () => {
    const { accounts } = read([
      {
        plan: 'max',
        absent: ['30d'],
        windows: [
          window('5h', 0.42, '2026-10-04T02:00:00Z'),
          { ...window('7d', 0.1), stale: true },
          window('7d_fable', 0.3),
        ],
        rest: { until: '2026-10-04T00:05:00Z', moments: 3 },
      },
    ]);
    expect(accounts[0]).toMatchObject({
      plan: 'max',
      absent: ['30d'],
      cannot: { why: 'rest', failures: 3 },
      // An old reading is shown as that, and no rule counts with it.
      week: null,
      limits: [
        { kind: '5h', left: 42, resetAt: Date.parse('2026-10-04T02:00:00Z'), stale: false },
        { kind: '7d', left: 10, stale: true },
      ],
    });
  });

  test('the built-in context sizes of both providers, and none from a plugin that tells none', () => {
    const of = (claude: object, codex: object) =>
      choice.worldOf(
        normalizeQuotaPilotSnapshot({ ...rawSnapshot, providers: { claude, codex } })!,
        null
      ).sizes;
    expect(
      of({ context_built_in: { [FABLE]: 1000000 } }, { context_built_in: { 'gpt-x': 272000 } })
    ).toEqual({ [FABLE]: 1000000, 'gpt-x': 272000 });
    expect(of({}, {})).toBeUndefined();
  });

  test('who the plugin says is gone, and a choice it could not read', () => {
    const removed = [{ reference: 'acc_z', label: 'z•••' }, { reference: 'acc_y' }];
    const of = (more: object, claude: object = {}) =>
      choice.worldOf(
        normalizeQuotaPilotSnapshot({
          ...rawSnapshot,
          ...more,
          providers: { claude: { credentials: [], ...claude } },
        })!,
        null
      );
    const gone = of({}, { choice: { removed } });
    expect(gone.accounts.map((a) => [a.reference, a.label, a.cannot?.why])).toEqual([
      ['acc_z', 'z•••', 'removed'],
      ['acc_y', '', 'removed'],
    ]);
    // It counts only while the settings name it.
    expect(letters(choice.accountsOf(gone, without('z', 'stop', 'z'), 'claude'))).toBe('z');
    expect(choice.accountsOf(gone, PLAIN, 'claude')).toEqual([]);
    expect([of({ accounts_unread: true }).unread, gone.unread]).toEqual([true, false]);
  });
});
