/**
 * quota-pilot plugin snapshot, normalized for the panel.
 *
 * Mirrors the subset of the plugin's `core.Snapshot` the Quota Ledger reads.
 * Instants are epoch ms (null when absent); `remaining` is a 0..1 fraction.
 */

export type QuotaPilotHealth = 'healthy' | 'exhausted' | 'unknown';

export interface QuotaPilotWindow {
  /** Older plugins report only five-hour and weekly windows. */
  reading?: {
    scope: string;
    metric: string;
    durationSeconds: number;
    family: string;
    slot: string;
    source: string;
    coverage: string;
  };
  kind: string;
  label: string;
  remaining: number;
  resetAtMs: number | null;
  observedAtMs: number | null;
  stale: boolean;
  /**
   * A fall the plugin holds until a reading confirms it (a reset in place, or a late reading):
   * what it reads, and when it is decided at the latest. `remaining` stays the figure in force.
   */
  confirming: { remaining: number; byMs: number } | null;
}

export interface QuotaPilotCredential {
  id: string;
  authIndex: string;
  /** Masked by the plugin, e.g. `d•••`. */
  label: string;
  email: string;
  /** Subscription plan, e.g. `Max 20x`; '' when not read yet. */
  plan: string;
  /** Routing order; 1 is the account a new session gets. */
  order: number;
  /** 1 ready, 2 quota unknown, 3 limited. */
  tier: number;
  reason: string;
  /** Sessions bound to this account now. */
  sessions: number;
  unavailable: boolean;
  windows: QuotaPilotWindow[];
  credits?: {
    state: string;
    balance: number | null;
    readAtMs: number | null;
    stale: boolean;
  };
  /** Window kinds the provider said the account does not have, as a Codex account without a 5-hour one. */
  absent: string[];
  /** The credential held that logs in to the same provider account: one quota, counted under that one; '' for none. */
  sameAs: string;
  /** Its rest after failures in a row, while it has one: when it is tried again, after how many. */
  rest: QuotaPilotRest | null;
  /** Why its last quota read failed (`login`, `refused`, `limited`…), '' once one worked. */
  readFailure: string;
  /** That failure's HTTP status, 0 for none. */
  readStatus: number;
}

export interface QuotaPilotRest {
  untilMs: number;
  moments: number;
}

export interface QuotaPilotProvider {
  health: QuotaPilotHealth;
  /** Already in routing order. */
  credentials: QuotaPilotCredential[];
  /** Sessions in use that run `model` while `from` is used up on every account. */
  fallbacks: QuotaPilotFallback[];
}

export interface QuotaPilotFallback {
  from: string;
  model: string;
  sessions: number;
}

export interface QuotaPilotConfig {
  fallbackMap: Record<string, string>;
  /** Per fallback key, why its rule cannot run yet: 'unserved' (no account serves the target) or 'unchecked'. */
  fallbackStops: Record<string, string>;
  minFiveHourLeftPercent: number;
  idlePollMinutes: number;
}

export interface QuotaPilotSnapshot {
  schemaVersion: number;
  bootId: string;
  sequence: number;
  generatedAtMs: number | null;
  config: QuotaPilotConfig;
  providers: Record<string, QuotaPilotProvider>;
  lastError: string;
  /** When that error happened; null when none, or from a plugin older than 0.2.3. */
  lastErrorAtMs: number | null;
}

/** Token counts summed over requests. */
export interface QuotaPilotTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Requests, tokens and their estimated weight by kind of token. */
export interface QuotaPilotComposition {
  requests: number;
  tokens: QuotaPilotTokens;
  weights: QuotaPilotTokens;
}

export interface QuotaPilotUsageSession {
  /** Claude Code session id; '' for requests that carried none. */
  id: string;
  /** Claude Code's title for the session; '' when its transcript is not on this machine. */
  title: string;
  /** Part of one account's weekly quota (account, provider) or of all usage (all), 0..1. */
  used: number;
  requests: number;
  lastMs: number | null;
  tokens: QuotaPilotTokens;
  /** Ids of the accounts that served it in the period, most used first. */
  accounts: string[];
  /** What started a Codex session ("Claude Code", "codex-tui"…), or how a Claude Code session was run ("sdk-py"…); '' for the interactive CLI. */
  origin: string;
  /** It ran on another device. */
  remote: boolean;
  /** That device's name, as DNS names its address; '' where unknown. */
  device: string;
  /** Mode `all`: its part of each provider's weekly quota, in that provider's unit. */
  usedBy: Record<string, number>;
  /** False when none of its requests fell where quota readings exist: only its tokens are known. */
  metered: boolean;
  /** The providers it used in the range. */
  providers: string[];
  /** It has failures or moves in the range and no request: nothing used, and its row says so. */
  noSuccess: boolean;
}

export interface QuotaPilotUsageProject {
  /** Repository or folder name; '' for sessions with no transcript here. */
  name: string;
  path: string;
  used: number;
  usedBy: Record<string, number>;
  metered: boolean;
  requests: number;
  lastMs: number | null;
  tokens: QuotaPilotTokens;
  sessions: QuotaPilotUsageSession[];
}

/** One account over its current window of the range: its week, or over 5h its 5-hour window. */
export interface QuotaPilotUsageAccount {
  id: string;
  label: string;
  plan: string;
  provider: string;
  resetAtMs: number | null;
  /** Routing order; 1 is the account a new session gets. */
  order: number;
  /** Sessions bound to it now. */
  sessions: number;
  used: number;
  /** False when no quota reading fell in the window yet; `used` then means nothing. */
  known: boolean;
  beforeLog: number;
  outside: number;
  /** Project name to its part of this account's week. */
  projects: Record<string, number>;
  /** When the log began to see this account; what it had used by then is `beforeLog`. */
  coveredFromMs: number | null;
  /** Named by the log but not held by the proxy: one removed since, or a Codex login elsewhere. */
  offProxy: boolean;
  /** When its window started over before its reset (a plan change): the window counts from then. */
  restartedAtMs: number | null;
  /** 5h: the account has no 5-hour window (a Codex account may have only a weekly one). */
  noWindow: boolean;
}

export interface QuotaPilotUsageProvider {
  provider: string;
  /** Accounts in use first, then routing order. */
  accounts: QuotaPilotUsageAccount[];
}

/** One provider's local day in a 7- or 30-day range. */
export interface QuotaPilotUsageDay {
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  /** Project name to its part of one account's weekly quota. */
  projects: Record<string, number>;
  outside: number;
  /** A quota reading fell on the day; without one only tokens are known. */
  metered: boolean;
  /** Use read across midnight may lie on the day, so its figure may leave some out. */
  undated: boolean;
  /** What the scope's requests ran that day, whether or not readings tell their quota. */
  requests: number;
  tokens: QuotaPilotTokens;
  /**
   * The day's largest sessions, up to three: those readings tell by their part (`used`), then the
   * rest by weight (`used` null).
   */
  sessions: { id: string; title: string; used: number | null }[];
}

/** One 5-hour window of one account, in parts of that window. */
export interface QuotaPilotUsageWindow {
  account: string;
  fromMs: number;
  /** When it resets, or ended when the next began first. */
  toMs: number;
  /** The window the summary shows. */
  running: boolean;
  /** Its last reading. */
  used: number;
  beforeLog: number;
  outside: number;
  /** Project name to its part of the window. */
  projects: Record<string, number>;
  requests: number;
  tokens: QuotaPilotTokens;
  /** Its largest sessions, up to three, by their part. */
  sessions: { id: string; title: string; used: number | null }[];
}

/** A name with a share of weight. */
export interface QuotaPilotPart {
  name: string;
  weight: number;
}

/** One stretch of a session's time: what it used and what used it. */
export interface QuotaPilotUsageBucket {
  atMs: number;
  weight: number;
  requests: number;
  tokens: QuotaPilotTokens;
  /** Weight sent by subagents. */
  agent: number;
  /** Weight by model, by account ('' when not known) and by provider, largest first. */
  models: QuotaPilotPart[];
  accounts: QuotaPilotPart[];
  providers: QuotaPilotPart[];
  /**
   * Each provider's part of one account's weekly quota in the stretch, from the requests readings
   * settled; a provider none of whose requests were settled is not in it.
   */
  quota: Record<string, number>;
}

/** One provider's accounts in the range, in parts of one account's weekly quota. */
export interface QuotaPilotUsageTotals {
  capacity: number;
  used: number;
  /** A reading fell in the range for some account; without one, `used` means nothing. */
  known: boolean;
  beforeLog: number;
  unplaced: number;
  /** The part of `outside` read across midnight: in `used`, on no day. */
  undated: number;
  outside: number;
  /** 7d and 30d: accounts with no reading in the range, whose use is not known. */
  unread: string[];
}

/**
 * Each account's current 5-hour window or week (each over its own), or the last 7 or 30 local
 * days.
 */
export type QuotaPilotUsageRange = '5h' | 'week' | '7d' | '30d';

/**
 * Where usage went, for one scope over one range. Mode `account`: one account. Mode `provider`:
 * a provider's accounts added up, in units of one account's weekly quota. Mode `all`: every
 * provider, each in its own unit (Totals and `usedBy`), never added across providers. 5h and week:
 * `used` is the windows' readings; 7d and 30d: what the range used across the weeks it touches.
 * Every report also lists every account's current window of the range, read in the same pass, for
 * the picker. Over 5h the unit is one account's 5-hour window.
 */
export interface QuotaPilotUsage {
  mode: 'account' | 'provider' | 'all';
  /** The account id, `provider:<name>` or `all` this report answers. */
  scope: string;
  range: QuotaPilotUsageRange;
  /** A model's own weekly window the figures are parts of (`7d_fable`); '' for the weekly window. */
  kind: string;
  provider: string;
  capacity: number;
  fromMs: number;
  toMs: number;
  used: number;
  /** A reading fell in the range for some account of the scope; without one, `used` means nothing. */
  known: boolean;
  beforeLog: number;
  /**
   * 7d and 30d: used before logging in a week that began before the range. How much of it fell
   * inside the range is not known, so `used` leaves it out.
   */
  unplaced: number;
  /** The part of `outside` read across midnight: in `used`, on no day. */
  undated: number;
  outside: number;
  /** 7d and 30d: accounts of the scope with no reading in the range, whose use is not known. */
  unread: string[];
  /** Mode `all`: each provider's part. */
  totals: Record<string, QuotaPilotUsageTotals>;
  composition: QuotaPilotComposition;
  projects: QuotaPilotUsageProject[];
  providers: QuotaPilotUsageProvider[];
  /** Each provider's days, oldest first; none over 5h. */
  daily: Record<string, QuotaPilotUsageDay[]>;
  /** 5h: each provider's windows of the last day, oldest first. */
  windows: Record<string, QuotaPilotUsageWindow[]>;
  /** 5h: since when every 5-hour window of the scope is known, when that is within the last day. */
  windowsFromMs: number | null;
}

/**
 * Requests to a provider by the service tier they asked for ("auto" when they named none) and the
 * one reported; '' for none recorded.
 */
export interface QuotaPilotUsageTier {
  provider: string;
  asked: string;
  served: string;
  requests: number;
}

/** One session within a scope and range. */
export interface QuotaPilotUsageSessionDetail {
  id: string;
  title: string;
  project: string;
  firstMs: number | null;
  lastMs: number | null;
  composition: QuotaPilotComposition;
  /** Bucket length. */
  unit: '10m' | 'hour' | 'day';
  buckets: QuotaPilotUsageBucket[];
  models: QuotaPilotPart[];
  /** Weight sent by subagents. */
  agent: number;
  /** Label '' when the account is no longer on the proxy. */
  accounts: { id: string; label: string; provider: string; weight: number }[];
  origin: string;
  /** It ran on another device. */
  remote: boolean;
  /** Most requests first. */
  tiers: QuotaPilotUsageTier[];
  /** Its failed attempts, retries and moves in the range, oldest first. */
  events: QuotaPilotUsageEvent[];
}

/** Why a session moved, as its switch record says it (the plugin's Cause). */
export interface QuotaPilotMoveCause {
  kind: string;
  status: number;
  waitMs: number;
  count: number;
  /** A quota or idle move's reading ("weekly quota used up"), or a gone account's "removed" or "disabled". */
  reason: string;
  model: string;
  retries: number;
  lastRetry: QuotaPilotMoveCause | null;
  answered: boolean;
}

/** One of a session's failed attempts, retries and moves. */
export interface QuotaPilotUsageEvent {
  atMs: number;
  event: 'failed' | 'retry' | 'move';
  /** Where it happened (a move's, the account it left), and its label: '' when no longer on the proxy. */
  account: string;
  label: string;
  /** A move's new account and its label. */
  to: string;
  toLabel: string;
  /** Its own line's model, never the session's current one. */
  model: string;
  /** A failed attempt, or a retry that failed: its kind, status and wait. */
  cause: string;
  status: number;
  waitMs: number;
  /** A retry: how long after the first failure ended it started, whether it worked, and whether a failed one had begun answering. */
  sinceFirstMs: number;
  ok: boolean;
  answered: boolean;
  /** A move: its kind, and why. */
  move: string;
  why: QuotaPilotMoveCause | null;
}

/**
 * Why an account's quota could not be read: its login ("login"), refused ("refused", 401 or 403),
 * asked to slow down ("limited", 429), another status ("http"), the network, an answer that was no
 * reading ("unreadable"), or not reached in time ("late").
 */
export interface QuotaPilotRefreshFailure {
  account: string;
  label: string;
  failure: string;
  status: number;
}

/** What a refresh read: how many accounts, which could not be read, and whether the proxy listed its accounts. */
export interface QuotaPilotRefreshResult {
  read: number;
  failed: QuotaPilotRefreshFailure[];
  complete: boolean;
}

/** How far back the Forecast view's chart reaches. */
export type QuotaPilotTimelineRange = '7d' | '14d' | '38d';

/** A pace the burn rate is measured over, shortest first. */
export type QuotaPilotPace = '1h' | '3h' | '6h' | '24h' | '7d';

export interface QuotaPilotStretch {
  fromMs: number;
  toMs: number;
}

/** A stretch in which only `read` of the `of` accounts that counted were read. */
export interface QuotaPilotUnreadStretch extends QuotaPilotStretch {
  read: number;
  of: number;
}

/**
 * A reset in place seen in the chart's stretch: `reset` (one asked for, to nothing used) or
 * `limit` (a changed limit), with the part of the window left before and after it.
 */
export interface QuotaPilotTimelineMark {
  atMs: number;
  mark: 'reset' | 'limit';
  before: number;
  after: number;
}

export interface QuotaPilotTimelineAccount {
  id: string;
  label: string;
  /** The proxy no longer holds it: it counts until its last line. */
  removed: boolean;
  /** That last line, for an account removed. */
  untilMs: number | null;
  /** Its subscription as last read, '' when not known: the pool adds unlike sizes when these differ. */
  plan: string;
  /** False for an account with no reading of the view's window: it is not in the pool. */
  counted: boolean;
  /** The part of its window left now, 0..1. */
  left: number;
  resetAtMs: number | null;
  /** [time, left], a step from each to the next. */
  points: [number, number][];
  marks: QuotaPilotTimelineMark[];
}

/** A pace's burn rate and that pace continued. */
export interface QuotaPilotTimelinePace {
  pace: QuotaPilotPace;
  /** Per hour, in parts of one account's window. */
  burn: number;
  /**
   * When no account can serve, within the forecast; null when one always can. A used-up 5-hour
   * window can bring it while the week has quota left.
   */
  emptyAtMs: number | null;
  /** When an account can serve again after that, within the forecast; null when none can. */
  backAtMs: number | null;
  /**
   * When the week runs out: the pooled left first reaches nothing, within the forecast; null when
   * it lasts.
   */
  weekEmptyAtMs: number | null;
  /** When an account can serve again after the week runs out, within the forecast; else null. */
  weekBackAtMs: number | null;
  /** [time, pooled left, then each forecast account's left], straight lines between. */
  points: number[][];
}

/** One window kind's pool: the accounts' week (`7d`) or a model's own week (`7d_fable`). */
export interface QuotaPilotTimelineView {
  kind: string;
  /** Where the pooled line begins: the chart's start, or for a model's week where every account's figure is known. */
  sinceMs: number;
  /** The pooled part left now, in parts of one account's window, and of how many accounts. */
  left: number;
  capacity: number;
  /** [time, left, capacity], a step from each to the next. */
  pooled: [number, number, number][];
  unread: QuotaPilotUnreadStretch[];
  estimated: QuotaPilotStretch[];
  accounts: QuotaPilotTimelineAccount[];
  /** The accounts the forecast runs, in the order of each forecast point's figures. */
  forecast: string[];
  paces: QuotaPilotTimelinePace[];
}

export interface QuotaPilotTimelineProvider {
  provider: string;
  views: QuotaPilotTimelineView[];
}

/** quota-pilot's `timeline` route: each provider's quota left over time, and its forecast. */
export interface QuotaPilotTimeline {
  range: QuotaPilotTimelineRange;
  fromMs: number;
  toMs: number;
  untilMs: number;
  providers: QuotaPilotTimelineProvider[];
}
