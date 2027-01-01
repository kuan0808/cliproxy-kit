// The moments a person meets the band in, with one made-up set of accounts: four Claude accounts on three
// plans, two of them with the week used up, and one Codex account.
import type { Snap, SnapCred, SnapSession } from '../types'

export const NOW = Date.parse('2026-12-29T08:12:00+08:00')
export const MIN = 60_000
export const H = 60 * MIN
const iso = (ms: number) => new Date(NOW + ms).toISOString()
const at = (local: string) => Date.parse(`${local}+08:00`) - NOW
const seenAgo = -22_000

type W = [kind: string, usedPct: number, resetIn: number]
const cred = (id: string, label: string, plan: string, order: number, limiting: string, windows: W[], more: Partial<SnapCred> = {}): SnapCred => ({
  id, auth_index: String(order), label, plan, order, tier: 1, reason: 'weekly quota resets soonest', sessions: 0, limiting_window: limiting,
  windows: windows.map(([kind, used, reset]) => ({
    kind, label: ({ '5h': '5-hour', '7d': 'Weekly', '7d_fable': 'Weekly Fable' } as Record<string, string>)[kind] ?? kind, remaining: (100 - used) / 100, observed_at: iso(seenAgo), stale: false, coverage: 'measured',
    reset_at: iso(reset),
  })),
  ...more,
})

const K_WEEK = at('2027-01-03T21:00:00')
const D_WEEK = at('2027-01-02T09:00:00')
const P0_WEEK = at('2027-01-03T20:00:00')
const PP_WEEK = at('2027-01-01T17:00:00')
const X_WEEK = at('2027-01-02T12:00:00')

/** His accounts: `k` is the one with room left. */
const accounts = (k5h = 75, kWeek = 36, p05h = 100) => ({
  claude: {
    health: 'healthy',
    credentials: [
      cred('k', 'k•••', 'Max 5x', 1, '5h', [['5h', k5h, 34 * MIN], ['7d', kWeek, K_WEEK], ['7d_fable', 24, K_WEEK]], { sessions: 39 }),
      cred('d', 'd•••', 'Ultra', 2, '7d', [['7d', 100, D_WEEK], ['7d_fable', 66, D_WEEK]], { absent: ['5h'], sessions: 5, tier: 3, unavailable: true, reason: 'weekly quota used up', back_at: iso(D_WEEK) }),
      cred('p0', 'p0•••', 'Pro', 3, '5h', [['5h', p05h, 129 * MIN], ['7d', 74, P0_WEEK]], { absent: ['7d_fable'], sessions: 8, ...(p05h >= 100 ? { tier: 3, unavailable: true, reason: '5-hour quota used up', back_at: iso(129 * MIN) } : {}) }),
      cred('pp', 'pp•••', 'Ultra', 4, '7d', [['7d', 100, PP_WEEK], ['7d_fable', 21, PP_WEEK]], { absent: ['5h'], sessions: 3, tier: 3, unavailable: true, reason: 'weekly quota used up', back_at: iso(PP_WEEK) }),
    ],
  },
  codex: {
    health: 'healthy',
    credentials: [cred('x', 'm•••', 'Pro 200', 1, '7d', [['7d', 41, X_WEEK]], { absent: ['5h'], sessions: 9 })],
  },
})

const session = (more: Partial<SnapSession> = {}): SnapSession => ({
  provider: 'claude', model: 'claude-opus-5-6', auth_id: 'k', auth_label: 'k•••', binding_reason: 'weekly quota resets soonest', switch_imminent: false,
  served_auth_id: 'k', served_model: 'claude-opus-5-6', blocked: ['d', 'p0', 'pp'], generation: 4,
  totals: { input: 0, output: 0, cache_read: 0, cache_creation: 0 },
  last: { input: 10, output: 5, cache_read: 178_000, cache_creation: 6_000 }, last_seen: iso(-10_000), ...more,
})

const snap = (more: Partial<Snap> = {}, s: Partial<SnapSession> = {}): Snap => ({
  schema_version: 1, boot_id: 'b1', expected: { claude: 'k', codex: 'x' }, sequence: 7, generated_at: iso(-2_000),
  config: {
    fallback_map: { 'claude:*': [{ provider: 'codex', model: 'gpt-6.3-astra', mode: 'ask', offer: 'offered' }] },
    transfer: 'suggest', min_five_hour_left_percent: 10, idle_poll_minutes: 10, return_after_idle_hours: 1,
  },
  providers: accounts(), sessions: { s1: session(s) }, acks: [],
  context_lengths: { 'claude-opus-5-6': 1_000_000, 'gpt-6.3-astra': 272_000 }, ...more,
} as Snap)

export const MODELS = [
  { id: 'gpt-6.3-astra', owned_by: 'openai', created: 5 }, { id: 'gpt-6.2-sol', owned_by: 'openai', created: 4 },
  { id: 'gpt-6-luna', owned_by: 'openai', created: 3 }, { id: 'claude-opus-5-6', owned_by: 'anthropic', created: 2 },
  { id: 'claude-sonnet-5-5', owned_by: 'anthropic', created: 1 },
]

type Scene = {
  snap: Snap
  /** Tokens in the conversation; the window is a million. */
  tokens?: number
  /** Minutes since the last reply, whose cache lasts an hour. */
  idle?: number
  working?: boolean
  /** Controls pressed, by key, in order. */
  press?: string[]
  model?: string
  /** The quota pane in place of the band. */
  pane?: boolean
}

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
  unknown: { snap: variant((k, rows) => { rows[1]!.windows = [] }) },
  stale: { snap: variant(k => { k.windows[0]!.coverage = 'stale'; k.windows[0]!.stale = true; k.windows[0]!.observed_at = iso(-45 * MIN) }) },
  fable: { snap: variant(k => { k.windows.shift(); k.absent = ['5h']; k.limiting_window = '7d' }) },
  'blocked-five': { snap: variant(k => { k.windows[0]!.remaining = 0 }), pane: true },
  'blocked-family': { snap: variant(k => {
    k.windows.shift()
    k.absent = ['5h']
    k.limiting_window = '7d'
    k.windows[0]!.remaining = 0
  }) },
  extended: { snap: variant(k => { k.windows.push({ ...k.windows[0]!, kind: '30d', label: '30-day', remaining: 0.11 }); k.limiting_window = '30d' }) },
  imminent: { snap: snap({ providers: accounts(100,36,20) }, { switch_imminent: true, next_auth_id: 'p0', switch_reason: '5-hour quota used up', blocked: ['k','d','pp'] }) },
  paid: { model: 'claude-opus-5-6', snap: snap({providers: allUp}, { extra_offer: { selector: 'sel-aaaaaaaaaaaaaaaaaaaaaaaa', reason_code: 'conditional', targets: ['k'] } }) },
  collapse: { snap: snap(), press: ['view-line', 'view-cards'] },
  // I am working and glance down: can I go on?
  glance: { snap: snap() },
  working: { snap: snap(), working: true },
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
  // I want another account now.
  menu: { snap: snap({ providers: accounts(75, 36, 20) }, { takeover: 'p0', blocked: ['d', 'pp'] }), press: ['switch'] },
  'manual-short': { snap: snap(), tokens: 8_000, press: ['switch', 'prov-codex', 'model-gpt-6.3-astra'] },
  // Why did the account or the model change?
  replaced: {
    snap: snap({ providers: allUp }, {
      provider: 'codex', model: 'gpt-6.3-astra', requested_model: 'claude-opus-5-6', auth_id: 'x', auth_label: 'm•••', served_auth_id: 'x', served_model: 'gpt-6.3-astra', blocked: [],
      route: { provider: 'codex', model: 'gpt-6.3-astra', auto: false, from: 'claude-opus-5-6', at: iso(-12 * MIN) },
      fallback: { provider: 'codex', model: 'gpt-6.3-astra', source: 'claude-opus-5-6', episode: 'f1', status: 'accepted' },
    }),
  },
  // A separate priced example.
  priced: { snap: snap({}, { model: 'claude-opus-5-5', served_model: 'claude-opus-5-5' }), model: 'claude-opus-5-5', idle: 72 },
  fold: { snap: snap(), press: ['view-line'] },
  // Everything, on request.
  pane: { snap: snap(), pane: true },
}
