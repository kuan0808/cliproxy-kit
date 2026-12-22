import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { failureOf, quotaPilotApi, useManagementKey, type ReadFailure } from '@/services/api';
import type {
  QuotaPilotContextLimit,
  QuotaPilotPolicySchema,
  QuotaPilotPolicyVerdict,
} from '@/types';
import type { Effective } from '@/types/policy.gen';
import { buildLedgerPick, type LedgerPick } from '../pickModel';
import type { QuotaPilotPickState } from './useQuotaPilotPick';
import * as drafts from '../settingsDraft';
import {
  checkSave,
  readRevision,
  savePolicy,
  type Revision,
  type SaveState,
} from '../settingsSave';

const CHECK_AFTER_MS = 250;

export interface PolicyEditor {
  /** `idle` until Settings is first opened; the draft lives for the page, never in storage. */
  status: 'idle' | 'loading' | 'ready' | 'unavailable';
  failure: ReadFailure | null;
  schema: QuotaPilotPolicySchema | null;
  history: drafts.DraftHistory | null;
  /** The rejected file when editable, otherwise the last accepted policy. */
  from: 'file' | 'active';
  conflict?: drafts.Difference;
  resolve: (useSaved: boolean) => void;
  dirty: boolean;
  /**
   * Ids of the fields of a new rule, and of those the page itself emptied, that nobody left yet:
   * one still empty is not called a mistake.
   */
  waiting: string[];
  setWaiting: (next: (ids: string[]) => string[]) => void;
  /** The plugin's check of the whole draft, null until it answers for this draft. */
  verdict: QuotaPilotPolicyVerdict | null;
  /** Why the plugin's check of this draft failed; null while it runs or once it answered. */
  checkFailure: ReadFailure | null;
  save: SaveState;
  locked: boolean;
  submit: () => void;
  revert: () => void;
  retry: () => void;
  recheck: () => void;
  change: (edit: (policy: Effective) => Effective) => void;
  undo: () => void;
  discard: () => void;
  restoreDefaults: () => void;
}

interface EditorState {
  conflicts: drafts.Difference[];
  revision: Revision | null;
  history: drafts.DraftHistory | null;
  save: SaveState;
  failure: ReadFailure | null;
}

const initial: EditorState = {
  conflicts: [],
  revision: null,
  history: null,
  save: { phase: 'idle' },
  failure: null,
};

function received(state: EditorState, revision: Revision): EditorState {
  const { schema, pending } = revision;
  const base = schema.active.file ?? schema.active.effective!;
  const editing = state.history && drafts.isDirty(state.history);
  if (state.revision && state.revision.schema.server !== schema.server)
    return { ...state, save: { phase: 'other_server' } };
  if (
    state.save.phase === 'rejected' &&
    state.revision?.tag === revision.tag &&
    state.revision.schema.bootId === schema.bootId &&
    state.revision.schema.active.load === schema.active.load &&
    schema.active.rejection
  )
    return { ...state, failure: null };
  if (pending) {
    if (editing) return { ...state, failure: null, save: { phase: 'conflict' } };
    return {
      ...initial,
      revision,
      history: drafts.startDraft(base),
      save: { phase: 'pending', sent: pending },
    };
  }
  if (editing && state.history && !drafts.samePolicy(state.history.base, base)) {
    const merged = drafts.reconcile(state.history, base, state.conflicts);
    return { ...initial, revision, ...merged, save: { phase: 'conflict' } };
  }
  const unchanged = state.history && drafts.samePolicy(state.history.base, base);
  return {
    conflicts: unchanged ? state.conflicts : [],
    revision,
    history: unchanged ? state.history : drafts.startDraft(base),
    save:
      unchanged &&
      !['other_server', 'failed'].includes(state.save.phase) &&
      (state.save.phase !== 'applied' || !schema.active.rejection)
        ? state.save
        : { phase: 'idle' },
    failure: null,
  };
}

export function usePolicyEditor(wanted: boolean, running: string): PolicyEditor {
  const key = useManagementKey();
  const [attempt, retry] = useState(0);
  const [verified, setVerified] = useState('');
  const [state, setState] = useState(initial);
  const { history, revision, save, failure } = state;
  const authorized = !!key && verified === key;
  const schema = authorized ? (revision?.schema ?? null) : null;
  const busy = useRef(false);
  const generation = useRef<symbol | null>(null);
  const active = wanted || !!revision;
  const tracking = 'sent' in save;
  const locked =
    !authorized ||
    !!state.conflicts.length ||
    save.phase === 'saving' ||
    tracking ||
    save.phase === 'other_server';

  useEffect(() => {
    generation.current = Symbol();
    return () => {
      generation.current = null;
    };
  }, [key]);

  useEffect(() => {
    if (!key || !active || busy.current || tracking) return;
    let disposed = false;
    const request = generation.current;
    const current = () => !disposed && generation.current === request;
    readRevision()
      .then((next) => {
        if (!current()) return;
        setVerified(key);
        setState((prev) => received(prev, next));
      })
      .catch((error) => {
        if (current()) setState((prev) => ({ ...prev, failure: failureOf(error) }));
      });
    return () => {
      disposed = true;
    };
  }, [key, active, wanted, running, attempt, tracking]);

  const draft = history?.draft ?? null;
  const text = useMemo(() => (draft ? JSON.stringify(draft) : ''), [draft]);
  const [checked, setChecked] = useState<{
    text: string;
    key: string;
    verdict: QuotaPilotPolicyVerdict | null;
    failure: ReadFailure | null;
  } | null>(null);
  const foreign = save.phase === 'other_server';
  useEffect(() => {
    if (!draft || !authorized || foreign) return;
    let disposed = false;
    const timer = setTimeout(() => {
      quotaPilotApi
        .validatePolicy(drafts.submission(draft))
        .then((verdict) => !disposed && setChecked({ key, text, verdict, failure: null }))
        .catch(
          (err: unknown) =>
            !disposed && setChecked({ key, text, verdict: null, failure: failureOf(err) })
        );
    }, CHECK_AFTER_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [draft, text, key, attempt, foreign, authorized]);

  const mutate = useCallback(
    (next: (prev: drafts.DraftHistory) => drafts.DraftHistory) => {
      if (busy.current || locked) return;
      setState((prev) =>
        !prev.history
          ? prev
          : {
              ...prev,
              history: next(prev.history),
              save: { phase: 'idle' },
            }
      );
    },
    [locked]
  );
  const change = useCallback(
    (editDraft: (policy: Effective) => Effective) =>
      mutate((prev) => drafts.edit(prev, editDraft(prev.draft))),
    [mutate]
  );
  const setWaiting = useCallback(
    (next: (ids: string[]) => string[]) =>
      setState((prev) =>
        !prev.history
          ? prev
          : { ...prev, history: { ...prev.history, waiting: next(prev.history.waiting) } }
      ),
    []
  );
  const dirty = history ? drafts.isDirty(history) : false;
  const check = checked?.text === text && checked.key === key ? checked : null;

  const submit = async (previous?: Effective) => {
    if (busy.current || locked || failure || !revision || !history || !draft) return;
    if (!previous && (!check?.verdict?.valid || (!dirty && !schema?.active.rejection))) return;
    busy.current = true;
    const request = Symbol();
    generation.current = request;
    setState((prev) => ({
      ...prev,
      history: previous ? drafts.edit(history, previous) : history,
      save: { phase: 'saving' },
    }));
    let result: SaveState;
    try {
      const verdict = previous
        ? await quotaPilotApi.validatePolicy(drafts.submission(previous))
        : check?.verdict;
      result = verdict?.valid
        ? await savePolicy(
            revision,
            drafts.submission(previous ?? draft),
            verdict.digest,
            () => request === generation.current
          )
        : { phase: 'idle' };
    } catch (error) {
      result = { phase: 'failed', failure: failureOf(error) };
    }
    if (result.phase === 'conflict' && request === generation.current) {
      try {
        const next = await readRevision();
        busy.current = false;
        setState((prev) => received({ ...prev, save: result }, next));
        return;
      } catch (error) {
        busy.current = false;
        setState((prev) => ({ ...prev, failure: failureOf(error), save: result }));
        return;
      }
    }
    busy.current = 'sent' in result;
    setState((prev) => ({ ...prev, save: result }));
  };

  useEffect(() => {
    if ((save.phase !== 'pending' && save.phase !== 'checking') || !key) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let remaining = 12;
    let sent = save.sent;
    const poll = async () => {
      const result = await checkSave(sent);
      if (disposed) return;
      if ('sent' in result) sent = result.sent;
      if ('sent' in result && --remaining > 0) {
        timer = setTimeout(poll, 750);
        return;
      }
      busy.current = false;
      setState((prev) => {
        if (result.phase === 'applied')
          return {
            ...initial,
            revision: result.revision,
            save: result,
            history: drafts.startDraft(result.revision.schema.active.effective!),
          };
        if (result.phase === 'rejected') {
          const rejected = result.revision.schema.active.file;
          return {
            ...prev,
            revision: result.revision,
            save: result,
            history: !rejected
              ? prev.history
              : sent.previous && prev.history
                ? { ...prev.history, base: rejected }
                : drafts.startDraft(rejected),
          };
        }
        return {
          ...prev,
          save: 'sent' in result ? { phase: 'unconfirmed', sent } : result,
        };
      });
    };
    timer = setTimeout(poll, 750);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [save, key]);

  return {
    status: !active ? 'idle' : schema && history ? 'ready' : failure ? 'unavailable' : 'loading',
    failure,
    schema,
    history: authorized ? history : null,
    from: schema?.active.file ? 'file' : 'active',
    conflict: foreign ? undefined : state.conflicts[0],
    resolve: (useSaved) =>
      setState((prev) => {
        const [field, ...rest] = prev.conflicts;
        if (!field || !prev.history || field !== state.conflicts[0]) return prev;
        const draft = useSaved
          ? drafts.applySavedValue(prev.history.draft, field)
          : prev.history.draft;
        const waiting =
          useSaved && field.field === 'claude_extra_usage' ? [] : prev.history.waiting;
        return {
          ...prev,
          history: { ...prev.history, draft, waiting },
          conflicts: rest,
          save: { phase: rest.length ? 'conflict' : 'idle' },
        };
      }),
    dirty,
    waiting: history?.waiting ?? [],
    setWaiting,
    verdict: check?.verdict ?? null,
    checkFailure: check?.failure ?? null,
    save,
    locked,
    submit: () => void submit(),
    revert: () => {
      if (save.phase === 'applied' && save.previous) void submit(save.previous);
    },
    retry: () => {
      setChecked(null);
      retry((n) => n + 1);
    },
    recheck: () => {
      if (save.phase !== 'unconfirmed' || busy.current) return;
      busy.current = true;
      setState((prev) => ({ ...prev, save: { phase: 'checking', sent: save.sent } }));
    },
    change,
    undo: () => mutate(drafts.undo),
    discard: () => mutate(drafts.discard),
    restoreDefaults: () =>
      mutate((prev) => (schema ? drafts.restoreDefaults(prev, schema.defaults) : prev)),
  };
}

export type DraftPickState =
  | { status: 'idle' | 'loading' }
  | {
      status: 'live';
      pick: LedgerPick;
      running: LedgerPick | null;
      comparison: QuotaPilotPolicyVerdict['comparison'];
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
 * conversation of `inputTokens`, what a fit check counts for it. Waits for that view (`active`),
 * and says why when it cannot be read. Read again when the draft, the model, the size or the view,
 * which follows each snapshot, changes; the last answer for the same model and session stays until
 * the next one arrives. Previewing binds, reads and writes nothing.
 */
export function useDraftPick(
  editor: PolicyEditor,
  provider: string,
  model: string,
  active: QuotaPilotPickState,
  inputTokens?: number,
  session = '',
  maxOutput?: number
): DraftPickState {
  const key = useManagementKey();
  const body = editor.history?.draft ?? null;
  const asked =
    body && editor.save.phase !== 'other_server' && provider && model
      ? JSON.stringify([provider, model, session, inputTokens, maxOutput, body])
      : '';
  const scope = JSON.stringify([provider, model, session]);
  const serving = active.status === 'live' ? active.pick.inventory : null;
  const [result, setResult] = useState<{
    asked: string;
    scope: string;
    state: DraftPickState;
  } | null>(null);

  useEffect(() => {
    if (!key || !body || !asked || !serving) return;
    let disposed = false;
    const timer = setTimeout(() => {
      quotaPilotApi
        .previewPolicy(drafts.submission(body), provider, model, inputTokens, session, maxOutput)
        .then((verdict) => {
          if (disposed) return;
          const state: DraftPickState = verdict.decision
            ? {
                status: 'live',
                pick: buildLedgerPick({ serving, preview: verdict.decision }),
                errors: verdict.errors,
                steps: verdict.steps,
                context: verdict.context,
                comparison: verdict.comparison,
                running: verdict.comparison?.decision
                  ? buildLedgerPick({ serving, preview: verdict.comparison.decision })
                  : null,
                runningContext: verdict.comparison?.context ?? null,
              }
            : { status: 'unavailable', failure: null, errors: verdict.errors };
          setResult({ asked, scope, state });
        })
        .catch((err: unknown) => {
          if (!disposed)
            setResult({
              asked,
              scope,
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
  }, [key, asked, serving]);

  if (!asked) return { status: 'idle' };
  if (active.status === 'unavailable')
    return { status: 'unavailable', failure: active.failure, errors: [] };
  if (result?.asked === asked) return result.state;
  if (result?.scope === scope && result.state.status === 'live') return result.state;
  return { status: 'loading' };
}
