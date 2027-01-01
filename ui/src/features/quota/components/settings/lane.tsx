/**
 * The line of time every account shares: the next five hours take a part of their own, then the week
 * runs on by days.
 */

import { useSay } from '../../settingsWords';
import { styleOf } from './rows';
import styles from './settings.module.scss';

const HOUR = 3_600_000;
const FIVE = 5 * HOUR;
const WEEK = 7 * 24 * HOUR;
/** The narrowest day that still takes a short name, and a one-letter one. */
const SHORT_PX = 31;
const LETTER_PX = 13;

const within = (n: number) => Math.min(1, Math.max(0, n));
/** Where a moment stands. */
function placeOf(at: number, now: number) {
  const ahead = at - now;
  return ahead <= FIVE
    ? `calc(var(--hours) * ${within(ahead / FIVE)})`
    : `calc(var(--zone) + var(--week) * ${within((ahead - FIVE) / (WEEK - FIVE))})`;
}

/** The days after those five hours, each from where it begins to where it ends. */
function daysOf(now: number) {
  const days: { from: number; to: number }[] = [];
  const end = now + WEEK;
  for (let from = now + FIVE; from < end;) {
    const next = new Date(from);
    next.setHours(24, 0, 0, 0);
    const to = Math.min(end, next.getTime());
    days.push({ from, to });
    from = to;
  }
  return days;
}

/** `week` is how wide the seven days are drawn. All days say the same kind of name, or none. */
export function Axis({ now, week }: { now: number; week: number }) {
  const { words, locale } = useSay(now);
  const long = ((24 * HOUR) / (WEEK - FIVE)) * week >= SHORT_PX;
  const name = new Intl.DateTimeFormat(locale, { weekday: long ? 'short' : 'narrow' });
  return (
    <span className={styles.lane} data-axis="">
      <em>{words('quota_accounts')('axis_five')}</em>
      {daysOf(now).map(({ from, to }) => {
        const share = (to - from) / (WEEK - FIVE);
        const fits = share * week >= (long ? SHORT_PX - 1 : LETTER_PX);
        return (
          <em
            key={from}
            data-day=""
            style={styleOf({
              left: placeOf(from + 1, now),
              width: `calc(var(--week) * ${share})`,
            })}
          >
            {fits && name.format(from + 1)}
          </em>
        );
      })}
    </span>
  );
}

/** Behind the lines: the next five hours as a band, and where each day begins. */
export const Days = ({ now }: { now: number }) => (
  <span className={styles.days}>
    <i data-zone="" />
    {daysOf(now)
      .slice(1)
      .map(({ from }) => (
        <i key={from} style={styleOf({ left: placeOf(from, now) })} />
      ))}
  </span>
);

/** Dots until it is full again, and a ring at that moment. Without a known time only the words. */
export function Lane({ at, now, text }: { at: number | null; now: number; text: string }) {
  const left = at === null ? null : placeOf(at, now);
  return (
    <span className={styles.lane}>
      <span className={styles.run}>
        {left && (
          <>
            <i className={styles.wait} style={styleOf({ width: `max(0px, ${left} - 11px)` })} />
            <i data-ring="" className={styles.ring} style={styleOf({ left })} />
          </>
        )}
      </span>
      <em data-unknown={left ? undefined : ''}>{text}</em>
    </span>
  );
}
