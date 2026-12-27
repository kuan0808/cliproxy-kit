import type { MouseEvent } from 'react';
import styles from './settings.module.scss';

interface SwitchProps {
  on: boolean;
  label: string;
  /** It shows on while the page still asks for the rest. */
  pending?: boolean;
  onPress: (event: MouseEvent<HTMLButtonElement>) => void;
}

/** On or off, at once. */
export const Switch = ({ on, label, pending, onPress }: SwitchProps) => (
  <button
    type="button"
    role="switch"
    aria-checked={on}
    aria-label={label}
    data-pending={pending || undefined}
    className={styles.switch}
    onClick={onPress}
  >
    <span />
  </button>
);
