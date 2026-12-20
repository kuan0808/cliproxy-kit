/**
 * quota-pilot's Management API routes: the routing snapshot, one model's view of it, the usage
 * report, a session's detail and a refresh. The host mounts plugin routes under `/v0/management`.
 * One proxy setting is read by its own path under `/v8/management/config`.
 */

import { ApiError, apiClient } from './client';
import { isRecord } from '@/utils/helpers';
import type {
  QuotaPilotAttempts,
  QuotaPilotComposition,
  QuotaPilotConfig,
  QuotaPilotCredential,
  QuotaPilotDecision,
  QuotaPilotExtraUsage,
  QuotaPilotHealth,
  QuotaPilotModelView,
  QuotaPilotObserved,
  QuotaPilotObservedControl,
  QuotaPilotContextLimit,
  QuotaPilotPolicyField,
  QuotaPilotPolicyProblem,
  QuotaPilotConversion,
  QuotaPilotConvertAnswer,
  QuotaPilotOutcomeStep,
  QuotaPilotPolicySchema,
  QuotaPilotPolicyStatus,
  QuotaPilotPolicyVerdict,
  PluginSettingsRead,
  QuotaPilotProvider,
  QuotaPilotRefreshResult,
  QuotaPilotServing,
  QuotaPilotSnapshot,
  QuotaPilotTokens,
  QuotaPilotUsage,
  QuotaPilotUsageAccount,
  QuotaPilotMoveCause,
  QuotaPilotUsageDay,
  QuotaPilotUsageEvent,
  QuotaPilotUsageLeg,
  QuotaPilotUsageProject,
  QuotaPilotUsageProvider,
  QuotaPilotUsageRange,
  QuotaPilotUsageSession,
  QuotaPilotUsageSessionDetail,
  QuotaPilotUsageTotals,
  QuotaPilotUsageWindow,
  QuotaPilotWindow,
  QuotaPilotPace,
  QuotaPilotStretch,
  QuotaPilotTimeline,
  QuotaPilotTimelineAccount,
  QuotaPilotTimelineMark,
  QuotaPilotTimelinePace,
  QuotaPilotTimelineRange,
  QuotaPilotTimelineView,
  QuotaPilotUnreadStretch,
} from '@/types';
import type { Effective } from '@/types/policy.gen';

export const QUOTA_PILOT_SNAPSHOT_PATH = '/v0/management/quota-pilot/snapshot';
export const QUOTA_PILOT_USAGE_PATH = '/v0/management/quota-pilot/usage';
export const QUOTA_PILOT_USAGE_SESSION_PATH = '/v0/management/quota-pilot/usage/session';
export const QUOTA_PILOT_REFRESH_PATH = '/v0/management/quota-pilot/refresh';
export const QUOTA_PILOT_TIMELINE_PATH = '/v0/management/quota-pilot/timeline';
export const QUOTA_PILOT_SCHEMA_PATH = '/v0/management/quota-pilot/schema';
export const QUOTA_PILOT_VALIDATE_PATH = '/v0/management/quota-pilot/validate';
export const QUOTA_PILOT_CONVERT_PATH = '/v0/management/quota-pilot/convert';
export const QUOTA_PILOT_PREVIEW_PATH = '/v0/management/quota-pilot/preview';
/** The plugin settings in the proxy's file, by their own path and nothing else. */
export const PLUGIN_SETTINGS_PATH = '/v8/management/config/plugins/configs/quota-pilot';
export const CLAUDE_MODEL_COOLING_PATH =
  '/v8/management/config/upstream/claude/model-level-cooling';

const asString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** A strong entity tag, quotes included, as `If-Match` sends it back; '' for none or a weak one. */
const strongTag = (headers: Headers) => {
  const tag = headers.get('ETag')?.trim() ?? '';
  return /^"[^"]+"$/.test(tag) ? tag : '';
};

/** The server a management answer names (`X-CPA-SERVER-ID`); '' when it names none. */
const serverOf = (headers: Headers) => headers.get('X-CPA-SERVER-ID')?.trim() ?? '';

const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(asString).filter(Boolean) : [];

const asNumber = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

/** Go encodes an unset `time.Time` as year 1, so anything at or before the epoch is absent. */
const asInstantMs = (value: unknown): number | null => {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

const HEALTH_VALUES = new Set<string>(['healthy', 'exhausted', 'unknown']);

const normalizeWindow = (value: unknown): QuotaPilotWindow | null => {
  if (!isRecord(value)) return null;
  const kind = asString(value.kind);
  const scope = asString(value.scope);
  const { coverage } = value;
  const stale = value.stale === true || coverage === 'stale';
  const fallback = stale ? 'stale' : 'unknown';
  if (!kind || (scope && !Number.isFinite(value.remaining))) return null;
  return {
    kind,
    label: asString(value.label) || kind,
    reading: scope
      ? {
          scope,
          durationSeconds: asNumber(value.duration_seconds),
          family: asString(value.family),
          coverage: coverage === 'measured' || coverage === 'confirming' ? coverage : fallback,
        }
      : undefined,
    remaining: Math.min(1, Math.max(0, asNumber(value.remaining))),
    resetAtMs: asInstantMs(value.reset_at),
    observedAtMs: asInstantMs(value.observed_at),
    stale,
    confirming: normalizeConfirming(value.confirming),
  };
};

const normalizeConfirming = (value: unknown): QuotaPilotWindow['confirming'] => {
  if (!isRecord(value)) return null;
  const byMs = asInstantMs(value.by);
  return byMs === null
    ? null
    : { remaining: Math.min(1, Math.max(0, asNumber(value.remaining))), byMs };
};

const normalizeCredential = (value: unknown): QuotaPilotCredential | null => {
  if (!isRecord(value)) return null;
  const id = asString(value.id);
  if (!id) return null;
  return {
    id,
    authIndex: asString(value.auth_index),
    label: asString(value.label),
    email: asString(value.email),
    plan: asString(value.plan),
    order: asNumber(value.order),
    tier: asNumber(value.tier),
    reason: asString(value.reason),
    sessions: Math.max(0, asNumber(value.sessions)),
    unavailable: value.unavailable === true,
    windows: Array.isArray(value.windows)
      ? value.windows
          .map(normalizeWindow)
          .filter((window): window is QuotaPilotWindow => window !== null)
      : [],
    credits: isRecord(value.credits)
      ? {
          state: asString(value.credits.state),
          balance: typeof value.credits.balance === 'number' ? value.credits.balance : null,
          readAtMs: asInstantMs(value.credits.read_at),
          stale: value.credits.stale === true,
        }
      : undefined,
    absent: asStrings(value.absent),
    sameAs: asString(value.same_as),
    rest: normalizeRest(value.rest),
    readFailure: asString(value.read_failure),
    readStatus: asNumber(value.read_status),
  };
};

const normalizeRest = (value: unknown): QuotaPilotCredential['rest'] => {
  if (!isRecord(value)) return null;
  const untilMs = asInstantMs(value.until);
  return untilMs === null ? null : { untilMs, moments: Math.max(0, asNumber(value.moments)) };
};

const normalizeProvider = (value: unknown): QuotaPilotProvider => {
  const record = isRecord(value) ? value : {};
  const health = asString(record.health);
  return {
    health: HEALTH_VALUES.has(health) ? (health as QuotaPilotHealth) : 'unknown',
    credentials: Array.isArray(record.credentials)
      ? record.credentials
          .map(normalizeCredential)
          .filter((credential): credential is QuotaPilotCredential => credential !== null)
      : [],
    fallbacks: Array.isArray(record.fallbacks)
      ? record.fallbacks.filter(isRecord).map((item) => ({
          from: asString(item.from),
          model: asString(item.model),
          sessions: asNumber(item.sessions),
        }))
      : [],
    models: asStrings(record.models),
  };
};

const normalizeConfig = (value: unknown): QuotaPilotConfig => {
  const record = isRecord(value) ? value : {};
  const fallbackMap: Record<string, string> = {};
  if (isRecord(record.fallback_map)) {
    Object.entries(record.fallback_map).forEach(([from, to]) => {
      const target = asString(to);
      if (from.trim() && target) fallbackMap[from.trim()] = target;
    });
  }
  const fallbackStops: Record<string, string> = {};
  if (isRecord(record.fallback_stops)) {
    Object.entries(record.fallback_stops).forEach(([from, stop]) => {
      const why = asString(stop);
      if (why) fallbackStops[from] = why;
    });
  }
  return {
    fallbackMap,
    fallbackStops,
    minFiveHourLeftPercent: asNumber(record.min_five_hour_left_percent),
    idlePollMinutes: asNumber(record.idle_poll_minutes),
  };
};

/** Null when the payload is not a snapshot at all (for example an HTML error page). */
export function normalizeQuotaPilotSnapshot(value: unknown): QuotaPilotSnapshot | null {
  if (!isRecord(value) || !isRecord(value.providers)) return null;
  const providers: Record<string, QuotaPilotProvider> = {};
  Object.entries(value.providers).forEach(([provider, view]) => {
    const key = provider.trim().toLowerCase();
    if (key) providers[key] = normalizeProvider(view);
  });
  return {
    schemaVersion: asNumber(value.schema_version),
    bootId: asString(value.boot_id),
    sequence: asNumber(value.sequence),
    generatedAtMs: asInstantMs(value.generated_at),
    config: normalizeConfig(value.config),
    providers,
    lastError: asString(value.last_error),
    lastErrorAtMs: asInstantMs(value.last_error_at),
    sessions: isRecord(value.sessions)
      ? Object.entries(value.sessions)
          .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
          .map(([id, session]) => ({
            id,
            provider: asString(session.provider).toLowerCase(),
            model: asString(session.model),
            authId: asString(session.auth_id),
            authLabel: asString(session.auth_label),
            lastSeenMs: asInstantMs(session.last_seen),
          }))
          .filter((session) => session.id.trim() && session.provider)
          .sort((a, b) => (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0) || a.id.localeCompare(b.id))
      : [],
    policy: normalizePolicyStatus(value.policy),
    observed: normalizeObserved(value.observed),
  };
}

const OBSERVED_CONTROLS = new Set(['quota', 'account', 'replacement']);
// The proof codes the page words; one it does not know is left out rather than shown raw.
const OBSERVED_NEEDS = new Set([
  'quota_window',
  'quota_scope',
  'account_identity',
  'session_identity',
  'tool_continuity',
  'conversation_continuity',
]);

const normalizeObserved = (value: unknown): Record<string, QuotaPilotObserved> => {
  const out: Record<string, QuotaPilotObserved> = {};
  if (!isRecord(value)) return out;
  Object.entries(value).forEach(([provider, view]) => {
    const key = provider.trim().toLowerCase();
    if (!key || !isRecord(view)) return;
    out[key] = {
      accounts: Math.max(0, asNumber(view.accounts)),
      disabled: Math.max(0, asNumber(view.disabled)),
      unchecked: Math.max(0, asNumber(view.unchecked)),
      projects: Math.max(0, asNumber(view.projects)),
      noProject: Math.max(0, asNumber(view.no_project)),
      controls: listOf(view.controls, (c) =>
        isRecord(c) && OBSERVED_CONTROLS.has(asString(c.control))
          ? {
              control: asString(c.control) as QuotaPilotObservedControl['control'],
              needs: asStrings(c.needs).filter((need) => OBSERVED_NEEDS.has(need)),
            }
          : null
      ),
    };
  });
  return out;
};

const normalizeProblem = (value: unknown): QuotaPilotPolicyProblem | null =>
  isRecord(value) && asString(value.code)
    ? { path: asString(value.path), code: asString(value.code) }
    : null;

const normalizePolicyStatus = (value: unknown): QuotaPilotPolicyStatus | null => {
  if (!isRecord(value)) return null;
  return {
    mode: asString(value.mode),
    digest: asString(value.digest),
    present: value.present === true,
    ignoredFields: asStrings(value.ignored_fields),
    rejection: normalizeProblem(value.rejection),
    load: asNumber(value.load),
  };
};

// A backup must stay exact. Refuse an unsafe policy at the read boundary instead of
// copying arbitrary selector metadata into a draft, comparison, rollback or download.
const selectorName = /^sel-[0-9a-f]{24}$/;

function checkPayerFields(policy: unknown) {
  if (!isRecord(policy) || !('claude_extra_usage' in policy)) return;
  const list = policy.claude_extra_usage;
  const fields = ['account_reference', 'model', 'mode', 'payer_scope', 'manual', 'automatic'];
  if (
    !Array.isArray(list) ||
    !list.every(
      (row) =>
        isRecord(row) &&
        Object.keys(row).every((key) => fields.includes(key)) &&
        typeof row.account_reference === 'string' &&
        /^acc_[a-zA-Z0-9_-]{2,64}$/.test(row.account_reference) &&
        typeof row.model === 'string' &&
        /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.model) &&
        row.mode === 'standard' &&
        typeof row.payer_scope === 'string' &&
        selectorName.test(row.payer_scope) &&
        (!('manual' in row) || typeof row.manual === 'boolean') &&
        (!('automatic' in row) || typeof row.automatic === 'boolean')
    )
  )
    throw new Error('Invalid Claude extra usage rule');
}

const asPolicy = (value: unknown): Effective | null => {
  checkPayerFields(value);
  return isRecord(value) && value.version === 1 ? (value as unknown as Effective) : null;
};

const bound = (value: unknown) => (typeof value === 'number' ? value : null);

const fieldOf = (value: Record<string, unknown>): QuotaPilotPolicyField => ({
  min: bound(value.minimum),
  max: bound(value.maximum),
  above: bound(value.exclusiveMinimum),
  below: bound(value.exclusiveMaximum),
  step: typeof value.multipleOf === 'number' ? value.multipleOf : 1,
  unit: asString(value['x-unit']),
});

/**
 * The policy's number fields by path, from the bundled schema the compiler checks against, so
 * Settings words each field's range and unit as the plugin does.
 */
function policyFields(schema: unknown): Record<string, QuotaPilotPolicyField> {
  const fields: Record<string, QuotaPilotPolicyField> = {};
  const policy =
    isRecord(schema) && isRecord(schema.$defs) && isRecord(schema.$defs.policy)
      ? schema.$defs.policy.properties
      : null;
  if (!isRecord(policy)) return fields;
  const visit = (properties: Record<string, unknown>, prefix: string) =>
    Object.entries(properties).forEach(([name, value]) => {
      if (!isRecord(value)) return;
      if (value.type === 'number' || value.type === 'integer')
        fields[prefix + name] = fieldOf(value);
      else if (isRecord(value.properties)) visit(value.properties, `${prefix}${name}.`);
      else if (
        isRecord(value.additionalProperties) &&
        value.additionalProperties.type === 'integer'
      )
        fields[prefix + name] = {
          ...fieldOf(value.additionalProperties),
          unit: asString(value['x-unit']),
        };
    });
  visit(policy, '');
  return fields;
}

/** Null when the answer is not a schema answer. */
export function normalizeQuotaPilotPolicySchema(
  value: unknown,
  host = ''
): QuotaPilotPolicySchema | null {
  if (!isRecord(value) || !isRecord(value.defaults) || !isRecord(value.capabilities)) return null;
  const defaults = asPolicy(value.defaults.policy);
  const status = normalizePolicyStatus(value.active);
  if (!defaults || !status) return null;
  const options: Record<string, boolean> = {};
  if (isRecord(value.capabilities.options)) {
    Object.entries(value.capabilities.options).forEach(([name, on]) => {
      options[name] = on === true;
    });
  }
  return {
    defaults,
    fields: policyFields(value.schema),
    options,
    save: value.capabilities.save === true,
    bootId: isRecord(value.server) ? asString(value.server.boot_id) : '',
    pluginVersion: isRecord(value.server) ? asString(value.server.version) : '',
    host,
    server: '',
    active: {
      ...status,
      effective: asPolicy(isRecord(value.active) ? value.active.effective : null),
      converted: normalizeConversion(isRecord(value.active) ? value.active.converted : null),
    },
  };
}

const outcomeSteps = (list: unknown): QuotaPilotOutcomeStep[] =>
  listOf(list, (step) =>
    isRecord(step)
      ? {
          provider: asString(step.provider),
          model: asString(step.model),
          kind: asString(step.kind),
        }
      : null
  );

/** Null when the answer holds no converted policy. */
function normalizeConversion(value: unknown): QuotaPilotConversion | null {
  if (!isRecord(value)) return null;
  const policy = asPolicy(value.policy);
  if (!policy) return null;
  return {
    policy,
    flags: listOf(value.flags, (flag) =>
      isRecord(flag)
        ? {
            code: asString(flag.code),
            key: asString(flag.key),
            source: asString(flag.source),
            models: listOf(flag.models, (m) => (typeof m === 'string' ? m : null)),
            blocking: flag.blocking === true,
          }
        : null
    ),
  };
}

/** Null when the answer is not a conversion. */
export function normalizeQuotaPilotConvertAnswer(value: unknown): QuotaPilotConvertAnswer | null {
  const conversion = normalizeConversion(value);
  if (!conversion || !isRecord(value) || !isRecord(value.legacy)) return null;
  return {
    ...conversion,
    running: value.running === true,
    legacy: value.legacy,
    outcomes: listOf(value.outcomes, (o) =>
      isRecord(o)
        ? {
            provider: asString(o.provider),
            model: asString(o.model),
            unserved: asString(o.unserved),
            legacyKey: asString(o.legacy_key),
            legacy: outcomeSteps(o.legacy),
            source: asString(o.source),
            policy: outcomeSteps(o.policy),
            same: o.same === true,
          }
        : null
    ),
  };
}

/** Null when the answer is not a verdict. */
export function normalizeQuotaPilotPolicyVerdict(value: unknown): QuotaPilotPolicyVerdict | null {
  if (!isRecord(value) || !Array.isArray(value.errors)) return null;
  const problems = (list: unknown) => listOf(list, normalizeProblem);
  return {
    valid: value.valid === true,
    digest: asString(value.digest),
    effective: value.valid === true ? asPolicy(value.effective) : null,
    warnings: problems(value.warnings),
    errors: problems(value.errors),
    timing: isRecord(value.timing)
      ? {
          staleAfterMinutes: asNumber(value.timing.stale_after_minutes),
          idlePauseMinutes: asNumber(value.timing.idle_pause_minutes),
        }
      : null,
    decision: isRecord(value.preview) ? normalizeDecision(value.preview.decision) : null,
    context: isRecord(value.preview) ? normalizeContextLimit(value.preview.context) : null,
    steps:
      isRecord(value.preview) && isRecord(value.preview.replacement)
        ? listOf(value.preview.replacement.steps, (step) =>
            isRecord(step)
              ? {
                  provider: asString(step.provider),
                  model: asString(step.model),
                  reasonCode: asString(step.reason_code),
                }
              : null
          )
        : [],
  };
}

/**
 * The named request a preview asks about: a new main session on the model, in the format the
 * provider's own client sends; no content.
 */
export const previewRequestFor = (provider: string, model: string, inputTokens?: number) => ({
  provider,
  model,
  ...(provider === 'claude'
    ? { client: 'claude', format: 'claude' }
    : provider === 'codex'
      ? { client: 'codex', format: 'openai-response' }
      : { client: 'other', format: 'openai' }),
  purpose: 'main',
  ...(inputTokens === undefined ? {} : { input_tokens: inputTokens }),
});

/** A verdict's answer statuses: a draft turned away is an answer, not an error. */
const VERDICT_STATUSES = [400, 413, 422] as const;

const asParams = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (isRecord(value)) {
    Object.entries(value).forEach(([key, param]) => {
      if (typeof param === 'string') out[key] = param;
    });
  }
  return out;
};

const normalizeExtraUsage = (value: unknown): QuotaPilotExtraUsage | null => {
  if (!isRecord(value)) return null;
  // Categories only: whatever else the object carries is not read.
  return {
    enabled: asString(value.enabled),
    left: asString(value.left),
    reasonCode: asString(value.reason_code),
    reason: asString(value.reason),
    readAtMs: asInstantMs(value.read_at),
    stale: value.stale === true,
  };
};

const normalizeServing = (value: unknown): QuotaPilotServing | null => {
  if (!isRecord(value)) return null;
  const health = asString(value.health);
  return {
    provider: asString(value.provider).toLowerCase(),
    model: asString(value.model),
    status: asString(value.status),
    health: HEALTH_VALUES.has(health) ? (health as QuotaPilotHealth) : 'unknown',
    accounts: asNumber(value.accounts),
    rows: listOf(value.rows, (row) => {
      if (!isRecord(row) || !asString(row.id)) return null;
      const status = asString(row.status);
      return {
        id: asString(row.id),
        label: asString(row.label),
        status,
        countedUnder: asString(row.counted_under),
        reference: asString(row.account_reference),
        referenceReason: asString(row.reference_reason),
        // A serving row's alone: the seat's reading, said once (docs/architecture.md, Serving
        // accounts).
        extraUsage: status === 'serving' ? normalizeExtraUsage(row.extra_usage) : null,
      };
    }),
    context: normalizeContextLimit(value.context),
  };
};

const normalizeContextLimit = (value: unknown): QuotaPilotContextLimit | null =>
  isRecord(value) && asString(value.source)
    ? {
        tokens: asNumber(value.tokens),
        source: asString(value.source),
        key: asString(value.key),
        needTokens: typeof value.need_tokens === 'number' ? value.need_tokens : null,
      }
    : null;

const normalizeDecision = (value: unknown): QuotaPilotDecision | null => {
  if (!isRecord(value) || !asString(value.outcome)) return null;
  return {
    model: asString(value.model),
    session: asString(value.session),
    outcome: asString(value.outcome),
    authId: asString(value.auth_id),
    label: asString(value.label),
    reasonCode: asString(value.reason_code),
    reason: asString(value.reason),
    params: asParams(value.reason_params),
    bound: asString(value.bound),
    takeover: asString(value.takeover),
    retryAtMs: asInstantMs(value.retry_at),
    offer: asString(value.offer),
    uncertain: asStrings(value.uncertain),
    warnings: listOf(value.warnings, (warning) =>
      isRecord(warning) && asString(warning.code)
        ? { path: asString(warning.path), code: asString(warning.code) }
        : null
    ),
    stop:
      isRecord(value.stop) && asString(value.stop.code)
        ? {
            code: asString(value.stop.code),
            reason: asString(value.stop.reason),
            retryAtMs: asInstantMs(value.stop.retry_at),
            qualified: value.stop.qualified === true,
          }
        : null,
    // A decision row's extra_usage is not read: the serving row says it, once per seat.
    rows: listOf(value.rows, (row) =>
      isRecord(row) && asString(row.auth_id)
        ? {
            authId: asString(row.auth_id),
            label: asString(row.label),
            order: asNumber(row.order),
            offered: row.offered === true,
            chosen: row.chosen === true,
            reasonCode: asString(row.reason_code),
            reason: asString(row.reason),
            params: asParams(row.reason_params),
            backAtMs: asInstantMs(row.back_at),
            readAtMs: asInstantMs(row.read_at),
          }
        : null
    ),
  };
};

/** The model snapshot's serving view and preview; null when either is missing. */
export function normalizeQuotaPilotModelView(value: unknown): QuotaPilotModelView | null {
  if (!isRecord(value)) return null;
  const serving = normalizeServing(value.serving);
  const preview = normalizeDecision(value.preview);
  return serving && preview ? { serving, preview } : null;
}

/** Millisecond instants arrive as numbers here; 0 means absent. */
const asMs = (value: unknown): number | null => {
  const ms = asNumber(value);
  return ms > 0 ? ms : null;
};

const fraction = (value: unknown): number => Math.min(1, Math.max(0, asNumber(value)));

const normalizeTokens = (value: unknown): QuotaPilotTokens => {
  const record = isRecord(value) ? value : {};
  return {
    input: asNumber(record.input),
    output: asNumber(record.output),
    cacheRead: asNumber(record.cache_read),
    cacheWrite: asNumber(record.cache_write),
  };
};

/** A map of names to non-negative numbers. */
/** Each provider's part of a row: a part of 0 is a reading that found none, not a missing one. */
const asProviderParts = (value: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (isRecord(value)) {
    Object.entries(value).forEach(([key, part]) => {
      if (typeof part === 'number' && Number.isFinite(part) && part >= 0)
        out[key.toLowerCase()] = part;
    });
  }
  return out;
};

const asWeights = (value: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (isRecord(value)) {
    Object.entries(value).forEach(([key, weight]) => {
      const n = asNumber(weight);
      if (n > 0) out[key] = n;
    });
  }
  return out;
};

const listOf = <T>(value: unknown, normalize: (item: unknown) => T | null): T[] =>
  Array.isArray(value) ? value.map(normalize).filter((item): item is T => item !== null) : [];

const normalizeComposition = (value: unknown): QuotaPilotComposition => {
  const record = isRecord(value) ? value : {};
  return {
    requests: asNumber(record.requests),
    tokens: normalizeTokens(record.tokens),
    weights: normalizeTokens(record.weights),
  };
};

/** A part of one account's week: a provider's total runs past 1 across its accounts. */
const share = (value: unknown): number => Math.max(0, asNumber(value));

const normalizeUsageSession = (value: unknown): QuotaPilotUsageSession | null => {
  if (!isRecord(value)) return null;
  return {
    id: asString(value.id),
    title: asString(value.title),
    used: share(value.used),
    requests: asNumber(value.requests),
    lastMs: asMs(value.last),
    tokens: normalizeTokens(value.tokens),
    accounts: asStrings(value.accounts),
    origin: asString(value.origin),
    remote: value.remote === true,
    device: asString(value.device),
    usedBy: asProviderParts(value.used_by),
    metered: value.metered === true,
    providers: asStrings(value.providers).map((p) => p.toLowerCase()),
    noSuccess: value.no_success === true,
    legs: listOf(value.legs, normalizeUsageLeg),
  };
};

const normalizeUsageLeg = (value: unknown): QuotaPilotUsageLeg | null => {
  if (!isRecord(value)) return null;
  const provider = asString(value.provider).toLowerCase();
  if (!provider) return null;
  return {
    client: asString(value.client),
    requestedProvider: asString(value.requested_provider).toLowerCase(),
    requestedModel: asString(value.requested_model),
    provider,
    model: asString(value.model),
    route: asString(value.route),
    attempts: asNumber(value.attempts),
    failed: asNumber(value.failed),
    tokens: normalizeTokens(value.tokens),
    firstMs: asMs(value.first),
    lastMs: asMs(value.last),
  };
};

const normalizeUsageProject = (value: unknown): QuotaPilotUsageProject | null => {
  if (!isRecord(value)) return null;
  return {
    name: asString(value.name),
    path: asString(value.path),
    used: share(value.used),
    usedBy: asProviderParts(value.used_by),
    metered: value.metered === true,
    requests: asNumber(value.requests),
    lastMs: asMs(value.last),
    tokens: normalizeTokens(value.tokens),
    sessions: listOf(value.sessions, normalizeUsageSession),
  };
};

const normalizeUsageAccount = (value: unknown): QuotaPilotUsageAccount | null => {
  if (!isRecord(value)) return null;
  const id = asString(value.id);
  if (!id) return null;
  return {
    id,
    label: asString(value.label),
    plan: asString(value.plan),
    provider: asString(value.provider).toLowerCase(),
    resetAtMs: asInstantMs(value.reset_at),
    order: asNumber(value.order),
    sessions: Math.max(0, asNumber(value.sessions)),
    used: fraction(value.used),
    known: value.known === true,
    beforeLog: fraction(value.before_log),
    outside: fraction(value.outside),
    projects: asWeights(value.projects),
    coveredFromMs: asMs(value.covered_from),
    offProxy: value.off_proxy === true,
    restartedAtMs: asMs(value.restarted_at),
    noWindow: value.no_window === true,
  };
};

const normalizeUsageProvider = (value: unknown): QuotaPilotUsageProvider | null => {
  if (!isRecord(value)) return null;
  const provider = asString(value.provider).toLowerCase();
  const accounts = listOf(value.accounts, normalizeUsageAccount);
  // A provider without an account here still has its tokens over a range.
  return provider ? { provider, accounts, observed: value.observed === true } : null;
};

const normalizeUsageDay = (value: unknown): QuotaPilotUsageDay | null => {
  if (!isRecord(value)) return null;
  const day = asString(value.day);
  return /^\d{4}-\d{2}-\d{2}$/.test(day)
    ? {
        day,
        projects: asWeights(value.projects),
        outside: asNumber(value.outside),
        metered: value.metered === true,
        undated: value.undated === true,
        requests: asNumber(value.requests),
        tokens: normalizeTokens(value.tokens),
        sessions: daySessions(value.sessions),
      }
    : null;
};

const daySessions = (value: unknown) =>
  listOf(value, (x) =>
    isRecord(x)
      ? {
          id: asString(x.id),
          title: asString(x.title),
          used: typeof x.used === 'number' && Number.isFinite(x.used) ? Math.max(0, x.used) : null,
        }
      : null
  );

const normalizeUsageWindow = (value: unknown): QuotaPilotUsageWindow | null => {
  if (!isRecord(value)) return null;
  const account = asString(value.account);
  const fromMs = asMs(value.from);
  const toMs = asMs(value.to);
  return account && fromMs !== null && toMs !== null
    ? {
        account,
        fromMs,
        toMs,
        running: value.running === true,
        used: fraction(value.used),
        beforeLog: fraction(value.before_log),
        outside: fraction(value.outside),
        projects: asWeights(value.projects),
        requests: asNumber(value.requests),
        tokens: normalizeTokens(value.tokens),
        sessions: daySessions(value.sessions),
      }
    : null;
};

const asPartList = (value: unknown) =>
  listOf(value, (p) =>
    isRecord(p) ? { name: asString(p.name), weight: asNumber(p.weight) } : null
  );

const normalizeTotals = (value: unknown): QuotaPilotUsageTotals => {
  const record = isRecord(value) ? value : {};
  return {
    capacity: Math.max(0, asNumber(record.capacity)),
    used: Math.max(0, asNumber(record.used)),
    known: record.known === true,
    beforeLog: Math.max(0, asNumber(record.before_log)),
    unplaced: Math.max(0, asNumber(record.unplaced)),
    undated: Math.max(0, asNumber(record.undated)),
    outside: Math.max(0, asNumber(record.outside)),
    unread: asStrings(record.unread),
  };
};

const normalizeAttempts = (value: unknown): QuotaPilotAttempts => {
  const record = isRecord(value) ? value : {};
  const reasons: Record<string, number> = {};
  if (isRecord(record.reasons)) {
    Object.entries(record.reasons).forEach(([kind, count]) => {
      if (typeof count === 'number' && count > 0) reasons[kind] = count;
    });
  }
  return {
    total: Math.max(0, asNumber(record.total)),
    failed: Math.max(0, asNumber(record.failed)),
    reasons,
    paths: listOf(record.paths, (p) =>
      isRecord(p) && asString(p.provider)
        ? {
            provider: asString(p.provider).toLowerCase(),
            attempts: Math.max(0, asNumber(p.attempts)),
            failed: Math.max(0, asNumber(p.failed)),
            tokens: normalizeTokens(p.tokens),
          }
        : null
    ),
  };
};

const USAGE_MODES = new Set(['account', 'provider', 'all']);
const USAGE_RANGES = new Set(['5h', 'week', '7d', '30d']);

export function normalizeQuotaPilotUsage(value: unknown): QuotaPilotUsage | null {
  if (!isRecord(value) || typeof value.mode !== 'string' || !USAGE_MODES.has(value.mode))
    return null;
  const range = asString(value.range);
  const totals: Record<string, QuotaPilotUsageTotals> = {};
  if (isRecord(value.totals)) {
    Object.entries(value.totals).forEach(([provider, t]) => {
      totals[provider.toLowerCase()] = normalizeTotals(t);
    });
  }
  const daily: Record<string, QuotaPilotUsageDay[]> = {};
  if (isRecord(value.daily)) {
    Object.entries(value.daily).forEach(([provider, days]) => {
      daily[provider.toLowerCase()] = listOf(days, normalizeUsageDay);
    });
  }
  const windows: Record<string, QuotaPilotUsageWindow[]> = {};
  if (isRecord(value.windows)) {
    Object.entries(value.windows).forEach(([provider, list]) => {
      windows[provider.toLowerCase()] = listOf(list, normalizeUsageWindow);
    });
  }
  return {
    mode: value.mode as QuotaPilotUsage['mode'],
    scope: asString(value.scope),
    range: USAGE_RANGES.has(range) ? (range as QuotaPilotUsageRange) : 'week',
    kind: asString(value.kind),
    provider: asString(value.provider).toLowerCase(),
    capacity: Math.max(0, asNumber(value.capacity)),
    fromMs: asNumber(value.from),
    toMs: asNumber(value.to),
    used: Math.max(0, asNumber(value.used)),
    known: value.known === true,
    beforeLog: Math.max(0, asNumber(value.before_log)),
    unplaced: Math.max(0, asNumber(value.unplaced)),
    undated: Math.max(0, asNumber(value.undated)),
    unread: asStrings(value.unread),
    outside: Math.max(0, asNumber(value.outside)),
    totals,
    composition: normalizeComposition(value.composition),
    attempts: normalizeAttempts(value.attempts),
    projects: listOf(value.projects, normalizeUsageProject),
    providers: listOf(value.providers, normalizeUsageProvider),
    daily,
    windows,
    windowsFromMs: asMs(value.windows_from),
  };
}

const BUCKET_UNITS = new Set(['10m', 'hour', 'day']);
const EVENTS = new Set(['failed', 'retry', 'move']);

const normalizeMoveCause = (value: unknown): QuotaPilotMoveCause | null =>
  isRecord(value)
    ? {
        kind: asString(value.kind),
        status: asNumber(value.status),
        waitMs: asNumber(value.wait_ms),
        count: asNumber(value.count),
        reason: asString(value.reason),
        model: asString(value.model),
        retries: asNumber(value.retries),
        lastRetry: normalizeMoveCause(value.last_retry),
        answered: value.answered === true,
      }
    : null;

const normalizeUsageEvent = (value: unknown): QuotaPilotUsageEvent | null => {
  if (!isRecord(value) || !EVENTS.has(asString(value.event)) || !asMs(value.t)) return null;
  return {
    atMs: asNumber(value.t),
    event: asString(value.event) as QuotaPilotUsageEvent['event'],
    account: asString(value.account),
    label: asString(value.label),
    to: asString(value.to),
    toLabel: asString(value.to_label),
    model: asString(value.model),
    cause: asString(value.cause),
    status: asNumber(value.status),
    waitMs: asNumber(value.wait_ms),
    sinceFirstMs: asNumber(value.since_first_ms),
    ok: value.ok === true,
    answered: value.answered === true,
    move: asString(value.move),
    why: normalizeMoveCause(value.why),
  };
};

export function normalizeQuotaPilotUsageSession(
  value: unknown
): QuotaPilotUsageSessionDetail | null {
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  const unit = asString(value.unit);
  return {
    id: value.id,
    title: asString(value.title),
    project: asString(value.project),
    firstMs: asMs(value.first),
    lastMs: asMs(value.last),
    composition: normalizeComposition(value.composition),
    unit: BUCKET_UNITS.has(unit) ? (unit as QuotaPilotUsageSessionDetail['unit']) : 'day',
    buckets: listOf(value.buckets, (b) =>
      isRecord(b) && asMs(b.at)
        ? {
            atMs: asNumber(b.at),
            weight: asNumber(b.weight),
            requests: asNumber(b.requests),
            tokens: normalizeTokens(b.tokens),
            agent: asNumber(b.agent),
            models: asPartList(b.models),
            accounts: asPartList(b.accounts),
            providers: asPartList(b.providers).map((p) => ({ ...p, name: p.name.toLowerCase() })),
            quota: asProviderParts(b.quota),
          }
        : null
    ),
    models: asPartList(value.models),
    agent: asNumber(value.agent),
    accounts: listOf(value.accounts, (a) =>
      isRecord(a)
        ? {
            id: asString(a.id),
            label: asString(a.label),
            provider: asString(a.provider).toLowerCase(),
            weight: asNumber(a.weight),
          }
        : null
    ),
    origin: asString(value.origin),
    remote: value.remote === true,
    tiers: listOf(value.tiers, (x) =>
      isRecord(x)
        ? {
            provider: asString(x.provider).toLowerCase(),
            asked: asString(x.asked).toLowerCase(),
            served: asString(x.served).toLowerCase(),
            requests: asNumber(x.requests),
          }
        : null
    ),
    // An older plugin answers without them.
    events: listOf(value.events, normalizeUsageEvent),
  };
}

export function normalizeQuotaPilotRefresh(value: unknown): QuotaPilotRefreshResult {
  const record = isRecord(value) ? value : {};
  return {
    read: asNumber(record.read),
    failed: listOf(record.failed, (f) =>
      isRecord(f) && asString(f.account)
        ? {
            account: asString(f.account),
            label: asString(f.label),
            failure: asString(f.failure),
            status: asNumber(f.status),
            additionalLabels: asStrings(f.additional_labels),
          }
        : null
    ),
    // An older plugin answers without it, having read what it listed.
    complete: record.complete !== false,
    loginTimeout: record.login_timeout === true,
  };
}

const TIMELINE_RANGES = new Set<string>(['7d', '14d', '38d']);
const PACES = new Set<string>(['1h', '3h', '6h', '24h', '7d']);

/** A list of numbers: each finite one kept, anything else read as 0, so a point keeps its shape. */
const asNumbers = (value: unknown): number[] =>
  Array.isArray(value)
    ? value.map((n) => (typeof n === 'number' && Number.isFinite(n) ? n : 0))
    : [];

/** Points of at least `width` numbers, in time order. */
const asPoints = <T extends number[]>(value: unknown, width: number): T[] =>
  (Array.isArray(value) ? value : [])
    .filter((item) => Array.isArray(item) && item.length >= width)
    .map((item) => asNumbers(item) as T)
    .sort((a, b) => a[0] - b[0]);

const normalizeStretch = (value: unknown): QuotaPilotStretch | null => {
  if (!isRecord(value)) return null;
  const fromMs = asNumber(value.from);
  const toMs = asNumber(value.to);
  return toMs > fromMs ? { fromMs, toMs } : null;
};

const normalizeUnread = (value: unknown): QuotaPilotUnreadStretch | null => {
  const stretch = normalizeStretch(value);
  if (!stretch || !isRecord(value)) return null;
  return {
    ...stretch,
    read: Math.max(0, asNumber(value.read)),
    of: Math.max(0, asNumber(value.of)),
  };
};

const normalizeMark = (value: unknown): QuotaPilotTimelineMark | null => {
  if (!isRecord(value) || (value.mark !== 'reset' && value.mark !== 'limit')) return null;
  return {
    atMs: asNumber(value.t),
    mark: value.mark,
    before: fraction(value.before),
    after: fraction(value.after),
  };
};

const normalizeTimelineAccount = (value: unknown): QuotaPilotTimelineAccount | null => {
  if (!isRecord(value)) return null;
  const id = asString(value.id);
  if (!id) return null;
  return {
    id,
    label: asString(value.label) || id,
    removed: value.removed === true,
    untilMs: asMs(value.until),
    plan: asString(value.plan),
    counted: value.counted === true,
    left: fraction(value.left),
    resetAtMs: asMs(value.reset_at),
    points: asPoints<[number, number]>(value.points, 2),
    marks: listOf(value.marks, normalizeMark),
  };
};

const normalizePace = (value: unknown): QuotaPilotTimelinePace | null => {
  if (!isRecord(value)) return null;
  const pace = asString(value.pace);
  if (!PACES.has(pace)) return null;
  // A pace the plugin cannot forecast draws nothing ahead, whatever else it carries.
  const unknown = asString(value.unknown) || null;
  const at = (v: unknown) => (unknown ? null : asMs(v));
  return {
    pace: pace as QuotaPilotPace,
    burn: Math.max(0, asNumber(value.burn)),
    emptyAtMs: at(value.empty_at),
    backAtMs: at(value.back_at),
    weekEmptyAtMs: at(value.week_empty_at),
    weekBackAtMs: at(value.week_back_at),
    points: unknown ? [] : asPoints<number[]>(value.points, 2),
    unknown,
    unknownAccounts: asStrings(value.unknown_accounts),
  };
};

const normalizeTimelineView = (value: unknown): QuotaPilotTimelineView | null => {
  if (!isRecord(value)) return null;
  const kind = asString(value.kind);
  if (!kind) return null;
  return {
    kind,
    sinceMs: asNumber(value.since),
    left: Math.max(0, asNumber(value.left)),
    capacity: Math.max(0, asNumber(value.capacity)),
    pooled: asPoints<[number, number, number]>(value.pooled, 3),
    unread: listOf(value.unread, normalizeUnread),
    estimated: listOf(value.estimated, normalizeStretch),
    accounts: listOf(value.accounts, normalizeTimelineAccount),
    forecast: asStrings(value.forecast),
    paces: listOf(value.paces, normalizePace),
  };
};

/** Null when the payload is not a timeline at all. */
export function normalizeQuotaPilotTimeline(value: unknown): QuotaPilotTimeline | null {
  if (!isRecord(value) || !Array.isArray(value.providers)) return null;
  const range = asString(value.range);
  return {
    range: (TIMELINE_RANGES.has(range) ? range : '7d') as QuotaPilotTimelineRange,
    fromMs: asNumber(value.from),
    toMs: asNumber(value.to),
    untilMs: asNumber(value.until),
    providers: value.providers.filter(isRecord).map((item) => ({
      provider: asString(item.provider).toLowerCase(),
      views: listOf(item.views, normalizeTimelineView),
    })),
  };
}

/** The page's time zone, so a report's days are the reader's. */
const timeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
  } catch {
    return '';
  }
};

export const quotaPilotApi = {
  /** The plugin decides which accounts are due and flushes the log before reports reload. */
  async refresh(): Promise<QuotaPilotRefreshResult> {
    return normalizeQuotaPilotRefresh(await apiClient.post(QUOTA_PILOT_REFRESH_PATH));
  },

  /**
   * Which accounts serve one model and the pick a request for it would meet now: for a new
   * session, or for the session named by its raw id.
   */
  async getModelView(provider: string, model: string, session = ''): Promise<QuotaPilotModelView> {
    const query = new URLSearchParams({ provider, model });
    if (session) query.set('session', session);
    const view = normalizeQuotaPilotModelView(
      await apiClient.get(`${QUOTA_PILOT_SNAPSHOT_PATH}?${query}`)
    );
    if (!view) throw new Error('quota-pilot returned no preview for the model');
    return view;
  },

  /**
   * The proxy's `upstream.claude.model-level-cooling`, read by its own path and nothing else
   * (docs/adr/0008): a path not set answers 404, which is off.
   */
  async getClaudeModelCooling(): Promise<boolean> {
    try {
      return (await apiClient.get(CLAUDE_MODEL_COOLING_PATH)) === true;
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 404) return false;
      throw err;
    }
  },

  /** Only the random name is a policy value. The label and time are management hints. */
  async getPayerSelectors() {
    const answer = await apiClient.get('/v0/management/quota-pilot/selectors');
    if (!isRecord(answer) || !Array.isArray(answer.selectors))
      throw new Error('Invalid selector listing');
    return listOf(answer.selectors, (row) => {
      if (!isRecord(row)) return null;
      const selector = row.selector;
      if (typeof selector !== 'string' || !selectorName.test(selector)) return null;
      return { selector, label: asString(row.label), last: asInstantMs(row.last_request) };
    }).sort((a, b) => a.selector.localeCompare(b.selector));
  },

  /** The policy schema, defaults, capabilities, what runs and the proxy's version; reads only. */
  async getPolicySchema(): Promise<QuotaPilotPolicySchema> {
    const { data, headers } = await apiClient.getWithHeaders(QUOTA_PILOT_SCHEMA_PATH);
    const host = headers.get('X-CPA-VERSION')?.trim() ?? '';
    const schema = normalizeQuotaPilotPolicySchema(data, host);
    if (!schema) throw new Error('quota-pilot returned a malformed policy schema');
    return { ...schema, server: serverOf(headers) };
  },

  /**
   * `plugins.configs.quota-pilot` as the proxy's file holds it now, read by its own path and
   * nothing else, never the whole file. The answer is the host's, keys and values as written; a
   * stanza with nothing in it is an empty mapping.
   */
  async getPluginSettings(): Promise<Record<string, unknown>> {
    return (await quotaPilotApi.readPluginSettings()).subtree;
  },

  /**
   * The plugin settings as `getPluginSettings` reads them, with the strong tag the proxy gave the
   * whole file (`ETag`, '' when it gave none or a weak one) and the server that answered
   * (`X-CPA-SERVER-ID`, '' when unnamed).
   */
  async readPluginSettings(): Promise<PluginSettingsRead> {
    const { data, headers } = await apiClient.getWithHeaders(PLUGIN_SETTINGS_PATH);
    if (data !== null && !isRecord(data)) throw new Error('the plugin settings are not a mapping');
    if (data) checkPayerFields(data.policy);
    return { subtree: data ?? {}, tag: strongTag(headers), server: serverOf(headers) };
  },

  /**
   * Replaces the policy (`policy`, the child) or the whole plugin settings (`settings`, the
   * parent, for a first policy) in the proxy's file, only while the file is still the one `tag`
   * names. Sent once; a 409 or 412 is an `ApiError` with that status and nothing was written.
   * Answers the new file's tag and the server that wrote it.
   */
  async writePluginSettings(
    at: 'policy' | 'settings',
    value: unknown,
    tag: string
  ): Promise<{ tag: string; server: string }> {
    const path = at === 'policy' ? `${PLUGIN_SETTINGS_PATH}/policy` : PLUGIN_SETTINGS_PATH;
    const { headers } = await apiClient.putIfMatch(path, value, tag);
    return { tag: strongTag(headers), server: serverOf(headers) };
  },

  /**
   * The four legacy fields converted to a policy draft, with each registered model's outcome under
   * them beside its outcome under `policy` (else under the conversion itself): the fields as the
   * file holds them (`settings`, which the answer says are what runs or not), else the ones that
   * run. It writes nothing.
   */
  async convertLegacy(
    settings: Record<string, unknown> | null,
    policy: Effective | null
  ): Promise<QuotaPilotConvertAnswer> {
    const answer = normalizeQuotaPilotConvertAnswer(
      await apiClient.postJson(QUOTA_PILOT_CONVERT_PATH, {
        schema_version: 1,
        ...(settings ? { settings } : {}),
        ...(policy ? { policy } : {}),
      })
    );
    if (!answer) throw new Error('quota-pilot returned a malformed conversion');
    return answer;
  },

  /** Checks a draft policy with the plugin's own compiler. It writes nothing. */
  async validatePolicy(policy: Effective): Promise<QuotaPilotPolicyVerdict> {
    const verdict = normalizeQuotaPilotPolicyVerdict(
      await apiClient.postJson(
        QUOTA_PILOT_VALIDATE_PATH,
        { schema_version: 1, policy },
        VERDICT_STATUSES
      )
    );
    if (!verdict) throw new Error('quota-pilot returned a malformed verdict');
    return verdict;
  },

  /**
   * The decision a new session on the model would meet now under a draft policy, from the same
   * evaluator as a pick. It writes, binds and reads nothing.
   */
  async previewPolicy(
    policy: Effective,
    provider: string,
    model: string,
    inputTokens?: number
  ): Promise<QuotaPilotPolicyVerdict> {
    const verdict = normalizeQuotaPilotPolicyVerdict(
      await apiClient.postJson(
        QUOTA_PILOT_PREVIEW_PATH,
        { schema_version: 1, policy, request: previewRequestFor(provider, model, inputTokens) },
        VERDICT_STATUSES
      )
    );
    if (!verdict) throw new Error('quota-pilot returned a malformed verdict');
    return verdict;
  },

  async getSnapshot(): Promise<QuotaPilotSnapshot> {
    const data = await apiClient.get(QUOTA_PILOT_SNAPSHOT_PATH);
    const snapshot = normalizeQuotaPilotSnapshot(data);
    if (!snapshot) throw new Error('quota-pilot returned a malformed snapshot');
    return snapshot;
  },

  /** An account, `provider:<name>` for all its accounts, or `all`, over a range. */
  async getUsage(scope: string, range: QuotaPilotUsageRange, kind = ''): Promise<QuotaPilotUsage> {
    const url = `${QUOTA_PILOT_USAGE_PATH}?account=${encodeURIComponent(scope)}&range=${range}${kind ? `&kind=${kind}` : ''}&tz=${encodeURIComponent(timeZone())}`;
    const usage = normalizeQuotaPilotUsage(await apiClient.get(url));
    if (!usage) throw new Error('quota-pilot returned a malformed usage report');
    return usage;
  },

  /** Each provider's quota left over the range, and its forecast at every pace. */
  async getTimeline(range: QuotaPilotTimelineRange): Promise<QuotaPilotTimeline> {
    const timeline = normalizeQuotaPilotTimeline(
      await apiClient.get(`${QUOTA_PILOT_TIMELINE_PATH}?range=${range}`)
    );
    if (!timeline) throw new Error('quota-pilot returned a malformed timeline');
    return timeline;
  },

  /** One session within a scope and range; id '' is the requests that came without a session. */
  async getUsageSession(
    id: string,
    scope: string,
    range: QuotaPilotUsageRange,
    kind = ''
  ): Promise<QuotaPilotUsageSessionDetail> {
    const url = `${QUOTA_PILOT_USAGE_SESSION_PATH}?id=${encodeURIComponent(id)}&account=${encodeURIComponent(scope)}&range=${range}${kind ? `&kind=${kind}` : ''}&tz=${encodeURIComponent(timeZone())}`;
    const detail = normalizeQuotaPilotUsageSession(await apiClient.get(url));
    if (!detail) throw new Error('quota-pilot returned a malformed session report');
    return detail;
  },
};
