import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  failureOf,
  quotaPilotApi,
  useManagementKey,
  type ReadFailure,
} from '@/services/api';
import type {
  PluginSettingsRead,
  QuotaPilotContextLimit,
  QuotaPilotPolicyProblem,
  QuotaPilotPolicySchema,
  QuotaPilotPolicyVerdict,
} from '@/types';
import type { Effective } from '@/types/policy.gen';
import { buildLedgerPick, type LedgerPick } from '../pickModel';
import * as drafts from '../settingsDraft';
import {
  afterUnanswered,
  refusal,
  revertOf,
  revertUndoes,
  sameRun,
  saveGate,
  submitAbsent,
  submitPolicy,
  verify,
  type SaveGate,
  type Submission,
  type WriteAnswer,
} from '../settingsSave';

/** How long a draft rests before the plugin checks it, so typing is not a request per key. */
const CHECK_AFTER_MS = 250;

/**
 * What a save is to confirm: a policy (`policy`), or plugin settings without one put back as they
 * were (`absent`, `record`), checked against the file and the plugin as read for it.
 */
export interface SaveReview {
  kind: 'policy' | 'absent';
  /** The policy to send; null for `absent`. */
  policy: Effective | null;
  /** The plugin's check of `policy`; null for `absent`. */
  verdict: QuotaPilotPolicyVerdict | null;
  /** For `absent`, the plugin settings to put back. */
  record: Record<string, unknown> | null;
  read: PluginSettingsRead | null;
  schema: QuotaPilotPolicySchema;
  gate: SaveGate;
}

/**
 * Where a save stands. Every phase but `idle` and `applied` locks the draft: no edit, undo,
 * discard or restore changes it, whatever control or event asks.
 * - `review`: confirming a write (`review` null while it is read), opened from a rejection
 *   (`back`) or from the draft;
 * - `saving`: the one write is out;
 * - `pending`: the file holds it and the plugin does not run it yet; `uncertain`: the write got
 *   no answer, or one that does not say it succeeded (`answer`), and the file was not yet read or,
 *   for no answer, a 408 or a 5xx, still had the tag it was read with, so the write may still land;
 * - `rejected`: the plugin turned it away and what ran before still runs;
 * - `conflict`: the file changed after it was read (409 or 412), so nothing was written;
 * - `unverified`: the file changed again after the write, or another server or a restart
 *   answered, so this page cannot say what runs;
 * - `applied`: the plugin runs it, checked;
 * - `idle` `refused`: the proxy refused the write (a 4xx) and the file was read as it was.
 * `checking` while a recheck reads; `failure` when the latest read failed.
 */
/** `refused`: the answer that refused the revert reviewed from here, the file read as it was. */
type Rejected = {
  phase: 'rejected';
  sent: Submission;
  problem: QuotaPilotPolicyProblem;
  refused?: WriteAnswer;
};

export type SaveState =
  | { phase: 'idle'; note: 'fix' | null }
  | { phase: 'idle'; note: 'refused'; answer: WriteAnswer }
  | {
      phase: 'review';
      review: SaveReview | null;
      failure: ReadFailure | null;
      back: Rejected | null;
      /** Why the last Confirm save sent nothing: what runs changed, or reading it failed. */
      stopped: 'changed' | ReadFailure | null;
    }
  | { phase: 'saving'; sent: Submission }
  | {
      phase: 'pending' | 'uncertain';
      sent: Submission;
      checking: boolean;
      failure: ReadFailure | null;
      /** The write's answer, null when none came; always null while pending. */
      answer: WriteAnswer | null;
      /** The rejection a revert was reviewed from, which a refused revert returns to. */
      back: Rejected | null;
    }
  | Rejected
  | { phase: 'conflict'; sent: Submission }
  | { phase: 'unverified'; sent: Submission; why: 'changed' | 'server' | 'boot' }
  | { phase: 'applied'; sent: Submission };

/**
 * The verified version a checked save replaced, on the server and boot that ran it: its policy
 * (null when no policy ran checked) and its plugin settings as the file held them.
 */
export interface PreviousVersion {
  server: string;
  bootId: string;
  digest: string;
  policy: Effective | null;
  settings: Record<string, unknown>;
}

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
  /** Whether Settings may save here; null until the plugin settings are read. */
  gate: SaveGate | null;
  save: SaveState;
  /** A save is under way or unresolved: the draft cannot change. */
  locked: boolean;
  /** The version the latest checked save replaced, kept for this server and boot. */
  previous: PreviousVersion | null;
  change: (edit: (policy: Effective) => Effective) => void;
  undo: () => void;
  discard: () => void;
  restoreDefaults: () => void;
  /** Reads the file and the plugin again and opens the confirmation of the draft. */
  review: () => void;
  cancelReview: () => void;
  /** Sends the reviewed write once. */
  confirm: () => void;
  /** Reads again what a write left; it never writes. */
  recheck: () => void;
  /** After a rejection: edit the version the file holds. */
  fix: () => void;
  /** After a rejection: review putting back the version verified before, when there is one. */
  revert: () => void;
  /**
   * After a conflict, an unverifiable save, or a write without an answer the file did not hold
   * when last read: drop the draft and start from the file and what runs now.
   */
  reload: () => void;
}

const LOCKED: SaveState['phase'][] = [
  'review',
  'saving',
  'pending',
  'uncertain',
  'rejected',
  'conflict',
  'unverified',
];

/** The plugin settings, or why they could not be read (`missing`: the file has no stanza). */
async function readSettings(): Promise<{ read: PluginSettingsRead | null; missing: boolean }> {
  try {
    return { read: await quotaPilotApi.readPluginSettings(), missing: false };
  } catch (err: unknown) {
    // A 404 the proxy names is a file without the stanza; a bare one, a proxy without the route.
    return { read: null, missing: err instanceof ApiError && err.status === 404 && err.fromPlugin };
  }
}

/** The plugin's digest of the policy the file holds; '' when it holds none or one it turns away. */
async function digestOf(read: PluginSettingsRead): Promise<string> {
  const policy = read.subtree.policy;
  if (!policy || typeof policy !== 'object') return '';
  const verdict = await quotaPilotApi.validatePolicy(policy as Effective);
  return verdict.valid ? verdict.digest : '';
}

/**
 * Settings' draft for the page: read the schema once Settings is wanted and again whenever what
 * runs changes (`running`, the snapshot's boot and policy status), keep the draft and its
 * history in memory and let the plugin validate it. It writes only when the plugin offers saving
 * and the proxy tags the file and names itself, once per confirmation, and then only reads until
 * what it wrote is shown running, turned away or out of its hands.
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
  // What ran when the draft last started or its base moved: only a change of it moves the draft.
  const reconciled = useRef<Effective | null>(null);
  const [checked, setChecked] = useState<{
    text: string;
    verdict: QuotaPilotPolicyVerdict | null;
    failure: ReadFailure | null;
  } | null>(null);
  const [gate, setGate] = useState<{ key: string; gate: SaveGate } | null>(null);
  const [save, setSaveState] = useState<SaveState>({ phase: 'idle', note: null });
  // The phase as last set, for actions and answers that arrive later.
  const saveRef = useRef(save);
  const setSave = useCallback((next: SaveState) => {
    saveRef.current = next;
    setSaveState(next);
  }, []);
  const [previous, setPrevious] = useState<PreviousVersion | null>(null);
  // Reload drops the draft and asks for the schema again, which starts the next one.
  const [reloads, setReloads] = useState(0);
  const active = wanted || loaded !== null;
  const isLocked = () => LOCKED.includes(saveRef.current.phase);

  useEffect(() => {
    if (!key || !active) return;
    let disposed = false;
    quotaPilotApi
      .getPolicySchema()
      .then(async (schema) => {
        if (disposed) return;
        setLoaded({ key, running, schema, failure: null });
        // The file is read only where saving is offered: otherwise Settings only exports.
        const known = schema.save ? await readSettings() : null;
        if (disposed) return;
        setGate({ key, gate: saveGate(schema, known?.read ?? null, known?.missing) });
        // A save under way keeps its draft whatever runs now.
        if (isLocked()) return;
        const base = schema.active.effective ?? schema.defaults;
        const prev = current.current;
        if (prev && reconciled.current && drafts.samePolicy(reconciled.current, base)) return;
        reconciled.current = base;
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
  }, [key, active, running, reloads]);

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
      if (LOCKED.includes(saveRef.current.phase)) return;
      const now = saveRef.current;
      if (now.phase === 'applied' || (now.phase === 'idle' && now.note))
        setSave({ phase: 'idle', note: null });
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

  /**
   * Reads the file, the plugin and its check of `policy` (or puts back `record`) to confirm; Back
   * returns to `back`. `stopped` says why the confirmation before this one sent nothing.
   */
  const openReview = (
    policy: Effective | null,
    record: Record<string, unknown> | null,
    back: Rejected | null = null,
    stopped: 'changed' | null = null
  ) => {
    const opened: SaveState = { phase: 'review', review: null, failure: null, back, stopped };
    setSave(opened);
    Promise.all([
      readSettings(),
      quotaPilotApi.getPolicySchema(),
      policy ? quotaPilotApi.validatePolicy(policy) : Promise.resolve(null),
    ])
      .then(([known, fresh, verdict]) => {
        if (saveRef.current !== opened) return;
        setSave({
          phase: 'review',
          failure: null,
          back,
          stopped,
          review: {
            kind: policy ? 'policy' : 'absent',
            policy,
            verdict,
            record,
            read: known.read,
            schema: fresh,
            gate: saveGate(fresh, known.read, known.missing),
          },
        });
      })
      .catch((err: unknown) => {
        if (saveRef.current === opened)
          setSave({ phase: 'review', review: null, failure: failureOf(err), back, stopped });
      });
  };

  /** Reads what the write left and says what it proves; never writes. */
  const checkSent = (
    sent: Submission,
    after: 'pending' | 'uncertain',
    answer: WriteAnswer | null = null,
    back: Rejected | null = null
  ) => {
    setSave({ phase: after, sent, checking: true, failure: null, answer, back });
    const still = () => {
      const now = saveRef.current;
      return (now.phase === 'pending' || now.phase === 'uncertain') && now.sent === sent;
    };
    (async () => {
      const fresh = await quotaPilotApi.getPolicySchema();
      const file = await quotaPilotApi.readPluginSettings();
      let written = sent;
      if (after === 'uncertain') {
        const found = afterUnanswered(sent, file);
        if (found.state !== 'written') {
          if (!still()) return;
          if (found.state === 'unchanged')
            setSave(
              refusal(answer)
                ? back
                  ? { ...back, refused: answer }
                  : { phase: 'idle', note: 'refused', answer }
                : { phase: 'uncertain', sent, checking: false, failure: null, answer, back }
            );
          else if (found.state === 'conflict') setSave({ phase: 'conflict', sent });
          else setSave({ phase: 'unverified', sent, why: 'changed' });
          return;
        }
        written = { ...sent, writtenTag: found.tag };
      }
      const digest = await digestOf(file);
      if (!still()) return;
      // The file took the write: a revert's draft becomes the policy it sent.
      const policy = written.policy;
      if (policy) setHistory((prev) => (prev ? drafts.edit(prev, policy) : prev));
      const outcome = verify(written, file, digest, fresh);
      setLoaded({ key, running, schema: fresh, failure: null });
      if (outcome.state === 'applied') {
        setPrevious({
          server: written.server,
          bootId: written.bootId,
          digest: written.before.digest,
          policy: written.before.verified ? written.before.effective : null,
          settings: written.original,
        });
        reconciled.current = fresh.active.effective ?? fresh.defaults;
        setHistory(drafts.startDraft(reconciled.current));
        setBaseMoved(false);
        setSave({ phase: 'applied', sent: written });
      } else if (outcome.state === 'pending') {
        setSave({
          phase: 'pending',
          sent: written,
          checking: false,
          failure: null,
          answer: null,
          back: null,
        });
      } else if (outcome.state === 'rejected') {
        setSave({ phase: 'rejected', sent: written, problem: outcome.problem });
      } else {
        setSave({ phase: 'unverified', sent: written, why: outcome.why });
      }
    })().catch((err: unknown) => {
      if (still())
        setSave({ phase: after, sent, checking: false, failure: failureOf(err), answer, back });
    });
  };

  const confirm = () => {
    const now = saveRef.current;
    if (now.phase !== 'review' || !now.review || !now.review.gate.save || !now.review.read) return;
    const { review } = now;
    const { gate: allowed, read, schema: fresh } = review;
    if (!allowed.save || !read) return;
    const submit = (schema: QuotaPilotPolicySchema): Submission | null => {
      if (review.kind === 'policy') {
        // Only the reviewed draft, and only one the plugin checked and runs as it is.
        const verdict = review.verdict;
        if (!review.policy || !verdict?.valid || verdict.errors.length > 0) return null;
        return submitPolicy(review.policy, verdict.digest, allowed.at, read, schema);
      }
      if (!review.record || revertUndoes(review.record, read).length > 0) return null;
      return submitAbsent(review.record, read, schema);
    };
    const reviewed = submit(fresh);
    if (!reviewed) return;
    const saving: SaveState = { phase: 'saving', sent: reviewed };
    setSave(saving);
    (async () => {
      const atWrite = await quotaPilotApi.getPolicySchema();
      if (saveRef.current !== saving) return;
      const sent = submit(atWrite);
      if (!sent || !sameRun(fresh, atWrite)) {
        const file = await quotaPilotApi.readPluginSettings().catch(() => null);
        if (saveRef.current !== saving) return;
        if (file && file.tag !== read.tag) setSave({ phase: 'conflict', sent: reviewed });
        else openReview(review.policy, review.record, now.back, 'changed');
        return;
      }
      setSave({ phase: 'saving', sent });
      quotaPilotApi
        .writePluginSettings(sent.at, sent.body, sent.readTag)
        .then((answer) => {
          const written = { ...sent, writtenTag: answer.tag };
          if (answer.server !== sent.server)
            setSave({ phase: 'unverified', sent: written, why: 'server' });
          else checkSent(written, 'pending');
        })
        .catch((err: unknown) => {
          if (err instanceof ApiError && (err.status === 409 || err.status === 412))
            setSave({ phase: 'conflict', sent });
          // Any other answer, or none: read before anything else.
          else
            checkSent(
              sent,
              'uncertain',
              err instanceof ApiError ? { status: err.status, message: err.message } : null,
              now.back
            );
        });
    })().catch((err: unknown) => {
      if (saveRef.current === saving) setSave({ ...now, stopped: failureOf(err) });
    });
  };

  const recheck = () => {
    const now = saveRef.current;
    if ((now.phase === 'pending' || now.phase === 'uncertain') && !now.checking)
      checkSent(now.sent, now.phase, now.answer, now.back);
  };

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
    gate: gate?.key === key ? gate.gate : null,
    save,
    locked: LOCKED.includes(save.phase),
    previous,
    change,
    undo: () => mutate(drafts.undo),
    discard: () => {
      if (isLocked()) return;
      mutate(drafts.discard);
      setBaseMoved(false);
    },
    restoreDefaults: () =>
      mutate((prev) => (schema ? drafts.restoreDefaults(prev, schema.defaults) : prev)),
    review: () => {
      if (isLocked() || !history) return;
      openReview(history.draft, null);
    },
    cancelReview: () => {
      const now = saveRef.current;
      if (now.phase === 'review') setSave(now.back ?? { phase: 'idle', note: null });
    },
    confirm,
    recheck,
    fix: () => {
      const now = saveRef.current;
      if (now.phase !== 'rejected') return;
      // Settings without a policy leave the shipped defaults as the version the file holds.
      const held = now.sent.policy ?? schema?.defaults;
      if (held) setHistory(drafts.startDraft(held));
      if (schema) reconciled.current = schema.active.effective ?? schema.defaults;
      setBaseMoved(false);
      setSave({ phase: 'idle', note: 'fix' });
    },
    revert: () => {
      const now = saveRef.current;
      if (now.phase !== 'rejected') return;
      const target = revertOf(now.sent);
      if (target?.kind === 'policy') openReview(target.policy, null, now);
      else if (target) openReview(null, target.record, now);
    },
    reload: () => {
      const now = saveRef.current;
      const unanswered = now.phase === 'uncertain' && !now.checking && !now.failure;
      if (now.phase !== 'conflict' && now.phase !== 'unverified' && !unanswered) return;
      setHistory(null);
      setSave({ phase: 'idle', note: null });
      setReloads((n) => n + 1);
    },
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
