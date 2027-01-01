/**
 * quota-pilot's Management API routes: the routing snapshot, one model's view of it, the usage
 * report, a session's detail and a refresh. The host mounts plugin routes under `/v0/management`.
 * One proxy setting is read by its own path under `/v8/management/config`.
 */

import { ApiError, apiClient, UnexpectedPayerField } from './client';
import { isRecord } from '@/utils/helpers';
import type {
  QuotaPilotAttempts,
  QuotaPilotChoice,
  QuotaPilotComposition,
  QuotaPilotConfig,
  QuotaPilotCredential,
  QuotaPilotDecision,
  QuotaPilotExtraUsage,
  QuotaPilotHealth,
  QuotaPilotModelView,
  QuotaPilotObserved,
  ProjectBucket,
  ProjectQuota,
  QuotaPilotContextLimit,
  QuotaPilotPolicyField,
  QuotaPilotPolicyProblem,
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
  QuotaPilotUse,
} from '@/types';
import type { Effective } from '@/types/policy.gen';
import type { PolicyInput } from '@/types/quotaPilot';

export const QUOTA_PILOT_SNAPSHOT_PATH = '/v0/management/quota-pilot/snapshot';
export const QUOTA_PILOT_USAGE_PATH = '/v0/management/quota-pilot/usage';
export const QUOTA_PILOT_USAGE_SESSION_PATH = '/v0/management/quota-pilot/usage/session';
export const QUOTA_PILOT_REFRESH_PATH = '/v0/management/quota-pilot/refresh';
export const QUOTA_PILOT_TIMELINE_PATH = '/v0/management/quota-pilot/timeline';
export const QUOTA_PILOT_SCHEMA_PATH = '/v0/management/quota-pilot/schema';
export const QUOTA_PILOT_VALIDATE_PATH = '/v0/management/quota-pilot/validate';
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
  if (!kind || typeof value.remaining !== 'number' || !Number.isFinite(value.remaining) ||
      value.remaining < 0 || value.remaining > 1) return null;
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
    ...(value.rolled === true && { rolled: true }),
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

/** `on` from a plugin that does not say. A use this page does not know never counts as in use. */
const normalizeUse = (value: unknown): QuotaPilotUse => {
  if (value === undefined) return 'on';
  return value === 'on' || value === 'new' || value === 'lent' || value === 'filling'
    ? value
    : 'off';
};

const normalizeChoice = (value: unknown): QuotaPilotChoice | null => {
  if (!isRecord(value)) return null;
  return {
    limited: value.limited === true,
    whenUsedUp: value.when_used_up === 'others' ? 'others' : 'stop',
    inUse: asNumber(value.in_use),
    total: asNumber(value.total),
    removed: listOf(value.removed, (gone) =>
      isRecord(gone) && asString(gone.reference)
        ? { reference: asString(gone.reference), label: asString(gone.label) }
        : null
    ),
  };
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
    reason: value.disabled === true ? 'disabled' : asString(value.reason),
    sessions: Math.max(0, asNumber(value.sessions)),
    unavailable: value.disabled === true || value.unavailable === true,
    heldUntilMs: asInstantMs(value.held_until),
    windows: Array.isArray(value.windows)
      ? value.windows
          .map(normalizeWindow)
          .filter((window): window is QuotaPilotWindow => window !== null)
      : [],
    extraUsage: normalizeExtraUsage(value.extra_usage),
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
    use: normalizeUse(value.use),
    useUntilMs: asInstantMs(value.use_until),
    reference: asString(value.reference),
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
    choice: normalizeChoice(record.choice),
    contextBuiltIn: isRecord(record.context_built_in)
      ? Object.fromEntries(
          Object.entries(record.context_built_in).filter(
            (entry): entry is [string, number] => asNumber(entry[1]) > 0
          )
        )
      : {},
  };
};

const normalizeConfig = (value: unknown): QuotaPilotConfig => {
  const record = isRecord(value) ? value : {};
  const fallbackMap: QuotaPilotConfig['fallbackMap'] = {};
  if (isRecord(record.fallback_map)) {
    Object.entries(record.fallback_map).forEach(([from, steps]) => {
      fallbackMap[from] = listOf(steps, (step) =>
        isRecord(step) && asString(step.provider) && asString(step.model)
          ? {
              provider: asString(step.provider),
              model: asString(step.model),
              mode: asString(step.mode),
              stop: asString(step.stop),
              offer: asString(step.offer),
              after: asNumber(step.after),
            }
          : null
      );
    });
  }
  return {
    fallbackMap,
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
    accountsUnread: value.accounts_unread === true,
  };
}

const projectQuota = (value: unknown): ProjectQuota | null => {
  if (!isRecord(value) || value.source !== 'antigravity_business') return null;
  const { project, state } = value;
  const readAt = asInstantMs(value.read_at);
  if (typeof project !== 'number' || !Number.isSafeInteger(project) || project < 1 || !readAt) {
    return null;
  }
  if (
    state === 'denied' ||
    state === 'temporary' ||
    state === 'stale' ||
    state === 'unauthenticated' ||
    state === 'unsupported'
  ) {
    return { project, state, readAt, buckets: [] };
  }
  if (state !== 'fresh' && state !== 'partial') return null;
  const buckets = listOf(value.buckets, (b): ProjectBucket | null => {
    if (!isRecord(b)) return null;
    const { metric, remaining } = b;
    const bucket = asString(b.bucket);
    const window = asString(b.window);
    const reset = asInstantMs(b.reset_at);
    if (!bucket || !window || !reset) return null;
    const past = { bucket, window, reset, metric: 'reset' as const };
    if (metric === 'reset') return past;
    if (metric === 'disabled') return reset <= readAt ? past : { bucket, window, reset, metric };
    if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0) return null;
    if (
      (metric === 'share' && remaining <= 1) ||
      (metric === 'amount' && Number.isSafeInteger(remaining))
    ) {
      return reset <= readAt ? past : { bucket, window, reset, metric, remaining };
    }
    return null;
  });
  const complete =
    buckets.length && Array.isArray(value.buckets) && buckets.length === value.buckets.length;
  return { project, state: complete ? state : 'partial', readAt, buckets };
};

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
      quota: key === 'antigravity' ? listOf(view.quota, projectQuota) : [],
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
    digest: asString(value.digest),
    rejection: normalizeProblem(value.rejection),
    load: asNumber(value.load),
  };
};

// Keep unexpected selector metadata out of the editor.
const selectorName = /^sel-[0-9a-f]{24}$/;
const payerFields = ['account_reference', 'model', 'mode', 'payer_scope', 'manual', 'automatic'];

function checkPayerFields(policy: unknown) {
  if (!isRecord(policy) || !Array.isArray(policy.claude_extra_usage)) return;
  policy.claude_extra_usage.forEach((row: unknown, i) => {
    const field = isRecord(row) && Object.keys(row).find((key) => !payerFields.includes(key));
    if (typeof field === 'string') throw new UnexpectedPayerField(i + 1, field);
  });
}

/** A policy object as the plugin answers it: checked only for being one, and sent back as is. */
const asPolicy = (value: unknown): Effective | null =>
  isRecord(value) ? (value as unknown as Effective) : null;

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

// A successful HTTP response can still lack the containers the editor needs.
// The plugin remains responsible for value ranges and rejected field values.
function completePolicy(value: Effective | null): value is Effective {
  return (
    !!value &&
    typeof value.idle_poll_minutes === 'number' &&
    typeof value.min_five_hour_left_percent === 'number' &&
    isRecord(value.switching) &&
    isRecord(value.recovery) &&
    isRecord(value.transfer) &&
    isRecord(value.context_lengths) &&
    isRecord(value.account_order) &&
    isRecord(value.fallback_map) &&
    Object.values(value.fallback_map).every(
      (steps) => Array.isArray(steps) && steps.every(isRecord)
    ) &&
    Object.values(value.account_order).every(
      (order) => isRecord(order) && (order.by !== 'listed' || Array.isArray(order.accounts))
    )
  );
}

/** Null when the answer is not a schema answer. */
export function normalizeQuotaPilotPolicySchema(
  value: unknown
): QuotaPilotPolicySchema | null {
  if (!isRecord(value) || !isRecord(value.defaults) || !isRecord(value.capabilities)) return null;
  const defaults = asPolicy(value.defaults.policy);
  const status = normalizePolicyStatus(value.active);
  if (!status || !isRecord(value.active)) return null;
  const effective = asPolicy(value.active.effective);
  const file = status.rejection ? asPolicy(value.active.file) : null;
  if (!completePolicy(defaults) || !completePolicy(effective) || (file && !completePolicy(file)))
    return null;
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
    bootId: isRecord(value.server) ? asString(value.server.boot_id) : '',
    server: '',
    active: {
      ...status,
      effective,
      file,
    },
  };
}

function previewEvents(value: unknown) {
  if (!isRecord(value)) return null;
  const deadline = (row: unknown) => ({
    count: isRecord(row) ? asNumber(row.count) : 0,
    at: isRecord(row) ? asInstantMs(row.at) : null,
  });
  return {
    paused: value.paused === true,
    pollAt: asInstantMs(value.poll_at),
    move: deadline(value.move),
    return: deadline(value.return),
    retry: deadline(value.retry),
    rest: deadline(value.rest),
    restSessions: asNumber(value.rest_sessions),
  };
}

export function normalizeQuotaPilotPolicyVerdict(value: unknown): QuotaPilotPolicyVerdict | null {
  if (!isRecord(value) || !Array.isArray(value.errors)) return null;
  const problems = (list: unknown) => listOf(list, normalizeProblem);
  const preview = isRecord(value.preview) ? value.preview : {};
  const running = isRecord(preview.running) ? preview.running : null;
  const rule = isRecord(preview.replacement) ? preview.replacement : {};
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
    ...(running && {
      comparison: {
        routesEnding: asNumber(preview.routes_ending),
        routesSuspended: asNumber(preview.routes_suspended),
        routesResuming: asNumber(preview.routes_resuming),
        decision: normalizeDecision(running.decision),
        context: normalizeContextLimit(running.context),
        fallback: normalizeContextLimit(preview.context_fallback),
        source: asString(rule.source),
        runningSource: isRecord(running.replacement) ? asString(running.replacement.source) : '',
        shadowed: asStrings(rule.shadowed),
        shared: asStrings(preview.shared),
        events: previewEvents(preview.events),
        runningEvents: previewEvents(running.events),
      },
    }),
    decision: isRecord(value.preview) ? normalizeDecision(value.preview.decision) : null,
    context: isRecord(value.preview) ? normalizeContextLimit(value.preview.context) : null,
    steps:
      isRecord(value.preview) && isRecord(value.preview.replacement)
        ? listOf(value.preview.replacement.steps, (step) =>
            isRecord(step)
              ? {
                  provider: asString(step.provider),
                  model: asString(step.model),
                  outcome: asString(step.outcome),
                  params: asParams(step.reason_params),
                  reasonCode: asString(step.reason_code),
                  after: asNumber(step.after),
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
  const a = value.amounts;
  const amounts =
    isRecord(a) &&
    /^[A-Z]{3}$/.test(asString(a.currency)) &&
    [a.monthly_limit, a.used_credits, a.remaining].every(
      (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0
    )
      ? {
          currency: asString(a.currency),
          monthlyLimit: asNumber(a.monthly_limit),
          used: asNumber(a.used_credits),
          left: asNumber(a.remaining),
        }
      : undefined;
  return {
    ...(amounts && { amounts }),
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
    provider: asString(value.provider),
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
    ...(value.assumes_no_payer === true && { assumesNoPayer: true }),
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
            counts: isRecord(value.stop.counts)
              ? Object.fromEntries(
                  Object.entries(value.stop.counts).filter(
                    ([, count]) => typeof count === 'number' && count > 0
                  )
                )
              : {},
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
    attempts: value.attempts ? normalizeAttempts(value.attempts) : undefined,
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
    complete: record.complete === true,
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
    label: asString(value.label) || '•••',
    removed: value.removed === true,
    untilMs: asMs(value.until),
    observedAtMs: asMs(value.observed_at),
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
    ...(isRecord(value.model_use_per_hour) && {
      modelUsePerHour: new Map(
        Object.entries(value.model_use_per_hour).map(([id, use]) => [id, Math.max(0, asNumber(use))])
      ),
    }),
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
    ineligible: asStrings(value.ineligible),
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

  /** The policy schema, defaults, capabilities, what runs and the plugin's boot id. */
  async getPolicySchema(): Promise<QuotaPilotPolicySchema> {
    const { data, headers } = await apiClient.getWithHeaders(QUOTA_PILOT_SCHEMA_PATH);
    const schema = normalizeQuotaPilotPolicySchema(data);
    if (!schema) throw new Error('quota-pilot returned a malformed policy schema');
    return { ...schema, server: serverOf(headers) };
  },

  /** Read only the plugin stanza and the host's strong file tag and server id. */
  async readPluginSettings(): Promise<PluginSettingsRead> {
    const { data, headers } = await apiClient.getWithHeaders(PLUGIN_SETTINGS_PATH);
    if (data !== null && !isRecord(data)) throw new Error('the plugin settings are not a mapping');
    if (data) checkPayerFields(data.policy);
    return { subtree: data ?? {}, tag: strongTag(headers), server: serverOf(headers) };
  },

  /** Replace only the policy. A missing plugin stanza has no entity tag. */
  async writePluginSettings(value: PolicyInput, tag: string) {
    const { headers } = await apiClient.putIfMatch(`${PLUGIN_SETTINGS_PATH}/policy`, value, tag);
    return { tag: strongTag(headers), server: serverOf(headers) };
  },

  /** Checks a draft policy with the plugin's own compiler. It writes nothing. */
  async validatePolicy(policy: PolicyInput): Promise<QuotaPilotPolicyVerdict> {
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
    policy: PolicyInput,
    provider: string,
    model: string,
    inputTokens?: number,
    session?: string,
    maxOutput?: number
  ): Promise<QuotaPilotPolicyVerdict> {
    const verdict = normalizeQuotaPilotPolicyVerdict(
      await apiClient.postJson(
        QUOTA_PILOT_PREVIEW_PATH,
        {
          schema_version: 1,
          policy,
          request: {
            ...previewRequestFor(provider, model, inputTokens),
            ...(session && { session }),
            ...(maxOutput !== undefined && { max_output: maxOutput }),
          },
        },
        VERDICT_STATUSES
      )
    );
    if (!verdict) throw new Error('quota-pilot returned a malformed verdict');
    return verdict;
  },

  async getSnapshot(ledger = false): Promise<QuotaPilotSnapshot> {
    const data = await apiClient.get(QUOTA_PILOT_SNAPSHOT_PATH + (ledger ? '?ledger=1' : ''));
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
