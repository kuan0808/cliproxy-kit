/**
 * Bars a pointer, a tap or the arrow keys can pick, with that bar's figures in a card beneath the
 * chart: it floats over what follows while a bar is pointed at or has the keyboard's focus, so the
 * page does not shift, and takes its place in the page while a bar is picked. At rest the chart is
 * bars alone. Picking the picked bar again, or Escape, lets it go. One bar takes the tab stop, so
 * the chart is one stop for the keyboard.
 */

import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import styles from './QuotaUsage.module.scss';

export interface PickableBar {
  key: string;
  /** The bar's figures in a sentence: its button's accessible name. */
  label: string;
  /** Stacked from the bottom; empty for a bar whose use is not known. */
  segments: { colour: string; x: number }[];
  /** Drawn hatched: nothing known but tokens. */
  muted?: boolean;
}

export function PickableBars({
  label,
  bars,
  peak,
  axis,
  detail,
  className,
}: {
  label: string;
  bars: PickableBar[];
  peak: number;
  /** Drawn between the bars and the card. */
  axis?: ReactNode;
  /** The card for a bar. */
  detail: (index: number) => ReactNode;
  className?: string;
}) {
  // Bars by key, so a pick holds only while its bar is drawn. The bar pointed at shows over the one
  // picked; the picked one keeps the tab stop.
  const [picked, setPicked] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  // The bar the keyboard is on; a press of the pointer hands the card back to the pointer.
  const [focused, setFocused] = useState<string | null>(null);
  const at = (key: string | null) => {
    const i = bars.findIndex((bar) => bar.key === key);
    return i >= 0 ? i : null;
  };
  // To begin with, the latest bar with any use, else the latest.
  let start = bars.length - 1;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    if (bars[i].segments.some((s) => s.x > 0)) {
      start = i;
      break;
    }
  }
  const strip = useRef<HTMLDivElement>(null);
  const lastKey = bars[bars.length - 1]?.key;
  useLayoutEffect(() => {
    const node = strip.current;
    if (!node) return;
    // A scrollbar or a change in the host width can change the last reachable position.
    // Follow the end through that resize, but leave a reader who panned back in place.
    let end = 0;
    const align = () => {
      const next = Math.max(0, node.scrollWidth - node.clientWidth);
      if (node.scrollLeft >= Math.min(end, next) - 1) node.scrollLeft = next;
      end = next;
    };
    align();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(align);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [bars.length, lastKey]);
  const chosen = at(picked);
  const stop = chosen ?? Math.max(0, start);
  const shown = at(hovered) ?? at(focused) ?? chosen;
  const walk = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step || bars.length === 0) return;
    e.preventDefault();
    const from = [...e.currentTarget.children].indexOf(document.activeElement as Element);
    const next = Math.min(bars.length - 1, Math.max(0, (from >= 0 ? from : stop) + step));
    setPicked(bars[next].key);
    (e.currentTarget.children[next] as HTMLElement | undefined)?.focus();
  };

  const dismiss = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || shown === null) return;
    event.preventDefault();
    setPicked(null);
    setHovered(null);
    setFocused(null);
  };

  return (
    <div className={styles.chartWrap} onKeyDown={dismiss}>
      <div className={styles.chartStrip} ref={strip}>
        <div
          className={className ? `${styles.chart} ${className}` : styles.chart}
          role="group"
          aria-label={label}
          onKeyDown={walk}
          onPointerLeave={() => setHovered(null)}
        >
          {bars.map((bar, i) => (
            <button
              key={bar.key}
              type="button"
              className={bar.muted ? `${styles.chartDay} ${styles.chartUnread}` : styles.chartDay}
              aria-label={bar.label}
              aria-pressed={chosen === i}
              tabIndex={i === stop ? 0 : -1}
              onPointerEnter={(e) => e.pointerType !== 'touch' && setHovered(bar.key)}
              onFocus={() => setFocused(bar.key)}
              onBlur={() => setFocused(null)}
              onClick={() => {
                setFocused(null);
                setHovered(null);
                setPicked(chosen === i ? null : bar.key);
              }}
            >
              {!bar.muted &&
                bar.segments
                  .filter((s) => s.x > 0)
                  .map((s, j) => (
                    <span
                      key={j}
                      style={{
                        height: `${peak > 0 ? (s.x / peak) * 100 : 0}%`,
                        background: s.colour,
                      }}
                    />
                  ))}
            </button>
          ))}
        </div>
        {axis}
      </div>
      {shown !== null && (
        // Pointed at, the card floats; picked, it takes its place in the page and covers nothing.
        <div className={styles.chartPop} data-pinned={chosen !== null ? '' : undefined}>
          {detail(shown)}
        </div>
      )}
    </div>
  );
}

/**
 * A bar's figures: a title and its headline figure, then the same rows for every bar, so the card
 * keeps its shape from one bar to the next. A row with nothing to say shows a dash.
 */
export function BarCard({
  title,
  figure,
  quiet,
  rows,
}: {
  title: string;
  figure: ReactNode;
  /** The figure says what is not known rather than a number. */
  quiet?: boolean;
  rows: { label: string; value: ReactNode }[];
}) {
  return (
    <div className={styles.barCard}>
      <div className={styles.barCardHead}>
        <strong>{title}</strong>
        <span className={quiet ? styles.barCardQuiet : styles.barCardFigure}>{figure}</span>
      </div>
      <dl className={styles.facts}>
        {rows.map((row) => (
          <div key={row.label}>
            <dt>{row.label}</dt>
            <dd>{row.value || '—'}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
