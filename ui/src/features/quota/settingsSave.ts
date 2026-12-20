import { ApiError, quotaPilotApi } from '@/services/api';
import type { QuotaPilotPolicySchema, QuotaPilotPolicyProblem } from '@/types';
import type { Effective } from '@/types/policy.gen';
import { samePolicy } from './settingsDraft';

export interface Submission {
  digest: string;
  boot: string;
  load: number;
  server: string;
  policy: Effective;
}

export type SaveState =
  | { phase: 'idle' | 'saving' | 'failed' | 'conflict' | 'refused' }
  | { phase: 'pending' | 'unconfirmed'; sent: Submission }
  | { phase: 'rejected'; problem: QuotaPilotPolicyProblem }
  | { phase: 'applied'; schema: QuotaPilotPolicySchema };

const different = (a: string, b: string) => !!a && !!b && a !== b;

/** The proxy's write acknowledges the file. Only the plugin can confirm activation. */
export async function savePolicy(
  base: QuotaPilotPolicySchema,
  policy: Effective,
  digest: string
): Promise<SaveState> {
  let sent: Submission | undefined;
  try {
    const file = await quotaPilotApi.readPluginSettings().catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 404 && error.fromPlugin) return null;
      throw error;
    });
    const now = await quotaPilotApi.getPolicySchema();
    if (
      !digest ||
      (file && (!file.tag || different(now.server, file.server))) ||
      different(now.server, base.server) ||
      now.bootId !== base.bootId ||
      now.active.digest !== base.active.digest ||
      now.active.load !== base.active.load
    ) {
      return { phase: 'conflict' };
    }
    // A file edited outside the page may still be waiting for its reload.
    if (file?.subtree.policy && !now.active.rejection) {
      const held = await quotaPilotApi.validatePolicy(file.subtree.policy as Effective);
      if (!held.valid || held.digest !== now.active.digest) return { phase: 'conflict' };
    }
    sent = { policy, digest, server: now.server, boot: now.bootId, load: now.active.load };
    const written = await quotaPilotApi.writePluginSettings(policy, file?.tag ?? '');
    if (different(written.server, now.server)) return { phase: 'conflict' };
    return { phase: 'pending', sent };
  } catch (error) {
    if (error instanceof ApiError && [409, 412].includes(error.status)) return { phase: 'conflict' };
    if (sent && error instanceof ApiError && error.status >= 400 && error.status < 500)
      return { phase: 'refused' };
    return sent ? { phase: 'unconfirmed', sent } : { phase: 'failed' };
  }
}

/** Rechecks never repeat the write or attribute a previous rejection to this save. */
export async function checkSave(sent: Submission): Promise<SaveState> {
  try {
    const schema = await quotaPilotApi.getPolicySchema();
    const { active } = schema;
    if (different(sent.server, schema.server)) return { phase: 'conflict' };
    const reloaded = schema.bootId !== sent.boot || active.load > sent.load;
    if (!reloaded && (active.rejection || active.digest !== sent.digest))
      return { phase: 'pending', sent };
    const file = await quotaPilotApi.readPluginSettings();
    if (
      different(sent.server, file.server) ||
      !file.subtree.policy ||
      !samePolicy(file.subtree.policy as Effective, sent.policy)
    ) {
      return { phase: 'conflict' };
    }
    if (active.rejection) return { phase: 'rejected', problem: active.rejection };
    if (active.digest === sent.digest) return { phase: 'applied', schema };
    return { phase: 'pending', sent };
  } catch {
    return { phase: 'unconfirmed', sent };
  }
}
