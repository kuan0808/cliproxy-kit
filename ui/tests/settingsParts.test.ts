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
  plain,
  press,
  proxy,
  toggle,
  type,
  until,
  withSettingsPage,
} from './setup/settingsPage';

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import type { Policy } from '@/features/quota/accountChoice';
import { FABLE, OPUS, PLAIN, rule, without } from './fixtures/accountChoice';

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

test('Help is at the top of Settings, whatever could be read, and nowhere else', async () => {
  proxy.status = 503;
  await openPage();
  await until(() => button('Help'));
  await press(button('Help'));
  expect(named(dialog()!)).toBe('Help');
  await openPage('ledger');
  expect(button('Help')).toBeUndefined();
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

  test('names the models that then ask about Codex', async () => {
    expect(await ask(chain([TO_OPUS, ASTRA], without('ab')))).toEndWith(ASKED);
  });

  test('and none while switching to Codex is not on "Asks first"', async () => {
    const policy = chain([ASTRA], without('ab'));
    const transfer = { ...policy.transfer, mode: 'manual' } as const;
    expect(await ask({ ...policy, transfer })).not.toContain('Codex');
  });
});
