import { useEffect, useState } from 'react';
import { failureOf, quotaPilotApi, useManagementKey, type ReadFailure } from '@/services/api';
import { buildLedgerPick, parseModelChoice, type LedgerPick } from '../pickModel';
import { polledAfter, type Polled } from './useQuotaPilotUsage';

/** `failure` on a live pick says why the last read did not replace it. */
export type QuotaPilotPickState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'live'; pick: LedgerPick; failure: ReadFailure | null }
  | { status: 'unavailable'; failure: ReadFailure };

/**
 * The likely pick for the model chosen (`provider|model`, '' for none), and with `session` what
 * that session's next request would meet. Read again whenever the snapshot is (`after` is its
 * time), so the pick and the rows beside it agree. Asking changes nothing on the proxy.
 */
export function useQuotaPilotPick(
  choice: string,
  session: string,
  after: number | null
): QuotaPilotPickState {
  const key = useManagementKey();
  const [result, setResult] = useState<Polled<LedgerPick> | null>(null);
  const asked = `${choice}|${session}`;

  useEffect(() => {
    const model = parseModelChoice(choice);
    if (!key || !model) return;
    let disposed = false;
    const read = async () => {
      try {
        const [view, sessionView] = await Promise.all([
          quotaPilotApi.getModelView(model.provider, model.model),
          session ? quotaPilotApi.getModelView(model.provider, model.model, session) : null,
        ]);
        const value = buildLedgerPick(view, sessionView);
        if (!disposed) setResult((prev) => polledAfter(prev, asked, key, { value }));
      } catch (err: unknown) {
        const failure = failureOf(err);
        if (!disposed) setResult((prev) => polledAfter(prev, asked, key, { failure }));
      }
    };
    void read();
    return () => {
      disposed = true;
    };
  }, [key, choice, session, asked, after]);

  if (!parseModelChoice(choice)) return { status: 'idle' };
  if (!key || result?.key !== asked || result.auth !== key) return { status: 'loading' };
  if (result.value) return { status: 'live', pick: result.value, failure: result.failure };
  return result.failure
    ? { status: 'unavailable', failure: result.failure }
    : { status: 'loading' };
}

/**
 * Whether the proxy cools a Claude account down for one model only: true or false, 'unknown' when
 * it could not be read, null before (docs/adr/0008). Read only when `wanted`, and again whenever
 * the snapshot is (`after` is its time), so a setting changed on the proxy shows on the next one.
 */
export function useClaudeModelCooling(
  wanted: boolean,
  after: number | null
): boolean | 'unknown' | null {
  const key = useManagementKey();
  const [state, setState] = useState<{ key: string; value: boolean | 'unknown' } | null>(null);

  useEffect(() => {
    if (!key || !wanted) return;
    let disposed = false;
    quotaPilotApi
      .getClaudeModelCooling()
      .then((value) => !disposed && setState({ key, value }))
      .catch(() => !disposed && setState({ key, value: 'unknown' }));
    return () => {
      disposed = true;
    };
  }, [key, wanted, after]);

  return wanted && state?.key === key ? state.value : null;
}
