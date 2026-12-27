import { useEffect, useState } from 'react';
import type { QuotaPilotSnapshot } from '@/types';
import { createSettingsStore, type SettingsStore } from '../settingsStore';

/** Before the first sign-in: it reads nothing and takes no press. */
const NONE = createSettingsStore();

/**
 * The settings of one sign-in. They are kept across the views, and read each time Settings opens.
 * `snapshot`: the newest one that tells everything (`?ledger=1`), or null.
 */
export function useSettingsStore(
  key: string,
  open: boolean,
  snapshot: QuotaPilotSnapshot | null
): SettingsStore {
  const [store, setStore] = useState<SettingsStore | null>(null);
  useEffect(() => {
    if (!key) return;
    const next = createSettingsStore();
    setStore(next);
    return () => {
      next.close();
      setStore(null);
    };
  }, [key]);
  useEffect(() => {
    if (snapshot) store?.see(snapshot);
  }, [store, snapshot]);
  useEffect(() => {
    if (open) void store?.load();
  }, [store, open]);
  return store ?? NONE;
}
