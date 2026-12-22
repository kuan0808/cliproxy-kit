import type { ReactNode } from 'react';
import styles from './Unbroken.module.scss';

/** `text` with each of `parts`, in their order, on one line: a date keeps its weekday and time. */
export function Unbroken({ text, parts }: { text: string; parts: string[] }) {
  const out: ReactNode[] = [];
  let rest = text;
  for (const part of parts) {
    const at = part ? rest.indexOf(part) : -1;
    if (at < 0) continue;
    out.push(
      rest.slice(0, at),
      <span key={out.length} className={styles.unbroken}>
        {part}
      </span>
    );
    rest = rest.slice(at + part.length);
  }
  return [...out, rest];
}
