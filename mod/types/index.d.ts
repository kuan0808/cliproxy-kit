// quota-band's state contract and the quota-pilot snapshot it reads from the proxy's /band route.

export type SnapWindow = {
  kind: string
  label: string
  remaining: number
  reset_at?: string
  observed_at: string
  stale: boolean
  /**
   * A fall the plugin holds until a second reading confirms it (a reset in place, or a late
   * reading): what the newer reading says is left, and when the fall counts at the latest.
   */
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
  windows: SnapWindow[]
  /** Window kinds the provider said the account does not have, as a Codex account's 5-hour one. */
  absent?: string[]
  /** The credential of the same provider account the proxy also holds: one quota, counted under that one. */
  same_as?: string
}

export type SnapProvider = { health: string; credentials: SnapCred[] }

export type SnapTokens = {
  input: number
  output: number
  cache_read: number
  cache_creation: number
  at?: string
}

/**
 * Where the session's next turn goes (the route's provider and model, else the provider of the
 * model it asks for, and the account bound there). served_auth_id answered its last turn.
 */
export type SnapSession = {
  provider: string
  model: string
  requested_model?: string
  route_note?: string
  fallback?: { provider: string; model: string }
  auth_id: string
  served_auth_id?: string
  auth_label: string
  binding_reason: string
  switched?: boolean
  /** `from`: the model an automatic route stands in for, when it stands in for that model alone. */
  route?: { provider: string; model: string; auto: boolean; from?: string; at: string }
  last_switch?: SnapSwitch
  /** The account the session last moved off, while it can take the session's model again. */
  switch_back?: string
  /** Advances whenever where the session's next turn goes changes. */
  generation?: number
  /** The account a failover of the session would take now, by evidence only. */
  takeover?: string
  /** When a pick of its binding for its model last answered another account. */
  elsewhere_at?: string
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
 * A change of the account the session is bound to. `kind` and `cause` say why (an older plugin
 * sends neither); `reason` is the binding's, for an older band.
 */
export type SnapSwitch = { from: string; to: string; at: string; reason: string; kind?: string; cause?: SnapCause }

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
  /** On the user's own switch from a waiting turn (Switch now): how long it had waited. */
  waited_ms?: number
}

/** An account that kept failing rests until `until`, then is on trial until it serves. */
export type SnapRest = { until: string; moments: number; last_kind?: string; trial?: boolean }

/** A retry episode: why, when the first failure ended, the try, when the account is likely back, the give-up. */
export type SnapRetry = {
  account: string
  cause: SnapCause
  first_failure_at: string
  try: number
  next_try_at: string
  give_up_at: string
  /** Set while a try runs that has no record yet. */
  try_started_at?: string
}

export type SnapAck = { command_id: string; session?: string; status: string; reason?: string; at: string }

export type Snap = {
  schema_version: number
  boot_id: string
  sequence: number
  generated_at: string
  config: {
    cross_provider: string
    fallback_map: Record<string, string>
    min_five_hour_left_percent: number
    idle_poll_minutes: number
  }
  providers: Record<string, SnapProvider>
  sessions: Record<string, SnapSession>
  acks: SnapAck[]
  context_lengths: Record<string, number>
  last_error?: string
  /** The account a new session of each provider gets for the model the band named, as a pick ranks them. */
  expected?: Record<string, string>
}

export type RateLimit = { kind: string; percentUsed: number; resetsAt?: string }

export type SessionInfo = {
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
  /** Times the cache was kept warm since the reader's last prompt, and whether keeping it stopped: a refresh found it gone. */
  warmed: number
  warmStop: boolean
}

/** A command sent and not yet acknowledged: the proxy run (boot id) it was sent to, and when. */
export type Pending = {
  id: string
  text: string
  boot: string
  at: number
  /** A press of `switch to k•••` (Switch now), by the account's label: its outcome is worded apart. */
  press?: string
}

/**
 * Why the band read no snapshot from the proxy's `/band`: an error status (401 before the proxy
 * has accepted the key for a request), an answer that is not a snapshot, or no answer at all.
 */
export type BandError =
  | { kind: 'status'; status: number }
  | { kind: 'body' }
  | { kind: 'network'; message: string }

export type ModelInfo = { id: string; owned_by: string; created: number }

/**
 * A session's own choice of the band's two automatic features, holding a message into a cold turn
 * and keeping the cache warm; null follows the `/config` default.
 */
export type Auto = { holdCold: boolean | null; keepWarm: boolean | null }

/** A switch or a route as the band sends it: the command, its fields, and how it is told. */
export type Move = { action: string; fields: Record<string, string>; text: string }

/**
 * The band's own main step while it streams: when it began and its latest content chunk (text,
 * thinking, a tool call or its input; 0 for none yet), on the band's clock, and the session's
 * generation in the snapshot then (none when the snapshot did not name the session).
 * `answeredAfter` is the latest failure the band already knew of (the retry's `first_failure_at`,
 * on the plugin's clock) when content of the step arrived.
 */
export type StepInfo = { turnId: string; index: number; startedAt: number; contentAt: number; generation?: number; answeredAfter?: string }

/**
 * A press of `switch to k•••` while a turn waits (Switch now): one operation, by its command id, for
 * the main turn and step it stops. It asks first (asking), sends the switch (sending, 5 s at most for
 * the acknowledgement), and if still waiting when the switch is applied stops the turn (stopping)
 * and waits for the turn's own end. Until it stops the turn it goes void at reply content, the
 * step's or the turn's end, a refusal or 5 s.
 */
export type Press = {
  id: string
  turnId: string
  index: number
  /** The step's start on the band's clock, and the session's generation then. */
  startedAt: number
  generation: number
  /** The account it moves to, and its label. */
  to: string
  label: string
  stage: 'asking' | 'sending' | 'stopping'
  /** When it was sent and when the turn's abort was called, on the band's clock; the switch's record time. */
  sentAt: number
  abortAt: number
  switchAt: string
  /** A main turn of another id started while it stopped this one (a queued message). */
  since: boolean
}

/**
 * What came of a press that switched the session, from what the band saw: the switch (`at`, its
 * record's time), whether the turn stopped, and whether a main turn has started since.
 */
export type Pressed = { at: string; stopped: boolean; since: boolean }

/** What the band sees live: its main step (null when none runs), and how far its clock is ahead of the proxy's at the last read. */
export type Live = { step: StepInfo | null; skew: number }

export type UiState = {
  /** '' for the first switch step, else the provider whose models are listed. */
  switchStep: string
  /**
   * The question above the band: a handoff, the switch menu, a move that would start the next
   * turn cold (`move`), or a message held because it would (`send`).
   */
  confirm: '' | 'handoff' | 'switch' | 'move' | 'send'
  /** The move `confirm: 'move'` asks about. */
  move: Move | null
  /** The message the send guard held, which a handoff carries on with. */
  held: string
  /** The cold spell (ColdTurn key) the reader chose to send into anyway, and the one whose notice they dismissed. */
  coldOk: string
  coldDismissed: string
  /** The context share, in percent, at which the reader dismissed the handoff suggestion: it comes back 10 points on. */
  handoffDismissedAt: number
  /** A move a handoff leaves for its new session (`to`), sent once the proxy has seen that session, if within ten minutes (`at`). */
  afterHandoff: (Move & { to: string; at: number }) | null
  pending: Pending[]
  notice: string
  noticeIsError: boolean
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
   * keys, the last few. 0.1.19 kept one key, as a string, which still reads (`pickAlert`).
   */
  dismissedSwitch: string[]
  /**
   * For the notice whose words are `text` (a command that worked, Switch now's refusal and no
   * answer): when it goes by itself, on the band's clock, and its short form. Any other notice
   * stays until `ok`.
   */
  noticeLife: { text: string; short: string; until: number; press?: true } | null
  /** A press of `switch to k•••` under way, and what came of the last one that switched. */
  press: Press | null
  pressed: Pressed | null
}

declare module 'claude-code' {
  interface PluginState {
    'quota-band': {
      snap: Snap | null
      bandError: BandError | null
      now: number
      session: SessionInfo
      about: SessionAbout
      cache: CacheInfo
      ui: UiState
      models: ModelInfo[]
      /** A mirror of the module's own record of the session's choice, for drawing and across a reload. */
      auto: Auto
      live: Live
    }
  }
}
