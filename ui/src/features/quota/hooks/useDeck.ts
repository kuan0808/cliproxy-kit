/**
 * Things in an order, moved by hand: rows one below the other, or steps side by side. For rows, up
 * is more and down is less: above the first a row stands alone, below the last one in use it is left
 * out.
 *
 * What the caller draws:
 * - The list has `ref={deck.box}` and `position: relative`, and is a grid. Its rows stand in
 *   `deck.order`, each with `data-flip={id}` and its place as `grid-row` (`grid-column` for steps):
 *   while something is held the order in the document stays, since moving the element would end the
 *   drag in Safari.
 * - Whatever lies among the things in use has `data-on`, also a text that stands there when none is.
 * - What lifts a row has `onPointerDown={deck.down(id)}` and `onKeyDown={deck.keys(id)}`, and in its
 *   styles `touch-action: manipulation; user-select: none`. In it, `data-grip` marks where a finger
 *   lifts at once; that part has `touch-action: none`.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  EASE,
  give,
  project,
  settle,
  shown,
  speedOf,
  still,
  type Point,
  type Sample,
  type Settling,
} from '../motion';

/** A mouse lifts after this far. */
const LIFT_PX = 4;
/** A finger lifts after this long, unless it moved further than this before: then it scrolls. */
const HOLD_MS = 260;
const SCROLL_PX = 8;
/** "Only this one" is a whole row above the first place, at most this far, and for this long. */
const ALONE_PX = 96;
const ALONE_MS = 150;
/** This near the edge of what is seen of the list, it scrolls along. */
const EDGE_PX = 76;
/** How far a row goes past the last place that means something before it only gives. */
const PAST_PX = 14;

export interface Shelves {
  /** In use, in their order. */
  on: string[];
  off: string[];
}

/** What letting go would mean beyond the order. */
export type Target = 'off' | 'only' | null;

export interface DeckOptions {
  shelves: Shelves;
  /** Sorts the ones left out, so a dropped one lands where it will stay. */
  sortOff?: (ids: string[]) => string[];
  lay: 'rows' | 'cols';
  /** False for rows without the two ends that mean something else. Steps side by side have none. */
  two?: boolean;
  /** Those that do not lift. */
  fixed?: (id: string) => boolean;
  /** Has to change `shelves` at once, or the row goes back first. `only`: the one to stand alone. */
  onDrop: (next: Shelves, only?: string) => void;
}

interface Hold {
  id: string;
  el: HTMLElement;
  pointer: number;
  touch: boolean;
  grip: boolean;
  /** Where the pointer went down, where on the row that was, and where it is now. */
  down: Point;
  grab: Point;
  at: Point;
  track: Sample[];
  timer?: number;
  lifted: boolean;
  /** Whether the pointer went far enough for a drag. */
  moved: boolean;
  /** The ids on either shelf when it was lifted. */
  members: string;
  /** Where the first place starts, what lies between two, and where the ones in use ended then. */
  start: number;
  gap: number;
  edge: number;
  /** Since it lies above the first: the wait, and whether that was long enough. */
  above?: { timer: number; long: boolean };
  scroller?: Element;
  frame: number;
}

type Box = Point & { w: number; h: number };

const boxOf = (el: HTMLElement): Box => ({
  x: el.offsetLeft,
  y: el.offsetTop,
  w: el.offsetWidth,
  h: el.offsetHeight,
});
const without = (ids: string[], id: string) => ids.filter((other) => other !== id);
const same = (a: Shelves, b: Shelves) =>
  a.on.join() === b.on.join() && a.off.join() === b.off.join();
const membersOf = ({ on, off }: Shelves) => `${[...on].sort().join()}|${[...off].sort().join()}`;
const rowsOf = (deck: HTMLElement) => [...deck.querySelectorAll<HTMLElement>('[data-flip]')];
/** Where the last of the ones in use ends. */
const endOf = (deck: HTMLElement) =>
  Math.max(
    0,
    ...[...deck.querySelectorAll<HTMLElement>('[data-on]')].map(
      (el) => el.offsetTop + el.offsetHeight
    )
  );

/** What the list scrolls in: the page's root element in the product, not its window. */
function scrollerOf(el: HTMLElement): Element {
  for (let up = el.parentElement; up; up = up.parentElement) {
    if (
      /auto|scroll/.test(getComputedStyle(up).overflowY) &&
      up.scrollHeight > up.clientHeight &&
      up !== document.body
    ) {
      return up;
    }
  }
  return document.scrollingElement ?? document.documentElement;
}

/**
 * How far a point lies inside the zone at an edge of what is seen of the scroller, and how far the
 * list still reaches past that edge: it scrolls along to its ends and not out of sight.
 */
function pastEdge(scroller: Element, y: number, reach: { top: number; bottom: number }) {
  const whole = scroller === (document.scrollingElement ?? document.documentElement);
  const frame = whole ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
  const top = Math.max(0, frame.top) + EDGE_PX;
  const bottom = Math.min(innerHeight, frame.bottom) - EDGE_PX;
  if (y < top) return { by: Math.max(-EDGE_PX, y - top), left: Math.max(0, top - reach.top) };
  if (y > bottom) {
    return { by: Math.min(EDGE_PX, y - bottom), left: Math.max(0, reach.bottom - bottom) };
  }
  return { by: 0, left: 0 };
}

/** Glides an element to its place from an offset. */
function glide(el: HTMLElement, from: Point) {
  const animation = el.animate(
    [{ transform: `translate(${from.x}px, ${from.y}px)` }, { transform: 'none' }],
    { duration: 260, easing: EASE }
  );
  animation.id = 'glide';
}

function stopGlide(el: HTMLElement) {
  for (const animation of el.getAnimations()) if (animation.id === 'glide') animation.cancel();
}

/**
 * The press that ends a drag is not a press on the row, also when Escape or a change from elsewhere
 * ended it before the hand let go.
 */
function swallowClick(pointer: number, released: boolean) {
  const until = new AbortController();
  const { signal } = until;
  const soon = () => setTimeout(() => until.abort(), 60);
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    until.abort();
  };
  window.addEventListener('click', swallow, { capture: true, signal });
  if (released) {
    soon();
    return;
  }
  const up = (event: PointerEvent) => {
    if (event.pointerId === pointer) soon();
  };
  window.addEventListener('pointerup', up, { signal });
  window.addEventListener('pointercancel', up, { signal });
}

export function useDeck<T extends HTMLElement = HTMLUListElement>(options: DeckOptions) {
  const { shelves, lay } = options;
  const members = membersOf(shelves);
  /** The list. */
  const box = useRef<T>(null);
  /** What lies under the ones in use, as high as they are. */
  const plate = useRef<HTMLDivElement>(null);
  /** How the list lies while one is held, and whose places that was worked out for. */
  const [trial, setTrial] = useState<{ view: Shelves; members: string } | null>(null);
  const [hand, setHand] = useState<{ id: string; up: boolean } | null>(null);
  /** The order in the document while something is held. */
  const [frozen, setFrozen] = useState<string[] | null>(null);
  const [over, setOver] = useState<Target>(null);

  const view = trial?.members === members ? trial.view : shelves;
  const ids = [...view.on, ...view.off];
  const order = frozen
    ? [...frozen.filter((id) => ids.includes(id)), ...ids.filter((id) => !frozen.includes(id))]
    : ids;

  const hold = useRef<Hold | null>(null);
  const settling = useRef<(Settling & { id: string; el: HTMLElement }) | null>(null);
  const places = useRef(new Map<string, Box>());
  /** The next change of places was made by key and does not glide. */
  const quiet = useRef(false);
  const live = useRef({ ...options, view, members });
  useLayoutEffect(() => {
    live.current = { ...options, view, members };
  });

  const inRows = () => live.current.lay === 'rows';
  const hasEnds = () => inRows() && live.current.two !== false;
  /** Whether "only this one" would change anything. */
  const canStandAlone = (h: Hold) => {
    const { on } = live.current.shelves;
    return hasEnds() && !(on.length === 1 && on[0] === h.id);
  };
  const beyond = (h: Hold) => Math.min(h.el.offsetHeight, ALONE_PX);

  /** Puts the held one under the pointer and returns where it is now, in the list's coordinates. */
  const follow = useCallback((): Point => {
    const h = hold.current;
    const deck = box.current;
    if (!h?.lifted || !deck) return { x: 0, y: 0 };
    const frame = deck.getBoundingClientRect();
    const right = deck.clientWidth - h.el.offsetWidth;
    const bottom = deck.clientHeight - h.el.offsetHeight;
    let x = h.at.x - frame.left - deck.clientLeft - h.grab.x;
    let y = h.at.y - frame.top - deck.clientTop - h.grab.y;
    // A row keeps to its column: only up and down mean something.
    if (inRows()) x = h.el.offsetLeft + give(x - h.el.offsetLeft, 12);
    else if (x < 0) x = give(x);
    else if (x > right) x = right + give(x - right);
    // It goes as far as its two ends by itself, and beyond them only with pull.
    const least = canStandAlone(h) ? h.start - beyond(h) - PAST_PX : 0;
    const most = hasEnds() ? Math.max(bottom, h.edge - h.el.offsetHeight / 2 + PAST_PX) : bottom;
    if (y < least) y = least + give(y - least);
    else if (y > most) y = most + give(y - most);
    h.el.style.transform = `translate(${x - h.el.offsetLeft}px, ${y - h.el.offsetTop}px)`;
    return { x, y };
    // It reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Everything that changed its place glides there from where it is seen now. */
  const key = JSON.stringify([lay, view.on, view.off, hand]);
  useLayoutEffect(() => {
    const deck = box.current;
    if (!deck) return;
    const next = new Map<string, Box>();
    const jump = quiet.current || still();
    const moving = hold.current?.lifted ? hold.current.id : settling.current?.id;
    for (const el of rowsOf(deck)) {
      const id = el.dataset.flip!;
      const now = boxOf(el);
      const was = places.current.get(id);
      next.set(id, now);
      if (id === moving) {
        if (hold.current?.lifted) follow();
        else if (was && settling.current) {
          const { at } = settling.current;
          at.x += was.x - now.x;
          at.y += was.y - now.y;
          el.style.transform = `translate(${at.x}px, ${at.y}px)`;
        }
        continue;
      }
      if (!was || (was.x === now.x && was.y === now.y)) continue;
      const seen = shown(el);
      stopGlide(el);
      if (!jump) glide(el, { x: was.x - now.x + seen.x, y: was.y - now.y + seen.y });
    }
    if (plate.current) {
      plate.current.style.transition = jump || places.current.size === 0 ? 'none' : '';
      plate.current.style.height = `${endOf(deck)}px`;
    }
    places.current = next;
    quiet.current = false;
  }, [key, follow]);

  // A new width moves everything at once.
  useEffect(() => {
    const deck = box.current;
    if (!deck) return;
    const watch = new ResizeObserver(() => {
      if (plate.current && !hold.current?.lifted) {
        plate.current.style.transition = 'none';
        plate.current.style.height = `${endOf(deck)}px`;
      }
      for (const el of rowsOf(deck)) places.current.set(el.dataset.flip!, boxOf(el));
    });
    watch.observe(deck);
    return () => watch.disconnect();
  }, []);

  /** Ends the way home of the last one that was dropped. */
  const rest = (glides: boolean) => {
    const last = settling.current;
    if (!last) return;
    last.stop();
    settling.current = null;
    last.el.style.transform = '';
    if (glides && !still()) glide(last.el, last.at);
  };

  const isAbove = (h: Hold, y: number) => canStandAlone(h) && y < h.start - beyond(h);
  /** What letting go at this height would mean. */
  const target = (h: Hold, y: number): Target => {
    if (!hasEnds()) return null;
    if (isAbove(h, y)) return h.above?.long ? 'only' : null;
    return y + h.el.offsetHeight / 2 > h.edge ? 'off' : null;
  };

  /** How the list lies with the held one at this point. What letting go would do is laid out already. */
  const layOut = (h: Hold, at: Point, aims: Target): Shelves => {
    const { shelves: now, sortOff = (ids: string[]) => ids } = live.current;
    const on = without(now.on, h.id);
    const off = without(now.off, h.id);
    if (aims === 'only') return { on: [h.id], off: sortOff([...on, ...off]) };
    if (aims === 'off') {
      return { on, off: now.off.includes(h.id) ? now.off : sortOff([...off, h.id]) };
    }
    // Two change places as soon as the held one covers half of the other. Whichever way it comes,
    // that is when its start passes the middle the other has while the held one is not among them.
    const rows = inRows();
    let from = h.start;
    let place = 0;
    for (const id of on) {
      const el = rowsOf(box.current!).find((row) => row.dataset.flip === id);
      const size = el ? (rows ? el.offsetHeight : el.offsetWidth) : 0;
      if (from + size / 2 >= (rows ? at.y : at.x)) break;
      from += size + h.gap;
      place += 1;
    }
    return { on: [...on.slice(0, place), h.id, ...on.slice(place)], off };
  };

  const drag = () => {
    const h = hold.current;
    if (!h?.lifted || !box.current) return;
    const at = follow();
    if (!isAbove(h, at.y)) {
      clearTimeout(h.above?.timer);
      h.above = undefined;
    } else if (!h.above) {
      const above = { long: false, timer: 0 };
      above.timer = window.setTimeout(() => {
        above.long = true;
        act.current.drag();
      }, ALONE_MS);
      h.above = above;
    }
    const aims = target(h, at.y);
    const next = layOut(h, at, aims);
    setOver(aims);
    if (same(next, live.current.view)) return;
    live.current.view = next;
    setTrial({ view: next, members: h.members });
  };

  /** Where in the window the held one still means something, above the list and below it. */
  const reachOf = (h: Hold, deck: HTMLElement) => {
    const { top, bottom } = deck.getBoundingClientRect();
    if (!hasEnds()) return { top, bottom };
    return {
      top: top - beyond(h) - PAST_PX,
      bottom: bottom + h.el.offsetHeight / 2 + PAST_PX,
    };
  };

  const lift = () => {
    const h = hold.current;
    const deck = box.current;
    if (!h || h.lifted) return;
    if (!deck || !h.el.isConnected) {
      hold.current = null;
      return;
    }
    // One that is still on its way is taken up where it is seen, not where it was touched.
    const seen = shown(h.el);
    if (seen.x !== 0 || seen.y !== 0) {
      const frame = h.el.getBoundingClientRect();
      h.grab = { x: h.at.x - frame.left, y: h.at.y - frame.top };
    }
    rest(settling.current?.id !== h.id);
    stopGlide(h.el);
    h.lifted = true;
    h.members = live.current.members;
    const style = getComputedStyle(deck);
    h.start = parseFloat(inRows() ? style.paddingTop : style.paddingLeft) || 0;
    h.gap = parseFloat(inRows() ? style.rowGap : style.columnGap) || 0;
    h.edge = endOf(deck);
    const scroller = scrollerOf(deck);
    h.scroller = scroller;
    const { on, off } = live.current.view;
    setFrozen((now) => now ?? [...on, ...off]);
    setHand({ id: h.id, up: true });
    if (h.touch) navigator.vibrate?.(8);
    follow();
    // Near an edge the list comes along. However it scrolls, the held one stays under the pointer.
    let top = scroller.scrollTop;
    let last = performance.now();
    let owed = 0;
    const roll = (now: number) => {
      if (hold.current !== h) return;
      const { by, left } =
        h.moved && inRows() ? pastEdge(scroller, h.at.y, reachOf(h, deck)) : { by: 0, left: 0 };
      const frames = Math.min(64, Math.max(0, now - last)) / (1000 / 60);
      last = now;
      // Whole pixels, since a browser may round a smaller step to none.
      owed = left ? Math.max(-left, Math.min(left, owed + (by / 7) * frames)) : 0;
      const step = Math.trunc(owed);
      owed -= step;
      // Safari goes on with a scroll that it was already weighing when the finger's hold was up, and
      // no longer asks. The finger holds a row now, so the page stays where it was.
      if (h.touch && scroller.scrollTop !== top) scroller.scrollTop = top;
      if (step) scroller.scrollTop += step;
      if (scroller.scrollTop !== top) {
        top = scroller.scrollTop;
        act.current.drag();
      }
      h.frame = requestAnimationFrame(roll);
    };
    h.frame = requestAnimationFrame(roll);
  };

  /** Lets go at this moment, or without one puts everything back. `released`: the pointer is up. */
  const finish = (letGo: number | null, released = true) => {
    const cancel = letGo === null;
    const h = hold.current;
    if (!h) return;
    clearTimeout(h.timer);
    clearTimeout(h.above?.timer);
    cancelAnimationFrame(h.frame);
    if (!h.lifted) {
      hold.current = null;
      return;
    }
    const was = live.current.shelves;
    const rows = inRows();
    const speed = cancel ? { x: 0, y: 0 } : speedOf(h.track, letGo);
    const at = follow();
    // A flick carries it on to where the throw was going. A throw can bring one back into use, but
    // only an end it already lies on leaves it out or lets it stand alone.
    const thrown = {
      x: rows ? at.x : at.x + project(speed.x),
      y: rows ? at.y + project(speed.y) : at.y,
    };
    let aims = cancel ? null : target(h, at.y);
    if (aims === 'off' && target(h, thrown.y) !== 'off') aims = null;
    const next = cancel || !box.current ? was : layOut(h, thrown, aims);
    const from = shown(h.el);
    hold.current = null;
    setOver(null);
    setHand({ id: h.id, up: false });
    setTrial(null);
    let arrived = false;
    const way = settle(h.el, from, rows ? { x: 0, y: speed.y } : speed, () => {
      arrived = true;
      settling.current = null;
      setHand(null);
      setFrozen(null);
    });
    if (!arrived) settling.current = { ...way, id: h.id, el: h.el };
    // A touch on the grip lifts at once; without a move it is still a press.
    if (h.moved || !h.grip || !released) swallowClick(h.pointer, released);
    if (!same(next, was)) live.current.onDrop(next, aims === 'only' ? h.id : undefined);
  };

  const act = useRef({ lift, drag, finish });
  useLayoutEffect(() => {
    act.current = { lift, drag, finish };
  });
  // Somebody else took one of them in or out: what is in the hand was meant for another list.
  useLayoutEffect(() => {
    if (hold.current?.lifted && hold.current.members !== members) act.current.finish(null, false);
  }, [members]);

  useEffect(() => {
    const listening = new AbortController();
    const { signal } = listening;
    const move = (event: PointerEvent) => {
      const h = hold.current;
      if (!h || event.pointerId !== h.pointer) return;
      // The button went up where this page could not hear it.
      if (!h.touch && event.buttons === 0) {
        act.current.finish(null);
        return;
      }
      h.at = { x: event.clientX, y: event.clientY };
      h.track.push({ t: event.timeStamp, ...h.at });
      if (h.track.length > 12) h.track.shift();
      const far = Math.hypot(h.at.x - h.down.x, h.at.y - h.down.y);
      if (!h.lifted) {
        if (h.touch && far > SCROLL_PX) act.current.finish(null);
        if (h.touch || far < LIFT_PX) return;
        act.current.lift();
      }
      if (far >= LIFT_PX) h.moved = true;
      act.current.drag();
    };
    const up = (event: PointerEvent) => {
      if (event.pointerId === hold.current?.pointer) {
        act.current.finish(event.type === 'pointerup' ? event.timeStamp : null);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !hold.current?.lifted) return;
      event.preventDefault();
      event.stopPropagation();
      act.current.finish(null, false);
    };
    /** While one is held the page does not scroll, open its own menu or drag a picture. */
    const keep = (event: Event) => {
      if (hold.current?.lifted && event.cancelable) event.preventDefault();
    };
    window.addEventListener('pointermove', move, { signal });
    window.addEventListener('pointerup', up, { signal });
    window.addEventListener('pointercancel', up, { signal });
    window.addEventListener('keydown', escape, { capture: true, signal });
    window.addEventListener('touchmove', keep, { passive: false, signal });
    window.addEventListener('contextmenu', keep, { signal });
    window.addEventListener(
      'dragstart',
      (event) => {
        if (hold.current) event.preventDefault();
      },
      { signal }
    );
    return () => {
      listening.abort();
      clearTimeout(hold.current?.timer);
      clearTimeout(hold.current?.above?.timer);
      cancelAnimationFrame(hold.current?.frame ?? 0);
      hold.current = null;
      settling.current?.stop();
      settling.current = null;
    };
  }, []);

  const down = (id: string) => (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || hold.current || live.current.fixed?.(id)) return;
    const { on, off } = live.current.view;
    if (on.length + off.length < 2) return;
    const el = event.currentTarget.closest<HTMLElement>('[data-flip]');
    if (!el || !box.current?.contains(el)) return;
    const frame = el.getBoundingClientRect();
    const seen = shown(el);
    const at = { x: event.clientX, y: event.clientY };
    const touch = event.pointerType !== 'mouse';
    const grip = touch && !!(event.target as Element).closest('[data-grip]');
    hold.current = {
      id,
      el,
      pointer: event.pointerId,
      touch,
      grip,
      down: at,
      grab: { x: at.x - frame.left + seen.x, y: at.y - frame.top + seen.y },
      at,
      track: [{ t: event.timeStamp, ...at }],
      timer: touch && !grip ? window.setTimeout(() => act.current.lift(), HOLD_MS) : undefined,
      lifted: false,
      moved: false,
      members,
      start: 0,
      gap: 0,
      edge: 0,
      frame: 0,
    };
    if (grip) lift();
  };

  /** Moves one that is in use without a hand. It is there at once. */
  const nudge = (id: string, by: number | 'first' | 'last') => {
    const { on, off } = live.current.shelves;
    const from = on.indexOf(id);
    const to = by === 'first' ? 0 : by === 'last' ? on.length - 1 : from + by;
    if (hold.current?.lifted || live.current.fixed?.(id)) return;
    if (from < 0 || to < 0 || to >= on.length || to === from) return;
    if (settling.current) {
      rest(false);
      setHand(null);
      setFrozen(null);
    }
    const next = without(on, id);
    next.splice(to, 0, id);
    quiet.current = true;
    live.current.onDrop({ on: next, off });
  };

  const keys = (id: string) => (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const steps: Record<string, number | 'first' | 'last'> = {
      ArrowUp: -1,
      ArrowDown: 1,
      Home: 'first',
      End: 'last',
      ...(lay === 'cols' && { ArrowLeft: -1, ArrowRight: 1 }),
    };
    if (!(event.key in steps) || !shelves.on.includes(id)) return;
    event.preventDefault();
    nudge(id, steps[event.key]);
  };

  return {
    box,
    plate,
    /** What letting go now would mean beyond the order. */
    over,
    /** How the list lies: while one is held, as it would after letting go. */
    view,
    /** The one in the hand, or on its way to its place. */
    held: hand?.id ?? '',
    lifted: !!hand?.up,
    /** The order to draw the rows in. */
    order,
    down,
    keys,
    nudge,
  };
}
