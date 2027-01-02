import { createContext, useContext, useLayoutEffect, useState } from 'react';
import type { QuotaView } from './constants';
import { readQuotaUiState, type UsagePeriod, type UsagePlace } from './uiState';

export type Destination = {
  view: QuotaView;
  provider: string;
  kind: string;
  account?: string;
  session?: string;
  /** An explicit Usage total can include accounts no longer in the current snapshot. */
  usageScope?: string;
  usagePeriod?: UsagePeriod;
};

/** The place in Settings that a link of the Ledger leads to. */
export type SettingsPlace = Pick<Destination, 'provider' | 'account'>;

export type Visit = {
  target?: Destination;
  firstProvider?: boolean;
  /** After a reload: what Usage showed, while this visit lasts. */
  left?: UsagePlace;
  choices: Map<string, unknown>;
};

/** The visit a fresh page starts with. */
export const firstVisit = (): Visit => {
  const saved = readQuotaUiState();
  return { left: saved?.view === 'usage' ? saved.usage : undefined, choices: new Map() };
};

export const Navigation = createContext<{
  visit: Visit;
  open: (to: Destination) => void;
} | null>(null);

// Only choices, never reports or readings. Private identifiers stay in this tab's memory.
export function useVisitState<T>(name: string, initial: T | (() => T)) {
  const visit = useContext(Navigation)?.visit;
  const [value, set] = useState<T>(() => {
    if (visit?.choices.has(name)) return visit.choices.get(name) as T;
    return typeof initial === 'function' ? (initial as () => T)() : initial;
  });
  useLayoutEffect(() => {
    visit?.choices.set(name, value);
  }, [visit, name, value]);
  return [value, set] as const;
}
