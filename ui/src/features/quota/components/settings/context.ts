import { createContext, useContext } from 'react';
import type { SettingsStore } from '../../settingsStore';

/** What every part of the page works with. */
export interface DeskValue {
  store: SettingsStore;
  now: number;
  /** Opens a page of the panel. It asks first while a change is being saved. */
  leaveFor: (route: string) => void;
}

export const DeskContext = createContext<DeskValue | null>(null);
export const useDesk = () => useContext(DeskContext)!;
