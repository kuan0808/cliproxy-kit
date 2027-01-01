import { mount, withDom } from './setup/dom';

import { afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { act, createElement } from 'react';
import { Help } from '@/features/quota/components/settings/Help';
import { POOL_ASK, POWERSHELL, SHELL } from '@/features/quota/localExamples';
import i18n from '@/i18n';

setDefaultTimeout(30_000);
withDom();

let page: Awaited<ReturnType<typeof mount>>;
let mouse: boolean;
let copied: string[];
let denied: boolean;
beforeAll(async () => {
  await i18n.changeLanguage('en');
});
beforeEach(() => {
  [mouse, copied, denied] = [true, [], false];
  globalThis.matchMedia = ((media: string) => ({
    matches: media.includes('hover') && mouse,
    media,
  })) as never;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (denied) throw new Error('not allowed');
        copied.push(text);
      },
    },
  });
});
afterEach(() => page.unmount());

const open = async () => {
  page = await mount(createElement(Help, { onClose: () => {} }));
};
const all = () => document.querySelector('dialog')!.textContent!;
const codes = () => [...document.querySelectorAll('code')].map((el) => el.textContent!);

test.each([
  ['MacIntel', SHELL, 'On an Intel Mac', (name: string) => `export ${name}=`],
  ['Linux x86_64', SHELL, 'On Linux', (name: string) => `export ${name}=`],
  ['Win32', POWERSHELL, 'in PowerShell', (name: string) => `$env:${name} = `],
])(
  'on %s every command is one of localExamples, and none holds a key or an address',
  async (platform, here, says, sets) => {
    Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
    await open();
    const shown = codes();
    const [url, key] = ['fill_url', 'fill_key'].map((word) => i18n.t(`quota_help.${word}`));
    for (const command of Object.values(here))
      if (typeof command === 'string') expect(shown).toContain(command);
    // The variables quota-pool and quota-session read, as their --help names them.
    expect(shown).toContain(`${sets('QUOTA_POOL_URL')}'${url}'\n${sets('QUOTA_POOL_KEY')}'${key}'`);
    expect(shown).toContain(POOL_ASK);
    expect(all()).toContain(says);
    const gemini = shown.find((code) => /gemini/i.test(code))!;
    expect([gemini.includes(url), gemini.includes(key)]).toEqual([true, true]);
    expect(gemini).not.toMatch(/proxy address|client key/);
  }
);

test('the tools are closed, and opening one closes the others', async () => {
  await open();
  const tools = [...document.querySelectorAll('details')];
  expect(tools).toHaveLength(4);
  expect(tools.some((el) => el.open)).toBe(false);
  // The browser does it for those that share a name.
  expect(new Set(tools.map((el) => el.getAttribute('name'))).size).toBe(1);
  expect(tools[0].getAttribute('name')).toBeTruthy();
});

test('keys are told only to those with a mouse and a keyboard', async () => {
  const words = i18n.t('quota_help.how_drag_keys');
  await open();
  expect(all()).toContain(words);
  page.unmount();
  mouse = false;
  await open();
  expect(all()).not.toContain(words);
  expect(all()).toContain(i18n.t('quota_help.how_drag'));
});

test.each(['zone', 'ring'])('the %s is explained only where the page draws it', async (mark) => {
  const words = i18n.t(`quota_help.how_${mark}`);
  await open();
  expect(all()).not.toContain(words);
  page.unmount();
  const column = document.body.appendChild(document.createElement('i'));
  column.dataset[mark] = '';
  column.getClientRects = () => [{}] as never;
  await open();
  expect(all()).toContain(words);
  column.remove();
});

test('copying says so for a moment; where it is not allowed the text is selected', async () => {
  await open();
  const button = document.querySelector<HTMLElement>('pre + button')!;
  await page.run(() => button.click());
  expect([copied, button.textContent]).toEqual([[codes()[0]], i18n.t('quota_help.copied')]);
  await act(() => Bun.sleep(2600));
  expect(button.textContent).toBe(i18n.t('quota_help.copy'));
  denied = true;
  await page.run(() => button.click());
  expect(button.textContent).toContain(i18n.t('quota_help.copy_pick').replace('⌘', '').slice(0, 5));
  expect(getSelection()!.toString()).toBe(codes()[0]);
});
