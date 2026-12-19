import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { failureOf, quotaPilotApi, useManagementKey, type ReadFailure } from '@/services/api';
import type {
  QuotaPilotContextLimit,
  QuotaPilotPolicySchema,
  QuotaPilotPolicyVerdict,
} from '@/types';
import type { Effective } from '@/types/policy.gen';
import { buildLedgerPick, type LedgerPick } from '../pickModel';
import * as drafts from '../settingsDraft';

/** How long a draft rests before the plugin checks it, so typing is not a request per key. */
const CHECK_AFTER_MS = 250;

export interface PolicyEditor {
  /** `idle` until Settings is first opened; the draft lives for the page, never in storage. */
  status: 'idle' | 'loading' | 'ready' | 'unavailable';
  failure: ReadFailure | null;
  schema: QuotaPilotPolicySchema | null;
  history: drafts.DraftHistory | null;
  /** The draft started from the running policy, or from the shipped defaults when none runs. */
  from: 'active' | 'defaults';
  /** What runs changed while the draft had edits; the draft was kept as it is. */
  baseMoved: boolean;
  dirty: boolean;
  /** The plugin's check of the whole draft, null until it answers for this draft. */
  verdict: QuotaPilotPolicyVerdict | null;
  /** Why the plugin's check of this draft failed; null while it runs or once it answered. */
  checkFailure: ReadFailure | null;
  change: (edit: (policy: Effective) => Effective) => void;
  undo: () => void;
  discard: () => void;
  restoreDefaults: () => void;
}

/**
 * Settings' draft for the page: read the schema once Settings is wanted and again whenever what
 * runs changes (`running`, the snapshot's boot and policy status), keep the draft and its
 * history in memory and let the plugin validate it. Nothing here writes: it reads the schema and
 * posts only to validate.
 */
export function usePolicyEditor(wanted: boolean, running: string): PolicyEditor {
  const key = useManagementKey();
  const [loaded, setLoaded] = useState<{
    key: string;
    running: string;
    schema: QuotaPilotPolicySchema | null;
    failure: ReadFailure | null;
  } | null>(null);
  const [history, setHistory] = useState<drafts.DraftHistory | null>(null);
  // The draft as last drawn, for a schema answer that arrives later.
  const current = useRef(history);
  useEffect(() => {
    current.current = history;
  }, [history]);
  const [baseMoved, setBaseMoved] = useState(false);
  const [checked, setChecked] = useState<{
    text: string;
    verdict: QuotaPilotPolicyVerdict | null;
    failure: ReadFailure | null;
  } | null>(null);
  const active = wanted || loaded !== null;

  useEffect(() => {
    if (!key || !active) return;
    let disposed = false;
    quotaPilotApi
      .getPolicySchema()
      .then((schema) => {
        if (disposed) return;
        setLoaded({ key, running, schema, failure: null });
        const base = schema.active.effective ?? schema.defaults;
        const prev = current.current;
        if (!prev || !drafts.isDirty(prev)) {
          setHistory(drafts.startDraft(base));
        } else if (!drafts.samePolicy(prev.base, base)) {
          // Edits stay; the next discard returns to what runs now.
          setHistory({ ...prev, base });
          setBaseMoved(true);
        }
      })
      .catch((err: unknown) => {
        if (!disposed)
          setLoaded((prev) => ({
            key,
            running,
            schema: prev?.schema ?? null,
            failure: failureOf(err),
          }));
      });
    return () => {
      disposed = true;
    };
  }, [key, active, running]);

  const draft = history?.draft ?? null;
  const text = useMemo(() => (draft ? JSON.stringify(draft) : ''), [draft]);
  useEffect(() => {
    if (!draft || !key) return;
    let disposed = false;
    const timer = setTimeout(() => {
      quotaPilotApi
        .validatePolicy(draft)
        .then((next) => !disposed && setChecked({ text, verdict: next, failure: null }))
        .catch(
          (err: unknown) =>
            !disposed && setChecked({ text, verdict: null, failure: failureOf(err) })
        );
    }, CHECK_AFTER_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [draft, text, key]);

  const change = useCallback(
    (editDraft: (policy: Effective) => Effective) =>
      setHistory((prev) => (prev ? drafts.edit(prev, editDraft(prev.draft)) : prev)),
    []
  );
  const schema = loaded?.key === key ? loaded.schema : null;
  const dirty = history ? drafts.isDirty(history) : false;
  const check = checked?.text === text ? checked : null;

  return {
    status: !active
      ? 'idle'
      : schema && history
        ? 'ready'
        : loaded?.failure
          ? 'unavailable'
          : 'loading',
    failure: loaded?.failure ?? null,
    schema,
    history,
    from: schema?.active.effective ? 'active' : 'defaults',
    baseMoved: baseMoved && dirty,
    dirty,
    verdict: check?.verdict ?? null,
    checkFailure: check?.failure ?? null,
    change,
    undo: () => setHistory((prev) => (prev ? drafts.undo(prev) : prev)),
    discard: () => {
      setHistory((prev) => (prev ? drafts.discard(prev) : prev));
      setBaseMoved(false);
    },
    restoreDefaults: () =>
      setHistory((prev) => (prev && schema ? drafts.restoreDefaults(prev, schema.defaults) : prev)),
  };
}

export type DraftPickState =
  | { status: 'idle' | 'loading' }
  | {
      status: 'live';
      pick: LedgerPick;
      /** The draft holds options this build cannot run yet; the preview left them out. */
      leftOut: boolean;
      /** The model's context window under the draft, and under what runs. */
      context: QuotaPilotContextLimit | null;
      runningContext: QuotaPilotContextLimit | null;
      /** The plugin turned the draft away; its problems. */
      errors: QuotaPilotPolicyVerdict['errors'];
      /** The model's replacement steps as the preview walked them. */
      steps: QuotaPilotPolicyVerdict['steps'];
    }
  | {
      status: 'unavailable';
      failure: ReadFailure | null;
      errors: QuotaPilotPolicyVerdict['errors'];
    };

/**
 * The pick a new session on the model would meet under the draft, from the plugin's own preview,
 * beside the serving view the Ledger reads, with the model's context window under both and, for a
 * conversation of `inputTokens`, what a fit check counts for it. Read again when the draft, the
 * model, the size or the snapshot (`after`) changes. Previewing binds, reads and writes nothing.
 */
export function useDraftPick(
  editor: PolicyEditor,
  provider: string,
  model: string,
  after: number | null,
  inputTokens?: number
): DraftPickState {
  const key = useManagementKey();
  const draft = editor.history?.draft ?? null;
  const schema = editor.schema;
  const sent = useMemo(
    () => (draft && schema ? drafts.runnable(draft, schema.defaults, schema.options) : null),
    [draft, schema]
  );
  const body = sent ?? draft;
  const asked =
    body && provider && model
      ? `${provider}|${model}|${inputTokens ?? ''}|${JSON.stringify(body)}`
      : '';
  const [result, setResult] = useState<{ asked: string; state: DraftPickState } | null>(null);

  useEffect(() => {
    if (!key || !body || !asked) return;
    let disposed = false;
    const timer = setTimeout(() => {
      Promise.all([
        quotaPilotApi.previewPolicy(body, provider, model, inputTokens),
        quotaPilotApi.getModelView(provider, model),
      ])
        .then(([verdict, view]) => {
          if (disposed) return;
          const state: DraftPickState = verdict.decision
            ? {
                status: 'live',
                pick: buildLedgerPick({ serving: view.serving, preview: verdict.decision }),
                leftOut: false,
                errors: verdict.errors,
                steps: verdict.steps,
                context: verdict.context,
                runningContext: view.serving.context,
              }
            : { status: 'unavailable', failure: null, errors: verdict.errors };
          setResult({ asked, state });
        })
        .catch((err: unknown) => {
          if (!disposed)
            setResult({
              asked,
              state: { status: 'unavailable', failure: failureOf(err), errors: [] },
            });
        });
    }, CHECK_AFTER_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
    // `body` is in `asked`, as text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, asked, after]);

  if (!asked) return { status: 'idle' };
  if (result?.asked !== asked) return { status: 'loading' };
  // Said of the draft as it is now: two drafts can send the same preview.
  return result.state.status === 'live'
    ? { ...result.state, leftOut: sent !== null }
    : result.state;
}
