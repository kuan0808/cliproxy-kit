/**
 * One layer for everything that opens: a menu beside what was pressed, a sheet at the side, a
 * question in the middle. On a phone each comes up from the bottom. The browser's own dialog keeps
 * the focus inside and closes on Escape. Every word comes from the caller.
 */
import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { IconX } from '@/components/ui/icons';
import { keyboardCover, keyboardView } from '@/host';
import { settle, shown, speedOf, still, THROW, type Sample, type Settling } from '../motion';
import styles from './layer.module.scss';

export type LayerKind = 'menu' | 'sheet' | 'ask';

interface LayerBase {
  /** Its name for a screen reader, and its title unless `title` is given. */
  label: string;
  title?: ReactNode;
  /**
   * What was pressed. A menu opens beside it, and under the whole row when it lies in a
   * `[data-row]`. Safari does not focus a button that a mouse presses, so there the focus goes back
   * to this one: give it for a sheet and a question too.
   */
  anchor?: HTMLElement | null;
  /** Called once it is gone, whatever closed it. For a question that means no, unless answered. */
  onClose: () => void;
  children: ReactNode | ((close: () => void) => ReactNode);
}

export type LayerProps = LayerBase &
  (
    | {
        kind: 'menu';
        closeLabel: string;
        /** Where the anchor was pressed: the menu opens there, not at its edge. */
        x?: number;
        side?: 'below' | 'end';
        wide?: boolean;
        /** A few choices beside a control that says what they are for: only a phone shows a head. */
        plain?: boolean;
      }
    | { kind: 'sheet'; closeLabel: string }
    /** Without a close button: its answers and Escape are the only ways out. */
    | { kind: 'ask'; closeLabel?: undefined }
  );

const GAP = 8;
const ROOM_FOR_A_FIXED_HEAD = 200;
const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled), select, [tabindex]';
const PRESSABLE = 'button:not(:disabled), a[href]';

/** What was in hand before a layer opened, also through one that opens as another closes. */
const before = new WeakMap<Element, HTMLElement>();
/** The same of a layer that goes away in the very change that brings the next one. */
let handedOn: HTMLElement | undefined;

const phone = () => document.documentElement.hasAttribute('data-mobile');

function inHand(anchor?: HTMLElement | null) {
  const active = document.activeElement as HTMLElement | null;
  const closing = active?.closest('dialog[data-closing]');
  if (closing) return before.get(closing);
  const pressed =
    anchor?.closest<HTMLElement>(FOCUSABLE) ??
    anchor?.closest('[data-row]')?.querySelector<HTMLElement>(FOCUSABLE) ??
    undefined;
  if (active && active !== document.body) {
    const layer = active.closest('dialog');
    const inside = layer && !layer.contains(anchor!);
    return !pressed || inside || pressed.contains(active) ? active : pressed;
  }
  return handedOn?.isConnected ? handedOn : pressed;
}

/** Where the page's frame is free of the panel's own buttons, which float over its top. */
function headOf() {
  const pad = getComputedStyle(document.documentElement).getPropertyValue('--page-pad-top');
  return parseFloat(pad) + 10 || GAP;
}

/** Puts a menu under what was pressed, or above it without room there, and lets it grow from it. */
function place(
  el: HTMLElement,
  anchor: HTMLElement,
  x?: number,
  side?: 'below' | 'end',
  covered = 0
) {
  const at = anchor.getBoundingClientRect();
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  const most = innerWidth - GAP - width;
  const least = headOf();
  const end = innerHeight - covered;
  // What belongs to a row opens under the row, so the row it speaks of stays in view.
  const row = anchor.closest('[data-row]')?.getBoundingClientRect();
  const floor = (row ? row.bottom - 4 : at.bottom) + GAP;
  const above = Math.min(row ? row.top + 4 : at.top, end) - GAP - height;
  const atEnd = x === undefined && (side === 'end' || at.left > most);
  const wanted = x !== undefined ? x - 24 : atEnd ? at.right - width : at.left;
  const left = Math.max(GAP, Math.min(wanted, most));
  const fits = floor + height <= end - GAP;
  const up = !fits && above >= least;
  const top = fits ? floor : up ? above : Math.max(least, end - GAP - height);
  const from = x !== undefined ? `${x - left}px` : atEnd ? '100%' : '0%';
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  el.style.transformOrigin = `${from} ${up ? '100%' : '0%'}`;
}

export function Layer(props: LayerProps) {
  const { kind, label, title, anchor, closeLabel, onClose, children } = props;
  const menu = props.kind === 'menu' ? props : undefined;
  const box = useRef<HTMLDialogElement>(null);
  const [closing, setClosing] = useState(false);
  const openedAt = useRef(0);
  const pressedOutside = useRef(false);
  const pulling = useRef<AbortController | null>(null);
  const resting = useRef<Settling | null>(null);
  const told = useRef(onClose);
  useLayoutEffect(() => {
    told.current = onClose;
  });

  const close = () => setClosing(true);
  useLayoutEffect(() => {
    if (!closing) return;
    const el = box.current!;
    pulling.current?.abort();
    pulling.current = null;
    resting.current?.stop();
    resting.current = null;
    el.style.transition = '';
    el.style.transform = '';
    const finish = () => {
      el.close();
      told.current();
    };
    if (still()) {
      finish();
      return;
    }
    const timer = setTimeout(finish, kind === 'menu' && !phone() ? 100 : 200);
    return () => clearTimeout(timer);
  }, [closing, kind]);

  useLayoutEffect(() => {
    const el = box.current!;
    if (!el.open) {
      const from = inHand(anchor);
      if (from) {
        before.set(el, from);
        // A dialog that closes gives the focus back to what had it when it opened.
        from.focus({ preventScroll: true });
      }
      el.showModal();
      openedAt.current = performance.now();
    }
    // The keyboard starts on what is chosen now, or on the first thing to press.
    if (kind !== 'sheet') {
      const body = el.querySelector(`.${styles.body}`)!;
      const first =
        body.querySelector<HTMLElement>('[data-first]') ??
        body.querySelector<HTMLElement>('[aria-pressed="true"]') ??
        body.querySelector<HTMLElement>(PRESSABLE);
      first?.focus({ preventScroll: true });
    }
    if (menu && anchor && !phone()) place(el, anchor, menu.x, menu.side);

    const listening = new AbortController();
    const { signal } = listening;
    // Opened under a resting pointer, nothing looks chosen until the pointer moves.
    el.setAttribute('data-fresh', '');
    const moved = (event: PointerEvent) => {
      if (event.movementX || event.movementY) el.removeAttribute('data-fresh');
    };
    window.addEventListener('pointermove', moved, { signal });
    // It stays clear of the on-screen keyboard. Only the keyboard moves it, not the focus: a press
    // on another button takes the focus away while the finger is still on it.
    const keyboard = () => {
      const by = keyboardCover();
      if (by === (parseFloat(el.style.getPropertyValue('--covered')) || 0)) return;
      el.style.setProperty('--covered', `${by}px`);
      const room = innerHeight - headOf() - by;
      el.toggleAttribute('data-short', by > 0 && room < ROOM_FOR_A_FIXED_HEAD);
      if (menu && anchor && !phone()) place(el, anchor, menu.x, menu.side, by);
      if (by && el.contains(document.activeElement)) {
        document.activeElement!.scrollIntoView({ block: 'nearest' });
      }
    };
    keyboard();
    const view = keyboardView();
    view?.addEventListener('resize', keyboard, { signal });
    view?.addEventListener('scroll', keyboard, { signal });
    const left = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      view?.removeEventListener('resize', keyboard);
      view?.removeEventListener('scroll', keyboard);
    };
    window.addEventListener('pagehide', left, { signal });
    // A menu beside something does not outlive the place it belongs to. A scroll does not bubble.
    const width = innerWidth;
    const height = innerHeight;
    const scrolled = (event: Event) => {
      if (!phone() && anchor && (event.target as Node).contains(anchor)) close();
    };
    const sized = () => {
      if (!phone() && (innerWidth !== width || innerHeight !== height)) close();
    };
    if (kind === 'menu') {
      window.addEventListener('scroll', scrolled, { capture: true, passive: true, signal });
      window.addEventListener('resize', sized, { signal });
    }
    return () => {
      listening.abort();
      pulling.current?.abort();
      resting.current?.stop();
      // Whatever closed it, the focus goes back to what was in hand before.
      const back = before.get(el);
      handedOn = back;
      setTimeout(() => {
        if (handedOn === back) handedOn = undefined;
        if (!el.isConnected && document.activeElement === document.body) {
          back?.focus({ preventScroll: true });
        }
      }, 0);
    };
    // It opens once, where it was asked for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * The second half of a double press belongs to what opened this, not to what lies under it now.
   * One that is closing takes no press at all.
   */
  const isNotForThis = (event: MouseEvent) =>
    closing || (event.detail > 1 && performance.now() - openedAt.current < 600);

  const walk = (event: KeyboardEvent) => {
    const { key } = event;
    const target = event.target as Element;
    if (kind !== 'menu' || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    if (target.closest('dialog') !== box.current) return;
    // In a field these keys belong to the field.
    if (target.closest('input, select, textarea')) return;
    const all = [...box.current!.querySelectorAll<HTMLElement>(PRESSABLE)].filter(
      (item) => !item.closest(`.${styles.top}`)
    );
    if (all.length === 0) return;
    const at = all.indexOf(document.activeElement as HTMLElement);
    const last = all.length - 1;
    const to = {
      ArrowDown: at === last ? 0 : at + 1,
      ArrowUp: at <= 0 ? last : at - 1,
      Home: 0,
      End: last,
    }[key as 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'];
    event.preventDefault();
    all[to].focus();
  };

  /** On a phone the layer goes down with the finger that pulls its head. */
  const pull = (event: ReactPointerEvent<HTMLElement>) => {
    const el = box.current!;
    if (!phone() || kind === 'ask' || event.button !== 0 || pulling.current) return;
    if ((event.target as Element).closest('button')) return;
    const { pointerId } = event;
    const start = event.clientY - shown(el).y;
    const track: Sample[] = [{ t: event.timeStamp, x: 0, y: event.clientY }];
    const held = new AbortController();
    const { signal } = held;
    pulling.current = held;
    resting.current?.stop();
    resting.current = null;
    const follow = (y: number) => {
      const by = Math.max(0, y - start);
      el.style.transform = `translate(0px, ${by}px)`;
      return by;
    };
    let by = follow(event.clientY);
    el.style.transition = 'none';
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      by = follow(next.clientY);
      track.push({ t: next.timeStamp, x: 0, y: next.clientY });
      if (track.length > 12) track.shift();
    };
    const up = (last: PointerEvent) => {
      if (last.pointerId !== pointerId) return;
      held.abort();
      pulling.current = null;
      const speed = last.type === 'pointercancel' ? { x: 0, y: 0 } : speedOf(track, last.timeStamp);
      const far = last.type !== 'pointercancel' && by > el.offsetHeight * 0.35;
      if (far || speed.y > 500) {
        close();
        return;
      }
      const down = Math.max(0, Math.min(speed.y, THROW));
      resting.current = settle(el, { x: 0, y: by }, { x: 0, y: down }, () => {
        el.style.transition = '';
        resting.current = null;
      });
    };
    window.addEventListener('pointermove', move, { signal });
    window.addEventListener('pointerup', up, { signal });
    window.addEventListener('pointercancel', up, { signal });
  };

  return (
    <dialog
      ref={box}
      className={styles.layer}
      data-kind={kind}
      data-closing={closing ? '' : undefined}
      data-wide={menu?.wide || undefined}
      data-plain={menu?.plain || undefined}
      aria-label={label}
      onKeyDown={walk}
      onCancel={(event) => {
        if (event.target !== box.current) return;
        event.preventDefault();
        close();
      }}
      // A browser may close it without asking, on a second Escape or Back without a press between.
      onClose={(event) => {
        if (event.target === box.current && !closing) onClose();
      }}
      onPointerDownCapture={(event) => {
        if (closing) event.stopPropagation();
      }}
      onClickCapture={(event) => {
        if (!isNotForThis(event)) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      // Nor does such a press take the focus from where it is.
      onMouseDownCapture={(event) => {
        if (isNotForThis(event)) event.preventDefault();
      }}
      // Only a press that began outside closes, not the end of a selection that was pulled out.
      onPointerDown={(event) => {
        pressedOutside.current = event.target === box.current;
      }}
      onClick={(event) => {
        if (kind !== 'ask' && pressedOutside.current && event.target === box.current) close();
      }}
    >
      <div className={styles.inner}>
        <div className={styles.top} onPointerDown={pull}>
          {kind !== 'ask' && <span className={styles.bar} aria-hidden="true" />}
          <div className={styles.title}>{title ?? <h2>{label}</h2>}</div>
          {kind !== 'ask' && (
            <button type="button" className={styles.close} aria-label={closeLabel} onClick={close}>
              <IconX size={16} />
            </button>
          )}
        </div>
        <div className={styles.body}>
          {typeof children === 'function' ? children(close) : children}
        </div>
      </div>
    </dialog>
  );
}

export interface ItemProps {
  children: ReactNode;
  detail?: ReactNode;
  /** For a choice: whether it is the one chosen now. */
  on?: boolean;
  tone?: 'stop';
  disabled?: boolean;
  /** Where the keyboard starts, when that is not the chosen one or the first. */
  first?: boolean;
  onPress: () => void;
}

/** One thing to press in a menu. */
export function Item({ children, detail, on, tone, disabled, first, onPress }: ItemProps) {
  return (
    <button
      type="button"
      className={styles.item}
      data-tone={tone}
      data-first={first || undefined}
      aria-pressed={on}
      disabled={disabled}
      onClick={onPress}
    >
      <span>{children}</span>
      {detail && <small>{detail}</small>}
      {on && (
        <svg className={styles.tick} viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
          <path
            d="M2.5 7.5l3 3 6-7"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </button>
  );
}

/** Things in a menu that belong together. */
export function Group({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className={styles.group} role="group" aria-label={title}>
      {title && <p aria-hidden="true">{title}</p>}
      {children}
    </div>
  );
}
