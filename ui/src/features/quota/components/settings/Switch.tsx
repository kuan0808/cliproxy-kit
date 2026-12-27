import type { MouseEvent } from 'react';
import styles from './settings.module.scss';

interface SwitchProps {
  on: boolean;
  label: string;
  onPress: (event: MouseEvent) => void;
}

/** On or off, at once. */
export const Switch = ({ on, label, onPress }: SwitchProps) => (
  <button
    type="button"
    role="switch"
    aria-checked={on}
    aria-label={label}
    className={styles.switch}
    onClick={onPress}
  >
    <span />
  </button>
);
