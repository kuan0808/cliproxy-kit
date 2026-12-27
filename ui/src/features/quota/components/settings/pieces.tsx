/** The small things that several parts of the settings page draw. */
import type { MouseEvent, ReactNode } from 'react';
import styles from './rules.module.scss';

export const Plus = () => (
  <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
    <path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);
export const Minus = () => (
  <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
    <path d="M2 7h10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);
export const Grip = () => (
  <svg
    className={styles.grip}
    data-grip=""
    viewBox="0 0 10 16"
    width="10"
    height="16"
    aria-hidden="true"
  >
    {[2, 8, 14].flatMap((y) =>
      [2, 8].map((x) => <circle key={`${x} ${y}`} cx={x} cy={y} r="1.35" />)
    )}
  </svg>
);

/** On or off, at once. `pending` shows it on while the page still asks for the rest. */
export const Switch = (props: {
  on: boolean;
  label: string;
  pending?: boolean;
  onPress: (event: MouseEvent<HTMLButtonElement>) => void;
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={props.on}
    aria-label={props.label}
    data-pending={props.pending || undefined}
    className={styles.switch}
    onClick={props.onPress}
  >
    <span />
  </button>
);

/** One of a few, all of them in view. */
export function Choice<T extends string>({
  name,
  label,
  value,
  options,
  onChange,
}: {
  name: string;
  label: string;
  value: T | '';
  options: readonly (readonly [T, ReactNode])[];
  onChange: (next: T) => void;
}) {
  return (
    <div className={styles.field}>
      <p aria-hidden="true">{label}</p>
      <div className={styles.choice} role="radiogroup" aria-label={label}>
        {options.map(([key, text]) => (
          <label key={key}>
            <input
              type="radio"
              name={name}
              checked={value === key}
              onChange={() => onChange(key)}
            />
            <span>{text}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
