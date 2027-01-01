/**
 * quota-pilot plugin snapshot, normalized for the panel.
 *
 * Mirrors the subset of the plugin's `core.Snapshot` the Quota Ledger reads.
 * Instants are epoch ms (null when absent); `remaining` is a 0..1 fraction.
 */

import type { AccountsInUse, Effective } from './policy.gen';

/** The checked save may omit the inactive threshold. The compiler restores its default. */
export type PolicyInput = Omit<Effective, 'transfer'> & {
  transfer: Effective['transfer'] | { mode: 'off' | 'manual' };
};

export type QuotaPilotHealth = 'healthy' | 'exhausted' | 'unknown';

export interface QuotaPilotWindow {
  reading?: {
    scope: string;
    durationSeconds: number;
    family: string;
    coverage: 'measured' | 'stale' | 'confirming' | 'unknown';
  };
  kind: string;
  label: string;
  remaining: number;
  resetAtMs: number | null;
  observedAtMs: number | null;
  stale: boolean;
  rolled?: boolean;
  /** Only the outer `remaining` counts toward Ledger totals while a drop is pending. */
  confirming: { remaining: number; byMs: number } | null;
}

/**
 * How the choice of accounts sees one: `on`, `lent` (in use until a time) and `filling` (off,
 * taking over for now) are in use; `off` and `new` (waits to be turned on) are not.
 */
export type QuotaPilotUse = 'on' | 'off' | 'new' | 'lent' | 'filling';

/** A provider's choice of accounts while it leaves one out, or names one that is gone. */
export interface QuotaPilotChoice {
  /** An account is not in use. */
  limited: boolean;
  whenUsedUp: AccountsInUse['when_used_up'];
  /**
   * Accounts in use and all the proxy holds and has not disabled, each once however often signed
   * in.
   */
  inUse: number;
  total: number;
  /**
   * Accounts the choice names and the proxy no longer holds; `label` is '' when none is
   * remembered.
   */
  removed: { reference: string; label: string }[];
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
  /** 1 ready, 2 no weekly ranking, 3 limited. */
  tier: number;
  reason: string;
  /** Sessions bound to this account now. */
  sessions: number;
  unavailable: boolean;
  /** When the proxy's hold on it ends; null when it holds nothing back, or no end is known. */
  heldUntilMs: number | null;
  windows: QuotaPilotWindow[];
  extraUsage?: QuotaPilotExtraUsage | null;
  credits?: {
    state: string;
    balance: number | null;
    readAtMs: number | null;
    stale: boolean;
  };
  /** Window kinds the provider said the account does not have, as a Codex account without a 5-hour one. */
  absent: string[];
  /** The sign-in this one counts under in totals, or '' when counted directly. */
  sameAs: string;
  /** Its rest after failures in a row, while it has one: when it is tried again, after how many. */
  rest: QuotaPilotRest | null;
  /** Why its last quota read failed (`login`, `refused`, `limited`…), '' once one worked. */
  readFailure: string;
  /** That failure's HTTP status, 0 for none. */
  readStatus: number;
  /** `on` from a plugin that knows no choice of accounts. */
  use: QuotaPilotUse;
  /** When that ends by itself; null when it does not, or the time is not known. */
  useUntilMs: number | null;
  /** Names the account in the settings, verified now or before; '' when it never was. */
  reference: string;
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
  /** The models its accounts are registered for, which a model view can be asked for. */
  models: string[];
  /** Null while every account is in use and none the choice names is gone. */
  choice: QuotaPilotChoice | null;
  /** The size each of `models` has without the owner's own; one of no known family is left out. */
  contextBuiltIn: Record<string, number>;
}

export interface QuotaPilotFallback {
  from: string;
  model: string;
  sessions: number;
}

export interface QuotaPilotConfig {
  fallbackMap: Record<
    string,
    { provider: string; model: string; mode: string; stop: string; offer: string; after: number }[]
  >;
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
  /** Sessions the plugin holds, most recently seen first. */
  sessions: QuotaPilotSessionInUse[];
  /** Which settings run (docs/architecture.md, "Policy files"). */
  policy: QuotaPilotPolicyStatus | null;
  /** Google observations never participate in a pick. */
  observed: Record<string, QuotaPilotObserved>;
  /** Every account is in use only because the choice could not be read. */
  accountsUnread: boolean;
}

/**
 * One bucket of a project reading: a fraction left (`share`), a count left in no unit the provider
 * names (`amount`), a bucket the provider disabled, or one whose reset has passed, whether when
 * the reply was decoded or later (`reset`), whose value is gone until the next Refresh. Only share
 * and amount have a remainder.
 */
export type ProjectBucket = { bucket: string; window: string; reset: number } & (
  { metric: 'share' | 'amount'; remaining: number } | { metric: 'disabled' } | { metric: 'reset' }
);

export interface ProjectQuota {
  project: number;
  state: 'fresh' | 'partial' | 'unauthenticated' | 'denied' | 'temporary' | 'stale' | 'unsupported';
  readAt: number;
  buckets: ProjectBucket[];
}

export interface QuotaPilotObserved {
  /** Enabled sign-ins; no identity groups them into accounts. */
  accounts: number;
  disabled: number;
  /** Enabled sign-ins whose registration the proxy has not listed. */
  unchecked: number;
  /** Distinct projects the enabled sign-ins report, each once. */
  projects: number;
  /** Enabled sign-ins that report no project. */
  noProject: number;
  quota: ProjectQuota[];
}

/** A policy problem: a path of schema names and positions, and a code; never a value sent. */
export interface QuotaPilotPolicyProblem {
  path: string;
  code: string;
}

export interface QuotaPilotPolicyStatus {
  /** The last accepted settings; '' while every file since the start was turned away. */
  digest: string;
  /** Why the latest settings were turned away; the previous ones still run. */
  rejection: QuotaPilotPolicyProblem | null;
  /**
   * How many times this boot the host delivered the settings, the latest included, whether they
   * ran or were turned away; 0 from a plugin that does not count them.
   */
  load: number;
}

/**
 * A number field's bounds and unit as the bundled schema gives them, which the plugin's compiler
 * checks: `min`/`max` inclusive, `above`/`below` exclusive, `step` the precision (1 for whole
 * numbers), `unit` the schema's `x-unit`.
 */
export interface QuotaPilotPolicyField {
  min: number | null;
  max: number | null;
  above: number | null;
  below: number | null;
  step: number;
  unit: string;
}

/**
 * `plugins.configs.quota-pilot` as the proxy's file holds it, with the strong tag of the whole
 * file (`ETag`, quotes included; '' when the proxy gave none or a weak one) and the server that
 * answered (`X-CPA-SERVER-ID`; '' when unnamed).
 */
export interface PluginSettingsRead {
  subtree: Record<string, unknown>;
  tag: string;
  server: string;
}

/** The policy operations' `schema` answer, as Settings reads it. */
export interface QuotaPilotPolicySchema {
  defaults: Effective;
  /**
   * The number fields by policy path (`idle_poll_minutes`, `recovery.first_rest_minutes`), and
   * `context_lengths` for each of its limits.
   */
  fields: Record<string, QuotaPilotPolicyField>;
  /** Which options this build runs at a value other than its default. */
  options: Record<string, boolean>;
  bootId: string;
  /** The server that answered (`X-CPA-SERVER-ID`); '' if it named none. */
  server: string;
  /**
   * What runs, and after a rejected load the file's policy as Settings can edit it, its rejected
   * value included but without a choice of accounts that cannot be read; `file` is null when
   * Settings cannot hold all the rest or the load was accepted.
   */
  active: QuotaPilotPolicyStatus & { effective: Effective | null; file: Effective | null };
}

/**
 * A model's context window and where it comes from: its own override (`exact`), the override of
 * its name without case or suffix (`normalized`), its family's built-in size (`family`, `key` the
 * family's prefix), or none known (`unknown`, `tokens` 0).
 */
export interface QuotaPilotContextLimit {
  tokens: number;
  source: string;
  key: string;
  /** Preview only, for a request that names its size: what a fit check counts for it. */
  needTokens: number | null;
}

/** What a valid draft's polling interval sets beside it, in the plugin's own terms. */
export interface QuotaPilotPolicyTiming {
  staleAfterMinutes: number;
  idlePauseMinutes: number;
}

/** The verdict of validate or preview on a draft. */
export interface QuotaPilotPolicyVerdict {
  comparison?: {
    routesEnding: number;
    routesSuspended: number;
    routesResuming: number;
    decision: QuotaPilotDecision | null;
    context: QuotaPilotContextLimit | null;
    fallback: QuotaPilotContextLimit | null;
    source: string;
    runningSource: string;
    shared: string[];
    shadowed: string[];
    events: PreviewEvents | null;
    runningEvents: PreviewEvents | null;
  };
  valid: boolean;
  digest: string;
  /** A valid draft's canonical policy, every default filled in; null when not given. */
  effective: Effective | null;
  warnings: QuotaPilotPolicyProblem[];
  /** Every problem the compiler found: each field's own in the draft's order, then cross-field. */
  errors: QuotaPilotPolicyProblem[];
  /** A valid draft's only. */
  timing: QuotaPilotPolicyTiming | null;
  /** Preview only: the decision a new session would meet under the draft. */
  decision: QuotaPilotDecision | null;
  /** Preview only: the requested model's context window under the draft. */
  context: QuotaPilotContextLimit | null;
  /** Preview only: each step of the requested model's replacement order, with why it does what it does. */
  steps: QuotaPilotReplacementStep[];
}

/** A step of a replacement order as the plugin's preview walked it. */
export interface QuotaPilotReplacementStep {
  provider: string;
  model: string;
  outcome: string;
  params: Record<string, string>;
  reasonCode: string;
  /** The step, counted from 1, that stops the walk before this one; 0 while this one can run. */
  after: number;
}

/** A session the plugin holds: its raw id, which a model view's preview can be asked for. */
export interface QuotaPilotSessionInUse {
  id: string;
  provider: string;
  model: string;
  authId: string;
  authLabel: string;
  lastSeenMs: number | null;
}

/**
 * Claude extra usage as one usage answer said it, with its amounts when the answer carries them.
 * Evidence beside the included quota. An automatic payer rule or a valid one-time manual choice for a
 * session can give the account preference.
 */
export interface QuotaPilotExtraUsage {
  amounts?: {
    currency: string;
    /** Hundredths of the currency, as Claude reports them. */
    monthlyLimit: number;
    used: number;
    left: number;
  };
  enabled: string;
  left: string;
  /** `extra_usage_some_left`, `extra_usage_off`…: the page words it by this. */
  reasonCode: string;
  /** The plugin's English, for a code the page does not know. */
  reason: string;
  readAtMs: number | null;
  stale: boolean;
}

/** One sign-in of the provider as the model view counts it. */
export interface QuotaPilotServingRow {
  id: string;
  label: string;
  /** `serving`, `same_account`, `disabled`, `not_registered` or `unchecked`. */
  status: string;
  /** For `same_account`: the row it is counted under. */
  countedUnder: string;
  /** The full account reference, '' when it has none. */
  reference: string;
  /** Why it has none: `identity_unverified`. */
  referenceReason: string;
  /** Only a `serving` row's: the seat's latest reading, once per seat. */
  extraUsage: QuotaPilotExtraUsage | null;
}

/** Which accounts serve one model, and whether that is known. */
export interface QuotaPilotServing {
  provider: string;
  model: string;
  /** `checked`, `unchecked` or `unserved`. */
  status: string;
  health: QuotaPilotHealth;
  accounts: number;
  rows: QuotaPilotServingRow[];
  /** The model's context window under what runs. */
  context: QuotaPilotContextLimit | null;
}

/** One account as a decision ranked it; a row not offered comes after, with order 0. */
export interface QuotaPilotDecisionRow {
  authId: string;
  label: string;
  order: number;
  offered: boolean;
  chosen: boolean;
  reasonCode: string;
  reason: string;
  params: Record<string, string>;
  /** When it can serve again, if it cannot now. */
  backAtMs: number | null;
  /** The oldest reading its rank rests on. */
  readAtMs: number | null;
}

/**
 * The decision a request for the model would meet now, from the code the pick runs: for a new
 * session, or for the session named. It changes nothing and permits nothing.
 */
export type PreviewEvents = {
  restSessions: number;
  paused: boolean;
  pollAt: number | null;
} & Record<'move' | 'return' | 'retry' | 'rest', { count: number; at: number | null }>;

export interface QuotaPilotDecision {
  assumesNoPayer?: boolean;
  /** The provider whose accounts it ranks, '' for a stopped turn. */
  provider: string;
  model: string;
  /** The session asked about, '' for a new one. */
  session: string;
  /**
   * `pick`, `keep`, `decline`, `wait`, `host`, or `stop` for a session's turn its held route
   * cannot run: no model and no account, and `stop` says why.
   */
  outcome: string;
  authId: string;
  label: string;
  reasonCode: string;
  reason: string;
  params: Record<string, string>;
  /** The account the session is bound to, offered or not. */
  bound: string;
  /** The account a failover of it would take now. */
  takeover: string;
  retryAtMs: number | null;
  /** `assumed` for a preview: the proxy can still leave out an account. */
  offer: string;
  /** What it cannot know: `offer_assumed`, `registry_unchecked`… */
  uncertain: string[];
  rows: QuotaPilotDecisionRow[];
  /**
   * The account order's listed references that match no verified account, by their place in the
   * policy (`unknown_reference`): the order skips them.
   */
  warnings: { path: string; code: string }[];
  /** The C3 stop reason the request meets, null when none applies. */
  stop: QuotaPilotStop | null;
}

/**
 * Why a request for the model cannot be served as asked now (C3), one code for the page, the band
 * and the terminal. The code distinguishes a rest from a cooldown or a quota limit.
 * `qualified` is true only when the choice of accounts stops the request before anything is sent.
 * `route_suspended` and `route_unfit` come with a `stop` outcome: the session's held route cannot
 * run the turn, which is stopped.
 */
export interface QuotaPilotStop {
  code: string;
  reason: string;
  retryAtMs: number | null;
  qualified: boolean;
  /** How many accounts each cause holds, given with `mixed` only; a cause absent holds none. */
  counts: Partial<Record<QuotaPilotStopCause, number>>;
}

/** A cause a `mixed` stop counts. */
export type QuotaPilotStopCause =
  'resting' | 'cooling' | 'rate_limited' | 'used_up' | 'reset_unknown';

/** The model snapshot's own parts. */
export interface QuotaPilotModelView {
  serving: QuotaPilotServing;
  preview: QuotaPilotDecision;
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
  /** Its band's title, else the first line of its first request; '' when neither says one. */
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
  /**
   * Mode `all`, a session asked for or served on more than one provider: each way it was served,
   * first first, each attempt on the one leg that served it. Empty for a session that kept to one.
   */
  legs: QuotaPilotUsageLeg[];
}

/** One way a session was served: what its client asked for and what answered. */
export interface QuotaPilotUsageLeg {
  /** By the protocol the client spoke (`claude`, `codex`, `other`); '' when not known. */
  client: string;
  /** '' when not known, as on lines from before they recorded it. */
  requestedProvider: string;
  requestedModel: string;
  provider: string;
  model: string;
  /** `none`, `auto` (a fallback) or `user` (the user's choice); '' when not known. */
  route: string;
  /** Attempts, failed ones among them. */
  attempts: number;
  failed: number;
  tokens: QuotaPilotTokens;
  firstMs: number | null;
  lastMs: number | null;
}

export interface QuotaPilotUsageProject {
  /** Repository or folder name; '' when no band, folder or companion names one ("No project"). */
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
  /** Usage reports only attempts, failures and tokens for this product. */
  observed: boolean;
}

/** The attempts of one path that a provider served, as the report counts them. */
export interface QuotaPilotAttemptPath {
  /** The provider that served them. */
  provider: string;
  attempts: number;
  failed: number;
  tokens: QuotaPilotTokens;
}

/** How a range's attempts ended, each once, on what served it. */
export interface QuotaPilotAttempts {
  total: number;
  failed: number;
  /** The failed ones by failure kind. */
  reasons: Record<string, number>;
  paths: QuotaPilotAttemptPath[];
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
  /** How the range's attempts ended, failures included. */
  attempts: QuotaPilotAttempts;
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
  attempts?: QuotaPilotAttempts;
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

/** The sign-in named here may represent several sign-ins that shared a read. */
export interface QuotaPilotRefreshFailure {
  account: string;
  label: string;
  failure: string;
  status: number;
  additionalLabels: string[];
}

/** See docs/architecture.md#management-routes-and-the-page for counts and failure codes. */
export interface QuotaPilotRefreshResult {
  read: number;
  failed: QuotaPilotRefreshFailure[];
  complete: boolean;
  loginTimeout: boolean;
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
  observedAtMs?: number | null;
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

export type QuotaPilotForecastReturn =
  | { at: number; label: string }
  | { at: null; label: string; reason: string };

/** A pace's burn rate and that pace continued. */
export interface QuotaPilotTimelinePace {
  /** Local projection details. The service's raw timeline has no such fields. */
  projection?: {
    basis: 'combined' | 'active';
    rates: Map<string, number>;
    /** End of temporary access, by account. The balance is still its own after it leaves. */
    expires?: Map<string, number>;
    returns?: Map<string, QuotaPilotForecastReturn>;
    /** End of service if every account leaves during the forecast. */
    untilMs?: number;
    pauses: { start: number; end: number }[];
  };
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
  /**
   * Why the pace forecasts nothing, null when it forecasts: `other_window`, `unread`, `no_reading`,
   * `plans_differ`, `limit_changed`, `flat`, or a code this page does not know.
   */
  unknown: string | null;
  /** The ids of the accounts `unknown` names. */
  unknownAccounts: string[];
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
  ineligible?: string[];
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
