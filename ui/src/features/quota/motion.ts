/** The movement behind the settings: things make room, a dropped one settles from where the hand let go. */

export const EASE = 'cubic-bezier(0.23, 1, 0.32, 1)';

export interface Point {
  x: number;
  y: number;
}

/** Whether the person asked for less motion. */
export const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** The further past its end, the less a thing follows; `room` is as far as it ever goes. */
export const give = (over: number, room = 80) =>
  (over * room * 0.55) / (room + 0.55 * Math.abs(over));

/** How far a thrown thing would go on, from its speed in px/s. */
export const project = (velocity: number, rate = 0.985) => ((velocity / 1000) * rate) / (1 - rate);

/** Where a pointer was, and when: the time of the event, which is right also when a page is late. */
export interface Sample extends Point {
  t: number;
}

/** The speed of a hand in px/s over its last 90 ms, or none when it rested before `now`. */
export function speedOf(track: Sample[], now: number): Point {
  const last = track[track.length - 1];
  if (!last || now - last.t >= 60) return { x: 0, y: 0 };
  const first = track.find((sample) => last.t - sample.t < 90) ?? last;
  const seconds = Math.max(16, last.t - first.t) / 1000;
  return { x: (last.x - first.x) / seconds, y: (last.y - first.y) / seconds };
}

/** The offset an element shows now, whatever is animating it. */
export function shown(el: HTMLElement): Point {
  const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform);
  return { x: matrix.m41, y: matrix.m42 };
}

/** A throw faster than this, in px/s, springs a little past its place before it settles. */
export const THROW = 400;

export interface Settling {
  /** The offset it has now. Add to it when its place moves, and it goes on from where it is seen. */
  at: Point;
  stop: () => void;
}

/** Takes an element from an offset back to its place by a spring, with the speed the hand gave it. */
export function settle(el: HTMLElement, from: Point, speed: Point, done: () => void): Settling {
  const at = { ...from };
  const velocity = { ...speed };
  if (still()) {
    el.style.transform = '';
    done();
    return { at, stop: () => {} };
  }
  const response = 0.3;
  const damping = Math.hypot(speed.x, speed.y) > THROW ? 0.82 : 1;
  const w = (2 * Math.PI) / response;
  let last = performance.now();
  let frame = 0;
  const step = (now: number) => {
    let left = Math.min(0.064, (now - last) / 1000);
    last = now;
    while (left > 0) {
      const dt = Math.min(0.004, left);
      left -= dt;
      for (const axis of ['x', 'y'] as const) {
        velocity[axis] += (-w * w * at[axis] - 2 * damping * w * velocity[axis]) * dt;
        at[axis] += velocity[axis] * dt;
      }
    }
    if (Math.hypot(at.x, at.y) < 0.4 && Math.hypot(velocity.x, velocity.y) < 12) {
      el.style.transform = '';
      done();
      return;
    }
    el.style.transform = `translate(${at.x}px, ${at.y}px)`;
    frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
  return { at, stop: () => cancelAnimationFrame(frame) };
}
