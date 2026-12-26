import { mount, withDom } from './setup/dom';

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { act, createElement, useLayoutEffect, useState } from 'react';
import { useDeck, type DeckOptions, type Shelves } from '@/features/quota/hooks/useDeck';

const undo: (() => void)[] = [];
// Before the document goes, so what was replaced in it is put back into it.
afterAll(() => undo.forEach((restore) => restore()));
withDom();

/** The list starts here in the window, its rows are this high, and it scrolls in this frame. */
const TOP = 200;
const ROW = 80;
const FRAME = { top: 100, height: 500 };

let less = true;
let long = false;
let heights: Record<string, number> = {};
let glides: string[] = [];

const px = (value: string) => parseFloat(value) || 0;
const sizeOf = (el: HTMLElement) => heights[el.dataset.flip ?? ''] ?? ROW;
/** The test document lays nothing out: a row stands after those with a lower place in the grid. */
function offsetOf(el: HTMLElement, line: 'gridRow' | 'gridColumn') {
  if (!el.dataset.flip || !el.parentElement) return 0;
  return [...el.parentElement.children]
    .filter((other) => px((other as HTMLElement).style[line]) < px(el.style[line]))
    .reduce((sum, other) => sum + sizeOf(other as HTMLElement), 0);
}
const listSize = (el: HTMLElement) =>
  [...el.children].reduce((sum, row) => sum + sizeOf(row as HTMLElement), 0);
const inCols = (el: HTMLElement) => !!el.closest('[data-lay="cols"]');

function measure(name: string, get: (el: HTMLElement) => number) {
  const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
  Object.defineProperty(HTMLElement.prototype, name, {
    configurable: true,
    get(this: HTMLElement) {
      return get(this);
    },
  });
  undo.push(() => {
    if (own) Object.defineProperty(HTMLElement.prototype, name, own);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  });
}

beforeAll(() => {
  measure('offsetTop', (el) => (inCols(el) ? 0 : offsetOf(el, 'gridRow')));
  measure('offsetLeft', (el) => (inCols(el) ? offsetOf(el, 'gridColumn') : 0));
  measure('offsetHeight', (el) => (inCols(el) ? ROW : sizeOf(el)));
  measure('offsetWidth', (el) => (inCols(el) ? sizeOf(el) : 300));
  measure('clientWidth', (el) => (inCols(el) ? listSize(el) : 300));
  measure('clientHeight', (el) =>
    el.id === 'frame' ? FRAME.height : inCols(el) ? ROW : listSize(el)
  );
  measure('scrollHeight', (el) => (el.id === 'frame' && long ? 2000 : 0));
  const { getBoundingClientRect, animate } = HTMLElement.prototype;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.id === 'frame') return new DOMRect(0, FRAME.top, 300, FRAME.height);
    const top = TOP - document.getElementById('frame')!.scrollTop;
    if (!this.dataset.flip) return new DOMRect(0, top, 300, this.clientHeight);
    const at = new DOMMatrixReadOnly(this.style.transform || 'none');
    return new DOMRect(
      this.offsetLeft + at.m41,
      top + this.offsetTop + at.m42,
      this.offsetWidth,
      this.offsetHeight
    );
  };
  HTMLElement.prototype.animate = function (this: HTMLElement, frames) {
    glides.push(`${this.dataset.flip} ${(frames as Keyframe[])[0].transform}`);
    return { cancel() {} } as Animation;
  };
  const { matchMedia, getComputedStyle } = globalThis;
  // Everything the list asks for stands on the element, and the real one takes some 20 ms.
  globalThis.getComputedStyle = ((el: HTMLElement) => el.style) as never;
  globalThis.matchMedia = ((query: string) => ({ matches: less, media: query })) as never;
  undo.push(() => {
    Object.assign(HTMLElement.prototype, { getBoundingClientRect, animate });
    Object.assign(globalThis, { matchMedia, getComputedStyle });
  });
});

type Setup = Partial<DeckOptions> & { on?: string[]; off?: string[] };
type Drop = { on: string[]; off: string[]; only?: string };
let page: Awaited<ReturnType<typeof mount>> | undefined;
let drops: Drop[];
let presses: string[];
let seen: { over: string | null; view: Shelves; held: string; lifted: boolean };
let change: (next: Shelves) => void;

function List({ on = ['a', 'b', 'c'], off = ['d', 'e'], ...options }: Setup) {
  const [shelves, setShelves] = useState<Shelves>({ on, off });
  const deck = useDeck<HTMLDivElement>({
    lay: 'rows',
    shelves,
    onDrop: (next, only) => {
      drops.push({ ...next, ...(only && { only }) });
      setShelves(next);
    },
    ...options,
  });
  const { view, over, held, lifted } = deck;
  useLayoutEffect(() => {
    change = setShelves;
    seen = { view, over, held, lifted };
  }, [view, over, held, lifted]);
  const all = [...view.on, ...view.off];
  const line = options.lay === 'cols' ? 'gridColumn' : 'gridRow';
  return createElement(
    'div',
    { id: 'frame', style: { overflowY: 'auto' }, 'data-lay': options.lay },
    createElement(
      'div',
      { ref: deck.box },
      deck.order.map((id) =>
        createElement(
          'div',
          {
            key: id,
            'data-flip': id,
            'data-on': view.on.includes(id) ? '' : undefined,
            style: { [line]: all.indexOf(id) + 1 },
          },
          createElement(
            'button',
            {
              onPointerDown: deck.down(id),
              onKeyDown: deck.keys(id),
              onClick: () => presses.push(id),
            },
            createElement('span', { 'data-grip': '' })
          )
        )
      )
    )
  );
}

const open = async (setup: Setup = {}) => {
  page = await mount(createElement(List, setup));
};
const row = (id: string) => document.querySelector<HTMLElement>(`[data-flip="${id}"]`)!;
const inDocument = () =>
  [...document.querySelectorAll<HTMLElement>('[data-flip]')].map((el) => el.dataset.flip).join('');
const layout = () => `${seen.view.on.join('')}|${seen.view.off.join('')}`;
const wait = (ms: number) => act(async () => void (await Bun.sleep(ms)));
const offset = (id: string) => {
  const at = new DOMMatrixReadOnly(row(id).style.transform || 'none');
  return { x: at.m41, y: at.m42 };
};

/** The pointer, and the time its events carry: a test is as fast as it says, not as its computer. */
let hand = { type: 'mouse', x: 0, y: 0, t: 0 };
function point(name: string, target: EventTarget, buttons = 1, button = 0) {
  const event = new PointerEvent(name, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: hand.type,
    clientX: hand.x,
    clientY: hand.y,
    buttons,
    button,
  });
  Object.defineProperty(event, 'timeStamp', { value: hand.t });
  return page!.run(() => void target.dispatchEvent(event));
}
/** Presses in the middle of a row as it lies now, or on its grip. */
async function press(id: string, type = 'mouse', on = 'button', button = 0) {
  const frame = row(id).getBoundingClientRect();
  const [x, y] = [frame.left + frame.width / 2, frame.top + frame.height / 2];
  hand = { type, x, y, t: hand.t + 1000 };
  await point('pointerdown', row(id).querySelector(on)!, button === 2 ? 2 : 1, button);
}
async function move(y: number, x = 0, ms = 1000) {
  hand = { ...hand, x: hand.x + x, y: hand.y + y, t: hand.t + ms };
  await point('pointermove', window);
}
async function release(name = 'pointerup') {
  await point(name, window, 0);
}
/** Throws it with this speed in px/s, over 50 ms. */
async function fling(speed: number) {
  for (let i = 0; i < 5; i += 1) await move(speed / 100, 0, 10);
  await release();
}
async function key(id: string, name: string) {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  await page!.run(() => void row(id).querySelector('button')!.dispatchEvent(event));
  return event.defaultPrevented;
}
const click = (id: string) => page!.run(() => row(id).querySelector('button')!.click());

beforeEach(() => {
  [less, long, heights, glides, drops, presses] = [true, false, {}, [], [], []];
  document.scrollingElement!.scrollTop = 0;
});
afterEach(async () => {
  await release('pointercancel');
  page?.unmount();
  page = undefined;
  // The click that would still be swallowed, so the next test's is not.
  window.dispatchEvent(new MouseEvent('click'));
});

test('a mouse lifts a row after 4 px and not before', async () => {
  await open();
  await press('b');
  await move(3);
  expect(seen.lifted).toBe(false);
  await move(1);
  expect(seen).toMatchObject({ lifted: true, held: 'b' });
  await release();
  expect(drops).toEqual([]);
});

test('a press that does not move is a press, and a second button lifts nothing', async () => {
  await open();
  await press('b');
  await release();
  await click('b');
  expect(presses).toEqual(['b']);

  await press('b', 'mouse', 'button', 2);
  await move(50);
  expect([seen.lifted, layout()]).toEqual([false, 'abc|de']);
});

test('a finger lifts at once on the grip, where a tap is still a press', async () => {
  await open();
  await press('b', 'touch', '[data-grip]');
  expect(seen.lifted).toBe(true);
  await release();
  await click('b');
  expect([seen.lifted, presses, drops]).toEqual([false, ['b'], []]);
});

test('a finger elsewhere lifts after a hold, and one that moves before that scrolls', async () => {
  await open();
  const scrolls = () => {
    const event = new Event('touchmove', { bubbles: true, cancelable: true });
    row('b').dispatchEvent(event);
    return !event.defaultPrevented;
  };
  await press('b', 'touch');
  await move(-9);
  await wait(300);
  expect([seen.lifted, scrolls()]).toEqual([false, true]);
  await release('pointercancel');

  await press('b', 'touch');
  await move(7);
  await wait(150);
  expect(seen.lifted).toBe(false);
  await wait(150);
  expect([seen.lifted, scrolls()]).toEqual([true, false]);
});

test('a row stays under the pointer and gives at most 12 px sideways', async () => {
  await open();
  await press('b');
  await move(30, 900);
  expect(offset('b').y).toBe(30);
  expect(offset('b').x).toBeGreaterThan(8);
  expect(offset('b').x).toBeLessThan(12);
  await move(0, -1800);
  expect(offset('b').x).toBeGreaterThan(-12);
});

test('two rows change places when the held one covers half of the other, from either side', async () => {
  await open();
  await press('a');
  await move(40);
  expect(layout()).toBe('abc|de');
  await move(1);
  expect(layout()).toBe('bac|de');
  // Its place has moved, and it is still under the pointer.
  expect(offset('a').y).toBe(41 - ROW);
  await move(-1);
  expect(layout()).toBe('abc|de');
  await release('pointercancel');

  await press('c');
  await move(-39);
  expect(layout()).toBe('abc|de');
  await move(-1);
  expect(layout()).toBe('acb|de');
  await move(1);
  expect(layout()).toBe('abc|de');
});

test('half is measured on the other row, whatever the height of each', async () => {
  heights = { a: 60, b: 120, c: 200 };
  await open();
  await press('a');
  await move(60);
  expect(layout()).toBe('abc|de');
  await move(1);
  expect(layout()).toBe('bac|de');
  await move(158);
  expect(layout()).toBe('bac|de');
  await move(2);
  expect(layout()).toBe('bca|de');
});

test('the others make room at once while the order in the document stays', async () => {
  less = false;
  await open();
  await press('a');
  await move(90);
  expect(layout()).toBe('bac|de');
  expect(inDocument()).toBe('abcde');
  expect(glides).toEqual([`b translate(0px, ${ROW}px)`]);
  await release();
  // On its way to its place it is not moved in the document either.
  expect([inDocument(), seen.held, seen.lifted]).toEqual(['abcde', 'a', false]);
  expect(drops).toEqual([{ on: ['b', 'a', 'c'], off: ['d', 'e'] }]);
  await wait(700);
  expect([inDocument(), seen.held, row('a').style.transform]).toEqual(['bacde', '', '']);
});

test('above the first a row is only the first, until it is held there', async () => {
  await open({ sortOff: (ids) => [...ids].sort() });
  await press('b');
  await move(-ROW * 2);
  expect([layout(), seen.over]).toEqual(['bac|de', null]);
  await wait(200);
  expect(seen.over).toBe(null);
  await move(-1);
  expect(seen.over).toBe(null);
  await wait(200);
  expect([layout(), seen.over]).toEqual(['b|acde', 'only']);
  // Pulled back, the others are in use again.
  await move(40);
  expect([layout(), seen.over]).toEqual(['bac|de', null]);
  await move(-40);
  await wait(200);
  await release();
  expect(drops).toEqual([{ on: ['b'], off: ['a', 'c', 'd', 'e'], only: 'b' }]);
});

test('a pull that goes too far for a moment is still "first"', async () => {
  await open();
  await press('b');
  await move(-ROW * 3);
  await release();
  expect(drops).toEqual([{ on: ['b', 'a', 'c'], off: ['d', 'e'] }]);
});

test('a high row has to go 96 px above the first place and not more', async () => {
  heights = { b: 200 };
  await open();
  await press('b');
  await move(-ROW - 96);
  await wait(200);
  expect(seen.over).toBe(null);
  await move(-1);
  await wait(200);
  expect(seen.over).toBe('only');
});

test('the only one in use cannot be made the only one', async () => {
  await open({ on: ['a'], off: ['b'] });
  await press('a');
  await move(-300);
  await wait(200);
  expect([layout(), seen.over]).toEqual(['a|b', null]);
});

test('below the end of the ones in use a row is left out', async () => {
  await open({ sortOff: (ids) => [...ids].sort() });
  await press('b');
  // Its middle on the end, as that was when it was lifted.
  await move(ROW * 1.5);
  expect([layout(), seen.over]).toEqual(['acb|de', null]);
  await move(1);
  expect([layout(), seen.over]).toEqual(['ac|bde', 'off']);
  await move(-1);
  expect([layout(), seen.over]).toEqual(['acb|de', null]);
  await move(1);
  await release();
  expect(drops).toEqual([{ on: ['a', 'c'], off: ['b', 'd', 'e'] }]);
});

test('a row that is left out comes back where it is put', async () => {
  await open();
  await press('d');
  await move(-ROW * 2);
  expect([layout(), seen.over]).toEqual(['adbc|e', null]);
  await release();
  expect(drops).toEqual([{ on: ['a', 'd', 'b', 'c'], off: ['e'] }]);
});

test('without the two ends a row is only ever put in order', async () => {
  await open({ two: false, off: [] });
  await press('b');
  await move(-400);
  await wait(200);
  expect([layout(), seen.over]).toEqual(['bac|', null]);
  await move(900);
  expect([layout(), seen.over]).toEqual(['acb|', null]);
});

test('a throw carries a row on, but leaves none out and lets none stand alone', async () => {
  await open();
  await press('a');
  // 30 px by hand and 39 by the throw.
  await fling(600);
  expect(drops[0]).toEqual({ on: ['b', 'a', 'c'], off: ['d', 'e'] });
  // Far below the end of the ones in use, it is the last of them.
  await press('b');
  await fling(3000);
  expect(drops[1]).toEqual({ on: ['a', 'c', 'b'], off: ['d', 'e'] });
  await press('b');
  await fling(-6000);
  expect(drops[2]).toEqual({ on: ['b', 'a', 'c'], off: ['d', 'e'] });
});

test('a throw out of the place above the first keeps the others in use', async () => {
  // Down with 1500 px/s while it still lies there, or further up.
  for (const [by, drop] of [
    [15, { on: ['b', 'a', 'c'], off: ['d', 'e'] }],
    [-15, { on: ['b'], off: ['a', 'c', 'd', 'e'], only: 'b' }],
  ] as const) {
    drops = [];
    await open({ sortOff: (ids) => [...ids].sort() });
    await press('b');
    await move(-ROW - 200);
    await wait(200);
    for (let i = 0; i < 5; i += 1) await move(by, 0, 10);
    expect(seen.over).toBe('only');
    await release();
    expect(drops).toEqual([drop] as never);
    page!.unmount();
  }
});

test('a throw brings a row back into use, also one that was only just pulled out', async () => {
  await open();
  await press('d');
  await fling(-600);
  expect(drops[0]).toEqual({ on: ['a', 'b', 'd', 'c'], off: ['e'] });

  await press('a');
  await move(ROW * 3.5 + 40);
  expect(seen.over).toBe('off');
  await fling(-600);
  expect(drops[1]).toEqual({ on: ['b', 'd', 'c', 'a'], off: ['e'] });
});

for (const [name, end] of [
  ['Escape', () => key('b', 'Escape')],
  ['a cancelled pointer', () => release('pointercancel')],
  // The button went up outside the window: the next move comes without one.
  ['a button that is up already', () => point('pointermove', window, 0)],
] as const) {
  test(`${name} puts everything back`, async () => {
    await open();
    await press('b');
    await move(200);
    expect(layout()).toBe('ac|deb');
    await end();
    expect([layout(), seen.lifted, seen.over]).toEqual(['abc|de', false, null]);
    expect([drops, row('b').style.transform]).toEqual([[], '']);
  });
}

test('the press that ends a drag is not a press on the row', async () => {
  await open();
  await press('b');
  await move(50);
  await release();
  await click('b');
  expect(presses).toEqual([]);
  await click('b');
  expect(presses).toEqual(['b']);

  // Escape ends it long before the hand lets go.
  await press('b');
  await move(50);
  await key('b', 'Escape');
  await wait(100);
  await release();
  await click('b');
  expect(presses).toEqual(['b']);
  await wait(65);
  await click('b');
  expect(presses).toEqual(['b', 'b']);
});

test('near the edge of what is seen the frame of the page scrolls along', async () => {
  long = true;
  await open();
  const frame = document.getElementById('frame')!;
  await press('b');
  await move(100);
  await wait(60);
  expect(frame.scrollTop).toBe(0);
  // 60 px above the end of the frame, which is not the end of the window.
  await move(FRAME.top + FRAME.height - 60 - hand.y);
  await wait(200);
  const far = frame.scrollTop;
  expect(far).toBeGreaterThan(5);
  expect(document.scrollingElement!.scrollTop).toBe(0);
  await move(-100);
  const { scrollTop } = frame;
  await wait(60);
  expect(frame.scrollTop).toBe(scrollTop);
  // It stops with the end of the list, and what lies below that, in sight.
  await move(170);
  await wait(500);
  expect(frame.scrollTop).toBeCloseTo(130, -1);
  // However it scrolled, back over the list it is under the pointer.
  await move(-300);
  const { top } = row('b').getBoundingClientRect();
  expect(top + ROW / 2).toBeCloseTo(hand.y, 0);
});

test('a finger that holds a row does not scroll the page, even when the browser goes on', async () => {
  long = true;
  await open();
  const frame = document.getElementById('frame')!;
  frame.scrollTop = 50;
  await press('b', 'touch');
  await wait(300);
  expect(seen.lifted).toBe(true);
  frame.scrollTop = 90;
  await wait(60);
  expect(frame.scrollTop).toBe(50);
  // A mouse has a wheel for that, and the row stays under it.
  await release();
  await press('b');
  await move(20);
  frame.scrollTop = 90;
  await wait(60);
  expect(frame.scrollTop).toBe(90);
  expect(row('b').getBoundingClientRect().top + ROW / 2).toBeCloseTo(hand.y, 0);
});

test('a row that may not move does not lift, nor does the only one', async () => {
  await open({ fixed: (id) => id === 'e' });
  await press('e');
  await move(-200);
  expect(seen.lifted).toBe(false);
  await release();
  page!.unmount();
  await open({ on: ['a'], off: [] });
  await press('a');
  await move(100);
  expect(seen.lifted).toBe(false);
});

test('a row that is still settling is taken up where it is seen', async () => {
  less = false;
  await open();
  await press('b');
  await move(200);
  await wait(20);
  await key('b', 'Escape');
  await wait(50);
  await release();
  const before = offset('b').y;
  expect(before).toBeGreaterThan(5);
  await press('b');
  await move(4);
  expect(seen.lifted).toBe(true);
  const { top } = row('b').getBoundingClientRect();
  expect(Math.abs(top - (TOP + ROW + before))).toBeLessThan(before);
  await move(10);
  expect(row('b').getBoundingClientRect().top - top).toBeCloseTo(10, 5);
});

test('a row that comes to rest under a finger before it lifts stays in its place', async () => {
  less = false;
  // Half of the next row is 3 px, so a small error would change their places.
  heights = { c: 6 };
  await open();
  await press('b');
  await move(60);
  await key('b', 'Escape');
  await release();
  while (offset('b').y > 8) await wait(4);
  await press('b', 'touch');
  await wait(300);
  expect(seen.lifted).toBe(true);
  expect(Math.abs(offset('b').y)).toBeLessThan(1);
  await release();
  expect([layout(), drops]).toEqual(['abc|de', []]);
});

test('a row that comes to rest under a mouse before it lifts moves as far as the mouse', async () => {
  less = false;
  await open();
  await press('b');
  await move(200);
  await key('b', 'Escape');
  await release();
  await press('b');
  expect(offset('b').y).toBeGreaterThan(5);
  await wait(700);
  expect(offset('b').y).toBe(0);
  await move(4);
  expect(seen.lifted).toBe(true);
  expect(offset('b').y).toBeCloseTo(4, 5);
  await release();
  expect([layout(), drops]).toEqual(['abc|de', []]);
});

test('taking up another row lets the last one glide home', async () => {
  less = false;
  await open();
  await press('b');
  await move(30);
  await release();
  expect(offset('b').y).toBeGreaterThan(5);
  await press('c');
  await move(5);
  expect(seen.held).toBe('c');
  expect(row('b').style.transform).toBe('');
  expect(glides[glides.length - 1]).toStartWith('b translate(0px, ');
});

test('arrow keys, Home and End move a row in use at once', async () => {
  less = false;
  await open();
  const focused = row('a').querySelector('button')!;
  focused.focus();
  expect(await key('a', 'ArrowDown')).toBe(true);
  expect(layout()).toBe('bac|de');
  expect(await key('a', 'End')).toBe(true);
  expect(layout()).toBe('bca|de');
  await key('a', 'ArrowUp');
  expect(layout()).toBe('bac|de');
  await key('c', 'Home');
  expect(layout()).toBe('cba|de');
  // Past an end nothing happens, and a row that is left out has no place to move.
  const count = drops.length;
  await key('c', 'ArrowUp');
  expect(await key('d', 'ArrowUp')).toBe(false);
  expect(drops.length).toBe(count);
  expect([glides, document.activeElement === focused]).toEqual([[], true]);
});

test('steps side by side are put in order from left to right, without the two ends', async () => {
  await open({ lay: 'cols', off: [] });
  await press('a');
  await move(0, 41);
  expect(layout()).toBe('bac|');
  await move(400, 500);
  await wait(200);
  expect([layout(), seen.over]).toEqual(['bca|', null]);
  await release();
  expect(drops).toEqual([{ on: ['b', 'c', 'a'], off: [] }]);
  await key('a', 'ArrowLeft');
  expect(layout()).toBe('bac|');
});

test('with less motion nothing glides or settles', async () => {
  await open();
  await press('a');
  await move(120);
  await release();
  expect([layout(), seen.held, row('a').style.transform, glides]).toEqual(['bac|de', '', '', []]);
});

test('a change from elsewhere while one is held puts it back and shows that change', async () => {
  await open();
  await press('a');
  await move(120);
  expect(layout()).toBe('bac|de');
  await page!.run(() => change({ on: ['a', 'c'], off: ['b', 'd', 'e'] }));
  expect([layout(), seen.lifted, drops]).toEqual(['ac|bde', false, []]);
  // One that is gone is not drawn, held or not.
  await release();
  await press('a');
  await move(20);
  await page!.run(() => change({ on: ['c'], off: ['d'] }));
  expect([layout(), inDocument(), seen.lifted]).toEqual(['c|d', 'cd', false]);
});
