import { mount, withDom } from './setup/dom';

import { afterEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { ProviderTabs } from '@/components/ProviderTabs';
import '@/i18n';

withDom();

let page: Awaited<ReturnType<typeof mount>> | undefined;
afterEach(() => {
  page?.unmount();
  page = undefined;
});

/** The menu stands at 100 px, with a border of 1 and its rows from 151 on. Nothing is laid out here. */
async function open(heights: number[], room: number) {
  const types = heights.map((_, i) => `provider-${i}`);
  page = await mount(
    createElement(ProviderTabs, {
      types,
      counts: Object.fromEntries(types.map((type) => [type, 1])),
      active: types[0],
      observed: types.slice(3),
      onChange: () => {},
    })
  );
  const menu = document.querySelector<HTMLElement>('details > div')!;
  let end = 151;
  menu.querySelectorAll('button').forEach((row, i) => {
    const bottom = (end += heights[i]);
    row.getBoundingClientRect = () => ({ bottom: bottom - menu.scrollTop }) as DOMRect;
  });
  menu.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
  Object.defineProperties(menu, {
    clientTop: { value: 1 },
    clientHeight: { get: () => Math.min(room, end - 101) },
    scrollHeight: { value: end - 101 },
  });
  document.querySelector('details')!.open = true;
  const fit = () => page!.run(() => window.dispatchEvent(new Event('resize')));
  await fit();
  return { menu, fit };
}

test('a list that is too long for its menu ends between two rows', async () => {
  // Rows end at 187, 223, 271.4, 307.4 and 343.4; the room ends at 291, inside the fourth.
  const { menu, fit } = await open([36, 36, 48.4, 36, 36], 190);
  // To the end of the third row, and the border under it.
  expect(parseFloat(menu.style.maxHeight)).toBeCloseTo(172.4, 5);
  // Scrolled on, the menu keeps its height and its place.
  menu.scrollTop = 40;
  await fit();
  expect(parseFloat(menu.style.maxHeight)).toBeCloseTo(172.4, 5);
  expect(menu.scrollTop).toBe(40);
});

test('a list that fits keeps the height it has', async () => {
  const { menu } = await open([36, 36, 36, 36], 400);
  expect(menu.style.maxHeight).toBe('');
});
