import { useSyncExternalStore } from 'react';
import { quotaPilotApi } from '@/services/api';
import type { QuotaPilotRefreshResult } from '@/types';

/**
 * One version keeps the snapshot, reports and open session details on the same refresh cycle.
 */
let version = 0;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useUsageVersion = () =>
  useSyncExternalStore(
    subscribe,
    () => version,
    () => version
  );

export function bumpUsageVersion() {
  version += 1;
  listeners.forEach((listener) => listener());
}

/**
 * Reload the views even after a failed refresh so they can show retained readings and errors.
 */
export async function refreshUsage(): Promise<QuotaPilotRefreshResult> {
  try {
    return await quotaPilotApi.refresh();
  } finally {
    bumpUsageVersion();
  }
}
