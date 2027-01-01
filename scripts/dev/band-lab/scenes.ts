// The moments a person meets the band in, with one made-up set of accounts: four Claude accounts on three
// plans, two of them with the week used up, and one Codex account. Every version of the band draws these.
import type { Snap, SnapCred, SnapSession } from '../types'

/** The lab's hour; a live session gives its own. */
export const NOW = Number((globalThis as any).process?.env?.BAND_LAB_NOW) || Date.parse('2026-12-29T08:12:00+08:00')
export const MIN = 60_000
export const H = 60 * MIN
export const iso = (ms: number) => new Date(NOW + ms).toISOString()
const at = (local: string) => Date.parse(`${local}+08:00`) - NOW
const seenAgo = -22_000

type W = [kind: string, usedPct: number, resetIn: number | null]
const cred = (id: string, label: string, plan: string, order: number, limiting: string, windows: W[], more: Partial<SnapCred> = {}): SnapCred => ({
  id, auth_index: String(order), label, plan, order, tier: 1, reason: 'weekly quota resets soonest', sessions: 0, limiting_window: limiting,
  windows: windows.map(([kind, used, reset]) => ({
    kind, label: ({ '5h': '5-hour', '7d': 'Weekly', '7d_fable': 'Weekly Fable' } as Record<string, string>)[kind] ?? kind, remaining: (100 - used) / 100, observed_at: iso(seenAgo), stale: false, coverage: 'measured',
    ...(reset === null ? {} : { reset_at: iso(reset) }),
  })),
  ...more,
})

const K_WEEK = at('2027-01-03T21:00:00')
const D_WEEK = at('2027-01-02T09:00:00')
const P0_WEEK = at('2027-01-03T20:00:00')
const PP_WEEK = at('2027-01-01T17:00:00')
const X_WEEK = at('2027-01-02T12:00:00')

/** His accounts: `k` is the one with room left. */
export const accounts = (k5h = 75, kWeek = 36, p05h = 100, xWeek = 41) => ({
  claude: {
    health: 'healthy',
    credentials: [
      cred('k', 'k•••', 'Max 5x', 1, k5h >= kWeek ? '5h' : '7d', [['5h', k5h, 34 * MIN], ['7d', kWeek, K_WEEK], ['7d_fable', 24, K_WEEK]], { sessions: 39 }),
      cred('d', 'd•••', 'Ultra', 2, '7d', [['7d', 100, D_WEEK], ['7d_fable', 66, D_WEEK]], { absent: ['5h'], sessions: 5, tier: 3, unavailable: true, reason: 'weekly quota used up', back_at: iso(D_WEEK) }),
      cred('p0', 'p0•••', 'Pro', 3, '5h', [['5h', p05h, 129 * MIN], ['7d', 74, P0_WEEK]], { absent: ['7d_fable'], sessions: 8, ...(p05h >= 100 ? { tier: 3, unavailable: true, reason: '5-hour quota used up', back_at: iso(129 * MIN) } : {}) }),
      cred('pp', 'pp•••', 'Ultra', 4, '7d', [['7d', 100, PP_WEEK], ['7d_fable', 21, PP_WEEK]], { absent: ['5h'], sessions: 3, tier: 3, unavailable: true, reason: 'weekly quota used up', back_at: iso(PP_WEEK) }),
    ],
  },
  codex: {
    health: 'healthy',
    credentials: [cred('x', 'm•••', 'Pro 200', 1, '7d', [['7d', xWeek, X_WEEK]], { absent: ['5h'], sessions: 9 })],
  },
})

const session = (more: Partial<SnapSession> = {}): SnapSession => ({
  provider: 'claude', model: 'claude-opus-5-6', auth_id: 'k', auth_label: 'k•••', binding_reason: 'weekly quota resets soonest', switch_imminent: false,
  served_auth_id: 'k', served_model: 'claude-opus-5-6', blocked: ['d', 'p0', 'pp'], generation: 4,
  totals: { input: 0, output: 0, cache_read: 0, cache_creation: 0 },
  last: { input: 10, output: 5, cache_read: 178_000, cache_creation: 6_000 }, last_seen: iso(-10_000), ...more,
})

export const snap = (more: Partial<Snap> = {}, s: Partial<SnapSession> | null = {}): Snap => ({
  schema_version: 1, boot_id: 'b1', expected: { claude: 'k', codex: 'x' }, sequence: 7, generated_at: iso(-2_000),
  config: {
    fallback_map: { 'claude:*': [{ provider: 'codex', model: 'gpt-6.3-astra', mode: 'ask', offer: 'offered' }] },
    transfer: 'suggest', min_five_hour_left_percent: 10, idle_poll_minutes: 10, return_after_idle_hours: 1,
  },
  providers: accounts(), sessions: s ? { s1: session(s) } : {}, acks: [],
  context_lengths: { 'claude-opus-5-6': 1_000_000, 'gpt-6.3-astra': 272_000 }, ...more,
} as Snap)

export const MODELS = [
  { id: 'gpt-6.3-astra', owned_by: 'openai', created: 5 }, { id: 'gpt-6.2-sol', owned_by: 'openai', created: 4 },
  { id: 'gpt-6-luna', owned_by: 'openai', created: 3 }, { id: 'claude-opus-5-6', owned_by: 'anthropic', created: 2 },
  { id: 'claude-sonnet-5-5', owned_by: 'anthropic', created: 1 },
]

export type Scene = {
  snap: Snap | null
  /** Tokens in the conversation; the window is a million. */
  tokens?: number
  /** Minutes since the last reply, whose cache lasts an hour. */
  idle?: number
  /** Before the first reply of the session. */
  fresh?: boolean
  working?: boolean
  /** Controls pressed, by key, in order. */
  press?: string[]
  model?: string
  /** How /band fails. */
  status?: number
  /** Signed in to Claude directly, with the limits Claude Code reports. */
  direct?: { kind: string; percentUsed: number; resetsAt?: string }[]
  /** The quota pane in place of the band. */
  pane?: boolean
  /** Seconds the running turn has had no answer. */
  silent?: number
}

const usedUp = { kind: 'quota' }
const allUp = accounts(100, 41)
allUp.claude.health = 'exhausted'
Object.assign(allUp.claude.credentials[0]!, { tier: 3, unavailable: true, back_at: iso(34 * MIN) })

const variant = (edit: (k: SnapCred, rows: SnapCred[]) => void) => {
  const providers = accounts()
  const rows = providers.claude.credentials
  edit(rows[0]!, rows)
  return snap({ providers })
}

export const scenes: Record<string, Scene> = {
  boundary: { snap: variant(k => { k.windows[0]!.remaining = .299; k.windows[1]!.remaining = .699 }) },
  fraction: { snap: variant(k => { k.windows[0]!.remaining = 0.005 }) },
  duplicate: { snap: variant((k, rows) => { rows.push({ ...k, id: 'k2', same_as: k.id }) }) },
  many: { snap: variant((k, rows) => {
    for (let n = 0; n < 10; n++) rows.push({ ...k, id: 'mock' + n, label: 'a' + n + '•••' })
  }) },
  unknown: { snap: variant((k, rows) => { rows[1]!.windows = [] }) },
  stale: { snap: variant(k => { k.windows[0]!.coverage = 'stale'; k.windows[0]!.stale = true; k.windows[0]!.observed_at = iso(-45 * MIN) }) },
  confirming: { snap: variant(k => { k.windows[1]!.coverage = 'confirming'; k.windows[1]!.confirming = { remaining: 1, by: iso(5 * MIN) } }) },
  fable: { snap: variant(k => { k.windows.shift(); k.absent = ['5h']; k.limiting_window = '7d' }) },
  'blocked-five': { snap: variant(k => { k.windows[0]!.remaining = 0 }), pane: true },
  'blocked-family': { snap: variant(k => {
    k.windows.shift()
    k.absent = ['5h']
    k.limiting_window = '7d'
    k.windows[0]!.remaining = 0
  }) },
  extended: { snap: variant(k => { k.windows.push({ ...k.windows[0]!, kind: '30d', label: '30-day', remaining: 0.11 }); k.limiting_window = '30d' }) },
  'off-list': { snap: snap({ accounts_unread: true }) },
  single: { snap: variant((k, rows) => { rows.splice(1) }) },
  imminent: { snap: snap({ providers: accounts(100,36,20) }, { switch_imminent: true, next_auth_id: 'p0', switch_reason: '5-hour quota used up', blocked: ['k','d','pp'] }) },
  paid: { model: 'claude-opus-5-6', snap: snap({providers: allUp}, { extra_offer: { selector: 'sel-aaaaaaaaaaaaaaaaaaaaaaaa', reason_code: 'conditional', targets: ['k'] } }) },
  'two-blocks': { snap: variant((k, rows) => { rows[2]!.windows[1]!.remaining = 0 }) },
  'no-reset': { snap: variant((k, rows) => { rows[2]!.windows[1]!.remaining = 0; delete rows[2]!.windows[1]!.reset_at }) },
  'handoff-ask': { snap: snap(), tokens: 640_000, press: ['alert-handoff'] },
  collapse: { snap: snap(), press: ['view-line', 'view-cards'] },
  // I am working and glance down: can I go on?
  glance: { snap: snap() },
  working: { snap: snap(), working: true },
  calm: { snap: snap({ providers: accounts(12, 36) }) },
  'calm-working': { snap: snap({ providers: accounts(12, 36) }), working: true },
  // A limit comes near.
  near: {
    snap: snap({ providers: accounts(92, 38) }, {
      reminder: { episode: 'e1', provider: 'claude', model: 'claude-opus-5-6', window: '5h', remaining: 0.08, below_percent: 10, observed_at: iso(seenAgo), reset_at: iso(34 * MIN), valid_until: iso(20 * MIN) },
    }),
  },
  // The same, with another account ready to take over.
  next: { snap: snap({ providers: accounts(92, 38, 20) }, { takeover: 'p0', blocked: ['d', 'pp'] }) },
  // Used up in the middle of a task.
  'used-up-ask': {
    snap: snap({ providers: allUp, stop: { code: 'used_up', reason: '', provider: 'claude', model: 'claude-opus-5-6', retry_at: iso(34 * MIN), account: 'k', qualified: false } }, {
      blocked: ['k', 'd', 'p0', 'pp'], fallback: { provider: 'codex', model: 'gpt-6.3-astra', source: 'claude-opus-5-6', episode: 'f1', status: 'pending' },
    }),
  },
  'used-up-wait': {
    snap: snap({ providers: allUp, stop: { code: 'used_up', reason: '', provider: 'claude', model: 'claude-opus-5-6', retry_at: iso(34 * MIN), account: 'k', qualified: false } }, { blocked: ['k', 'd', 'p0', 'pp'] }),
  },
  stopped: {
    snap: snap({
      providers: { ...allUp, claude: { ...allUp.claude, choice: { limited: true, in_use: 1, total: 4 }, credentials: allUp.claude.credentials.map(c => ({ ...c, use: c.id === 'k' ? 'on' : 'off' })) } },
      stop: { code: 'used_up', reason: '', provider: 'claude', model: 'claude-opus-5-6', retry_at: iso(34 * MIN), account: 'k', qualified: true },
    }, { blocked: ['k', 'd', 'p0', 'pp'] }),
  },
  // I want another account now.
  menu: { snap: snap({ providers: accounts(75, 36, 20) }, { takeover: 'p0', blocked: ['d', 'pp'] }), press: ['switch'] },
  'menu-models': { snap: snap({ providers: accounts(75, 36, 20) }, { takeover: 'p0', blocked: ['d', 'pp'] }), press: ['switch', 'prov-codex'] },
  confirm: { snap: snap({ providers: accounts(75, 36, 20) }, { takeover: 'p0', blocked: ['d', 'pp'] }), press: ['switch', 'to-p0'] },
  manual: { snap: snap(), press: ['switch', 'prov-codex', 'model-gpt-6.3-astra'] },
  'manual-short': { snap: snap(), tokens: 8_000, press: ['switch', 'prov-codex', 'model-gpt-6.3-astra'] },
  // Why did the account or the model change?
  moved: {
    snap: snap({ providers: accounts(12, 36) }, { last_switch: { from: 'd', to: 'k', at: iso(-3 * MIN), ...usedUp } }),
  },
  replaced: {
    snap: snap({ providers: allUp }, {
      provider: 'codex', model: 'gpt-6.3-astra', requested_model: 'claude-opus-5-6', auth_id: 'x', auth_label: 'm•••', served_auth_id: 'x', served_model: 'gpt-6.3-astra', blocked: [],
      route: { provider: 'codex', model: 'gpt-6.3-astra', auto: false, from: 'claude-opus-5-6', at: iso(-12 * MIN) },
      fallback: { provider: 'codex', model: 'gpt-6.3-astra', source: 'claude-opus-5-6', episode: 'f1', status: 'accepted' },
    }),
  },
  // The cache runs out: does it matter?
  cold: { snap: snap(), idle: 72 },
  // A separate priced example. Neither version has an API rate for Opus 5.6.
  priced: { snap: snap({}, { model: 'claude-opus-5-5', served_model: 'claude-opus-5-5' }), model: 'claude-opus-5-5', idle: 72 },
  expiring: { snap: snap(), idle: 57 },
  fold: { snap: snap(), press: ['view-line'] },
  full: { snap: snap({ providers: accounts(12, 36) }), tokens: 640_000 },
  // Something hangs.
  retrying: {
    snap: snap({ providers: accounts(12, 36, 20) }, { takeover: 'p0', blocked: ['d', 'pp'], retry: { account: 'k', cause: { kind: 'connection' }, first_failure_at: iso(-30_000), try: 1, try_started_at: iso(-28_000) } }),
    working: true, silent: 60,
  },
  // The first opening, and after an update.
  first: { snap: snap({ providers: accounts(12, 36) }, null), fresh: true, tokens: 0 },
  missing: { snap: null, status: 404, fresh: true, tokens: 0 },
  unread: { snap: null, status: 401, fresh: true, tokens: 0 },
  offline: { snap: null, status: 502, tokens: 184_000 },
  direct: { snap: null, direct: [{ kind: 'five_hour', percentUsed: 75, resetsAt: iso(34 * MIN) }, { kind: 'seven_day', percentUsed: 36, resetsAt: iso(K_WEEK) }] },
  // Everything, on request.
  pane: { snap: snap(), pane: true },
}
