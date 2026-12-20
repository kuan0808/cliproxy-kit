import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  failureOf,
  quotaPilotApi,
  useManagementKey,
  type ReadFailure,
} from '@/services/api';
import type {
  QuotaPilotContextLimit,
  QuotaPilotPolicySchema,
  QuotaPilotPolicyVerdict,
} from '@/types';
import type { Effective } from '@/types/policy.gen';
import { buildLedgerPick, type LedgerPick } from '../pickModel';
import * as drafts from '../settingsDraft';
import { checkSave, savePolicy, type SaveState } from '../settingsSave';

const CHECK_AFTER_MS = 250;

export interface PolicyEditor {
  /** `idle` until Settings is first opened; the draft lives for the page, never in storage. */
  status: 'idle' | 'loading' | 'ready' | 'unavailable';
  failure: ReadFailure | null;
  schema: QuotaPilotPolicySchema | null;
  history: drafts.DraftHistory | null;
  /** Where the draft started: the file's rejected policy, what runs, or the shipped defaults. */
  from: 'file' | 'active' | 'defaults';
  /** What runs changed while the draft had edits; the draft was kept as it is. */
  baseMoved: boolean;
  dirty: boolean;
  /** The plugin's check of the whole draft, null until it answers for this draft. */
  verdict: QuotaPilotPolicyVerdict | null;
  /** Why the plugin's check of this draft failed; null while it runs or once it answered. */
  checkFailure: ReadFailure | null;
  save: SaveState;
  locked: boolean;
  submit: () => void;
  recheck: () => void;
  change: (edit: (policy: Effective) => Effective) => void;
  undo: () => void;
  discard: () => void;
  restoreDefaults: () => void;
}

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
  // What ran when the draft last started or its base moved: only a change of it moves the draft.
  const reconciled = useRef<Effective | null>(null);
  const [checked, setChecked] = useState<{
    text: string;
    verdict: QuotaPilotPolicyVerdict | null;
    failure: ReadFailure | null;
  } | null>(null);
  const [save, setSave] = useState<SaveState>({ phase: 'idle' });
  const busy = useRef(false);
  const active = wanted || loaded !== null;
  const locked = save.phase === 'saving' || save.phase === 'pending';

  useEffect(() => {
    if (!key || !active || locked) return;
    let disposed = false;
    quotaPilotApi
      .getPolicySchema()
      .then((schema) => {
        if (disposed || busy.current) return;
        setLoaded({ key, running, schema, failure: null });
        const base = schema.active.file ?? schema.active.effective ?? schema.defaults;
        const prev = current.current;
        if (prev && reconciled.current && drafts.samePolicy(reconciled.current, base)) return;
        reconciled.current = base;
        setSave((notice) => (notice.phase === 'applied' ? { phase: 'idle' } : notice));
        if (!prev || !drafts.isDirty(prev)) {
          setHistory(drafts.startDraft(base));
          setBaseMoved(false);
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
  }, [key, active, running, locked]);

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

  /** Changes the draft unless a save locks it; a checked save's notice ends with the edit. */
  const mutate = useCallback(
    (next: (prev: drafts.DraftHistory) => drafts.DraftHistory) => {
      if (busy.current) return;
      setSave({ phase: 'idle' });
      setHistory((prev) => (prev ? next(prev) : prev));
    },
    [setSave]
  );
  const change = useCallback(
    (editDraft: (policy: Effective) => Effective) =>
      mutate((prev) => drafts.edit(prev, editDraft(prev.draft))),
    [mutate]
  );
  const schema = loaded?.key === key ? loaded.schema : null;
  const dirty = history ? drafts.isDirty(history) : false;
  const check = checked?.text === text ? checked : null;

  const submit = async () => {
    if (busy.current || !schema || !check?.verdict?.valid || !draft) return;
    busy.current = true;
    setSave({ phase: 'saving' });
    const result = await savePolicy(schema, draft, check.verdict.digest);
    busy.current = result.phase === 'pending';
    setSave(result);
  };

  useEffect(() => {
    if (save.phase !== 'pending' || !key) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let remaining = 12;
    const poll = async () => {
      const result = await checkSave(save.sent);
      if (disposed) return;
      if (result.phase === 'pending' && --remaining > 0) {
        timer = setTimeout(poll, 750);
        return;
      }
      if (result.phase === 'applied') {
        const base = result.schema.active.effective ?? save.sent.policy;
        reconciled.current = base;
        setHistory(drafts.startDraft(base));
        setBaseMoved(false);
        setLoaded({ key, running, schema: result.schema, failure: null });
      }
      busy.current = false;
      setSave(result.phase === 'pending' ? { phase: 'unconfirmed', sent: save.sent } : result);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [save, key, running]);

  return {
    status: !active ? 'idle' : schema && history ? 'ready' : loaded?.failure ? 'unavailable' : 'loading',
    failure: loaded?.failure ?? null,
    schema,
    history,
    from: schema?.active.file ? 'file' : schema?.active.effective ? 'active' : 'defaults',
    baseMoved: baseMoved && dirty,
    dirty,
    verdict: check?.verdict ?? null,
    checkFailure: check?.failure ?? null,
    save,
    locked,
    submit,
    recheck: () => {
      if (save.phase !== 'unconfirmed' || busy.current) return;
      busy.current = true;
      setSave({ phase: 'pending', sent: save.sent });
    },
    change,
    undo: () => mutate(drafts.undo),
    discard: () => {
      mutate(drafts.discard);
      setBaseMoved(false);
    },
    restoreDefaults: () =>
      mutate((prev) => (schema ? drafts.restoreDefaults(prev, schema.defaults) : prev)),
  };
}

export type DraftPickState =
  | { status: 'idle' | 'loading' }
  | {
      status: 'live';
      pick: LedgerPick;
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
  const body = editor.history?.draft ?? null;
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
  return result.state;
}
