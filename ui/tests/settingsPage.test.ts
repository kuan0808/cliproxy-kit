import {
  ask,
  button,
  cover,
  dialog,
  elsewhere,
  focused,
  keyOn,
  layout,
  named,
  note,
  openPage,
  openSettings,
  part,
  plain,
  press,
  proxy,
  run,
  show,
  STAYS_MS,
  toggle,
  type,
  until,
  wait,
  windowOf,
  withSettingsPage,
} from './setup/settingsPage';

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createElement } from 'react';
import i18n from '@/i18n';
import { PayAgain } from '@/features/quota/components/settings/Ask';
import { DeskContext } from '@/features/quota/components/settings/context';
import { submitKey } from '@/services/api/client';
import { lend, type Policy } from '@/features/quota/accountChoice';
import {
  account,
  EXTRA,
  FABLE,
  NOW,
  PLAIN,
  rule,
  TONIGHT,
  without,
  worldWith,
} from './fixtures/accountChoice';
import { rawModelView } from './fixtures/quotaPilotModelView';

withSettingsPage();
setDefaultTimeout(30_000);

/** When the made-up readings were taken. */
const READ = '2026-12-23T20:00:00Z';
const find = () => document.querySelector<HTMLInputElement>('[name="search"]')!;
const hits = () => [...document.querySelectorAll('section ul li')].map(plain);
const tab = (view: string) => document.getElementById(`view-${view}`)!;
const saved = (count = 1) => until(() => proxy.writes.length >= count);
/** The message of a finished change, after a press on the switch of an account. */
async function switchOff(name: string) {
  await press(toggle(name));
  await until(note);
}
/** Whether the browser lets the page go without asking. */
const leaves = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
/** The page as text and attributes, as somebody could copy it. */
const everything = () => document.body.innerHTML;

describe('the search', () => {
  test('finds a setting by its name and goes there', async () => {
    await openSettings();
    await type(find(), 'claude choose');
    expect(hits()).toEqual(['Claude Choose accountsSoonest weekly reset']);
    expect(document.querySelector('[data-part]')).toBeNull();
    await press(button(/^Claude Choose accounts/));
    await until(() => part());
    await until(() => focused() === 'Claude');
    expect(find().value).toBe('');
  });

  test('finds what happens when they run out, and lands on the control where there is one', async () => {
    elsewhere(without('b'));
    await openSettings();
    await type(find(), 'run out');
    expect(hits().map((hit) => hit.slice(0, 24))).toEqual([
      'If all in use run out, o',
      'If all in use run out, o',
      'When a model runs out',
      'How to read this pageHel',
    ]);
    await press(document.querySelector<HTMLElement>('section ul button')!);
    await until(() => document.activeElement?.hasAttribute('data-out'));
    expect(part().contains(document.activeElement)).toBe(true);

    // Codex leaves nobody out, so that control is not there: its name takes the focus.
    await type(find(), 'codex');
    await press(button(/^If all in use run out/));
    await until(() => focused() === 'Codex');
  });

  test('says what happens when they run out only where the page has that control', async () => {
    const value = async (policy: Policy, more: typeof proxy.more) => {
      elsewhere(policy);
      proxy.more = more;
      await openSettings();
      const inert = part().querySelector('[data-foot]')!.hasAttribute('inert');
      await type(find(), 'claude');
      return [inert, hits().find((hit) => hit.startsWith('If all'))];
    };
    // Nobody is left out: c is off on the proxy itself.
    expect(await value(PLAIN, { c: { reason: 'disabled', unavailable: true } })).toEqual([
      true,
      'If all in use run out, othersClaudeNo account is off',
    ]);
    // The others are lent, so they are off again at 22:30.
    const all = worldWith(['a', 'b', 'c'].map((name) => account(name)));
    const lent = lend(all, without('bc'), ['acc_b', 'acc_c'], TONIGHT, NOW);
    const spent = { windows: [windowOf('7d', 54, '28T09:00'), windowOf('5h', 0, '23T22:30')] };
    expect(await value(lent, { a: spent })).toEqual([
      false,
      'If all in use run out, othersClaudestay off',
    ]);
  });

  test('finds an account by its masked name, and says when nothing matches', async () => {
    await openSettings();
    await type(find(), 'f•••');
    expect(hits()).toHaveLength(1);
    expect(hits()[0]).toStartWith('Codex');
    await type(find(), 'nothing of the kind');
    expect(hits()).toEqual([]);
    expect(plain(document.querySelector('section [role="status"]'))).toContain(
      'nothing of the kind'
    );
    await press(document.querySelector<HTMLElement>('.clearSearch')!);
    expect([find().value, layout()]).toEqual(['', 'cab|']);
    expect(document.activeElement).toBe(find());
  });
});

describe('one step back', () => {
  test('by key anywhere but in a field or with a question open', async () => {
    await openSettings();
    await switchOff('b');
    expect(layout()).toBe('ca|b');

    await run(() => find().focus());
    expect(await keyOn(find(), 'z', { metaKey: true })).toBe(false);
    await press(cover('a'));
    expect(await keyOn(dialog()!, 'z', { metaKey: true })).toBe(false);
    await press(button('Close', dialog()!));
    await until(() => !dialog());
    expect(await keyOn(document.body, 'z', { metaKey: true, shiftKey: true })).toBe(false);
    expect(layout()).toBe('ca|b');

    expect(await keyOn(document.body, 'z', { metaKey: true })).toBe(true);
    await until(() => layout() === 'cab|');
    await saved(2);
    expect(proxy.writes[1].accounts_in_use).toBeUndefined();
    // There is nothing before it: the key is the browser's again.
    await until(() => note() === 'Undone. All Claude accounts are used.' || note());
    expect(await keyOn(document.body, 'z', { metaKey: true })).toBe(false);
  });

  test('with Ctrl as well, one change after the other', async () => {
    await openSettings();
    await switchOff('b');
    await switchOff('a');
    await until(() => layout() === 'c|ab');
    await keyOn(document.body, 'z', { ctrlKey: true });
    await until(() => layout() === 'ca|b');
    await keyOn(document.body, 'Z', { ctrlKey: true });
    await until(() => layout() === 'cab|');
  });

  test('at the top once the message is gone, and the focus stays on the page', async () => {
    await openSettings();
    expect(document.querySelector('[data-undo]')).toBeNull();
    await switchOff('b');
    expect(document.querySelector('[data-undo]')).toBeNull();
    await until(() => !note());
    const undo = document.querySelector<HTMLElement>('[data-undo]')!;
    expect(plain(undo)).toBe('Undo');
    await press(undo);
    await until(() => layout() === 'cab|');
    expect(focused()).toBe('Settings');
  });

  test('one that would pay again asks first, and does it only on a yes', async () => {
    const said: boolean[] = [];
    const world = worldWith([account('a', { extra: EXTRA }), account('b')]);
    const state = { world };
    const store = {
      get: () => state,
      subscribe: () => () => {},
      paid: (yes: boolean) => said.push(yes),
    };
    const value = { store: store as never, now: NOW, leaveFor: () => {} };
    const draw = () =>
      show(
        createElement(
          DeskContext.Provider,
          { value },
          createElement(PayAgain, { rules: [rule('a')], policy: PLAIN })
        )
      );
    await draw();
    expect(dialog()!.getAttribute('aria-label') ?? plain(dialog()!.querySelector('h2'))).toBe(
      'Start paying again?'
    );
    expect(plain(dialog()!.querySelector('li'))).toStartWith('a•••Fable 5.2');
    await until(() => focused() === 'Do not pay');
    await press(button('Do not pay'));
    await until(() => said.length);
    await draw();
    await press(button('Pay again'));
    await until(() => said.length > 1);
    expect(said).toEqual([false, true]);
  });
});

describe('the message', () => {
  test('goes by itself, and stays while it is read', async () => {
    await openSettings();
    await switchOff('b');
    const pill = document.querySelector<HTMLElement>('.note')!;
    const over = (name: string) => {
      const event = new PointerEvent(name, { bubbles: true, pointerType: 'mouse' });
      return run(() => void pill.dispatchEvent(event));
    };
    await over('pointerover');
    await wait(STAYS_MS * 1.5);
    expect(note()).not.toBe('');
    await over('pointerout');
    await until(() => !note());
  });

  test.each(['the keyboard', 'the pointer'])(
    'goes after an undo by key with %s in it',
    async (by) => {
      await openSettings();
      await switchOff('b');
      if (by === 'the keyboard') await run(() => button('Undo').focus());
      else {
        const over = new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' });
        await run(() => void document.querySelector('.note')!.dispatchEvent(over));
      }
      await wait(STAYS_MS * 1.5);
      expect(note()).not.toBe('');
      await keyOn(document.activeElement!, 'z', { metaKey: true });
      await until(() => note().startsWith('Undone.'));
      await until(() => !note());
      expect(layout()).toBe('cab|');
    }
  );

  test('its buttons give the focus back to the row they were reached from', async () => {
    await openSettings();
    await press(toggle('b'));
    await until(() => button('Undo'));
    await press(button('Undo'));
    await until(() => layout() === 'cab|');
    expect(focused()).toBe(named(toggle('b')));
  });

  test('a change that failed is taken back and stays said, also on the other views', async () => {
    proxy.fates.push('failing');
    await openSettings();
    await press(toggle('b'));
    await until(() => button('Try again'));
    expect(layout()).toBe('cab|');
    await wait(STAYS_MS * 1.5);
    expect(note()).toBe('Couldn’t save. The file is unchanged.');

    await press(tab('ledger'));
    await until(() => button('Try again'));
    expect(plain(document.querySelector('.troubleBanner'))).toContain('Couldn’t save.');
    await press(button('Try again'));
    expect(focused()).toBe('Ledger');
    await saved();
    expect(proxy.writes[0].accounts_in_use!.claude!.accounts.acc_b).toEqual({ in_use: false });
    await until(() => !document.querySelector('.troubleBanner'));
  });

  test('without the permission to write: said once, and nothing to try again', async () => {
    proxy.fates.push('forbidden');
    await openSettings();
    await press(toggle('b'));
    await until(note);
    expect(note()).toBe('Can’t save. Check your permissions.');
    expect([layout(), !!button('Try again')]).toEqual(['cab|', false]);
    expect(proxy.writes).toEqual([]);
  });

  test('a change of another page is kept, and both are said together', async () => {
    await openSettings();
    proxy.fates.push(() => elsewhere(without('a')));
    await press(toggle('b'));
    await until(() => note().startsWith('Another page changed something too.'));
    await until(() => layout() === 'c|ab');
    expect(proxy.writes[proxy.writes.length - 1].accounts_in_use!.claude!.accounts).toMatchObject({
      acc_a: { in_use: false },
      acc_b: { in_use: false },
    });
  });
});

describe('the way in and out', () => {
  test('Settings recovers from a failed Ledger read and rereads on each entry', async () => {
    const answer = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = (async (input, init) => {
      if (String(input).endsWith('/schema') && ++reads === 1) return new Response(null, { status: 500 });
      return answer(input, init);
    }) as typeof fetch;
    try {
      await openPage('ledger');
      await until(() => reads === 1);
      await press(tab('settings'));
      await until(() => part('claude'));
      const before = reads;
      await press(tab('ledger'));
      await press(tab('settings'));
      await until(() => reads > before);
      expect(proxy.writes).toEqual([]);
    } finally {
      globalThis.fetch = answer;
    }
  });

  test('the browser can show and hide Ledger emails without changing the policy', async () => {
    await openSettings();
    const emails = () => button('Show emails in Ledger');
    await until(emails);
    expect(emails().closest('[data-part="rest"]')).toBeTruthy();
    expect(emails().getAttribute('aria-checked')).toBe('false');
    await press(emails());
    await press(tab('ledger'));
    await until(() => document.body.textContent?.includes('a@example.com'));
    await press(tab('settings'));
    await until(emails);
    expect(emails().getAttribute('aria-checked')).toBe('true');
    await press(emails());
    await press(tab('ledger'));
    await until(() => document.body.textContent?.includes('a•••'));
    expect(document.body.textContent).not.toContain('a@example.com');
    expect(proxy.writes).toEqual([]);
  });

  test('a question that comes up on another view is said there, and leads to it', async () => {
    await openPage('ledger');
    await until(() => button('Manage a•••'));
    await press(tab('settings'));
    await until(() => part());
    expect(leaves()).toBe(true);
    proxy.slow = 30;
    proxy.fates.push(() => elsewhere(without('bc')));
    await press(toggle('a'));
    await press(tab('ledger'));
    const banner = () => document.querySelector<HTMLElement>('.troubleBanner');
    await until(banner);
    expect(plain(banner())).toBe(
      'Claude will stop Another page has just switched off the other accounts. ' +
        'All accounts are off. New messages will fail and say why.Settings'
    );
    expect([dialog(), proxy.writes, leaves()]).toEqual([null, [], false]);
    expect(button('Manage plugins in the panel')).toBeFalsy();

    await press(button('Settings', banner()!));
    await until(dialog);
    expect([banner(), focused()]).toEqual([null, 'Leave it as it is']);
    expect(plain(dialog()!)).toStartWith('Claude will stopAnother page has just switched off');
    await press(button('Leave it as it is'));
    await until(() => !dialog());
    await wait(20);
    expect([focused(), layout(), leaves(), proxy.writes]).toEqual(['Settings', 'a|cb', true, []]);
  });

  test('an account menu names the limit blocking a positive family balance', async () => {
    proxy.more.b = {
      windows: [
        windowOf('7d', 0, '28T09:00'),
        windowOf('7d_fable', 79, '28T09:00'),
      ],
    };
    await openSettings();
    await press(cover('b•••'));
    await until(dialog);
    expect(plain(dialog())).toContain('Weekly Fable · 79% left');
    expect(plain(dialog())).toContain('Weekly quota used up · Resets 12/28 09:00');
  });

  test('press an account state, change nothing and return to the same account', async () => {
    await openPage('ledger');
    await until(() => button('Manage b•••'));
    await press(button('Manage b•••'));
    await until(dialog);
    expect(dialog()!.getAttribute('aria-label')).toBe('b•••');
    await run(() => dialog()!.dispatchEvent(new Event('cancel', { cancelable: true })));
    await until(() => !dialog());
    await press(button('Back to Ledger'));
    await until(() => focused() === 'Manage b•••');
    expect(proxy.writes).toEqual([]);
  });

  test('the pick under account order leads directly to the model editor', async () => {
    proxy.view = rawModelView;
    await openSettings();
    const details = document.querySelector<HTMLDetailsElement>('details[data-part="pick"]')!;
    expect(details.open).toBe(false);
    await run(() => { details.open = true; });
    const pick = document.querySelector<HTMLSelectElement>('select[name="pick-model"]')!;
    await run(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
        pick,
        `claude|${FABLE}`
      );
      pick.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await until(() => button('Edit replacements'));
    await press(button('Edit replacements'));
    // It has no way of its own yet: one is started, and nothing counts before its first step.
    await until(dialog);
    expect(dialog()!.getAttribute('aria-label')).toBe('When Fable 5.2 runs out, use');
    expect(proxy.writes).toEqual([]);
  });

  test('leaving for the panel asks only while a change is being saved', async () => {
    await openSettings();
    await until(() => button(/^Manage plugins/));
    await press(button(/^Manage plugins/));
    expect([ask.asked, ask.opened]).toEqual([[], ['/management.html#/plugins']]);

    // Now the plugin takes its time.
    proxy.lag = null;
    await until(() => part());
    await press(toggle('b'));
    await saved();
    await until(() => button(/^Manage plugins/));
    await press(button(/^Manage plugins/));
    expect([ask.asked, ask.opened.length]).toEqual([['A change is still being saved.'], 1]);
    ask.answer = true;
    await press(button(/^Manage plugins/));
    expect(ask.opened).toHaveLength(2);
  });

  test('a question before a change has saved nothing, so leaving does not ask', async () => {
    elsewhere(without('ab'));
    await openSettings();
    await press(toggle('c'));
    await until(dialog);
    expect([leaves(), proxy.writes]).toEqual([true, []]);
  });

  test('a change that needs an answer after all is not saved, so leaving asks', async () => {
    await openSettings();
    proxy.fates.push(() => elsewhere(without('bc')));
    await press(toggle('a'));
    await until(dialog);
    expect([leaves(), proxy.writes]).toEqual([false, []]);
    await press(button('Leave it as it is'));
    await until(() => !dialog());
    expect(leaves()).toBe(true);
  });

  test('the way to the account page asks the same', async () => {
    proxy.more.a = { reason: 'disabled', unavailable: true };
    proxy.lag = null;
    await openSettings();
    await press(button('Open the account page'));
    expect([ask.asked, ask.opened]).toEqual([[], ['/management.html#/auth-files']]);
    await press(toggle('b'));
    await saved();
    await press(button('Open the account page'));
    expect([ask.asked.length, ask.opened.length]).toEqual([1, 1]);
  });

  test('the provider tabs are for the other views, which keep the chosen one', async () => {
    await openPage('ledger');
    const codex = () => button(/^Codex\s*\(2\)$/);
    await until(codex);
    await press(codex());
    await press(tab('settings'));
    await until(() => part());
    expect([!!codex(), layout('codex')]).toEqual([false, 'ef|']);
    await press(tab('ledger'));
    await until(codex);
    expect(codex().getAttribute('aria-pressed')).toBe('true');
  });

  test('a refused key asks for one, and the page is there again after it', async () => {
    await openSettings();
    proxy.status = 401;
    await run(() => void document.dispatchEvent(new Event('visibilitychange')));
    await until(() => document.querySelector('[name="management-key"]'));
    expect(document.body.textContent).toContain('Key rejected');
    proxy.status = 200;
    await run(() => submitKey('new-test-key'));
    await until(() => part());
    expect([layout(), proxy.writes]).toEqual(['cab|', []]);
  });

  test('a failed policy refresh keeps the last reading and retries the policy', async () => {
    await openSettings();
    const answer = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = (async (input, init) => {
      if (String(input).endsWith('/schema') && ++reads === 1) {
        return new Response(null, { status: 503 });
      }
      return answer(input, init);
    }) as typeof fetch;
    try {
      await press(tab('ledger'));
      await press(tab('settings'));
      await until(() => button('Retry'));
      expect(document.body.textContent).toContain('Last reading · Service unavailable');
      expect(layout()).toBe('cab|');
      await press(button('Retry'));
      await until(() => reads > 1 && !button('Retry'));
      expect(document.body.textContent).not.toContain('Last reading');
      expect(proxy.writes).toEqual([]);
    } finally {
      globalThis.fetch = answer;
    }
  });

  test('a read that failed is said once, beside its Retry and nothing to search', async () => {
    proxy.status = 503;
    await openPage();
    await until(() => button('Retry'));
    expect(document.body.textContent!.split('Service unavailable')).toHaveLength(2);
    expect(find()).toBeNull();
  });
});

describe('what the page never shows', () => {
  test.each(['en', 'zh-TW', 'zh-CN', 'ru'])('an email or a reference, in %s', async (language) => {
    elsewhere({ ...without('bz', 'stop', 'abcz'), claude_extra_usage: [rule('a'), rule('q')] });
    proxy.removed = [{ reference: 'acc_z', label: '' }];
    await i18n.changeLanguage(language);
    await openSettings();
    const clean = () => {
      expect(everything()).not.toMatch(/acc_|@example|sel-0/);
      // Nothing of the editor is left either: every change counts at once.
      expect(everything()).not.toMatch(/quota_(settings|accounts|choice)\./);
    };
    clean();
    await press(cover('b'));
    clean();
    await press(dialog()!.querySelector<HTMLElement>('.item')!);
    await until(note);
    clean();
  });

  test('a button to save: every change counts by itself', async () => {
    await openSettings();
    await switchOff('b');
    const names = [...document.querySelectorAll('button')].map(named);
    expect(names.filter((name) => /save|discard|preview|unsaved/i.test(name))).toEqual([]);
  });
});

// These were tested with the old settings page and are about the frame around it.
describe('the frame', () => {
  const gemini = { accounts: 2, disabled: 0, unchecked: 0, projects: 1, no_project: 0 };
  const filter = () => document.getElementById('provider-search')!.closest('details')!;

  test('the Ledger opens an observed product for seven days despite saved filters', async () => {
    proxy.observed = { gemini };
    await openPage('ledger');
    const saved = { usageView: 'crossing', usagePeriod: '30d' };
    localStorage.setItem('quota-pilot.uiState', JSON.stringify({ view: 'ledger', ...saved }));
    await until(() => button('View usage for Gemini API'));
    await type(find(), 'Gemini');
    await press(button('View usage for Gemini API'));
    const asked = () => proxy.asked.filter((url) => url.pathname.endsWith('/usage')).pop();
    await until(asked);
    expect(asked()!.searchParams.get('account')).toBe('provider:gemini');
    expect(asked()!.searchParams.get('range')).toBe('7d');
    await until(() => find().value === '');
    // The visit leaves the user's own choices for the Usage tab as they were.
    expect(JSON.parse(localStorage.getItem('quota-pilot.uiState')!)).toMatchObject(saved);
  });

  // Safari and Firefox on macOS never focus a clicked button: unless the press is held back, focus
  // goes to nothing and the list closes before the click arrives.
  test('a mouse pick in the provider filter lands where a click moves no focus', async () => {
    proxy.observed = { gemini };
    await openPage('ledger');
    await until(() => document.getElementById('provider-search'));
    const mouse = async (target: HTMLElement) => {
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      await run(() => {
        if (target.dispatchEvent(down)) (document.activeElement as HTMLElement | null)?.blur();
      });
      expect(filter().open).toBe(open);
      await run(() => target.click());
    };
    let open = false;
    const summary = filter().querySelector('summary')!;
    await mouse(summary);
    expect([filter().open, document.activeElement?.id]).toEqual([true, 'provider-search']);
    open = true;
    await mouse(button(/^Gemini API/, filter()));
    expect(filter().open).toBe(false);
    expect(summary.textContent).toContain('Gemini API');
  });

  test('why an observed product has no quota: no reading, or none for its project', async () => {
    proxy.observed = {
      gemini,
      antigravity: {
        ...gemini,
        accounts: 1,
        quota: [
          { source: 'antigravity_business', project: 1, state: 'unsupported', read_at: READ },
        ],
      },
    };
    await openPage('ledger');
    const said = () => document.body.textContent!;
    for (const [name, why, other] of [
      [/^Gemini API/, 'Usage only · remaining quota unavailable', 'for this project'],
      [
        /^Antigravity/,
        'Usage only · the provider doesn’t report quota for this project',
        'remaining quota unavailable',
      ],
    ] as const) {
      await until(() => document.getElementById('provider-search'));
      await press(button(name, filter()));
      await until(() => said().includes(why));
      expect(said()).not.toContain(other);
    }
  });

  test('the header counts the sessions in Settings as in Ledger', async () => {
    await openSettings();
    const count = () => {
      const span = [...document.querySelectorAll('header p > span')][0];
      return [plain(span), span.className];
    };
    const settings = count();
    expect(settings[0]).toMatch(/^\d+ sessions?$/);
    await press(document.getElementById('view-ledger')!);
    await until(() => document.querySelector('.ledger'));
    expect(count()).toEqual(settings);
  });

  test('the header gives the age of the snapshot as the rows do', async () => {
    await openSettings();
    expect(plain(document.querySelector('.metaMuted:last-child'))).toMatch(/^Updated .+/);
  });
});
