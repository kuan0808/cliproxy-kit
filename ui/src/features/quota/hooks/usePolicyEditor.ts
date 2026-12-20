import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  failureOf,
  quotaPilotApi,
  UnexpectedPayerField,
  useManagementKey,
  type ReadFailure,
} from '@/services/api';
import type {
  PluginSettingsRead,
  QuotaPilotContextLimit,
  QuotaPilotConvertAnswer,
  QuotaPilotPolicyProblem,
  QuotaPilotPolicySchema,
  QuotaPilotPolicyVerdict,
} from '@/types';
import type { Effective } from '@/types/policy.gen';
import { buildLedgerPick, type LedgerPick } from '../pickModel';
import * as drafts from '../settingsDraft';
import { FLAT_FIELDS } from '../settingsExport';
import {
  afterUnanswered,
  chooseEach,
  differences,
  policyOf,
  refusal,
  revertOf,
  revertUndoes,
  sameRun,
  saveGate,
  submitAbsent,
  submitCleanup,
  submitPolicy,
  verify,
  type Backup,
  type SaveGate,
  type Submission,
  type WriteAnswer,
} from '../settingsSave';

/** How long a draft rests before the plugin checks it, so typing is not a request per key. */
const CHECK_AFTER_MS = 250;

/**
 * What a save is to confirm: a policy (`policy`), plugin settings without one put back as they
 * were (`absent`, `record`), or the removal of the fields of the earlier format a policy ignores
 * (`cleanup`), checked against the file and the plugin as read for it.
 */
export interface SaveReview {
  kind: 'policy' | 'absent' | 'cleanup';
  /** The policy to send; null for `absent`; for `cleanup`, the file's own, which stays. */
  policy: Effective | null;
  /** The plugin's check of `policy`; null for `absent`. */
  verdict: QuotaPilotPolicyVerdict | null;
  /**
   * For a first policy over the earlier format, the plugin's conversion of the four fields as the
   * file holds them, with each affected model's outcome under them and under `policy`.
   */
  conversion: QuotaPilotConvertAnswer | null;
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
 * - `conflict`: the file changed after it was read (409 or 412), so nothing was written; the file
 *   and what runs are read again at once (`seen`) to compare with the draft;
 * - `unverified`: the file changed again after the write, or another server or a restart
 *   answered, so this page cannot say what runs;
 * - `applied`: the plugin runs it, checked;
 * - `idle` `refused`: the proxy refused the write (a 4xx) and the file was read as it was;
 *   `merged`: a conflict's choices made the draft, which needs a review and a confirmation.
 * `checking` while a recheck reads; `failure` when the latest read failed.
 */
/** `refused`: the answer that refused the revert reviewed from here, the file read as it was. */
type Rejected = {
  phase: 'rejected';
  sent: Submission;
  problem: QuotaPilotPolicyProblem;
  refused?: WriteAnswer;
};

/**
 * What a conflict leaves to compare, read at once after it: the plugin settings the file holds
 * now (null: the file has no stanza) and the plugin's digest of their policy ('' for none or one
 * it turns away), what runs, read on its own, and the draft checked again. `original` and `file`
 * are the policies the draft was saved against and the file holds, as the plugin runs them: the
 * shipped defaults without one, and as written where the plugin turns one away. `elsewhere`: the
 * plugin settings are exactly as the draft was saved against, so only another part changed.
 */
export interface ConflictSeen {
  read: PluginSettingsRead | null;
  fileDigest: string;
  original: Effective;
  file: Effective;
  schema: QuotaPilotPolicySchema;
  verdict: QuotaPilotPolicyVerdict | null;
  elsewhere: boolean;
}

type Conflict = {
  phase: 'conflict';
  sent: Submission;
  /** The latest reads; kept while Check again reads anew. */
  seen: ConflictSeen | null;
  checking: boolean;
  failure: ReadFailure | null;
};

export type SaveState =
  | { phase: 'idle'; note: 'fix' | 'merged' | null }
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
  | Conflict
  | { phase: 'unverified'; sent: Submission; why: 'changed' | 'server' | 'boot' }
  | { phase: 'applied'; sent: Submission };

/**
 * The verified version a checked save replaced, on the server and boot that ran it: its policy
 * (null when no policy ran checked) and its plugin settings as the file held them.
 */
export interface PreviousVersion {
  server: string;
  bootId: string;
  mode: string;
  digest: string;
  /** The digest the checked save put running; Undo holds only while it still runs. */
  replacedBy: string;
  policy: Effective | null;
  settings: Record<string, unknown>;
}

export interface PolicyEditor {
  /** `idle` until Settings is first opened; the draft lives for the page, never in storage. */
  status: 'idle' | 'loading' | 'ready' | 'unavailable';
  failure: ReadFailure | null;
  schema: QuotaPilotPolicySchema | null;
  history: drafts.DraftHistory | null;
  /**
   * The draft started from the running policy, from the four legacy fields converted while they
   * run, or from the shipped defaults when neither runs.
   */
  from: 'active' | 'legacy' | 'defaults';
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
  /**
   * `previous`, when Undo may review putting it back: the same server and boot, what that save
   * put running still runs, the draft has no edit, and it is a policy that ran checked or plugin
   * settings without one.
   */
  undoable: PreviousVersion | null;
  change: (edit: (policy: Effective) => Effective) => void;
  undo: () => void;
  discard: () => void;
  restoreDefaults: () => void;
  /** Reads the file and the plugin again and opens the confirmation of the draft. */
  review: () => void;
  cancelReview: () => void;
  /**
   * Sends the reviewed write once; a first policy needs what became of the copy of the settings
   * as they are.
   */
  confirm: (backup?: Backup | null) => void;
  /** Reads again what a write left, or after a conflict the file and what runs; it never writes. */
  recheck: () => void;
  /**
   * After a conflict where only another part of the file changed: sends the same draft once,
   * against the file as read since. Another change makes it a conflict again.
   */
  confirmElsewhere: () => void;
  /**
   * After a conflict: the draft becomes the file's policy with the draft's value for each setting
   * chosen `draft`, unlocked, to be reviewed and confirmed again. Every difference needs a choice.
   */
  choose: (chosen: Record<string, 'file' | 'draft'>) => void;
  /** Reviews putting back `undoable`, another conditional write. */
  undoSave: () => void;
  /**
   * Beside a policy, reviews removing the fields of the earlier format it ignores, and nothing
   * else: a conditional write of the plugin settings once a copy of them is downloaded.
   */
  cleanup: () => void;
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

/** The plugin settings; null when the file has no stanza. Any other failure throws. */
async function readFile(): Promise<PluginSettingsRead | null> {
  try {
    return await quotaPilotApi.readPluginSettings();
  } catch (err: unknown) {
    if (err instanceof ApiError && err.status === 404 && err.fromPlugin) return null;
    throw err;
  }
}

/**
 * The plugin settings, or why they could not be read (`missing`: the file has no stanza; `payer`:
 * a payer rule holds a field a save would drop).
 */
async function readSettings(): Promise<{
  read: PluginSettingsRead | null;
  missing: boolean;
  payer: UnexpectedPayerField | null;
}> {
  try {
    return { read: await quotaPilotApi.readPluginSettings(), missing: false, payer: null };
  } catch (err: unknown) {
    // A 404 the proxy names is a file without the stanza; a bare one, a proxy without the route.
    return {
      read: null,
      missing: err instanceof ApiError && err.status === 404 && err.fromPlugin,
      payer: err instanceof UnexpectedPayerField ? err : null,
    };
  }
}

/** What a draft starts from: the running policy, else the legacy fields converted, else defaults. */
const baseOf = (schema: QuotaPilotPolicySchema): Effective =>
  schema.active.effective ?? schema.active.converted?.policy ?? schema.defaults;

/** The four legacy fields the plugin settings hold, as the file holds them. */
const flatOf = (subtree: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(subtree).filter(([key]) => FLAT_FIELDS.some((f) => f === key)));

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
  // The file a conflict's choices were made against: until a write is sent, a review that reads
  // the file changed since compares again instead of writing over it.
  const basis = useRef<PluginSettingsRead | null>(null);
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
        setGate({
          key,
          gate: saveGate(schema, known?.read ?? null, known?.missing, known?.payer),
        });
        // A save under way keeps its draft whatever runs now.
        if (isLocked()) return;
        const base = baseOf(schema);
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
    stopped: 'changed' | null = null,
    cleanup = false
  ) => {
    const opened: SaveState = { phase: 'review', review: null, failure: null, back, stopped };
    setSave(opened);
    (async () => {
      const [known, fresh] = await Promise.all([readSettings(), quotaPilotApi.getPolicySchema()]);
      // A cleanup keeps the policy the file holds: the plugin's reading of it is what must run.
      const held = cleanup ? known.read?.subtree.policy : null;
      const checked = cleanup
        ? held && typeof held === 'object'
          ? (held as Effective)
          : null
        : policy;
      const verdict = checked ? await quotaPilotApi.validatePolicy(checked) : null;
      const gate = saveGate(fresh, known.read, known.missing, known.payer);
      // A first policy over the earlier format: the plugin converts the four fields the file holds
      // and compares each model's outcome under them with the draft's.
      const conversion =
        !cleanup && policy && known.read && gate.save && gate.convert && verdict?.valid
          ? await quotaPilotApi.convertLegacy(flatOf(known.read.subtree), policy)
          : null;
      return { known, fresh, verdict, gate, conversion };
    })()
      .then(({ known, fresh, verdict, gate, conversion }) => {
        if (saveRef.current !== opened) return;
        const since = basis.current;
        if (since && policy && known.read && known.read.tag !== since.tag) {
          // The file changed again after its comparison: compare again, never write over it.
          basis.current = null;
          const gate = saveGate(fresh, since);
          enterConflict(
            submitPolicy(
              policy,
              verdict?.valid ? verdict.digest : '',
              gate.save ? gate.at : 'policy',
              since,
              fresh
            )
          );
          return;
        }
        setSave({
          phase: 'review',
          failure: null,
          back,
          stopped,
          review: {
            kind: cleanup ? 'cleanup' : policy ? 'policy' : 'absent',
            policy: cleanup ? (verdict?.effective ?? null) : policy,
            verdict,
            conversion,
            record,
            read: known.read,
            schema: fresh,
            gate,
          },
        });
      })
      .catch((err: unknown) => {
        if (saveRef.current === opened)
          setSave({ phase: 'review', review: null, failure: failureOf(err), back, stopped });
      });
  };

  /**
   * After a write the file refused because it changed: reads the file, what runs and the plugin's
   * check of the draft again, at once and again on Check again. Never writes.
   */
  const readConflict = (sent: Submission, seen: ConflictSeen | null) => {
    const reading: SaveState = { phase: 'conflict', sent, seen, checking: true, failure: null };
    setSave(reading);
    (async () => {
      const read = await readFile();
      const fresh = await quotaPilotApi.getPolicySchema();
      // A policy as the plugin runs it, its digest '' when it turns it away.
      const asRun = async (settings: Record<string, unknown> | null) => {
        const policy = policyOf(settings, fresh.defaults);
        if (policy === fresh.defaults) return { policy, digest: '' };
        const verdict = await quotaPilotApi.validatePolicy(policy);
        return verdict.valid
          ? { policy: verdict.effective ?? policy, digest: verdict.digest }
          : { policy, digest: '' };
      };
      const file = await asRun(read?.subtree ?? null);
      const original = await asRun(sent.original);
      const verdict = sent.policy ? await quotaPilotApi.validatePolicy(sent.policy) : null;
      if (saveRef.current !== reading) return;
      setSave({
        phase: 'conflict',
        sent,
        checking: false,
        failure: null,
        seen: {
          read,
          fileDigest: file.digest,
          original: original.policy,
          file: file.policy,
          schema: fresh,
          verdict,
          elsewhere: !!read && drafts.sameValue(read.subtree, sent.original),
        },
      });
    })().catch((err: unknown) => {
      if (saveRef.current === reading)
        setSave({ ...reading, checking: false, failure: failureOf(err) });
    });
  };
  const enterConflict = (sent: Submission) => readConflict(sent, null);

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
          else if (found.state === 'conflict') enterConflict(sent);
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
      if (outcome.state === 'applied' && written.cleanup) {
        // Nothing to undo: the policy that runs is the one that ran, and the copy holds the fields.
        basis.current = null;
        setPrevious(null);
        reconciled.current = baseOf(fresh);
        setHistory(drafts.startDraft(reconciled.current));
        setBaseMoved(false);
        setSave({ phase: 'applied', sent: written });
      } else if (outcome.state === 'applied') {
        basis.current = null;
        setPrevious({
          server: written.server,
          bootId: written.bootId,
          mode: written.before.mode,
          digest: written.before.digest,
          replacedBy: written.digest,
          policy: written.before.verified ? written.before.effective : null,
          settings: written.original,
        });
        reconciled.current = baseOf(fresh);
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

  const confirm = (backup: Backup | null = null) => {
    const now = saveRef.current;
    if (now.phase !== 'review' || !now.review || !now.review.read) return;
    const { review } = now;
    const { gate: allowed, read, schema: fresh } = review;
    if (!read || !(allowed.save || (review.kind === 'cleanup' && cleanupAllowed(review)))) return;
    const submit = (schema: QuotaPilotPolicySchema): Submission | null => {
      if (review.kind === 'cleanup') {
        // Only with a copy of the settings as they are, and only while the file's policy runs.
        if (backup !== 'downloaded' || !cleanupAllowed(review) || !review.policy) return null;
        return submitCleanup(review.policy, review.verdict!.digest, read, schema, backup);
      }
      if (!allowed.save) return null;
      if (review.kind === 'policy') {
        // Only the reviewed draft, and only one the plugin checked and runs as it is.
        const verdict = review.verdict;
        if (!review.policy || !verdict?.valid || verdict.errors.length > 0) return null;
        // A first policy only with its copy of the settings downloaded or explicitly skipped.
        if (allowed.at === 'settings' && !backup) return null;
        // A conversion only of the four fields that run, with nothing left unsaid about them.
        if (allowed.convert && !convertAllowed(review)) return null;
        return submitPolicy(
          review.policy,
          verdict.digest,
          allowed.at,
          read,
          schema,
          backup,
          allowed.convert ?? [],
          review.conversion
        );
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
        if (file && file.tag !== read.tag) enterConflict(reviewed);
        else if (review.kind === 'cleanup') openReview(null, null, now.back, 'changed', true);
        else openReview(review.policy, review.record, now.back, 'changed');
        return;
      }
      setSave({ phase: 'saving', sent });
      // The write itself is now conditional on the file the comparison was made against.
      basis.current = null;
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
            enterConflict(sent);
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
    // Another change to the file since restarts the comparison.
    if (now.phase === 'conflict' && !now.checking) readConflict(now.sent, now.seen);
  };

  const confirmElsewhere = () => {
    const now = saveRef.current;
    if (now.phase !== 'conflict' || now.checking || !now.seen?.elsewhere || !now.seen.read) return;
    const { sent, seen } = now;
    // The same draft, checked again, against the file as read since: one confirmation, one write.
    setSave({
      phase: 'review',
      failure: null,
      back: null,
      stopped: null,
      review: {
        kind: sent.cleanup ? 'cleanup' : sent.kind,
        policy: sent.policy,
        verdict: sent.cleanup
          ? { ...seen.verdict!, valid: true, digest: sent.digest }
          : seen.verdict,
        conversion: sent.conversion,
        record: sent.kind === 'absent' ? sent.expected : null,
        read: seen.read,
        schema: seen.schema,
        gate: saveGate(seen.schema, seen.read),
      },
    });
    // The plugin settings are exactly as the copy was made of them, so it still holds.
    confirm(sent.backup);
  };

  const choose = (chosen: Record<string, 'file' | 'draft'>) => {
    const now = saveRef.current;
    if (now.phase !== 'conflict' || now.checking || !now.seen?.read || now.seen.elsewhere) return;
    const { sent, seen } = now;
    const read = seen.read!;
    if (sent.kind !== 'policy' || !sent.policy || sent.removed.length > 0) return;
    const rows = differences(seen.original, seen.file, sent.policy);
    const next = chooseEach(seen.file, rows, chosen);
    if (!next) return;
    basis.current = read;
    reconciled.current = baseOf(seen.schema);
    setLoaded({ key, running, schema: seen.schema, failure: null });
    // The file is the new base: Discard returns to it, Undo steps back to it.
    setHistory(drafts.edit(drafts.startDraft(seen.file), next));
    setBaseMoved(false);
    setSave({ phase: 'idle', note: 'merged' });
  };

  const undoable =
    previous &&
    schema &&
    history &&
    !drafts.isDirty(history) &&
    (save.phase === 'idle' || save.phase === 'applied') &&
    previous.server === schema.server &&
    previous.bootId === schema.bootId &&
    schema.active.mode === 'policy' &&
    schema.active.digest === previous.replacedBy &&
    !schema.active.rejection &&
    (previous.policy || !Object.prototype.hasOwnProperty.call(previous.settings, 'policy'))
      ? previous
      : null;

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
    from: schema?.active.effective ? 'active' : schema?.active.converted ? 'legacy' : 'defaults',
    baseMoved: baseMoved && dirty,
    dirty,
    verdict: check?.verdict ?? null,
    checkFailure: check?.failure ?? null,
    gate: gate?.key === key ? gate.gate : null,
    save,
    locked: LOCKED.includes(save.phase),
    previous,
    undoable,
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
    confirmElsewhere,
    choose,
    undoSave: () => {
      if (!undoable || isLocked()) return;
      if (undoable.policy) openReview(undoable.policy, null);
      else openReview(null, undoable.settings);
    },
    cleanup: () => {
      if (isLocked()) return;
      openReview(null, null, null, null, true);
    },
    fix: () => {
      const now = saveRef.current;
      if (now.phase !== 'rejected') return;
      // Settings without a policy leave the shipped defaults as the version the file holds.
      const held = now.sent.policy ?? schema?.defaults;
      if (held) setHistory(drafts.startDraft(held));
      if (schema) reconciled.current = baseOf(schema);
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
      basis.current = null;
      setHistory(null);
      setSave({ phase: 'idle', note: null });
      setReloads((n) => n + 1);
    },
  };
}

/**
 * Whether a reviewed conversion may be confirmed: the plugin converted the four fields the file
 * holds, they are the ones that run, and nothing about them blocks it.
 */
export const convertAllowed = (review: SaveReview) =>
  !!review.conversion &&
  review.conversion.running &&
  !review.conversion.flags.some((flag) => flag.blocking);

/**
 * Whether a reviewed cleanup may be confirmed: the file holds ignored fields beside a policy, and
 * that policy, as the plugin reads it, is the one that runs without a rejection.
 */
export const cleanupAllowed = (review: SaveReview) =>
  !review.gate.save &&
  review.gate.why === 'flat' &&
  !!review.gate.cleanup &&
  !!review.verdict?.valid &&
  review.verdict.digest === review.schema.active.digest &&
  review.schema.active.mode === 'policy' &&
  !review.schema.active.rejection;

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
