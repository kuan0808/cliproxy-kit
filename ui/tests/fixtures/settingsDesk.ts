/**
 * The settings page's parts on a desk of their own: a store that takes every change at once and
 * keeps it, with the fields and bounds of the plugin's own schema. No request is made.
 */
import type { Policy, World } from '@/features/quota/accountChoice';
import type { Clients } from '@/features/quota/hooks/usePayerSelectors';
import type { SettingsState, SettingsStore } from '@/features/quota/settingsStore';
import { normalizeQuotaPilotPolicySchema } from '@/services/api/quotaPilot';
import type { QuotaPilotPolicySchema, QuotaPilotSnapshot } from '@/types';
import schema from '../../../plugin/policy/schema.json';
import { NOW } from './accountChoice';
import { DEFAULTS } from './quotaPilotPolicy';

export const schemaWith = (
  effective: Policy,
  more: { rejection?: object; options?: Record<string, boolean> } = {}
): QuotaPilotPolicySchema =>
  normalizeQuotaPilotPolicySchema({
    schema,
    active: {
      digest: 'now',
      load: 1,
      effective,
      rejection: more.rejection ?? null,
      file: more.rejection ? effective : null,
    },
    defaults: { policy: DEFAULTS },
    server: { boot_id: 'boot' },
    capabilities: {
      options: {
        claude_extra_usage: true,
        'transfer.remind_below_percent': true,
        ...more.options,
      },
    },
  })!;

type Steps = QuotaPilotSnapshot['config']['fallbackMap'];
/** What the plugin says about each step, by path. */
export const snapshotWith = (
  fallbackMap: Steps = {},
  more: { digest?: string; stale?: string[]; sizes?: Record<string, number> } = {}
) =>
  ({
    generatedAtMs: NOW,
    bootId: 'boot',
    policy: { digest: more.digest ?? 'now', load: 1, rejection: null },
    config: { fallbackMap },
    providers: {
      claude: {
        contextBuiltIn: more.sizes ?? {},
        credentials: (more.stale ?? []).map((id) => ({ id, extraUsage: { stale: true } })),
      },
    },
  }) as unknown as QuotaPilotSnapshot;

const SEL = 'sel-0123456789abcdef01234567';
export const OTHER = 'sel-ffffffffffffffffffffffff';
/** The client keys used so far. Without a name it is the one of the made-up rules. */
export const clientsOf = (...rows: { selector?: string; last: number | null }[]): Clients => ({
  status: 'read',
  rows: rows.map(({ selector = SEL, last }) => ({ selector, label: '', last })),
  retry: () => {},
});

export function deskOf(policy: Policy, world: World | null, more: Partial<SettingsState> = {}) {
  let state: SettingsState = {
    status: 'ready',
    failure: null,
    schema: schemaWith(policy),
    policy,
    world,
    writing: false,
    locked: false,
    note: null,
    before: null,
    asking: null,
    consent: null,
    ...more,
  };
  const listeners = new Set<() => void>();
  const changes: Policy[] = [];
  const store = {
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    change: (next: Policy) => {
      changes.push(next);
      state = { ...state, policy: next };
      listeners.forEach((listener) => listener());
      return 'counts';
    },
    hush: () => {},
  } as unknown as SettingsStore;
  /** What a later read brings. */
  const bring = (next: Partial<SettingsState>) => {
    state = { ...state, ...next };
    listeners.forEach((listener) => listener());
  };
  return { store, changes, bring, policy: () => state.policy! };
}
