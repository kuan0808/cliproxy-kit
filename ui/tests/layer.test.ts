import { mount, withDom } from './setup/dom';

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { act, createElement as h, useLayoutEffect, useState } from 'react';
import { Group, Item, Layer } from '@/features/quota/components/Layer';

const undo: (() => void)[] = [];
// Before the document goes, so what was replaced in it is put back into it.
afterAll(() => undo.forEach((restore) => restore()));
withDom();

type Name = 'menu' | 'sheet' | 'ask' | 'inner';
const WIDTH = 292;
let less = true;
let height = 200;
let row = { left: 300, top: 100, width: 100, height: 40 };
let page: Awaited<ReturnType<typeof mount>>;
let show: (names: Name[]) => void;
let log: string[];
let extra: Record<string, unknown>;

beforeAll(() => {
  const { matchMedia, getComputedStyle } = globalThis;
  globalThis.matchMedia = ((query: string) => ({ matches: less, media: query })) as never;
  globalThis.getComputedStyle = ((el: HTMLElement) => el.style) as never;
  const { prototype } = HTMLElement;
  const { getBoundingClientRect } = prototype;
  prototype.getBoundingClientRect = () => new DOMRect(row.left, row.top, row.width, row.height);
  const own = Object.getOwnPropertyDescriptors(prototype);
  Object.defineProperties(prototype, {
    offsetWidth: { configurable: true, get: () => WIDTH },
    offsetHeight: { configurable: true, get: () => height },
  });
  undo.push(() => {
    Object.assign(globalThis, { matchMedia, getComputedStyle });
    prototype.getBoundingClientRect = getBoundingClientRect;
    const { offsetWidth, offsetHeight } = own;
    Object.defineProperties(prototype, { offsetWidth, offsetHeight });
  });
});

/** A page with a button for each layer. The menu can also open the question as it closes. */
function Page() {
  const [open, setOpen] = useState<Name[]>([]);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    show = setOpen;
  }, []);
  const onClose = (kind: Name) => () => {
    log.push(`closed ${kind}`);
    setOpen((now) => now.filter((name) => name !== kind));
  };
  const item = (name: string, props: object = {}) =>
    h(Item, { key: name, onPress: () => log.push(name), children: name, ...props });
  const choices = (close: () => void) =>
    h(Group, {
      title: 'Choices',
      children: [
        item('one', { on: false }),
        item('two', { on: true }),
        item('off', { disabled: true }),
        item('next', {
          onPress: () => {
            close();
            setOpen((now) => [...now, 'ask']);
          },
        }),
        h('input', { key: 'field' }),
      ],
    });
  return h(
    'div',
    { id: 'scroller' },
    (['menu', 'sheet', 'ask'] as const).map((name) =>
      h('button', {
        key: name,
        id: name,
        onClick: (event) => {
          setAnchor(event.currentTarget);
          setOpen([name]);
        },
      })
    ),
    open.includes('menu') &&
      h(Layer, {
        key: 'menu',
        kind: 'menu',
        label: 'A menu',
        closeLabel: 'Close it',
        anchor,
        onClose: onClose('menu'),
        children: choices,
        ...extra,
      }),
    open.includes('sheet') &&
      h(Layer, {
        key: 'sheet',
        kind: 'sheet',
        label: 'A sheet',
        closeLabel: 'Close it',
        onClose: onClose('sheet'),
        children: [
          h('p', { key: 'words' }, 'words'),
          open.includes('inner') &&
            h(Layer, {
              key: 'inner',
              kind: 'menu',
              label: 'A menu in the sheet',
              closeLabel: 'Close it',
              onClose: onClose('inner'),
              children: item('in'),
            }),
        ],
      }),
    open.includes('ask') &&
      h(Layer, {
        key: 'ask',
        kind: 'ask',
        label: 'A question',
        onClose: onClose('ask'),
        children: [
          h('button', { key: 'yes', id: 'yes', onClick: () => log.push('yes') }, 'Yes'),
          h('button', { key: 'no', id: 'no', 'data-first': '' }, 'No'),
        ],
      })
  );
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const layer = () => $<HTMLDialogElement>('dialog');
const wait = (ms: number) => act(async () => void (await Bun.sleep(ms)));
const focused = () => {
  const el = document.activeElement as HTMLElement;
  return el.id || el.getAttribute('aria-label') || el.textContent;
};
/** Opens a layer as a press does in a browser that focuses what is pressed. */
async function open(name: Name) {
  await page.run(() => {
    $(`#${name}`).focus();
    $(`#${name}`).click();
  });
}
const key = async (name: string) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  await page.run(() => void document.activeElement!.dispatchEvent(event));
  return event.defaultPrevented;
};
/** What the browser sends to an open dialog on Escape. */
const escape = (el: Element = layer()) =>
  page.run(() => void el.dispatchEvent(new Event('cancel', { cancelable: true })));
const click = (el: Element, detail = 1) =>
  page.run(() => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
  });
/** The time the pointer's events carry: a test is as fast as it says, not as its computer. */
let time = 1000;
function pointer(type: string, clientY: number, el: EventTarget = window) {
  const event = new PointerEvent(type, { bubbles: true, pointerId: 1, clientY });
  Object.defineProperty(event, 'timeStamp', { value: time });
  return page.run(() => void el.dispatchEvent(event));
}

beforeEach(async () => {
  [less, height, log, extra] = [true, 200, [], {}];
  row = { left: 300, top: 100, width: 100, height: 40 };
  page = await mount(h(Page));
});
afterEach(() => {
  page.unmount();
  document.documentElement.removeAttribute('data-mobile');
});

test('the focus goes in and comes back, whatever closes the layer', async () => {
  await open('menu');
  expect([layer().open, focused()]).toEqual([true, 'two']);
  await escape();
  await wait(10);
  expect([document.querySelector('dialog'), focused()]).toEqual([null, 'menu']);

  // Where the keyboard starts in a sheet is left to the browser, which this document is not.
  await open('sheet');
  $('[aria-label="Close it"]').focus();
  await click($('[aria-label="Close it"]'));
  await wait(10);
  expect(focused()).toBe('sheet');

  await open('ask');
  expect(focused()).toBe('no');
  await page.run(() => show([]));
  await wait(10);
  expect(focused()).toBe('ask');
  expect(log).toEqual(['closed menu', 'closed sheet']);
});

for (const [name, moves] of [
  ['as the first closes', false],
  ['in the place of the first', true],
] as const) {
  test(`the focus comes back through a second layer that opens ${name}`, async () => {
    less = false;
    await open('menu');
    if (moves) await page.run(() => show(['ask']));
    else await click(layer().querySelectorAll('button')[4]);
    await wait(150);
    expect([document.querySelectorAll('dialog').length, focused()]).toEqual([1, 'no']);
    await escape();
    await wait(230);
    await wait(10);
    expect([document.querySelector('dialog'), focused()]).toEqual([null, 'menu']);
    // One that was taken away as it closed does not speak up later.
    expect(log).toEqual(moves ? ['closed ask'] : ['closed menu', 'closed ask']);
  });
}

test('a press that focuses nothing, as in Safari, gives the focus to what was pressed', async () => {
  await page.run(() => $('#menu').click());
  expect(focused()).toBe('two');
  await escape();
  await wait(10);
  expect(focused()).toBe('menu');
});

test('a press that leaves the focus on something else gives it to what was pressed', async () => {
  const { prototype } = HTMLDialogElement;
  const { showModal, close } = prototype;
  // As the HTML standard has it: a dialog that closes focuses what had the focus when it opened.
  const had = new WeakMap<HTMLDialogElement, HTMLElement>();
  prototype.showModal = function () {
    had.set(this, document.activeElement as HTMLElement);
    showModal.call(this);
  };
  prototype.close = function (value) {
    close.call(this, value);
    had.get(this)?.focus();
  };
  try {
    await page.run(() => {
      $('#sheet').focus();
      $('#menu').click();
    });
    expect(focused()).toBe('two');
    await escape();
    await wait(10);
    expect(focused()).toBe('menu');
  } finally {
    Object.assign(prototype, { showModal, close });
  }
});

test('a layer inside an open one gives the focus back in there', async () => {
  const inner = () => $('dialog dialog') as HTMLDialogElement;
  extra = { children: [h('button', { key: 'more', id: 'more' }, 'more')] };
  await open('menu');
  $('#more').focus();
  const child = h(Layer, {
    key: 'inner',
    kind: 'menu',
    label: 'Inside',
    closeLabel: 'Close it',
    anchor: $('#menu'),
    onClose: () => {},
    children: h(Item, { onPress: () => {}, children: 'in' }),
  });
  extra = { children: [h('button', { key: 'more', id: 'more' }, 'more'), child] };
  await page.run(() => show(['menu', 'inner']));
  expect(inner().contains(document.activeElement)).toBe(true);
  extra = { children: [h('button', { key: 'more', id: 'more' }, 'more')] };
  await page.run(() => show(['menu']));
  await wait(10);
  expect(focused()).toBe('more');
});

test('Escape closes once, after its movement, also when the browser does not ask', async () => {
  less = false;
  await open('sheet');
  await escape();
  await escape();
  expect([layer().dataset.closing, log]).toEqual(['', []]);
  await wait(230);
  expect(log).toEqual(['closed sheet']);

  await open('sheet');
  await page.run(() => layer().close());
  expect([document.querySelector('dialog'), log.length]).toEqual([null, 2]);
});

test('a layer that is closing takes no press', async () => {
  less = false;
  await open('ask');
  await escape();
  await click($('#yes'));
  await wait(230);
  expect(log).toEqual(['closed ask']);
  await open('ask');
  await click($('#yes'));
  expect(log).toEqual(['closed ask', 'yes']);
  await page.run(() => show([]));

  const use = (close: () => void) =>
    h(Item, {
      children: 'use',
      onPress: () => {
        log.push('use');
        close();
      },
    });
  [log, extra] = [[], { children: use }];
  await open('menu');
  await wait(620);
  const item = layer().querySelectorAll('button')[1];
  await click(item, 1);
  await click(item, 2);
  await wait(130);
  expect(log).toEqual(['use', 'closed menu']);
});

test('what closes a menu inside a sheet leaves the sheet open', async () => {
  less = false;
  const inner = () => $('dialog dialog') as HTMLDialogElement;
  await page.run(() => show(['sheet', 'inner']));
  await escape(inner());
  await wait(230);
  expect([log, layer().open, layer().dataset.closing]).toEqual([['closed inner'], true, undefined]);

  await page.run(() => show(['sheet', 'inner']));
  await page.run(() => inner().close());
  expect([log, layer().open]).toEqual([['closed inner', 'closed inner'], true]);
  await escape();
  await wait(230);
  expect(log[2]).toBe('closed sheet');
});

test('arrow keys in a menu inside another walk through that one only', async () => {
  const item = (name: string) => h(Item, { key: name, onPress: () => {}, children: name });
  const inner = h(Layer, {
    key: 'inner',
    kind: 'menu',
    label: 'Inside',
    closeLabel: 'Close it',
    onClose: () => {},
    children: ['a', 'b', 'c'].map(item),
  });
  extra = { children: [item('one'), inner] };
  await open('menu');
  await page.run(() => $('dialog dialog button[class*="item"]').focus());
  await key('ArrowDown');
  expect(focused()).toBe('b');
});

test('arrow keys, Home and End walk through what can be pressed', async () => {
  await open('menu');
  const walked: string[] = [];
  for (const name of ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp', 'ArrowUp', 'Home', 'End']) {
    expect(await key(name)).toBe(true);
    walked.push(focused()!);
  }
  expect(walked).toEqual(['next', 'one', 'next', 'two', 'one', 'one', 'next']);
  // In a field they are the field's.
  layer().querySelector('input')!.focus();
  expect(await key('Home')).toBe(false);
});

test('without a chosen one the keyboard starts on the first', async () => {
  extra = { children: h(Item, { onPress: () => {}, children: 'only' }) };
  await open('menu');
  expect(focused()).toBe('only');
});

test('the second half of a double press does nothing in the layer', async () => {
  await open('menu');
  const two = layer().querySelectorAll('button')[2];
  await click(two, 2);
  await click(layer(), 2);
  expect([log, layer().open]).toEqual([[], true]);
  await wait(620);
  await click(two, 2);
  expect(log).toEqual(['two']);
});

test('the second half of a double press does not switch a box in the layer either', async () => {
  const onChange = () => log.push('switched');
  extra = { children: h('input', { type: 'checkbox', onChange }) };
  await open('menu');
  const box = layer().querySelector('input')!;
  await click(box, 2);
  expect([box.checked, log]).toEqual([false, []]);
  await wait(620);
  await click(box, 2);
  expect([box.checked, log]).toEqual([true, ['switched']]);
});

test('a press beside it closes a menu and a sheet, and not a question', async () => {
  await open('menu');
  // A selection pulled out of it ends outside, and the browser calls that a press there.
  await page.run(() => {
    $('dialog p').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    layer().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  });
  expect(layer().open).toBe(true);
  await click(layer());
  expect(document.querySelector('dialog')).toBe(null);
  await open('ask');
  await click(layer());
  expect([layer().open, document.querySelector('[aria-label="Close it"]')]).toEqual([true, null]);
});

test('a menu opens under what was pressed, or above it without room, inside the window', async () => {
  const at = async (left: number, top: number, props: Record<string, unknown> = {}) => {
    row = { ...row, left, top };
    extra = props;
    await open('menu');
    const { style } = layer();
    const place = [style.left, style.top, style.transformOrigin];
    await escape();
    return place;
  };
  expect(await at(300, 100)).toEqual(['300px', '148px', '0% 0%']);
  expect(await at(300, 700)).toEqual(['300px', '492px', '0% 100%']);
  // At the right edge it ends where the thing pressed ends, 8 px from the window at the least.
  expect(await at(800, 100)).toEqual([`${900 - WIDTH}px`, '148px', '100% 0%']);
  expect(await at(980, 100)).toEqual([`${innerWidth - 8 - WIDTH}px`, '148px', '100% 0%']);
  // Where the hand was, and grows from there.
  expect(await at(0, 100, { x: 500 })).toEqual(['476px', '148px', '24px 0%']);
  expect(await at(0, 100, { x: 10 })).toEqual(['8px', '148px', '2px 0%']);
  // Not under the panel's own buttons, which float over the top of the page's frame.
  height = 500;
  expect((await at(300, 550))[1]).toBe('42px');
  document.documentElement.style.setProperty('--page-pad-top', '70px');
  expect((await at(300, 550))[1]).toBe('260px');
  document.documentElement.style.removeProperty('--page-pad-top');
  height = 740;
  expect(await at(300, 400)).toEqual(['300px', `${innerHeight - 8 - 740}px`, '0% 0%']);
});

test('a menu goes when its place scrolls away or the window changes, a sheet stays', async () => {
  const scroll = (el: Element) => page.run(() => void el.dispatchEvent(new Event('scroll')));
  await open('menu');
  await scroll(layer().querySelector('div')!);
  await page.run(() => void window.dispatchEvent(new Event('resize')));
  expect(layer().open).toBe(true);
  await scroll($('#scroller'));
  expect(log).toEqual(['closed menu']);

  const { innerWidth: width } = window;
  await open('menu');
  await page.run(() => {
    window.innerWidth = width - 100;
    window.dispatchEvent(new Event('resize'));
  });
  expect(log).toEqual(['closed menu', 'closed menu']);

  await open('sheet');
  await scroll($('#scroller'));
  await page.run(() => {
    window.innerWidth = width;
    window.dispatchEvent(new Event('resize'));
  });
  expect(layer().open).toBe(true);
});

test('under a resting pointer nothing looks chosen until it moves', async () => {
  await open('menu');
  const rest = (movementX: number) =>
    page.run(() => void window.dispatchEvent(new PointerEvent('pointermove', { movementX })));
  await rest(0);
  expect(layer().hasAttribute('data-fresh')).toBe(true);
  await rest(1);
  expect(layer().hasAttribute('data-fresh')).toBe(false);
});

test('on a phone the layer goes down with the finger that pulls its head', async () => {
  document.documentElement.setAttribute('data-mobile', '');
  const pull = async (by: number, ms = 1000) => {
    await pointer('pointerdown', 300, $('dialog h2'));
    time += ms;
    await pointer('pointermove', 300 + by);
  };
  await open('sheet');
  await pull(-50);
  expect(layer().style.transform).toBe('translate(0px, 0px)');
  time += 1000;
  await pointer('pointermove', 370);
  expect(layer().style.transform).toBe('translate(0px, 70px)');
  // 35 % of 200 px, slowly: not further, not fast.
  await pointer('pointerup', 370);
  expect([layer().open, layer().style.transform]).toEqual([true, '']);

  await pull(150);
  await pointer('pointercancel', 450);
  expect(layer().open).toBe(true);

  await pull(71);
  await pointer('pointerup', 371);
  expect(log).toEqual(['closed sheet']);

  await open('sheet');
  await pull(24, 50);
  await pointer('pointerup', 324);
  expect(layer().open).toBe(true);
  await pull(26, 50);
  await pointer('pointerup', 326);
  expect(log.length).toBe(2);

  // A question is answered and not pulled away.
  await open('ask');
  await pull(150);
  await pointer('pointerup', 450);
  expect([layer().open, layer().style.transform]).toEqual([true, '']);
});

/** The part of the page that can be seen, as the browser tells it when the keyboard comes. */
function seen(height: number, more: { pageTop?: number; scale?: number } = {}) {
  const view = Object.assign(new EventTarget(), { height, pageTop: 0, scale: 1, ...more });
  const own = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: view });
  const change = (type: string, next: object) =>
    page.run(() => void Object.assign(view, next).dispatchEvent(new Event(type)));
  const restore = () => {
    if (own) Object.defineProperty(window, 'visualViewport', own);
    else Reflect.deleteProperty(window, 'visualViewport');
  };
  return { change, restore };
}
const covered = () => layer().style.getPropertyValue('--covered') || '0px';

for (const mobile of [true, false]) {
  const where = mobile ? 'on a phone' : 'in a wide window';
  test(`${where} the layer keeps clear of the keyboard, and goes back with it`, async () => {
    document.documentElement.toggleAttribute('data-mobile', mobile);
    const view = seen(innerHeight);
    try {
      await open('sheet');
      await view.change('resize', { height: innerHeight - 300 });
      expect(covered()).toBe('300px');
      // Chrome moves what is seen to the lower end by itself: nothing is covered then.
      await view.change('scroll', { pageTop: 300 });
      expect(covered()).toBe('0px');
      await view.change('scroll', { pageTop: 0 });
      // The focus alone does not move it: the finger may still be on another of its buttons.
      await page.run(() => (document.activeElement as HTMLElement).blur());
      expect(covered()).toBe('300px');
      await view.change('resize', { height: innerHeight });
      expect(covered()).toBe('0px');
    } finally {
      view.restore();
    }
  });

  test(`${where} a layer that opens while the keyboard is up keeps clear of it`, async () => {
    document.documentElement.toggleAttribute('data-mobile', mobile);
    const view = seen(468);
    const { prototype } = Element;
    const { scrollIntoView } = prototype;
    const brought: (string | null)[] = [];
    prototype.scrollIntoView = function (this: Element) {
      brought.push(this.textContent);
    };
    try {
      row = { ...row, top: 500 };
      await open('menu');
      expect([covered(), brought]).toEqual(['300px', ['two']]);
      // 200 px of menu end 8 px above the keyboard; a phone's stands at the bottom by its styles.
      expect(layer().style.top).toBe(mobile ? '' : '260px');
      await view.change('resize', { height: innerHeight });
      expect([covered(), layer().open]).toEqual(['0px', true]);
    } finally {
      prototype.scrollIntoView = scrollIntoView;
      view.restore();
    }
  });

  test(`${where} a browser bar and a page that is zoomed in do not move the layer`, async () => {
    document.documentElement.toggleAttribute('data-mobile', mobile);
    const view = seen(innerHeight);
    try {
      await open('sheet');
      await view.change('resize', { height: innerHeight - 80 });
      expect(covered()).toBe('0px');
      await view.change('resize', { height: innerHeight / 2, scale: 2 });
      expect(covered()).toBe('0px');
    } finally {
      view.restore();
    }
  });
}

test('in the panel the layer stays above the keyboard while Safari scrolls up to the field', async () => {
  document.documentElement.setAttribute('data-mobile', '');
  const { innerHeight: tall, parent, frameElement } = window;
  const view = seen(292);
  const panel = {
    location: { href: '' },
    visualViewport: window.visualViewport,
    scrollY: 0,
  };
  const frame = { getBoundingClientRect: () => new DOMRect(0, -panel.scrollY, 750, 292) };
  const put = (own: object) => {
    for (const [name, value] of Object.entries(own)) {
      Object.defineProperty(window, name, { configurable: true, writable: true, value });
    }
  };
  try {
    put({ parent: panel, frameElement: frame, innerHeight: 292 });
    await open('sheet');
    await view.change('resize', { height: 57 });
    expect(covered()).toBe('235px');
    // As Safari 27 told it on an iPhone held sideways: `offsetTop` was 88 as well.
    panel.scrollY = 88;
    await view.change('scroll', { pageTop: 88, offsetTop: 88 });
    expect(covered()).toBe('147px');
  } finally {
    put({ parent, frameElement, innerHeight: tall });
    view.restore();
  }
});

test('in a wide window a menu moves up from the keyboard, stays open and moves back', async () => {
  const root = document.documentElement;
  const { innerHeight: tall } = window;
  const view = seen(tall);
  const top = () => layer().style.top;
  try {
    // What was pressed lies behind the keyboard itself: 200 px of menu end 8 px above it.
    row = { ...row, top: 500 };
    await open('menu');
    expect(top()).toBe('548px');
    await view.change('resize', { height: 468 });
    expect([top(), layer().hasAttribute('data-short')]).toEqual(['260px', false]);
    await view.change('resize', { height: tall });
    expect([top(), layer().open, log]).toEqual(['548px', true, []]);
    await escape();

    // A phone held sideways: 402 px, 80 for the panel's buttons and 215 for the keyboard.
    root.style.setProperty('--page-pad-top', '70px');
    window.innerHeight = 402;
    [row, height] = [{ ...row, top: 150 }, 99];
    await view.change('resize', { height: 402 });
    await open('menu');
    expect(top()).toBe('198px');
    await view.change('resize', { height: 187 });
    expect([top(), layer().hasAttribute('data-short')]).toEqual(['80px', true]);
    await view.change('resize', { height: 402 });
    expect([top(), layer().hasAttribute('data-short')]).toEqual(['198px', false]);
  } finally {
    window.innerHeight = tall;
    root.style.removeProperty('--page-pad-top');
    view.restore();
  }
});

test('with little room above the keyboard the head scrolls too, and the field is brought in', async () => {
  const root = document.documentElement;
  const { innerHeight: tall } = window;
  root.setAttribute('data-mobile', '');
  root.style.setProperty('--page-pad-top', '90px');
  const view = seen(tall);
  try {
    await open('menu');
    const field = layer().querySelector('input')!;
    const whole = () => layer().hasAttribute('data-short');
    const brought: boolean[] = [];
    field.scrollIntoView = () => void brought.push(whole());
    await page.run(() => field.focus());
    await view.change('resize', { height: tall - 300 });
    expect([whole(), brought]).toEqual([false, [false]]);
    // Held sideways: 375 px, less 100 for the panel's buttons and 215 for the keyboard.
    window.innerHeight = 375;
    await view.change('resize', { height: 160 });
    expect([covered(), whole(), brought]).toEqual(['215px', true, [false, true]]);
    await view.change('resize', { height: 375 });
    expect([covered(), whole()]).toEqual(['0px', false]);
  } finally {
    window.innerHeight = tall;
    root.style.removeProperty('--page-pad-top');
    view.restore();
  }
});

test('an open layer follows the keyboard on a page that is kept, not on one thrown away', async () => {
  document.documentElement.setAttribute('data-mobile', '');
  const view = seen(innerHeight);
  const leave = (persisted: boolean) =>
    page.run(() => void window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted })));
  try {
    await open('sheet');
    await leave(true);
    await view.change('resize', { height: innerHeight - 300 });
    expect(covered()).toBe('300px');
    await view.change('scroll', { pageTop: 300 });
    expect(covered()).toBe('0px');
    await leave(false);
    await view.change('scroll', { pageTop: 0 });
    await view.change('resize', {});
    expect(covered()).toBe('0px');
  } finally {
    view.restore();
  }
});

test('on a phone a layer that is let go comes back and never rises above its place', async () => {
  document.documentElement.setAttribute('data-mobile', '');
  [less, height] = [false, 800];
  await open('sheet');
  const highest = async () => {
    const seen: number[] = [];
    while (layer().style.transform) {
      seen.push(new DOMMatrixReadOnly(layer().style.transform).m42);
      await wait(5);
    }
    expect(seen.length).toBeGreaterThan(3);
    return Math.min(...seen);
  };
  // Pulled down slowly, then on with 440 px/s, or back up with 1500.
  for (const by of [22, -75]) {
    await pointer('pointerdown', 300, $('dialog h2'));
    time += 1000;
    await pointer('pointermove', 500);
    time += 50;
    await pointer('pointermove', 500 + by);
    await pointer('pointerup', 500 + by);
    expect(await highest()).toBeGreaterThanOrEqual(0);
  }
  // Not pulled down at all, only flicked up.
  await pointer('pointerdown', 300, $('dialog h2'));
  time += 50;
  await pointer('pointermove', 225);
  await pointer('pointerup', 225);
  await wait(60);
  expect(new DOMMatrixReadOnly(layer().style.transform || 'none').m42).toBeGreaterThanOrEqual(0);

  await wait(400);
  await escape();
  await pointer('pointerdown', 300, $('dialog h2'));
  await pointer('pointermove', 400);
  expect(layer().style.transform).toBe('');
});

for (const [name, held] of [
  ['springs back', false],
  ['is still in the hand', true],
] as const) {
  test(`on a phone a layer that is closed while it ${name} is left to its way out`, async () => {
    document.documentElement.setAttribute('data-mobile', '');
    less = false;
    await open('sheet');
    await pointer('pointerdown', 300, $('dialog h2'));
    time += 1000;
    await pointer('pointermove', 360);
    if (!held) await pointer('pointerup', 360);
    const inline = () => [layer().style.transform, layer().style.transition];
    expect(new DOMMatrixReadOnly(layer().style.transform).m42).toBeGreaterThan(5);
    if (held) await escape();
    else await click(layer());
    expect(inline()).toEqual(['', '']);
    await pointer('pointermove', 380);
    await wait(60);
    await pointer('pointerup', 380);
    expect([layer().dataset.closing, ...inline()]).toEqual(['', '', '']);
    await wait(180);
    expect(log).toEqual(['closed sheet']);
  });
}
