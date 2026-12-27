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

/** The client keys that can be named in a permission to pay, newest first, or why none can. */
export type Clients =
  | { status: 'loading'; retry: () => void }
  | { status: 'unread'; retry: () => void }
  | { status: 'read'; rows: PayerSelectors; retry: () => void };

export function useClients(wanted: boolean, boot: string, after: number | null): Clients {
  const [attempt, setAttempt] = useState(0);
  const read = usePayerSelectors(wanted, boot, after, attempt);
  const retry = () => setAttempt((n) => n + 1);
  if (!read) return { status: 'loading', retry };
  if (!read.rows) return { status: 'unread', retry };
  const rows = [...read.rows].sort((a, b) => (b.last ?? 0) - (a.last ?? 0));
  return { status: 'read', rows, retry };
}
