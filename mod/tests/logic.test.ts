import { describe, expect, test } from 'claude-code/testing'

import {
  bandErrorText,
  barFill,
  cacheState,
  fmtDuration,
  fmtTokens,
  latestModels,
  isFable,
  lacksFiveHour,
  parseModels,
  spanOf,
  tiling,
  likelyAccount,
  recovery,
  stepAfter,
  otherAccounts,
  coldTurn,
  fmtUsd,
  isAnthropicHost,
  rewriteText,
  sameModel,
  settingsOf,
  turnCost,
  parseSnap,
  pickAlert,
  pooled,
  cannotTake,
  choiceText,
  inUse,
  standing,
  standingText,
  missingText,
  providerOfModel,
  switchTargets,
  readBand,
  sessionAccount,
  settlePending,
  repoOf,
  nextTurnMoves,
  weeklyFor,
  currentModel,
} from '../hooks/logic'
import { translate, windowName, type Locale, type Translate } from '../hooks/copy'
import { localDeadline } from '../hooks/wording'
import { sharedWords } from './shared-words'
import { windowNames } from './window-names'
import type { CacheInfo, Pending, Snap, SnapCred, SnapProvider } from '../types'

const NOW = Date.parse('2026-10-04T12:00:00Z')
const iso = (ms: number) => new Date(NOW + ms).toISOString()
/** A provider's accounts as the band reads them from the proxy's answer. */
const fromProxy = (view: SnapProvider): SnapProvider =>
  parseSnap(JSON.stringify({ ...SNAP, providers: { claude: view } }))!.providers.claude!
const H = 3_600_000

const SNAP: Snap = {
  schema_version: 1,
  boot_id: 'b1',
  sequence: 7,
  generated_at: iso(-5_000),
  config: { fallback_map: { 'claude:*': [{ provider: 'codex', model: 'gpt-6-sol', mode: 'ask' }] }, transfer: 'suggest', min_five_hour_left_percent: 10, idle_poll_minutes: 10 },
  providers: {
    claude: {
      health: 'healthy',
      credentials: [
        {
          id: 'claude-d', auth_index: '1', label: 'd•••', order: 1, tier: 1, reason: 'weekly quota resets soonest', sessions: 2,
          windows: [
            { kind: '5h', label: '5-hour', remaining: 0.12, reset_at: iso(3 * H + 20 * 60_000), observed_at: iso(-60_000), stale: false },
            { kind: '7d', label: 'Weekly', remaining: 0.58, reset_at: iso(27 * H), observed_at: iso(-60_000), stale: false },
          ],
        },
        {
          id: 'claude-k', auth_index: '2', label: 'k•••', order: 2, tier: 1, reason: 'weekly quota resets soonest', sessions: 0,
          windows: [
            { kind: '5h', label: '5-hour', remaining: 0.97, reset_at: iso(H), observed_at: iso(-60_000), stale: false },
            { kind: '7d', label: 'Weekly', remaining: 0.93, reset_at: iso(98 * H), observed_at: iso(-60_000), stale: false },
          ],
        },
      ],
    },
  },
  sessions: {
    s1: {
      provider: 'claude', model: 'claude-opus-5-5', auth_id: 'claude-d', auth_label: 'd•••', binding_reason: 'weekly quota resets soonest',
      switch_imminent: false, totals: { input: 0, output: 0, cache_read: 0, cache_creation: 0 },
      last: { input: 10, output: 5, cache_read: 400_000, cache_creation: 12_000 }, last_seen: iso(-10_000),
    },
  },
  acks: [],
  context_lengths: { 'claude-opus-5-5': 1_000_000, 'gpt-6-sol': 272_000 },
}

const WARM: CacheInfo = { lastAt: NOW - 8 * 60_000, prompt: 412_000, read: 400_000, creation: 12_000, input: 10, ttlMs: H, lastAnswer: '', model: 'claude-opus-5-5', route: '' }

const MODELS = [
  'claude-opus-5-5:anthropic', 'claude-opus-5:anthropic', 'claude-sonnet-5-5:anthropic', 'claude-fable-5-1:anthropic',
  'claude-haiku-4-5-20251001:anthropic', 'gpt-6.1-sol:openai', 'gpt-6-sol:openai', 'gpt-6-astra:openai', 'gpt-6-luna:openai',
  'gpt-5.6-terra:openai', 'gpt-5.5:openai', 'gpt-image-2.5:openai', 'codex-auto-review:openai',
].map(s => ({ id: s.split(':')[0]!, owned_by: s.split(':')[1]!, created: 0 }))

describe('formatting', () => {
  test('durations, tokens and bars', async () => {
    expect(fmtDuration(3 * H + 20 * 60_000)).toBe('3h 20m')
    expect(fmtDuration(27 * H)).toBe('1d 3h')
    expect(fmtDuration(52 * 60_000)).toBe('52m')
    expect(fmtDuration(59 * 60_000 + 58_000)).toBe('1h')
    expect(fmtDuration(2 * H - 10_000)).toBe('2h')
    expect(fmtTokens(412_345)).toBe('412k')
    expect(fmtTokens(1_234_567)).toBe('1.2M')
    expect(barFill(0.001, 20)).toBe(1)
    expect(barFill(0, 20)).toBe(0)
    expect(barFill(1.4, 20)).toBe(20)
    expect(fmtTokens(1_000_000)).toBe('1M')
    expect(fmtDuration(13 * H + 5 * 60_000)).toBe('13h')
  })
})

describe('cache', () => {
  test('warm, expiring, cold and unknown', async () => {
    expect(cacheState(WARM, NOW).state).toBe('warm')
    expect(cacheState({ ...WARM, lastAt: NOW - 57 * 60_000 }, NOW).state).toBe('expiring')
    // A 5-minute TTL is not 'expiring' the moment a reply lands.
    expect(cacheState({ ...WARM, ttlMs: 5 * 60_000, lastAt: NOW - 10_000 }, NOW).state).toBe('warm')
    expect(cacheState({ ...WARM, ttlMs: 5 * 60_000, lastAt: NOW - 4 * 60_000 }, NOW).state).toBe('expiring')
    expect(cacheState({ ...WARM, lastAt: NOW - 2 * H }, NOW).state).toBe('cold')
    expect(cacheState({ ...WARM, lastAt: 0 }, NOW).state).toBe('unknown')
  })

  test('a cold turn says why: the session moved, its model changed, or the cache ran out', async () => {
    const acct = sessionAccount(SNAP, 's1')
    expect(coldTurn(WARM, acct, 'claude-opus-5-5', NOW)).toBeNull()
    // An alias is the model it names.
    expect(coldTurn(WARM, acct, 'opus', NOW)).toBeNull()
    const moved = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, auth_id: 'claude-k', served_auth_id: 'claude-d' } } }
    expect(coldTurn(WARM, sessionAccount(moved, 's1'), 'claude-opus-5-5', NOW)).toMatchObject({ reason: 'moved', why: 'moved to k•••', tokens: 412_000 })
    expect(coldTurn(WARM, acct, 'sonnet', NOW)).toMatchObject({ reason: 'model', why: 'model changed to sonnet' })
    const late = coldTurn({ ...WARM, lastAt: NOW - 2 * H }, acct, 'claude-opus-5-5', NOW)
    expect(late).toMatchObject({ reason: 'expired', why: 'cache expired 1h ago' })
    // One cold spell keeps its key until the next reply.
    expect(coldTurn({ ...WARM, lastAt: NOW - 2 * H }, acct, 'claude-opus-5-5', NOW + 60_000)?.key).toBe(late?.key)
    // A move that is certain at the next turn is as cold, for the reason the plugin gives.
    const leaves = (switch_reason: string, next_auth_id?: string) => {
      const snap = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, switch_imminent: true, switch_reason, next_auth_id } } }
      return coldTurn(WARM, sessionAccount(snap, 's1'), 'claude-opus-5-5', NOW)
    }
    for (const [reason, why] of [
      ['resting after 2 failures', 'resting'], ['got no answer', 'got no answer'], ['not in use', 'not used for now'], ['disabled', 'disabled'],
    ] as const) {
      expect(leaves(reason, 'claude-k'), reason).toMatchObject({ reason: 'moved', why: `moves to k•••, d••• ${why}`, tokens: 412_000 })
      expect(leaves(reason), reason).toBeNull()
    }
    expect(leaves('weekly quota used up', 'claude-k')).toBeNull()
    // Nothing to rewrite before the first reply.
    expect(coldTurn({ ...WARM, prompt: 0, lastAt: 0 }, acct, 'sonnet', NOW)).toBeNull()
  })
})

describe('prices', () => {
  test('a cold turn costs the cache write of the TTL in use; a warm one the cache read', async () => {
    // Opus 5.5: $8 a million for a 1-hour write, $5 for a 5-minute one, $0.20 to read.
    expect(turnCost('claude-opus-5-5', 1_000_000, H)).toEqual({ cold: 8, warm: 0.2 })
    expect(turnCost('claude-opus-5-5[1m]', 1_000_000, 5 * 60_000)).toEqual({ cold: 5, warm: 0.2 })
    expect(turnCost('claude-fable-5-2', 1_000_000, H)).toEqual({ cold: 16, warm: 0.2 })
    expect(turnCost('claude-mythos-5-2', 1_000_000, 5 * 60_000)).toEqual({ cold: 10, warm: 0.2 })
    expect(turnCost('claude-fable-5-1', 1_000_000, H)).toEqual({ cold: 20, warm: 0.25 })
    expect(turnCost('claude-sonnet-4-5-20250929', 1_000_000, H)?.cold).toBe(6)
    // Haiku 5.5 and OpenAI's models cost more past a prompt size.
    expect(Number(turnCost('claude-haiku-5-5', 100_000, H)?.cold.toFixed(6))).toBe(0.02)
    expect(Number(turnCost('claude-haiku-5-5', 200_000, H)?.cold.toFixed(6))).toBe(0.2)
    expect(turnCost('gpt-6.1-sol', 200_000, H)).toEqual({ cold: 0.5, warm: 0.02 })
    expect(turnCost('gpt-6.1-sol', 300_000, H)).toEqual({ cold: 1.5, warm: 0.06 })
    // Astra 6.3 and 6.2: $10 a million for a 30-minute write, $0.40 to read; twice that past 272k.
    for (const model of ['gpt-6.3-astra', 'gpt-6.2-astra']) {
      expect(turnCost(model, 200_000, H)).toEqual({ cold: 2, warm: 0.08 })
      expect(turnCost(model, 300_000, H)).toEqual({ cold: 6, warm: 0.24 })
    }
    expect(turnCost('gpt-6.2-sol', 200_000, H)).toEqual({ cold: 0.5, warm: 0.02 })
    // A model without a known price, or an alias, shows tokens only.
    expect(turnCost('opus', 1_000, H)).toBeNull()
    expect(turnCost('claude-opus-5-9', 1_000, H)).toBeNull()
    expect(fmtUsd(3.296)).toBe('$3.30')
    expect(fmtUsd(12.6)).toBe('$13')
    expect(fmtUsd(0.004)).toBe('<$0.01')
    for (const [locale, figures] of [
      ['ru', ['$3,30', '$13', '<$0,01', '1,2M', '1M', '412k']],
      ['zh-TW', ['$3.30', '$13', '<$0.01', '1.2M', '1M', '412k']],
    ] as const)
      expect([...[3.296, 12.6, 0.004].map(n => fmtUsd(n, locale)), ...[1_234_567, 1_000_000, 412_345].map(n => fmtTokens(n, locale))]).toEqual([...figures])
    expect(rewriteText(412_000, turnCost('claude-opus-5-5', 412_000, H))).toBe('rewrites 412k tokens, ≈$3.30 at API prices ($0.08 warm)')
    expect(rewriteText(412_000, null)).toBe('rewrites 412k tokens')
  })

  test('model names match by line, an alias included', async () => {
    expect(sameModel('opus[1m]', 'claude-opus-5-5')).toBe(true)
    expect(sameModel('claude-opus-5-5', 'claude-opus-5-5-20261001')).toBe(true)
    expect(sameModel('sonnet', 'claude-opus-5-5')).toBe(false)
    expect(sameModel('gpt-6.1-sol', 'gpt-6-sol')).toBe(false)
  })
})

describe('settings', () => {
  test("defaults, ranges, and Anthropic's own host", async () => {
    expect(settingsOf({})).toEqual({ handoffAt: 60, confirmAbove: 100_000 })
    expect(settingsOf({ handoffAt: 140, confirmColdAbove: -5 })).toEqual({ handoffAt: 100, confirmAbove: 0 })
    expect(settingsOf({ handoffAt: 'x' })).toEqual({ handoffAt: 60, confirmAbove: 100_000 })
    expect(isAnthropicHost('https://api.anthropic.com')).toBe(true)
    expect(isAnthropicHost('https://api.anthropic.com/v1/')).toBe(true)
    expect(isAnthropicHost('http://127.0.0.1:8317')).toBe(false)
    expect(isAnthropicHost('https://anthropic.com.example.net')).toBe(false)
    expect(isAnthropicHost(undefined)).toBe(false)
  })
})

describe('accounts', () => {
  const weekly = (view: SnapProvider, session?: { blocked?: string[] }) => {
    const { left, parts, stale } = pooled(view, session)
    return { left: left === null ? null : Number(left.toFixed(3)), parts: parts.map(p => p === null ? null : Number(p.toFixed(3))), stale }
  }
  test('weekly mean needs comparable seats', async () => {
    const view = SNAP.providers.claude!
    expect(weekly(view)).toEqual({ left: null, parts: [58, 93], stale: false })
    const seats = view.credentials.map(c => ({ ...c, plan: 'Pro' }))
    expect(weekly({ ...view, credentials: seats })).toEqual({ left: 75.5, parts: [58, 93], stale: false })
    seats[1]!.windows = seats[1]!.windows.map(w => w.kind === '7d' ? { ...w, coverage: 'confirming' } : w)
    expect(weekly({ ...view, credentials: seats })).toEqual({ left: null, parts: [58, null], stale: false })
    const [a, b] = view.credentials
    expect(weekly({ ...view, credentials: [{ ...a!, plan: 'Pro' }, { ...b!, plan: 'Max' }] }).left).toBeNull()
    expect(weekly({ ...view, credentials: [a!, { ...b!, absent: ['7d'], windows: [] }] }).parts).toEqual([58])
  })

  test('recovery waits for the week that limits the session model', async () => {
    const view = SNAP.providers.claude!
    const [d, k] = view.credentials as [SnapCred, SnapCred]
    const fableWeek = (remaining: number) => ({ kind: '7d_fable', label: 'Weekly Fable', remaining, reset_at: iso(50 * H), observed_at: iso(-60_000), stale: false })
    const kOut = { ...k, windows: [...k.windows, fableWeek(0)] }
    const fable = { model: 'claude-fable-5-2', blocked: ['claude-k'] }
    expect(recovery({ ...view, credentials: [d, kOut] }, 'claude-d', NOW, fable)).toBe('k••• back in 2d 2h')
    for (const [back, expected] of [[2 * H, '2d 2h'], [60 * H, '2d 12h']] as const) {
      expect(recovery({ ...view, credentials: [d, { ...kOut, back_at: iso(back) }] }, 'claude-d', NOW, fable)).toBe(`k••• back in ${expected}`)
    }
    expect(recovery({ ...view, credentials: [d, { ...kOut, tier: 3, back_at: iso(2 * H) }] }, 'claude-d', NOW)).toBe('k••• back in 2h')
    for (const model of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5']) {
      const kind = `7d_${model.split('-')[1]}`
      for (const windows of [
        k.windows.map(w => w.kind === '7d' ? { ...w, remaining: 0, reset_at: iso(50 * H) } : w),
        [...k.windows, { ...fableWeek(0), kind }],
      ]) {
        expect(recovery({ ...view, credentials: [d, { ...k, windows }] }, 'claude-d', NOW, { model, blocked: ['claude-k'] })).toBe('k••• back in 2d 2h')
      }
    }
    for (const reset_at of [undefined, 'invalid', iso(-H)]) {
      const unknown = { ...k, windows: [...k.windows, { ...fableWeek(0), reset_at }] }
      expect(recovery(fromProxy({ ...view, credentials: [d, unknown] }), 'claude-d', NOW, fable)).toBe('')
    }
  })

  test('a blocked account waits for every exhausted applicable window and any later account recovery', () => {
    const view = SNAP.providers.claude!
    const [d, k] = view.credentials as [SnapCred, SnapCred]
    for (const [model, own, other] of [
      ['claude-fable-5-2', '7d_fable', '7d_opus'],
      ['claude-opus-5-5', '7d_opus', '7d_sonnet'],
      ['claude-sonnet-5-5', '7d_sonnet', '7d_fable'],
    ] as const) {
      for (const latest of ['5h', '7d', own]) {
        const windows = ['5h', '7d', own].map(kind => ({
          kind, label: kind, remaining: 0, reset_at: iso((kind === latest ? 50 : 1) * H), observed_at: iso(0), stale: false,
        }))
        windows.push({ kind: other, label: other, remaining: 0, reset_at: iso(200 * H), observed_at: iso(0), stale: false })
        const c = { ...k, tier: 3, back_at: iso(H), windows }
        const session = { model, blocked: ['claude-k'] }
        expect(recovery({ ...view, credentials: [d, c] }, 'claude-d', NOW, session)).toBe('k••• back in 2d 2h')
        expect(recovery({ ...view, credentials: [d, { ...c, back_at: iso(60 * H) }] }, 'claude-d', NOW, session)).toBe('k••• back in 2d 12h')
        expect(recovery({ ...view, credentials: [d, c] }, 'claude-d', NOW, { ...session, blocked: [] })).toBe('k••• back in 1h')
      }
    }
    const c = { ...k, tier: 3, windows: [
      { kind: '5h', label: '5-hour', remaining: 0, reset_at: iso(2 * H), observed_at: iso(0), stale: false },
      { kind: '7d', label: 'Weekly', remaining: 0.5, reset_at: iso(98 * H), observed_at: iso(0), stale: false },
      { kind: '7d_fable', label: 'Weekly Fable', remaining: 0, reset_at: iso(50 * H), observed_at: iso(0), stale: false },
    ] }
    expect(recovery({ ...view, credentials: [d, c] }, 'claude-d', NOW, { model: 'gpt-6-sol', blocked: ['claude-k'] })).toBe('k••• back in 2h')
  })

  test('an unknown exhausted reset prevents a finite recovery countdown for that account', () => {
    const view = SNAP.providers.claude!
    const [d, k] = view.credentials as [SnapCred, SnapCred]
    // Every case as the proxy sends it, through the snapshot's reader.
    const up = (credentials: SnapCred[], session: { model: string; blocked: string[] }) =>
      recovery(fromProxy({ ...view, credentials }), 'claude-d', NOW, session)
    for (const [model, own, other] of [
      ['claude-fable-5-2', '7d_fable', '7d_opus'],
      ['claude-opus-5-5', '7d_opus', '7d_sonnet'],
      ['claude-sonnet-5-5', '7d_sonnet', '7d_fable'],
    ] as const) {
      for (const unknown of ['5h', '7d', own]) {
        for (const reset of [undefined, '', 'invalid']) {
          const windows = ['5h', '7d', own].map(kind => ({
            kind, label: kind, remaining: 0, reset_at: kind === unknown ? reset : iso(120_000), observed_at: iso(0), stale: false,
          }))
          windows.push({ kind: other, label: other, remaining: 0, reset_at: undefined, observed_at: iso(0), stale: false })
          const c = { ...k, tier: 3, back_at: iso(120_000), windows }
          const session = { model, blocked: ['claude-k'] }
          expect(up([d, c], session)).toBe('')
          expect(up([d, { ...c, back_at: iso(H) }], session)).toBe('')
          const x = { ...k, id: 'claude-x', label: 'x•••', tier: 3, back_at: iso(180_000), windows: [] }
          expect(up([d, c, x], session)).toBe('x••• back in 3m')
          expect(up([d, c], { ...session, blocked: [] })).toBe('k••• back in 2m')
          const recovering = { ...c, windows: windows.map(w => w.kind === unknown ? { ...w, remaining: 0.5 } : w) }
          expect(up([d, recovering], session)).toBe('k••• back in 2m')
        }
      }
    }
  })

  test('a second credential of one account adds no quota to the pool, and is not another account', async () => {
    const [d] = SNAP.providers.claude!.credentials
    const view = { health: 'healthy', credentials: [d!, { ...d!, id: 'claude-d2', same_as: 'claude-d' }] }
    expect(weekly(view)).toMatchObject({ parts: [58] })
    // Neither from the account nor from its second credential is the other one offered.
    expect(switchTargets(view, 'claude-d')).toEqual([])
    const both = { ...SNAP.providers.claude!, credentials: [...SNAP.providers.claude!.credentials, { ...d!, id: 'claude-d2', same_as: 'claude-d' }] }
    expect(otherAccounts(both, 'claude-d2').map(c => c.id)).toEqual(['claude-k'])
  })

  test('the account a new session gets is the one the plugin ranks first for its model', async () => {
    expect(likelyAccount({ ...SNAP, expected: { claude: 'claude-k' } }, 'claude')?.cred.id).toBe('claude-k')
    expect(likelyAccount(SNAP, 'claude')).toBeNull()
    expect(likelyAccount(SNAP, 'codex')).toBe(null)
  })

  test('missing readings are unknown, not empty', async () => {
    const view = SNAP.providers.claude!
    const fresh = { ...view, credentials: view.credentials.map(c => c.id === 'claude-k' ? { ...c, windows: [] } : c) }
    // An account not read yet leaves the whole unknown: its quota could be anything.
    expect(weekly(fresh)).toEqual({ left: null, parts: [58, null], stale: false })
    const off = { ...view, credentials: view.credentials.map(c => c.id === 'claude-k' ? { ...c, disabled: true } : c) }
    expect(weekly(off)).toEqual({ left: 58, parts: [58], stale: false })
    const stale = { ...view, credentials: view.credentials.map(c => ({ ...c, windows: c.windows.map(w => ({ ...w, stale: true })) })) }
    expect(weekly(stale).stale).toBe(true)
  })

  test('the weekly window that limits the model', async () => {
    const cred = SNAP.providers.claude!.credentials[1]!
    const withFable = { ...cred, windows: [...cred.windows, { kind: '7d_fable', label: 'Weekly Fable', remaining: 0.2, observed_at: iso(0), stale: false }] }
    expect(weeklyFor(withFable, 'claude-fable-5-1')?.label).toBe('Weekly Fable')
    expect(weeklyFor(withFable, 'claude-opus-5-5[1m]')?.label).toBe('Weekly')
    expect(weeklyFor(cred, 'claude-fable-5-1')?.kind).toBe('7d')
  })

  test('the model the next turn runs', async () => {
    expect(currentModel('opus[1m]', 'claude-opus-5-5')).toBe('claude-opus-5-5')
    expect(currentModel('sonnet', 'claude-opus-5-5')).toBe('sonnet') // right after /model, before a reply
    expect(currentModel('claude-sonnet-5-5', 'claude-opus-5-5')).toBe('claude-sonnet-5-5')
    expect(currentModel('opus', '')).toBe('opus')
    for (const alias of ['default', 'best', 'opusplan', 'opusplan[1m]', 'Default']) {
      expect(currentModel(alias, 'claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
      expect(currentModel(alias, 'gpt-6.1-sol')).toBe('gpt-6.1-sol')
    }
  })

  test('the next turn moving after a switch', async () => {
    const moved = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, auth_id: 'claude-k', served_auth_id: 'claude-d' } } }
    expect(nextTurnMoves(sessionAccount(moved, 's1'))).toBe(true)
    const settled = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, served_auth_id: 'claude-d' } } }
    expect(nextTurnMoves(sessionAccount(settled, 's1'))).toBe(false)
    expect(nextTurnMoves(sessionAccount(SNAP, 's1'))).toBe(false)
  })

  test('the tiles sit in one row, a row without Accounts, or two rows, by width and height', async () => {
    const shape = (width: number, maxRows: number, working: boolean, quotas = 2, pool = true) => {
      const t = tiling(width, maxRows, working, quotas, pool)
      return t ? `${t.rows.map(r => r.length).join('+')}${t.pool ? ' pool' : ''}` : 'line'
    }
    // Account, two quota windows, Context, Cache, Accounts.
    expect(shape(141, 20, false)).toBe('6 pool')
    expect(shape(140, 20, false)).toBe('5')
    expect(shape(118, 20, false)).toBe('5')
    expect(shape(117, 20, false)).toBe('3+3 pool')
    expect(shape(70, 20, false)).toBe('3+3 pool')
    expect(shape(69, 20, false)).toBe('line')
    expect(shape(100, 6, false)).toBe('line') // two rows of tiles need the height
    expect(shape(200, 2, false)).toBe('line')
    expect(shape(200, 20, true)).toBe('line')
    // A direct login without a 5-hour limit: a tile fewer.
    expect(shape(118, 20, false, 1)).toBe('5 pool')
    expect(shape(117, 20, false, 1)).toBe('4')
    expect(shape(94, 20, false, 1)).toBe('2+3 pool')
    expect(shape(69, 20, false, 1)).toBe('line')
    // A direct login has no Accounts tile.
    expect(shape(118, 20, false, 2, false)).toBe('5')
    expect(shape(117, 20, false, 2, false)).toBe('3+2')
  })

  test('tiles fill the band up to their widest and never overflow it; two rows are one width', async () => {
    for (const width of [118, 141, 153, 160, 213, 400]) {
      const ws = tiling(width, 20, false, 2, true)!.rows[0]!
      expect(ws[0]! >= 24).toBe(true)
      expect(Math.max(...ws) - Math.min(...ws) <= 2).toBe(true)
      expect(spanOf(ws)).toBe(Math.min(width, ws.length * 49 - 1))
    }
    expect(tiling(153, 20, false, 2, true)!.rows).toEqual([[25, 25, 25, 25, 24, 24]])
    expect(tiling(160, 20, false, 2, true)!.rows).toEqual([[26, 26, 26, 26, 26, 25]])
    expect(tiling(141, 20, false, 2, true)!.rows).toEqual([[24, 22, 22, 24, 22, 22]])
    expect(tiling(100, 20, false, 2, true)!.rows).toEqual([[33, 33, 32], [33, 33, 32]])
    expect(tiling(80, 20, false, 1, true)!.rows).toEqual([[40, 39], [26, 26, 26]])
    // No tile grows past 48 columns: both rows stop where the one with fewer tiles does.
    expect(tiling(117, 20, false, 2, false)!.rows).toEqual([[32, 32, 31], [48, 48]])
  })

  test("Fable models are recognized; a direct login's plan lacks a 5-hour limit once its limits are reported without one", async () => {
    expect(['claude-fable-5-2', 'fable', 'claude-fable-5-1[1m]'].map(isFable)).toEqual([true, true, true])
    expect(['claude-opus-5-5', 'sonnet', 'gpt-6.1-sol', ''].map(isFable)).toEqual([false, false, false, false])
    expect(lacksFiveHour([])).toBe(false) // nothing reported yet
    expect(lacksFiveHour([{ kind: 'seven_day', percentUsed: 12 }])).toBe(true)
    expect(lacksFiveHour([{ kind: 'five_hour', percentUsed: 3 }, { kind: 'seven_day', percentUsed: 12 }])).toBe(false)
  })

  test('a session running a fallback says what it runs, what it stands in for and when it returns', () => {
    const route = { provider: 'claude', model: 'claude-opus-5-5', auto: true, from: 'claude-fable-5-2', at: iso(-60_000) }
    const fell = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, model: 'claude-opus-5-5', requested_model: 'claude-fable-5-2', route } } }
    const key = 'fallback:claude-fable-5-2:claude-opus-5-5'
    expect(pickAlert(fell, sessionAccount(fell, 's1'), NOW)).toEqual({
      level: 'info',
      text: 'fable-5-2 used up · on opus-5-5',
      short: 'fable-5-2 used up · on opus-5-5',
      action: 'dismiss',
      key,
    })
    for (const hours of [0, 3]) {
      const configured = { ...fell, config: { ...fell.config, return_after_idle_hours: hours } }
      expect(pickAlert(configured, sessionAccount(configured, 's1'), NOW)?.text)
        .toContain(hours ? 'Return when ready after 3 h idle' : 'Automatic return off')
    }
    const waits = { ...fell, config: { ...fell.config, return_after_idle_hours: 3 } }
    for (const [locale, said] of [['zh-TW', '3\u00a0小時'], ['zh-CN', '3\u00a0小时'], ['ru', '3\u00a0ч']] as const)
      expect(pickAlert(waits, sessionAccount(waits, 's1'), NOW, [], undefined, locale)?.text).toContain(said)
    expect(pickAlert(fell, sessionAccount(fell, 's1'), NOW, [key])).toBe(null)
    // A route the reader set, or one to another provider, is theirs: nothing to tell.
    const chosen = { ...fell, sessions: { s1: { ...fell.sessions.s1!, route: { ...route, auto: false, from: undefined } } } }
    expect(pickAlert(chosen, sessionAccount(chosen, 's1'), NOW)).toBe(null)
  })

  test('a note is dismissed for itself: ok on one never brings another back', () => {
    // A session on a fallback that moved 5 minutes ago and whose retry kept it there 2 minutes ago.
    const route = { provider: 'claude', model: 'claude-opus-5-5', auto: true, from: 'claude-fable-5-2', at: iso(-60_000) }
    const moved = iso(-5 * 60_000)
    const stayed = iso(-2 * 60_000)
    const snap: Snap = {
      ...SNAP,
      sessions: { s1: {
        ...SNAP.sessions.s1!, model: 'claude-opus-5-5', requested_model: 'claude-fable-5-2', route, auth_id: 'claude-k',
        last_switch: { from: 'claude-d', to: 'claude-k', at: moved, kind: 'quota', cause: { reason: 'Weekly Fable quota used up' } },
        retry_outcome: { account: 'claude-k', cause: { kind: 'overloaded', status: 529 }, tries: 1, after_ms: 61_000, cache_read: 400_000, at: stayed },
      } },
    }
    const fallback = 'fallback:claude-fable-5-2:claude-opus-5-5'
    const note = (dismissed?: string[]) => pickAlert(snap, sessionAccount(snap, 's1'), NOW, dismissed)?.short ?? ''
    const [fell, kept, left] = ['fable-5-2 used up · on opus-5-5', 'Stayed on k••• · Retry succeeded', 'Switched d••• → k••• · d••• quota used up']
    expect(note()).toBe(fell)
    expect(note([fallback])).toBe(kept)
    expect(note([fallback, stayed])).toBe(left)
    expect(note([fallback, stayed, moved])).toBe('')
    // In the other order: the notes dismissed before stay dismissed.
    expect(note([moved])).toBe(fell)
    expect(note([moved, fallback])).toBe(kept)
    expect(note([moved, fallback, stayed])).toBe('')
  })

  test('alerts: imminent switch, exhausted provider', async () => {
    expect(pickAlert(SNAP, sessionAccount(SNAP, 's1'), NOW)).toBe(null)
    // An old snapshot is not a row of its own: a read that fails or gives up says why instead.
    const old = { ...SNAP, generated_at: iso(-10 * 60_000) }
    expect(pickAlert(old, sessionAccount(old, 's1'), NOW)).toBe(null)
    // A used-up account often answers a while longer; a disabled one is not offered at all.
    const imminent = (switch_reason: string) => ({ ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, switch_imminent: true, switch_reason, next_auth_id: 'claude-k' } } })
    const usedUp = imminent('weekly quota used up')
    expect(pickAlert(usedUp, sessionAccount(usedUp, 's1'), NOW)?.text).toBe('d••• · Quota used up · Likely next k•••')
    const resting = { ...usedUp, stop: { code: 'all_resting', model: 'claude-opus-5-5', reason: '', qualified: false } }
    expect(pickAlert(resting, sessionAccount(resting, 's1'), NOW)?.text).toContain('All resting · may still start')
    const disabled = imminent('disabled')
    expect(pickAlert(disabled, sessionAccount(disabled, 's1'), NOW)?.text).toBe('d••• · disabled · Likely next k•••')
    const at = iso(-5 * 60_000)
    const used = { ...SNAP.providers.claude!, credentials: SNAP.providers.claude!.credentials.map(c => c.id === 'claude-d' ? { ...c, tier: 3, reason: 'weekly quota used up' } : c) }
    const switched = {
      ...SNAP,
      providers: { claude: used },
      sessions: { s1: { ...SNAP.sessions.s1!, auth_id: 'claude-k', last_switch: { from: 'claude-d', to: 'claude-k', at, kind: 'user' } } },
    }
    // The account's present quota cannot change why the user switched.
    const alert = pickAlert(switched, sessionAccount(switched, 's1'), NOW)
    expect(alert).toEqual({ level: 'info', text: 'Switched d••• → k••• · switched by you', short: 'Switched d••• → k••• · switched by you', action: 'dismiss', key: at })
    expect(pickAlert(switched, sessionAccount(switched, 's1'), NOW, [at])).toBe(null)
    const later = { ...switched, generated_at: iso(20 * 60_000) }
    expect(pickAlert(later, sessionAccount(later, 's1'), NOW + 20 * 60_000)).toBe(null)
  })

  test("the switch list leaves out accounts that cannot serve the session's model, and says why", async () => {
    const view = SNAP.providers.claude!
    expect(switchTargets(view, 'claude-d').map(c => c.id)).toEqual(['claude-k'])
    // k's own Opus quota is used up: it cannot take an Opus session, whatever its weekly reading.
    expect(switchTargets(view, 'claude-d', ['claude-k'])).toEqual([])
    const k = {
      ...view.credentials[1]!,
      windows: [...view.credentials[1]!.windows, { kind: '7d_opus', label: 'Weekly Opus', remaining: 0, reset_at: iso(30 * H), observed_at: iso(-60_000), stale: false }],
    }
    expect(cannotTake(k, 'claude-opus-5-5', NOW)).toBe('k••• back in 1d 6h')
    expect(cannotTake(view.credentials[1]!, 'claude-opus-5-5', NOW)).toBe('k••• unavailable')
    expect(cannotTake({ ...k, disabled: true }, 'claude-opus-5-5', NOW)).toBe('k••• disabled')
    // One that is off says so first: its quota coming back does not turn it on.
    const until = new Date(2026, 11, 25, 15, 59, 30).toISOString()
    expect(cannotTake({ ...k, use: 'off' }, 'claude-opus-5-5', NOW)).toBe('k••• not used for now')
    expect(cannotTake({ ...k, use: 'off', use_until: until }, 'claude-opus-5-5', NOW)).toMatch(/^k••• not used for now, back Dec 25\D+16:00$/)
    expect(cannotTake({ ...k, use: 'off', disabled: true }, 'claude-opus-5-5', NOW)).toBe('k••• disabled')
    expect(cannotTake({ ...k, use: 'new' }, 'claude-opus-5-5', NOW)).toBe('k••• new, not used yet')
    expect(cannotTake({ ...k, use: 'filling' }, 'claude-opus-5-5', NOW)).toBe('k••• back in 1d 6h')
    // One that may serve this session and cannot says what stops it, not that it is off.
    expect(cannotTake({ ...k, use: 'off' }, 'claude-opus-5-5', NOW, 'en', { blocked: ['claude-k'] })).toBe('k••• not used for now')
    expect(cannotTake({ ...k, use: 'off' }, 'claude-opus-5-5', NOW, 'en', { blocked: [] })).toBe('k••• back in 1d 6h')
  })

  test('a time is said up to the minute, with the day when it is another', () => {
    const noon = new Date(2026, 11, 23, 12, 0).getTime()
    const friday = new Date(2026, 11, 25, 15, 59, 30).getTime()
    expect(localDeadline(new Date(2026, 11, 23, 14, 29, 30).getTime(), noon, 'en')).toBe('14:30')
    // How a day and a time are joined is the runtime's.
    expect(localDeadline(friday, noon, 'en')).toMatch(/^Dec 25\D+16:00$/)
    expect(localDeadline(friday, noon, 'zh-TW')).toMatch(/^12月25日\D*16:00$/)
    expect(localDeadline(friday, noon, 'zh-CN')).toMatch(/^12月25日\D*16:00$/)
    expect(localDeadline(friday, noon, 'ru')).toMatch(/^25 дек\D+16:00$/)
  })

  test('an account is in use by the four values that say so, or by none', () => {
    const view = SNAP.providers.claude!
    const d = view.credentials[0]!
    for (const [use, used] of [[undefined, true], ['on', true], ['lent', true], ['filling', true], ['off', false], ['new', false], ['another day', false]] as const) {
      expect(inUse({ ...d, use }), String(use)).toBe(used)
      expect(standing(view, { ...d, use }) !== 'not used', String(use)).toBe(used)
    }
    // A time that has passed is not said.
    expect(standingText(view, { ...d, use: 'off', use_until: iso(-H) }, NOW)).toBe('not used for now')
    expect(standingText(view, { ...d, use: 'another day' }, NOW)).toBe('not used for now')
  })

  test('the weekly mean and the count are of the accounts in use', () => {
    const [d, k] = SNAP.providers.claude!.credentials
    const view = (uses: (string | undefined)[], in_use: number, limited = true): SnapProvider => ({
      health: 'healthy', choice: { limited, when_used_up: 'stop', in_use, total: 3 },
      credentials: [{ ...d!, plan: 'Pro' }, { ...k!, plan: 'Pro' }, { ...k!, id: 'claude-m', label: 'm•••', plan: 'Pro' }].map((c, i) => ({ ...c, use: uses[i] })),
    })
    for (const third of ['off', 'new'] as const) {
      expect(weekly(view(['on', 'on', third], 2)), third).toEqual({ left: 75.5, parts: [58, 93], stale: false })
      expect(choiceText(view(['on', 'on', third], 2)), third).toBe('2 of 3 accounts in use')
    }
    for (const second of ['lent', 'filling'] as const) expect(weekly(view(['on', second, 'off'], 2)).parts, second).toEqual([58, 93])
    expect(weekly(view(['on', 'off', 'off'], 1))).toEqual({ left: 58, parts: [58], stale: false })
    expect(choiceText(view(['on', 'off', 'off'], 1))).toBe('Only d••• is used')
    expect(weekly(view(['off', 'new', 'off'], 0))).toEqual({ left: null, parts: [], stale: false })
    expect(choiceText(view(['off', 'new', 'off'], 0))).toBe('0 of 3 accounts in use')
    expect(choiceText(view([undefined, undefined, undefined], 3, false))).toBe('')
    expect(choiceText(SNAP.providers.claude!)).toBe('')
    // One that is off and serves the session for the others counts too, never a new one or beyond them all.
    const model = view(['on', 'off', 'off'], 1)
    expect(choiceText(model, 'en', { blocked: ['claude-k'] })).toBe('2 of 3 accounts in use')
    expect(weekly(model, { blocked: ['claude-k'] }).parts).toEqual([58, 93])
    expect(choiceText(model, 'en', { blocked: ['claude-k', 'claude-m'] })).toBe('Only d••• is used')
    expect(choiceText(model, 'en', {})).toBe('3 of 3 accounts in use')
    expect(choiceText(view(['on', 'off', 'off'], 3), 'en', {})).toBe('3 of 3 accounts in use')
    expect(choiceText(view(['off', 'new', 'off'], 0), 'en', { blocked: ['claude-m'] })).toBe('Only d••• is used')
    // Two sign-ins of one account that takes over count once, and not where the account is in use already.
    const twice = (uses: string[], in_use: number) => {
      const v = view(uses, in_use)
      return choiceText({ ...v, credentials: v.credentials.map(c => c.id === 'claude-m' ? { ...c, same_as: 'claude-k' } : c) }, 'en', {})
    }
    expect(twice(['on', 'off', 'off'], 1)).toBe('2 of 3 accounts in use')
    expect(twice(['on', 'on', 'off'], 2)).toBe('2 of 3 accounts in use')
  })

  test('two sign-ins of one account hold one seat, whichever is in use', () => {
    const [d, k] = SNAP.providers.claude!.credentials
    const parts = (...uses: string[]) => weekly({
      health: 'healthy',
      credentials: [d!, { ...k!, same_as: d!.id }, { ...k!, id: 'claude-m', same_as: d!.id }].map((c, i) => ({ ...c, plan: 'Pro', use: uses[i] })),
    }).parts
    expect(parts('on', 'on', 'on')).toEqual([58])
    expect(parts('off', 'on', 'on')).toEqual([93])
    expect(parts('off', 'off', 'on')).toEqual([93])
    expect(parts('off', 'off', 'off')).toEqual([])
  })

  test('an account that is off is not left out of a session it still serves', () => {
    const d = SNAP.providers.claude!.credentials[0]!
    const view: SnapProvider = { health: 'healthy', credentials: [d], choice: { limited: true, when_used_up: 'fill_in', in_use: 1, total: 2 } }
    const says = (use: string, blocked?: string[], of = view, disabled = false) => {
      const c = { ...d, use, disabled }
      return [standing(of, c, blocked && { blocked }), standingText(of, c, NOW, 'en', blocked && { blocked })]
    }
    expect(says('off')).toEqual(['not used', 'not used for now'])
    expect(says('off', [d.id])).toEqual(['not used', 'not used for now'])
    expect(says('off', [])).toEqual(['taking over', 'taking over for now'])
    // A new or a disabled one never takes over.
    expect(says('new', [])).toEqual(['not used', 'new, not used yet'])
    expect(says('off', [], view, true)).toEqual(['not used', 'disabled'])
    expect(says('filling', [])).toEqual(['taking over', 'taking over for now'])
    expect(says('on', [])).toEqual(['in use', ''])
    expect(says('lent', [], { ...view, choice: undefined })).toEqual(['in use', ''])
  })

  test('a meter without a reading says whether the account has no such window', async () => {
    const d = SNAP.providers.claude!.credentials[0]!
    expect(missingText({ ...d, windows: [d.windows[1]!], absent: ['5h'] }, '5h')).toBe('no such limit')
    expect(missingText({ ...d, windows: [d.windows[1]!] }, '5h')).toBe('not reported yet')
    expect(missingText({ ...d, windows: [] }, '5h')).toBe('after the first reply')
    expect(missingText(undefined, '7d')).toBe('after the first reply')
  })

  test('snapshot parsing rejects other schemas and junk', async () => {
    expect(parseSnap(JSON.stringify(SNAP))?.sequence).toBe(7)
    expect(parseSnap('{"schema_version":2,"sequence":1}')).toBe(null)
    expect(parseSnap('{"schema_version":1,"sequence":1}')).toBe(null)
    expect(parseSnap(JSON.stringify({ ...SNAP, providers: { claude: { health: 'healthy' } } }))).toBe(null)
    expect(parseSnap('{not json')).toBe(null)
    // A field of the choice of the wrong type is left out, and the rest shows.
    const [d, k] = SNAP.providers.claude!.credentials
    const read = (choice: unknown, use: unknown, use_until: unknown, unread: unknown, account: unknown) => {
      const snap = parseSnap(JSON.stringify({
        ...SNAP, accounts_unread: unread, stop: { code: 'used_up', reason: '', provider: 'claude', model: 'claude-opus-5-5', qualified: true, account },
        providers: { claude: { health: 'healthy', choice, credentials: [{ ...d, use, use_until }, k] } },
      }))!
      const { claude } = snap.providers
      return [claude!.choice, claude!.credentials[0]!.use, claude!.credentials[0]!.use_until, snap.accounts_unread, snap.stop!.account, claude!.credentials.length]
    }
    const choice = { limited: true, when_used_up: 'stop', in_use: 1, total: 2 }
    expect(read(choice, 'off', iso(H), true, 'claude-d')).toEqual([choice, 'off', iso(H), true, 'claude-d', 2])
    expect(read('two', 1, 'Friday', 'yes', 7)).toEqual([undefined, undefined, undefined, undefined, undefined, 2])
    for (const wrong of [null, [], { ...choice, limited: 'yes' }, { ...choice, in_use: -1 }, { ...choice, in_use: 3 }, { ...choice, total: '2' }, { limited: true }]) {
      expect(read(wrong, null, 5, 1, null), JSON.stringify(wrong)).toEqual([undefined, undefined, undefined, undefined, undefined, 2])
    }
  })

  test('a repository is named by its git remote, the same on every device', async () => {
    expect(repoOf('git@github.com:kuan0808/cliproxy-kit.git')).toBe('github.com/kuan0808/cliproxy-kit')
    expect(repoOf('https://x-access-token:secret@GitHub.com/kuan0808/cliproxy-kit')).toBe('github.com/kuan0808/cliproxy-kit')
    expect(repoOf('ssh://git@git.example.com:2222/team/app.git')).toBe('git.example.com/team/app')
    expect(repoOf('/srv/git/app.git')).toBe('')
    // A path of this machine names no repository the same everywhere.
    for (const local of ['../origin.git', 'file:///srv/git/app.git', 'C:\\repos\\app.git', 'C:/repos/app.git']) expect(repoOf(local)).toBe('')
    expect(repoOf('work:team/app.git')).toBe('work/team/app') // an ssh alias
    expect(repoOf('git@x:team/app.git')).toBe('x/team/app')
    expect(repoOf('git@host:./team/app.git')).toBe('host/team/app')
    expect(repoOf(null)).toBe('')
  })

  test("the proxy's /band answer, or why there is none", async () => {
    expect(readBand(200, JSON.stringify(SNAP)).snap?.sequence).toBe(7)
    expect(readBand(401, '{"error":"a client key the proxy accepted in the last week is required"}').error).toEqual({ kind: 'status', status: 401 })
    expect(readBand(200, '<html>').error).toEqual({ kind: 'body' })
    expect(bandErrorText({ kind: 'status', status: 401 })).toBe('Send a message, or check sign-in')
    expect(bandErrorText({ kind: 'status', status: 404 })).toBe('Enable Quota Pilot')
    expect(bandErrorText({ kind: 'status', status: 502 })).toBe('Connection failed · Retry')
    expect(bandErrorText({ kind: 'body' })).toBe('Waiting for a fresh reading')
    expect(bandErrorText({ kind: 'network' })).toBe('Connection failed · Retry')
  })

  test('pending commands settle by acknowledgement, restart or time', async () => {
    const sent = (id: string, at = NOW): Pending => ({ id, text: `Switch to ${id}`, boot: 'b1', at })
    const ack = (command_id: string, status: string, reason?: string) => ({ command_id, status, reason, at: iso(0) })
    // Waiting, and nothing has answered yet.
    expect(settlePending([sent('a')], SNAP, NOW + 30_000)).toEqual({ left: [sent('a')], notice: null })
    expect(settlePending([sent('a')], { ...SNAP, acks: [ack('a', 'applied')] }, NOW)).toEqual({ left: [], notice: { text: 'Switch to a: done', isError: false, lifeMs: 5_000 } })
    expect(settlePending([sent('a'), sent('b')], { ...SNAP, acks: [ack('a', 'rejected', 'unknown account')] }, NOW))
      .toEqual({ left: [sent('b')], notice: { text: 'Switch to a · Not applied', isError: true } })
    // A new run of the proxy cannot acknowledge what the last one was sent; its own rejection still wins.
    const restarted = { ...SNAP, boot_id: 'b2' }
    expect(settlePending([sent('a')], restarted, NOW)).toEqual({ left: [], notice: { text: 'Switch to a: the proxy restarted before confirming it', isError: true } })
    expect(settlePending([sent('a')], { ...restarted, acks: [ack('a', 'rejected', 'proxy restarted since the command was written')] }, NOW).notice?.text)
      .toBe('Switch to a: the proxy restarted before confirming it')
    // Unanswered for a minute, with or without a snapshot.
    for (const snap of [SNAP, null]) {
      expect(settlePending([sent('a')], snap, NOW + 61_000)).toEqual({ left: [], notice: { text: 'Switch to a · Unconfirmed. Check again.', isError: true } })
      // Every language names the account the unanswered move was for.
      expect(settlePending([{ ...sent('a'), locale: 'zh-TW', text: '切換至 a' }], snap, NOW + 61_000).notice?.text).toBe('切換至 a · 尚未確認，請重新確認')
    }
  })
})

describe('models', () => {
  test('the newest model of each line, newest first', async () => {
    expect(latestModels(MODELS, 'codex')).toEqual(['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna'])
    expect(latestModels(MODELS, 'claude')).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1'])
    expect(latestModels(MODELS, 'kimi')).toEqual([])
    expect(parseModels(JSON.stringify({ data: [{ id: 'gpt-6-sol', owned_by: 'openai', created: 1 }, { nope: 1 }] }))).toEqual([{ id: 'gpt-6-sol', owned_by: 'openai', created: 1 }])
    expect(parseModels('not json')).toBe(null)
  })

  test("the provider of a model, Claude Code's aliases included", async () => {
    for (const model of ['claude-opus-5-5', 'claude-opus-5-5[1m]', 'opus', 'opus[1m]', 'sonnet', 'sonnet[1m]', 'haiku', 'fable', 'opusplan', 'default', 'best']) {
      expect(providerOfModel(model)).toBe('claude')
    }
    expect(providerOfModel('gpt-6.1-sol')).toBe('codex')
    expect(providerOfModel('codex-auto-review')).toBe('codex')
    expect(providerOfModel('kimi-k2')).toBe('')
    expect(providerOfModel('defaults')).toBe('')
  })
})


describe('a quota window', () => {
  // The Ledger's names, and the ones scripts/test_quota_session.py and test_quota_statusline.py
  // hold the terminal command and the Codex footer to.
  for (const [locale, names] of Object.entries(windowNames)) {
    test(`is named as every surface names it in ${locale}`, () => {
      expect(Object.fromEntries(Object.keys(names).map(kind => [kind, windowName(kind, locale as Locale)]))).toEqual(names)
    })
  }
})

describe('the words the band and quota-session both say', () => {
  for (const [n, locale] of (['zh-TW', 'zh-CN', 'ru'] as const).entries()) {
    test(`are the approved ones in ${locale}`, () => {
      const t = translate(locale)
      const said = Object.keys(sharedWords).map(en => [en, t(en as Parameters<Translate>[0], '{0}', '{1}')])
      expect(said).toEqual(Object.entries(sharedWords).map(([en, others]) => [en, others[n]]))
    })
  }
})

describe('the main step', () => {
  test('every content chunk moves its last content time; the engine\'s items never do', () => {
    const step = { turnId: 't1', index: 0, startedAt: NOW, contentAt: 0 }
    expect(stepAfter(step, { kind: 'engine' }, NOW + 20_000)).toBe(step)
    expect(stepAfter(step, { kind: 'stop' }, NOW + 20_000)).toBe(step)
    const answered = stepAfter(step, { kind: 'text' }, NOW + 20_000)
    expect(answered?.contentAt).toBe(NOW + 20_000)
    expect(stepAfter(answered, { kind: 'thinking' }, NOW + 20_500)?.contentAt).toBe(NOW + 20_500)
    expect(stepAfter(answered, { kind: 'tool' }, NOW + 21_000)?.contentAt).toBe(NOW + 21_000)
    expect(stepAfter(null, { kind: 'text' }, NOW)).toBe(null)
  })
})
