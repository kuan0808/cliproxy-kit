/** What stands below the accounts on the real page: found, reached, changed and written. */
import {
  button,
  dialog,
  elsewhere,
  focused,
  named,
  note,
  openPage,
  openSettings,
  part,
  plain,
  press,
  proxy,
  toggle,
  type,
  until,
  windowOf,
  withSettingsPage,
} from './setup/settingsPage';

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import type { Policy } from '@/features/quota/accountChoice';
import { FABLE, OPUS, PLAIN, rule, without } from './fixtures/accountChoice';
import { OTHER } from './fixtures/settingsDesk';

withSettingsPage();
setDefaultTimeout(30_000);

const ASTRA = { provider: 'codex', model: 'gpt-6.3-astra', mode: 'ask' } as const;
const TO_OPUS = { provider: 'claude', model: OPUS, mode: 'auto' } as const;
const chain = (steps: Policy['fallback_map'][string], policy = PLAIN): Policy => ({
  ...policy,
  fallback_map: { [`claude:${FABLE}`]: steps },
});
const find = () => document.querySelector<HTMLInputElement>('[name="search"]')!;
const hit = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('section ul button')].find((el) =>
    plain(el).startsWith(name)
  )!;
const names = () =>
  [...document.querySelectorAll<HTMLElement>('[data-part] h2')].map((el) => plain(el));

test('stands in the order it matters in, also without an account', async () => {
  await openSettings();
  const below = ['When a model runs out', 'Extra usage', 'Other settings'];
  expect(names()).toEqual(['Claude', 'Codex', ...below]);
  [proxy.claude, proxy.codex] = [[], []];
  await openSettings();
  await until(() => names().length === 3);
  expect(names()).toEqual(below);
});

describe('the search leads', () => {
  test('to a number, in its field', async () => {
    await openSettings();
    await type(find(), 'retry');
    await press(hit('Retry'));
    await until(() => document.activeElement?.getAttribute('name') === 'retry_window_seconds');
    expect([dialog()!.contains(document.activeElement), find().value]).toEqual([true, '']);
  });

  test('to who may pay', async () => {
    await openSettings();
    await type(find(), 'extra usage');
    await press(hit('Extra usage'));
    await until(() => focused() === 'Extra usage');
  });

  test('to Help, whose button has the focus after it', async () => {
    await openSettings();
    await type(find(), 'gemini');
    await press(hit('Tools on this computer'));
    await until(dialog);
    expect(named(dialog()!)).toBe('Help');
    await press(button('Close', dialog()!));
    await until(() => !dialog());
    await until(() => focused() === 'Help');
  });
});

test('Help opens once Settings has loaded and nowhere else', async () => {
  proxy.status = 503;
  await openPage();
  await until(() => button('Retry'));
  expect(!!button('Help')).toBe(false);
  proxy.status = 200;
  await press(button('Retry'));
  await until(() => button('Help'));
  await press(button('Help'));
  expect(named(dialog()!)).toBe('Help');
  await openPage('ledger');
  expect(!!button('Help')).toBe(false);
});

describe('a change below the accounts', () => {
  test('is written at once, says what it did, and one Undo takes it back', async () => {
    elsewhere(chain([TO_OPUS, ASTRA]));
    await openSettings();
    await until(() => button(/^1\. Opus 5\.5/));
    await press(button(/^1\. Opus 5\.5/));
    await press(button('Remove', dialog()!));
    await until(note);
    expect(note()).toBe('When Fable 5.2 runs out: ask first, then gpt-6.3-astra.');
    await until(() => proxy.writes.length === 1);
    expect(proxy.writes[0]).toEqual(chain([ASTRA]));
    await press(button('Undo'));
    await until(() => proxy.writes.length === 2);
    expect(proxy.writes[1]).toEqual(chain([TO_OPUS, ASTRA]));
  });

  test('that would let somebody pay again on Undo asks first', async () => {
    const extra_usage = {
      enabled: true,
      used: 1,
      monthly_limit: 50,
      currency: 'USD',
      status: 'ready',
      observed_at: '2026-12-23T20:00:00Z',
    };
    proxy.more = { a: { extra_usage } };
    const paid = { ...PLAIN, claude_extra_usage: [rule('a')] };
    proxy.selectors = [{ selector: rule('a').payer_scope, last_request: '2026-12-23T19:00:00Z' }];
    elsewhere(paid);
    await openSettings();
    await until(() => button('Stop paying'));
    await press(button('Stop paying'));
    await until(() => proxy.writes.length === 1);
    expect(proxy.writes[0].claude_extra_usage ?? []).toEqual([]);
    await until(() => button('Undo'));
    await press(button('Undo'));
    await until(dialog);
    expect(proxy.writes).toHaveLength(1);
    await press(dialog()!.querySelector<HTMLElement>('button')!);
    await until(() => !dialog());
    expect(proxy.writes).toHaveLength(1);
  });
});

describe('the question before Claude stops', () => {
  const ask = async (policy: Policy) => {
    elsewhere(policy);
    await openSettings();
    await press(toggle('c'));
    await until(dialog);
    return plain(dialog()!.querySelector('p')!);
  };
  const ASKED = 'Except Fable 5.2: you are asked first whether to go on with a Codex model.';
  const SPENT = { windows: [windowOf('7d', 54, '28T09:00'), windowOf('5h', 0, '23T22:30')] };
  /** Only a and c are in use, so a is the one that remains. */
  const TO_CODEX = chain([TO_OPUS, ASTRA], without('b'));

  test('names the models that ask about Codex once the account that remains is used up', async () => {
    proxy.more.a = SPENT;
    expect(await ask(TO_CODEX)).toEndWith(ASKED);
  });

  test('names none when all accounts are off: nothing is asked then', async () => {
    expect(await ask(chain([TO_OPUS, ASTRA], without('ab')))).toBe(
      'All accounts are off. New messages will fail and say why.'
    );
  });

  test.each([
    ['is signed out', { read_failure: 'refused', read_status: 401 }],
    ['cools down', { reason: 'cooling down on some model', held_until: '2026-12-23T22:30:00Z' }],
  ])('names none when the account that remains %s', async (_, more) => {
    proxy.more.a = more;
    expect(await ask(TO_CODEX)).not.toContain('Codex');
  });

  test('names none when no Codex account serves the model', async () => {
    proxy.more.a = SPENT;
    const gone = { ...ASTRA, model: 'gpt-6.2-astra' };
    expect(await ask(chain([TO_OPUS, gone], without('b')))).not.toContain('Codex');
  });

  test.each([
    ['none while the context size of the Codex model is unknown', { [FABLE]: 1e6 }, {}, false],
    ['it with a size of his own', { [FABLE]: 1e6 }, { 'house-coder': 128_000 }, true],
    ['it while the plugin tells no sizes', undefined, {}, true],
  ])('names %s', async (_, sizes, context_lengths, asked) => {
    proxy.more.a = SPENT;
    proxy.codexModels = ['house-coder'];
    proxy.sizes = sizes;
    const custom = { ...ASTRA, model: 'house-coder' };
    const said = await ask({ ...chain([TO_OPUS, custom], without('b')), context_lengths });
    if (asked) expect(said).toEndWith(ASKED);
    else expect(said).not.toContain('Codex');
  });

  test('names none while no Codex account has a current reading', async () => {
    proxy.more = { a: SPENT, e: { windows: [] }, f: { windows: [] } };
    expect(await ask(TO_CODEX)).not.toContain('Codex');
  });

  test('and none while switching to Codex is not on "Asks first"', async () => {
    proxy.more.a = SPENT;
    const transfer = { ...TO_CODEX.transfer, mode: 'manual' } as const;
    expect(await ask({ ...TO_CODEX, transfer })).not.toContain('Codex');
  });

  const extra_usage = {
    state: 'fresh',
    enabled: 'on',
    reason_code: 'extra_usage_some_left',
    amounts: { monthly_limit: 5000, used: 1240, left: 3760, currency: 'USD' },
  };
  const PAID = { ...TO_CODEX, claude_extra_usage: [rule('a')] };
  const KEY = { selector: rule('a').payer_scope, last_request: '2026-12-23T19:00:00Z' };
  const OTHER_KEY = { selector: OTHER, last_request: '2026-12-23T18:00:00Z' };
  const OTHERS =
    'For sessions with another client key, Fable 5.2: ' +
    'you are asked first whether to go on with a Codex model.';
  const card = () => plain(part().querySelector('.trouble'));

  test('a model paid for under one client key still asks the sessions of another', async () => {
    proxy.more.a = { ...SPENT, extra_usage };
    proxy.selectors = [KEY];
    expect(await ask(PAID)).not.toContain('Codex');
    proxy.selectors = [KEY, OTHER_KEY];
    await openSettings();
    await press(toggle('c'));
    await until(() => plain(dialog()?.querySelector('p')).endsWith(OTHERS));
    expect(plain(dialog()!)).toStartWith('a••• will pay for Fable 5.2');
    expect(plain(dialog()!)).not.toContain('Except');
  });

  test('a model nobody pays for has its own sentence beside that one', async () => {
    proxy.more.a = { ...SPENT, extra_usage };
    proxy.selectors = [KEY, OTHER_KEY];
    const fallback_map = { ...PAID.fallback_map, [`claude:${OPUS}`]: [ASTRA] };
    await ask({ ...PAID, fallback_map });
    const opus = ASKED.replace('Fable 5.2', 'Opus 5.5');
    await until(() => plain(dialog()?.querySelector('p')).endsWith(`${opus}${OTHERS}`));
  });

  test('a rule whose client key is gone pays for nothing, before and after the yes', async () => {
    proxy.more.a = { ...SPENT, extra_usage };
    proxy.selectors = [OTHER_KEY];
    await ask(PAID);
    await until(() => plain(dialog()).startsWith('Claude will stop'));
    expect(plain(dialog()!.querySelector('p')!)).toEndWith(ASKED);
    expect(button('Go on and pay')).toBeUndefined();
    await press(button('Stop Claude'));
    await until(note);
    expect(note()).not.toContain('pays');
    await until(() => part().querySelector('.trouble'));
    expect(card()).toStartWith('Claude has stopped');
  });

  test('a refused file has nobody pay on the card', async () => {
    proxy.more.a = { ...SPENT, extra_usage };
    proxy.selectors = [KEY];
    const running = { ...without('bc'), claude_extra_usage: [rule('a')] };
    elsewhere(running);
    await openSettings();
    await until(() => card().startsWith('a••• pays for Fable 5.2 now'));
    elsewhere(running);
    proxy.rejection = { path: 'policy.idle_poll_minutes', code: 'out_of_range' };
    await openSettings();
    await until(() => part().querySelector('.trouble'));
    expect(card()).toStartWith('Claude has stopped');
  });
});
