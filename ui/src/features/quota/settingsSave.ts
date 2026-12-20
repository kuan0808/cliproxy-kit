/**
 * Settings' guarded save: whether Settings may write the plugin settings on this proxy, what one
 * write sends and what the file should then hold, and what the reads after it prove. A save is
 * reported as running only when the file still holds exactly what was sent under the tag the write
 * answered, on the same server and boot, and the plugin has loaded it since and runs its digest
 * (docs/architecture.md, "The page").
 *
 * Pure: no React and no request.
 */

import type {
  PluginSettingsRead,
  QuotaPilotConvertAnswer,
  QuotaPilotPolicyProblem,
  QuotaPilotPolicySchema,
  QuotaPilotPolicyStatus,
} from '@/types';
import type { Effective } from '@/types/policy.gen';
import type { UnexpectedPayerField } from '@/services/api';
import { sameValue } from './settingsDraft';
import { FLAT_FIELDS } from './settingsExport';

/**
 * Why Settings can only export on this proxy:
 * - `plugin`: this plugin does not offer saving (`capabilities.save` is false);
 * - `unread`: the plugin settings could not be read; `payer_field`: they hold a Claude extra
 *   usage rule (`rule`) with a field no rule has (`fields`), which a save would drop;
 *   `no_settings`: the file has no
 *   `plugins.configs.quota-pilot` to write into;
 * - `no_tag`: the proxy gave the file no strong tag to check a write against;
 * - `no_server`: the proxy did not name itself, so a restart or another proxy cannot be told apart;
 *   `other_server`: the plugin and the file were read from different servers;
 * - `flat`: the file holds fields of the earlier format beside a policy, ignored there, which only
 *   their own cleanup removes.
 */
export type SaveBlock =
  | 'plugin'
  | 'unread'
  | 'payer_field'
  | 'no_settings'
  | 'no_tag'
  | 'no_server'
  | 'other_server'
  | 'flat';

/**
 * Where a save may write: the policy alone (`policy`, beside the keys already there), or the whole
 * plugin settings once, to adopt a first policy beside the keys the file holds (`settings`). A
 * first policy over the earlier format converts it (`convert`, the four fields it removes). Beside
 * a policy those fields block saving; `cleanup` says a write that removes them alone may run.
 */
export type SaveGate =
  | { save: true; at: 'policy' | 'settings'; convert?: string[] }
  | { save: false; why: SaveBlock; fields?: string[]; cleanup?: boolean; rule?: number };

const flatFieldsIn = (subtree: Record<string, unknown>) =>
  FLAT_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(subtree, field));

/**
 * Whether Settings may write here, from the plugin's schema answer and a read of the plugin
 * settings (null when that read failed: `missing`, a file without the stanza). A version number
 * never decides it.
 */
export function saveGate(
  schema: QuotaPilotPolicySchema,
  read: PluginSettingsRead | null,
  missing = false,
  payer: UnexpectedPayerField | null = null
): SaveGate {
  if (!schema.save) return { save: false, why: 'plugin' };
  if (!read && payer)
    return { save: false, why: 'payer_field', fields: [payer.field], rule: payer.rule };
  if (!read) return { save: false, why: missing ? 'no_settings' : 'unread' };
  if (!read.tag) return { save: false, why: 'no_tag' };
  if (!read.server) return { save: false, why: 'no_server' };
  if (schema.server && schema.server !== read.server) return { save: false, why: 'other_server' };
  const flat = flatFieldsIn(read.subtree);
  const policy = Object.prototype.hasOwnProperty.call(read.subtree, 'policy');
  if (flat.length > 0 && policy) return { save: false, why: 'flat', fields: flat, cleanup: true };
  if (flat.length > 0) return { save: true, at: 'settings', convert: flat };
  return { save: true, at: policy ? 'policy' : 'settings' };
}

/** `subtree` without `keys`. */
export const without = (subtree: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(Object.entries(subtree).filter(([key]) => !keys.includes(key)));

/**
 * One write, frozen once confirmed. `kind` `policy` sends a policy; `absent` puts back plugin
 * settings that held none, which removes the policy. Everything a later read is compared with is
 * kept: what the file held before (`original`, the record of which keys were there), what it
 * should hold after (`expected`), and what ran before (`before`).
 */
export interface Submission {
  kind: 'policy' | 'absent';
  at: 'policy' | 'settings';
  /** The policy sent; null for `absent`. */
  policy: Effective | null;
  /** The plugin's digest of `policy`, from validate; '' for `absent`. */
  digest: string;
  /** The JSON body of the write. */
  body: unknown;
  original: Record<string, unknown>;
  expected: Record<string, unknown>;
  /** The tag the write was conditional on, and the server and boot it was confirmed against. */
  readTag: string;
  server: string;
  bootId: string;
  /** The plugin's `load` read just before the write: a later load can have read this write. */
  load: number;
  /**
   * What ran when confirmed: its mode, digest and, in policy or unconfigured mode, the policy;
   * `verified` when that was a policy the plugin loaded without a rejection.
   */
  before: { mode: string; digest: string; effective: Effective | null; verified: boolean };
  /** The tag the write answered; '' until it answered. */
  writtenTag: string;
  /**
   * For a first policy, what became of the copy of `original` the review offered: downloaded or
   * explicitly skipped. It holds only for those settings exactly as read.
   */
  backup: Backup | null;
  /** The fields of the earlier format the write removes: a conversion's, or a cleanup's. */
  removed: string[];
  /** A cleanup: the policy as the file holds it stays, and only the ignored fields go. */
  cleanup: boolean;
  /** For a conversion, the plugin's conversion it was reviewed with. */
  conversion: QuotaPilotConvertAnswer | null;
}

export type Backup = 'downloaded' | 'skipped';

/** The write that sends `policy`, as `gate` allows, against the settings as `read`. */
export function submitPolicy(
  policy: Effective,
  digest: string,
  at: 'policy' | 'settings',
  read: PluginSettingsRead,
  schema: QuotaPilotPolicySchema,
  backup: Backup | null = null,
  remove: string[] = [],
  conversion: QuotaPilotConvertAnswer | null = null
): Submission {
  const expected = { ...without(read.subtree, remove), policy };
  return {
    kind: 'policy',
    at,
    policy,
    digest,
    body: at === 'policy' ? policy : expected,
    ...common(read, schema, expected),
    backup,
    removed: at === 'settings' ? remove : [],
    conversion,
  };
}

/**
 * The write that removes the fields of the earlier format a policy ignores, and nothing else: the
 * policy stays exactly as the file holds it. `effective` and `digest` are the plugin's reading of
 * that policy, which the write must leave running.
 */
export function submitCleanup(
  effective: Effective,
  digest: string,
  read: PluginSettingsRead,
  schema: QuotaPilotPolicySchema,
  backup: Backup
): Submission {
  const removed = flatFieldsIn(read.subtree);
  const expected = without(read.subtree, removed);
  return {
    kind: 'policy',
    at: 'settings',
    policy: effective,
    digest,
    body: expected,
    ...common(read, schema, expected),
    backup,
    removed,
    cleanup: true,
  };
}

/**
 * The write that puts back `original`, plugin settings that held no policy, under the file as
 * `read`: every key there returns as it was, and the policy goes.
 */
export function submitAbsent(
  original: Record<string, unknown>,
  read: PluginSettingsRead,
  schema: QuotaPilotPolicySchema
): Submission {
  return {
    kind: 'absent',
    at: 'settings',
    policy: null,
    digest: '',
    body: original,
    ...common(read, schema, original),
  };
}

/** Whether `now` names the same server, boot and running policy as `then`, and still saves. */
export const sameRun = (then: QuotaPilotPolicySchema, now: QuotaPilotPolicySchema) =>
  now.save &&
  now.bootId === then.bootId &&
  now.server === then.server &&
  now.active.mode === then.active.mode &&
  now.active.digest === then.active.digest &&
  sameValue(now.active.rejection ?? null, then.active.rejection ?? null);

const common = (
  read: PluginSettingsRead,
  schema: QuotaPilotPolicySchema,
  expected: Record<string, unknown>
) => ({
  original: read.subtree,
  expected,
  readTag: read.tag,
  server: read.server,
  bootId: schema.bootId,
  load: schema.active.load,
  before: {
    mode: schema.active.mode,
    digest: schema.active.digest,
    effective: schema.active.effective,
    verified: schema.active.mode === 'policy' && !schema.active.rejection,
  },
  writtenTag: '',
  backup: null,
  removed: [],
  cleanup: false,
  conversion: null,
});

/**
 * What a read after a write proves:
 * - `applied`: the plugin loaded the file since the write and runs what was sent;
 * - `pending`: the file holds it and the plugin has not run it yet;
 * - `rejected`: the plugin loaded it and turned it away, so what ran before still runs;
 * - `unverified`: the file no longer holds exactly what was written under that tag (`changed`),
 *   or another server (`server`) or a restart (`boot`) answered, so nothing can be said of it.
 */
export type Outcome =
  | { state: 'applied' }
  | { state: 'pending' }
  | { state: 'rejected'; problem: QuotaPilotPolicyProblem }
  | { state: 'unverified'; why: 'changed' | 'server' | 'boot' };

/**
 * What runs from plugin settings without a policy: the four fields of the earlier format when they
 * hold any, else the shipped defaults.
 */
export const modeWithout = (settings: Record<string, unknown>) =>
  FLAT_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(settings, field))
    ? 'legacy'
    : 'unconfigured';

/** What runs, with the boot that reported it: a load counts only within its boot. */
export type Running = QuotaPilotPolicyStatus & { bootId: string };

/** Whether `active`, what runs, already runs the revision `sent` put in the file. */
export const runsDigest = (sent: Submission, active: QuotaPilotPolicyStatus) =>
  sent.kind === 'policy' && active.mode === 'policy' && active.digest === sent.digest;

/**
 * Whether `active`, what runs, is a load since the write, or one of another boot, that runs what
 * `sent` put in the file and turned nothing away. Only the reads after the write (`verify`) prove
 * the save took effect.
 */
export const runsSent = (sent: Submission, active: Running) =>
  (active.bootId !== sent.bootId || active.load > sent.load) &&
  !active.rejection &&
  (sent.kind === 'policy'
    ? runsDigest(sent, active)
    : !active.present && active.mode === modeWithout(sent.expected));

/**
 * Compares the reads after a write with it. `fileDigest` is the plugin's digest of the policy the
 * file now holds, from validate; '' when it holds none or validate turned it away.
 */
export function verify(
  sent: Submission,
  file: PluginSettingsRead,
  fileDigest: string,
  schema: QuotaPilotPolicySchema
): Outcome {
  if (file.server !== sent.server || (schema.server && schema.server !== sent.server))
    return { state: 'unverified', why: 'server' };
  if (schema.bootId !== sent.bootId) return { state: 'unverified', why: 'boot' };
  if (
    !sent.writtenTag ||
    file.tag !== sent.writtenTag ||
    !sameValue(file.subtree, sent.expected) ||
    fileDigest !== sent.digest
  )
    return { state: 'unverified', why: 'changed' };
  const active = schema.active;
  // A load no later than the write's confirmation cannot have read it.
  if (active.load <= sent.load) return { state: 'pending' };
  if (runsSent(sent, { ...active, bootId: schema.bootId })) return { state: 'applied' };
  // The file is as written since the write, so the latest load read it.
  if (active.rejection) return { state: 'rejected', problem: active.rejection };
  return { state: 'pending' };
}

/** An answer to a write that was not a success, 409 or 412: its status and the error it named. */
export interface WriteAnswer {
  status: number;
  message: string;
}

/**
 * Whether `answer` refused the write: a 4xx other than 408 ends the request, so nothing of it can
 * still arrive. No answer, a 408 or a 5xx says nothing of what was written.
 */
export const refusal = (answer: WriteAnswer | null): answer is WriteAnswer =>
  !!answer && answer.status >= 400 && answer.status < 500 && answer.status !== 408;

/**
 * After a write whose answer never came, or did not say it succeeded, what a read of the file says of it: `unchanged` when the
 * file still has the tag it was read with, so the write may still land; `written` with the tag to
 * check when it holds exactly what was sent; `conflict` when another edit came first and the file
 * holds the settings as they were, so the conditional write can no longer land; `changed` when it
 * holds something else.
 */
export function afterUnanswered(
  sent: Submission,
  file: PluginSettingsRead
): { state: 'unchanged' | 'conflict' | 'changed' } | { state: 'written'; tag: string } {
  if (file.tag === sent.readTag) return { state: 'unchanged' };
  if (sameValue(file.subtree, sent.expected)) return { state: 'written', tag: file.tag };
  if (sameValue(file.subtree, sent.original)) return { state: 'conflict' };
  return { state: 'changed' };
}

/**
 * What Revert puts back after `sent` was turned away, only ever a version this server verified:
 * plugin settings that held no policy (`absent`), or the policy that ran checked when `sent` was
 * confirmed. Null when the file held a policy the plugin never ran checked: only a fix is offered.
 */
export function revertOf(
  sent: Submission
):
  | { kind: 'absent'; record: Record<string, unknown> }
  | { kind: 'policy'; policy: Effective }
  | null {
  if (!Object.prototype.hasOwnProperty.call(sent.original, 'policy'))
    return { kind: 'absent', record: sent.original };
  return sent.before.verified && sent.before.effective
    ? { kind: 'policy', policy: sent.before.effective }
    : null;
}

/**
 * The keys beside the policy that the file as `read` holds otherwise than `record`: putting
 * `record` back would undo each, so a revert to it is refused while any remains. A field of the
 * earlier format the file no longer holds is the one a conversion removed, which the revert is to
 * put back; one the file holds again differently still counts.
 */
export function revertUndoes(record: Record<string, unknown>, read: PluginSettingsRead): Change[] {
  const now = Object.fromEntries(Object.entries(read.subtree).filter(([key]) => key !== 'policy'));
  const kept = Object.fromEntries(
    Object.entries(record).filter(
      ([key]) => !FLAT_FIELDS.some((field) => field === key) || key in now
    )
  );
  return changes(now as Effective, kept as Effective);
}

/**
 * One setting the draft changes: its path, the keys it is made of (a model's key can hold a dot),
 * and its value before and after (undefined: not set).
 */
export interface Change {
  path: string;
  keys: string[];
  before: unknown;
  after: unknown;
}

// A provider's account order, a model's replacement list and its context limit read as one
// setting each; a list is one value, never compared item by item.
const WHOLE_UNDER = new Set(['account_order', 'fallback_map', 'context_lengths']);

const isMap = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The settings `after` changes from `before`, in the order of the policy's keys. */
export function changes(before: Effective | null, after: Effective | null): Change[] {
  const out: Change[] = [];
  const walk = (a: unknown, b: unknown, keys: string[]) => {
    if (sameValue(a, b)) return;
    const whole = WHOLE_UNDER.has(keys.slice(0, -1).join('.'));
    // Two maps, or a map and nothing: each key either holds is its own setting.
    if (!whole && (isMap(a) || a === undefined) && (isMap(b) || b === undefined)) {
      for (const key of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]))
        walk(isMap(a) ? a[key] : undefined, isMap(b) ? b[key] : undefined, [...keys, key]);
      return;
    }
    out.push({ path: keys.join('.'), keys, before: a, after: b });
  };
  walk(before ?? {}, after ?? {}, []);
  return out.filter((change) => change.path !== 'version');
}

/**
 * One setting the file and the draft hold differently after a conflict: its value in the settings
 * the draft was saved against (`original`), in the file now and in the draft. A list is one value.
 */
export interface Difference {
  path: string;
  keys: string[];
  original: unknown;
  file: unknown;
  draft: unknown;
}

/** The policy plugin settings hold, as written; `defaults`, which then run, when they hold none. */
export const policyOf = (
  settings: Record<string, unknown> | null,
  defaults: Effective
): Effective => (isMap(settings?.policy) ? (settings.policy as unknown as Effective) : defaults);

const at = (policy: Effective, keys: string[]): unknown =>
  keys.reduce<unknown>((value, key) => (isMap(value) ? value[key] : undefined), policy);

/**
 * After a write the file refused because it changed, every setting where the file's policy now
 * differs from the draft, with the policy the draft was saved against. Each is compared as the
 * plugin runs it, defaults filled in, so a setting a file leaves out is not a difference.
 */
export function differences(original: Effective, file: Effective, draft: Effective): Difference[] {
  return changes(file, draft).map((change) => ({
    path: change.path,
    keys: change.keys,
    original: at(original, change.keys),
    file: change.before,
    draft: change.after,
  }));
}

/**
 * The keys beside the policy that the file holds otherwise than `original`: they stay as the
 * file has them, whatever is chosen for the policy.
 */
export const besidePolicy = (original: Record<string, unknown>, file: Record<string, unknown>) =>
  [...new Set([...Object.keys(original), ...Object.keys(file)])].filter(
    (key) => key !== 'policy' && !sameValue(original[key], file[key])
  );

/**
 * The draft after a conflict: the file's policy, with the draft's value for each setting chosen
 * as `draft`. Every difference needs its choice; null while one is missing.
 */
export function chooseEach(
  file: Effective,
  rows: Difference[],
  chosen: Record<string, 'file' | 'draft'>
): Effective | null {
  if (rows.some((row) => !chosen[row.path])) return null;
  const next = structuredClone(file) as unknown as Record<string, unknown>;
  for (const row of rows) {
    if (chosen[row.path] !== 'draft') continue;
    let parent = next;
    for (const key of row.keys.slice(0, -1)) {
      if (!isMap(parent[key])) parent[key] = {};
      parent = parent[key] as Record<string, unknown>;
    }
    const last = row.keys[row.keys.length - 1];
    if (row.draft === undefined) delete parent[last];
    else parent[last] = structuredClone(row.draft);
  }
  return next as unknown as Effective;
}
