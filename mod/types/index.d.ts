// quota-band's state contract and the quota-pilot snapshot it reads from the proxy's /band route.

export type SnapWindow = {
  kind: string
  coverage?: string
  label: string
  remaining: number
  reset_at?: string
  observed_at: string
  stale: boolean
  /** Keep the meter on SnapWindow.remaining until the plugin settles this reading. */
  confirming?: { remaining: number; by: string }
}

export type SnapCred = {
  /** Its rest, while it has one (resting, or on trial after one). */
  rest?: SnapRest
  id: string
  auth_index: string
  label: string
  email?: string
  /** Subscription plan, e.g. Max 20x; absent until the plugin has read it. */
  plan?: string
  order: number
  tier: number
  reason: string
  sessions: number
  /** Disabled, or known unable to serve now. */
  unavailable?: boolean
  disabled?: boolean
  /** When the window that limits it resets; absent when nothing limits it or the time is unknown. */
  back_at?: string
  limiting_window?: string
  incomplete?: boolean
  stale_coverage?: boolean
  windows: SnapWindow[]
  /** Window kinds the provider said the account does not have, as a Codex account's 5-hour one. */
  absent?: string[]
  /** The sign-in this one counts under in the band. */
  same_as?: string
  /**
   * How the choice of accounts sees it, and when that ends by itself: `on`, `lent` and `filling` are
   * in use, `off` and `new` are not. A plugin before 0.6.1 sends neither.
   */
  use?: 'on' | 'off' | 'new' | 'lent' | 'filling' | (string & {})
  use_until?: string
}

export type SnapProvider = {
  health: string
  credentials: SnapCred[]
  /** How many of its accounts are in use, while one is not. */
  choice?: { limited: boolean; when_used_up?: string; in_use: number; total: number }
}

export type SnapTokens = {
  input: number
  output: number
  cache_read: number
  cache_creation: number
  at?: string
}

/**
 * A suspended automatic route can still be removed. Use routeFor to display the active
 * route and savedRouteFor for Back. served_auth_id answered the last turn.
 */
export type SnapSession = {
  reminder?: {
    episode: string; provider: string; model: string; window: string; remaining: number
    below_percent: number; observed_at: string; reset_at: string; valid_until: string
  }
  generation?: number
  extra_offer?: { model?: string; selector?: string; targets?: string[]; reason_code?: string; chosen?: string }
  extra_choice?: { account?: string; model?: string; command_id: string; status: string; expires_at?: string; reason_code?: string }
  provider: string
  model: string
  requested_model?: string
  route_note?: string
  owner_unverified?: boolean
  fallback?: {
    provider: string; model: string; source: string; episode: string; reason?: string
    status: 'pending' | 'accepted' | 'refused' | 'expired' | 'ended' | 'suspended'
  }
  auth_id: string
  served_model?: string
  served_auth_id?: string
  auth_label: string
  binding_reason: string
  switched?: boolean
  /** `from`: the model an automatic route stands in for, when it stands in for that model alone. */
  route?: { provider: string; model: string; auto: boolean; from?: string; at: string }
  last_switch?: SnapSwitch
  /** The account the session last moved off, while it can take the session's model again. */
  switch_back?: string
  /** The account a failover of the session would take now, by evidence only. */
  takeover?: string
  /** Its retry on its own account while one runs, and the last that kept it there. */
  retry?: SnapRetry
  retry_outcome?: { account: string; cause: SnapCause; tries: number; after_ms: number; cache_read: number; at: string }
  switch_imminent: boolean
  switch_reason?: string
  next_auth_id?: string
  /** Accounts of its provider that cannot serve its next model, as one whose Opus quota is used up. */
  blocked?: string[]
  totals: SnapTokens
  last: SnapTokens
  last_seen: string
}

/**
 * A change of the account the session is bound to.
 */
export type SnapSwitch = { from: string; to: string; at: string; kind?: string; cause?: SnapCause }

/** What quota-pilot saw of why a session left an account. */
export type SnapCause = {
  kind?: string
  status?: number
  wait_ms?: number
  count?: number
  reason?: string
  model?: string
  until?: string
  /** Retries of the account before the session left it, how the last one failed, and whether it had answered. */
  retries?: number
  last_retry?: SnapCause
  answered?: boolean
}

/** An account that kept failing rests until `until`, then is on trial until it serves. */
export type SnapRest = { until: string; moments: number; last_kind?: string; trial?: boolean }

/** A retry episode: why, when the first failure ended, and the try. */
export type SnapRetry = {
  account: string
  cause: SnapCause
  first_failure_at: string
  try: number
  /** Set while a try runs that has no record yet. */
  try_started_at?: string
}

export type SnapAck = { action?: string; account?: string; model?: string; choice_id?: string; expires_at?: string; generation?: number; command_id: string; session?: string; status: string; reason?: string; at: string }

export type Snap = {
  schema_version: number
  boot_id: string
  sequence: number
  generated_at: string
  config: {
    fallback_map: Record<string, { provider: string; model: string; mode: 'ask' | 'auto'; stop?: string; offer?: 'offered' | 'used_up'; after?: number }[]>
    min_five_hour_left_percent: number
    idle_poll_minutes: number
    return_after_idle_hours?: number
    /** The policy's transfer mode, `off` leaves the switch menu no provider. */
    transfer?: 'suggest' | 'manual' | 'off'
  }
  providers: Record<string, SnapProvider>
  sessions: Record<string, SnapSession>
  acks: SnapAck[]
  context_lengths: Record<string, number>
  last_error?: string
  /** The account a new session of each provider gets for the model the band named, as a pick ranks them. */
  expected?: Record<string, string>
  /** Why the next request for the band's model cannot be served as asked now (C3), when one applies. */
  stop?: SnapStop
  /** Every account is used only because the choice of accounts could not be read. */
  accounts_unread?: boolean
}

/**
 * A C3 stop reason, by its code; `reason` is the plugin's English sentence for a code the band does
 * not know. While `qualified` is false it is advice only: the request still goes where the order sends
 * it. True means that the choice of accounts stops the request before anything is sent.
 */
export type SnapStop = {
  code: 'all_resting' | 'mixed' | 'retry_unknown' | 'rate_limited' | 'unserved' | 'cooling' | 'signed_out' | 'accounts_off' | (string & {})
  reason: string
  provider?: string
  model: string
  retry_at?: string
  /** The account `retry_at` belongs to, or the only one in use. */
  account?: string
  qualified: boolean
  /** How many accounts each cause holds, with `mixed` only. */
  counts?: { resting?: number; cooling?: number; rate_limited?: number; used_up?: number; reset_unknown?: number }
}

export type RateLimit = { kind: string; percentUsed: number; resetsAt?: string }

export type SessionInfo = {
  clientLocale?: 'en' | 'zh-TW' | 'zh-CN' | 'ru'
  zhTW?: boolean
  id: string
  model: string
  effort: string
  cwd: string
  contextTokens: number | null
  contextWindow: number
  rateLimits: RateLimit[]
  proxied: boolean
  home: string
}

/**
 * What the band tells the proxy of its session, which only this device knows. Claude Code's hook
 * events and the band's reads each write only their own fields.
 */
export type SessionAbout = {
  /** The session this is about; another id starts over. */
  id: string
  /** Its transcript, from Claude Code's hook events. */
  transcript: string
  /** Its title as Claude Code's hook events last said it. */
  eventTitle: string
  /** Its title as its transcript names it, for when no event has said one, and when it was read. */
  fileTitle: string
  fileTitleAt: number
  /** Its first request, from its transcript: its name while Claude Code has given it no title. */
  request: string
  /** The folder it started in, kept from its first read (a `/cd` later does not move it), and the repository it is in ("" outside one). */
  start: string
  root: string
  /** That repository as its git remote names it ("github.com/owner/name"), the same on every device; "" without one. */
  repo: string
}

export type CacheInfo = {
  lastAt: number
  prompt: number
  read: number
  creation: number
  input: number
  ttlMs: number
  lastAnswer: string
  /** The model that answered the last main-thread request: another one next finds nothing cached. */
  model: string
  /** The route the last reply went by ('' for none), as confirmed by the snapshot; null when not known. */
  route: string | null
}

/** A command sent and not yet acknowledged: the proxy run (boot id) it was sent to, and when. */
export type Pending = {
  session?: string
  locale?: SessionInfo['clientLocale']
  offer?: NonNullable<Move['offer']>
  /** An extra usage choice, told in the locale of the row it was chosen on. */
  receipt?: { action: string; session: string; generation: number; fields: Record<string, string> }
  extra?: SessionInfo['clientLocale']
  id: string
  text: string
  boot: string
  at: number
}

/**
 * Why the band read no snapshot from the proxy's `/band`: an error status (401 before the proxy
 * has accepted the key for a request), an answer that is not a snapshot, or no answer at all.
 */
export type BandError = (
  | { kind: 'status'; status: number }
  | { kind: 'body' }
  | { kind: 'network' }
) & {
  /** The proxy gave this session quota data before. */
  hadData?: true
}

export type ModelInfo = { id: string; owned_by: string; created: number }

/** A switch or a route as the band sends it: the command, its fields, and how it is told. */
export type Move = {
  offer?: { session: string; boot: string; generation: number; locale: NonNullable<SessionInfo['clientLocale']> }
  action: string
  fields: Record<string, string>
  text: string
  extra?: { session: string; boot: string; generation: number; locale: NonNullable<SessionInfo['clientLocale']> }
}

/**
 * The band's own main step while it streams: when it began and its latest content chunk (text,
 * thinking, a tool call or its input; 0 for none yet), on the band's clock. `answeredAfter` is
 * the latest failure the band already knew of (the retry's `first_failure_at`, on the plugin's
 * clock) when content of the step arrived.
 */
export type StepInfo = { turnId: string; index: number; startedAt: number; contentAt: number; answeredAfter?: string }

/** What the band sees live: its main step (null when none runs), and how far its clock is ahead of the proxy's at the last read. */
export type Live = { step: StepInfo | null; skew: number }

export type UiState = {
  dismissedChoice?: string
  /** '' for the first switch step, else the provider whose models are listed. */
  switchStep: string
  /**
   * The question above the band: a handoff, the switch menu, or a move that would start the next
   * turn cold (`move`).
   */
  confirm: '' | 'handoff' | 'switch' | 'move' | 'identify'
  /** The move `confirm: 'move'` asks about. */
  move: Move | null
  /** The message a handoff running carries on with, kept so a reload gives it back. */
  held: string
  /** The cold spell (ColdTurn key) whose notice the reader dismissed, or that a move they chose makes. */
  coldDismissed: string
  /** The context share, in percent, at which the reader dismissed the handoff suggestion: it comes back 10 points on. */
  handoffDismissedAt: number
  /** A move a handoff leaves for its new session (`to`), sent once the proxy has seen that session, if within ten minutes (`at`). */
  afterHandoff: (Move & { to: string; at: number }) | null
  pending: Pending[]
  notice: string
  noticeIsError: boolean
  /** The notice while its words are a handoff's: of this conversation and its note, so losing the proxy leaves it. */
  handoffNotice?: string
  busy: boolean
  /**
   * The reader's choice of one line or cards, kept for the phase (working or idle) and the turn it
   * was made in; the band goes back to its default when either changes.
   */
  viewOverride: '' | 'cards' | 'line'
  viewPhase: '' | 'working' | 'idle'
  viewTurn: number
  /** Main-conversation turns completed in this session. */
  turns: number
  /**
   * The notes the reader dismissed (a move, a retry that kept the session, a fallback), by their
   * keys, the last few.
   */
  dismissedSwitch: string[]
  dismissedReminders?: string[]
  /**
   * For the notice whose words are `text` (a command that worked): when it goes by itself, on the
   * band's clock, and its short form. Any other notice stays until `ok`.
   */
  noticeLife: { text: string; short: string; until: number } | null
}

/** The band's own session facts, by a name apart from the `SessionInfo` claude-code exports, which wins inside its module. */
export type BandSession = SessionInfo

declare module 'claude-code' {
  interface PluginState {
    'quota-band': {
      snap: Snap | null
      bandError: BandError | null
      now: number
      session: BandSession
      about: SessionAbout
      cache: CacheInfo
      ui: UiState
      models: ModelInfo[]
      live: Live
    }
  }
}
