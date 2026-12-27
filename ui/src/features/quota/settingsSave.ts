import { ApiError, failureOf, quotaPilotApi, type ReadFailure } from '@/services/api';
import type { QuotaPilotPolicySchema, QuotaPilotPolicyProblem } from '@/types';
import type { Effective } from '@/types/policy.gen';
import type { PolicyInput } from '@/types/quotaPilot';
import { samePolicy } from './settingsDraft';

export interface Submission {
  digest: string;
  boot: string;
  load: number;
  server: string;
  /** The file's tag before the write: still there means the write never landed. */
  tag: string;
  policy: PolicyInput;
  /** Set only when this tab submitted the edit. */
  previous?: Effective;
  /** The host acknowledged the write or the file was seen holding the policy. */
  stored?: boolean;
}

export type SaveState =
  | { phase: 'idle' | 'saving' | 'conflict' | 'refused' | 'not_saved' | 'other_server' }
  | { phase: 'failed'; failure: ReadFailure }
  | { phase: 'pending' | 'checking' | 'unconfirmed'; sent: Submission }
  | { phase: 'rejected'; problem: QuotaPilotPolicyProblem; revision: Revision }
  | { phase: 'applied'; revision: Revision; previous?: Effective };

export interface Revision {
  schema: QuotaPilotPolicySchema;
  tag: string;
  pending?: Submission;
}

async function readSchema() {
  const schema = await quotaPilotApi.getPolicySchema();
  const { effective, digest, rejection } = schema.active;
  // A plugin that has refused every file since its start runs the shipped settings, under no digest.
  if (!effective || !(digest || rejection) || !schema.bootId)
    throw new Error('Incomplete settings');
  return schema;
}

async function readFile() {
  try {
    return await quotaPilotApi.readPluginSettings();
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && error.message === 'not_found')
      return null;
    throw error;
  }
}

const submission = (
  schema: QuotaPilotPolicySchema,
  policy: PolicyInput,
  digest: string,
  tag: string
) => ({
  policy,
  digest,
  tag,
  server: schema.server,
  boot: schema.bootId,
  load: schema.active.load,
});

/** Recover a pending file even in a new tab. No draft or receipt in browser storage. */
export async function readRevision(): Promise<Revision> {
  const schema = await readSchema();
  const file = await readFile();
  if (file && schema.server !== file.server) throw new Error('Inconsistent server');
  const tag = file?.tag ?? '';
  const raw = file?.subtree.policy as Effective | undefined;
  // A successful repair may still be queued behind the rejection shown by the plugin.
  const { rejection, file: rejected } = schema.active;
  const needsCheck = rejection
    ? raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      (!rejected || !samePolicy(raw, rejected))
    : !samePolicy(raw ?? schema.defaults, schema.active.effective!);
  if (needsCheck) {
    const checked = await quotaPilotApi.validatePolicy(raw ?? schema.defaults);
    if (!checked.valid && rejection) return { schema, tag };
    if (!checked.valid || !checked.digest || !checked.effective) throw new Error('Unverified file');
    if (checked.digest !== schema.active.digest || (rejection && rejected)) {
      const pending = {
        ...submission(schema, raw ?? schema.defaults, checked.digest, tag),
        stored: true,
      };
      return { schema, tag, pending };
    }
  }
  return { schema, tag };
}

/** The proxy's write acknowledges the file. Only the plugin can confirm activation. */
export async function savePolicy(
  base: Revision,
  policy: PolicyInput,
  digest: string,
  stillHere: () => boolean
): Promise<SaveState> {
  let sent: Submission | undefined;
  try {
    const file = await readFile();
    const now = await readSchema();
    const { schema } = base;
    if (schema.server !== now.server || (file && file.server !== now.server))
      return { phase: 'other_server' };
    if (!digest || !now.server || (file && !file.tag)) return { phase: 'refused' };
    if (
      now.bootId !== schema.bootId ||
      now.active.digest !== schema.active.digest ||
      now.active.load !== schema.active.load ||
      (file?.tag ?? '') !== base.tag
    )
      return { phase: 'conflict' };

    // An external edit can precede delivery. The tag also protects rejected file contents
    // that the compiler cannot represent, including removed rules.
    if (!now.active.rejection) {
      const raw = (file?.subtree.policy ?? now.defaults) as Effective;
      const held = await quotaPilotApi.validatePolicy(raw);
      if (!held.valid || held.digest !== now.active.digest) return { phase: 'conflict' };
      if (digest === held.digest) return { phase: 'idle' };
    }
    if (!stillHere()) return { phase: 'refused' };
    sent = { ...submission(now, policy, digest, base.tag), previous: now.active.effective! };
    const written = await quotaPilotApi.writePluginSettings(policy, base.tag);
    if (written.server !== now.server) return { phase: 'other_server' };
    return { phase: 'pending', sent: { ...sent, stored: true } };
  } catch (error) {
    if (error instanceof ApiError && [409, 412].includes(error.status))
      return { phase: 'conflict' };
    if (error instanceof ApiError && [401, 403].includes(error.status)) return { phase: 'refused' };
    if (sent && error instanceof ApiError && error.status >= 400 && error.status < 500)
      return { phase: 'refused' };
    return sent ? { phase: 'checking', sent } : { phase: 'failed', failure: failureOf(error) };
  }
}

/** Rechecks never repeat the write or attribute a previous rejection to this save. */
export async function checkSave(sent: Submission): Promise<SaveState> {
  try {
    const schema = await readSchema();
    const { active } = schema;
    if (sent.server !== schema.server) return { phase: 'other_server' };
    const file = await readFile();
    if (file && sent.server !== file.server) return { phase: 'other_server' };
    const tag = file?.tag ?? '';
    if (!samePolicy((file?.subtree.policy ?? schema.defaults) as Effective, sent.policy))
      return { phase: tag === sent.tag ? 'not_saved' : 'conflict' };
    const revision = { schema, tag };
    const reloaded = schema.bootId !== sent.boot || active.load > sent.load;
    if (active.rejection && reloaded)
      return { phase: 'rejected', problem: active.rejection, revision };
    if (!active.rejection && active.digest === sent.digest)
      return { phase: 'applied', revision, previous: sent.previous };
    return { phase: 'pending', sent: { ...sent, stored: true } };
  } catch (error) {
    if (error instanceof ApiError && [401, 403].includes(error.status)) return { phase: 'refused' };
    return { phase: 'checking', sent };
  }
}
