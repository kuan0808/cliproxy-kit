import { useEffect, useState } from 'react';
import { quotaPilotApi } from '@/services/api';

export type PayerSelectors = Awaited<ReturnType<typeof quotaPilotApi.getPayerSelectors>>;

/**
 * The clients the plugin verified, read while `wanted` and again when `after` (the snapshot's
 * time) or `attempt` changes. null until this boot of the plugin answered; `rows` null when the
 * listing could not be read, which says nothing about any client.
 */
export function usePayerSelectors(
  wanted: boolean,
  boot: string,
  after: number | null,
  attempt = 0
): { rows: PayerSelectors | null } | null {
  const [read, setRead] = useState<{ rows: PayerSelectors | null; boot: string } | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let disposed = false;
    quotaPilotApi
      .getPayerSelectors()
      .catch(() => null)
      .then((rows) => {
        if (!disposed) setRead({ rows, boot });
      });
    return () => {
      disposed = true;
    };
  }, [wanted, boot, after, attempt]);
  return wanted && read?.boot === boot ? read : null;
}
