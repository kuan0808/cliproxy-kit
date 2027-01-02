import { describe, expect, test } from 'claude-code/testing'

import {
  bandErrorText,
  cacheState,
  fmtDuration,
  fmtTokens,
  latestModels,
  isFable,
  lacksFiveHour,
  parseModels,
  likelyAccount,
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
  choiceText,
  inUse,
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
import { recoveryAt } from '../hooks/glance'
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
  test('durations and tokens', async () => {
    expect(fmtDuration(3 * H + 20 * 60_000)).toBe('3h 20m')
    expect(fmtDuration(27 * H)).toBe('1d 3h')
    expect(fmtDuration(52 * 60_000)).toBe('52m')
    expect(fmtDuration(59 * 60_000 + 58_000)).toBe('1h')
    expect(fmtDuration(2 * H - 10_000)).toBe('2h')
    expect(fmtTokens(412_345)).toBe('412k')
    expect(fmtTokens(1_234_567)).toBe('1.2M')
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
    expect(coldTurn(WARM, sessionAccount(moved, 's1'), 'claude-opus-5-5', NOW)).toMatchObject({
      reason: 'moved', tokens: 412_000,
    })
    expect(coldTurn(WARM, acct, 'sonnet', NOW)?.reason).toBe('model')
    const late = coldTurn({ ...WARM, lastAt: NOW - 2 * H }, acct, 'claude-opus-5-5', NOW)
    expect(late?.reason).toBe('expired')
    // One cold spell keeps its key until the next reply.
    expect(coldTurn({ ...WARM, lastAt: NOW - 2 * H }, acct, 'claude-opus-5-5', NOW + 60_000)?.key).toBe(late?.key)
    // A move off an account that rests or gave no answer is as cold; for any other reason the question before a move tells the cost.
    const leaves = (switch_reason: string, next_auth_id?: string) => {
      const snap = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, switch_imminent: true, switch_reason, next_auth_id } } }
      return coldTurn(WARM, sessionAccount(snap, 's1'), 'claude-opus-5-5', NOW)
    }
    for (const reason of ['resting after 2 failures', 'got no answer']) {
      expect(leaves(reason, 'claude-k'), reason).toMatchObject({ reason: 'moved', tokens: 412_000 })
      expect(leaves(reason), reason).toBeNull()
    }
    for (const reason of ['weekly quota used up', 'disabled', 'not in use']) expect(leaves(reason, 'claude-k'), reason).toBeNull()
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
  const weekly = (view: SnapProvider) => {
    const { parts, stale } = pooled(view)
    return { parts: parts.map(p => p === null ? null : Number(p.toFixed(3))), stale }
  }
  test('weekly parts preserve separate plans and unknown balances', async () => {
    const view = SNAP.providers.claude!
    expect(weekly(view)).toEqual({ parts: [58, 93], stale: false })
    const seats = view.credentials.map(c => ({ ...c, plan: 'Pro' }))
    expect(weekly({ ...view, credentials: seats })).toEqual({ parts: [58, 93], stale: false })
    seats[1]!.windows = seats[1]!.windows.map(w => w.kind === '7d' ? { ...w, coverage: 'confirming' } : w)
    expect(weekly({ ...view, credentials: seats })).toEqual({ parts: [58, null], stale: false })
    const [a, b] = view.credentials
    expect(weekly({ ...view, credentials: [a!, { ...b!, absent: ['7d'], windows: [] }] }).parts).toEqual([58])
  })

  test('a blocked account waits for every exhausted applicable window and any later account recovery', () => {
    const view = SNAP.providers.claude!
    const k = view.credentials[1]!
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
        expect(recoveryAt(c, model, NOW)).toBe(NOW + 50 * H)
        expect(recoveryAt({ ...c, back_at: iso(60 * H) }, model, NOW)).toBe(NOW + 60 * H)
        expect(recoveryAt({ ...c, rest: { until: iso(61 * H), moments: 2 } }, model, NOW)).toBe(NOW + 61 * H)
      }
    }
    const c = { ...k, tier: 3, windows: [
      { kind: '5h', label: '5-hour', remaining: 0, reset_at: iso(2 * H), observed_at: iso(0), stale: false },
      { kind: '7d', label: 'Weekly', remaining: 0.5, reset_at: iso(98 * H), observed_at: iso(0), stale: false },
      { kind: '7d_fable', label: 'Weekly Fable', remaining: 0, reset_at: iso(50 * H), observed_at: iso(0), stale: false },
    ] }
    expect(recoveryAt(c, 'gpt-6-sol', NOW)).toBe(NOW + 2 * H)
  })

  test('an unknown exhausted reset prevents a recovery time for that account', () => {
    const view = SNAP.providers.claude!
    const k = view.credentials[1]!
    // Every case as the proxy sends it, through the snapshot's reader.
    for (const [model, own, other] of [
      ['claude-fable-5-2', '7d_fable', '7d_opus'],
      ['claude-opus-5-5', '7d_opus', '7d_sonnet'],
      ['claude-sonnet-5-5', '7d_sonnet', '7d_fable'],
    ] as const) {
      for (const unknown of ['5h', '7d', own]) {
        for (const reset of [undefined, '', 'invalid', iso(-H)]) {
          const windows = ['5h', '7d', own].map(kind => ({
            kind, label: kind, remaining: 0, reset_at: kind === unknown ? reset : iso(120_000), observed_at: iso(0), stale: false,
          }))
          windows.push({ kind: other, label: other, remaining: 0, reset_at: undefined, observed_at: iso(0), stale: false })
          const c = { ...k, tier: 3, back_at: iso(120_000), windows }
          const read = fromProxy({ ...view, credentials: [c] }).credentials[0]!
          expect(recoveryAt(read, model, NOW)).toBe(0)
          expect(recoveryAt({ ...read, back_at: iso(H) }, model, NOW)).toBe(0)
          const recovering = { ...read, windows: read.windows.map(w => w.kind === unknown ? { ...w, remaining: 0.5 } : w) }
          expect(recoveryAt(recovering, model, NOW)).toBe(NOW + 120_000)
        }
      }
    }
  })

  test('a limit with quota left, old, unconfirmed or unread, does not hide when a spent one returns', () => {
    const view = SNAP.providers.claude!
    const k = view.credentials[1]!
    const back = NOW + 48 * H
    const limit = (kind: string, more: object) =>
      ({ kind, label: kind, remaining: 0, reset_at: iso(48 * H), observed_at: iso(0), stale: false, ...more })
    const account = (windows: object[], more = {}) => fromProxy({ ...view, credentials: [
      { ...k, tier: 3, unavailable: true, back_at: iso(48 * H), windows, ...more },
    ] } as SnapProvider).credentials[0]!
    const week = limit('7d', {})
    const model = 'claude-opus-5-5'
    const confirming = { remaining: 0.2, since: iso(-60_000) }
    // The reset of the 5-hour limit has passed and it was not read again yet.
    const old = limit('5h', { remaining: 1, reset_at: undefined, stale: true })
    expect(recoveryAt(account([old, week], { stale_coverage: true }), model, NOW)).toBe(back)
    expect(recoveryAt(account([limit('5h', { remaining: 0.9, confirming }), week], { incomplete: true }), model, NOW)).toBe(back)
    expect(recoveryAt(account([week], { incomplete: true }), model, NOW)).toBe(back)
    // A spent limit whose reset is not known still leaves the time out, of whatever length it is.
    for (const kind of ['5h', '30d', '5h#secondary']) {
      for (const unsure of [{ stale: true }, { confirming }, { reset_at: undefined }])
        expect(recoveryAt(account([limit(kind, unsure), week], { limiting_window: '7d' }), model, NOW)).toBe(0)
    }
    expect(recoveryAt(account([limit('30d', { reset_at: iso(90 * H) }), week], { limiting_window: '7d' }), model, NOW)).toBe(NOW + 90 * H)
    // A limit of another model, or one that names no model, does not count.
    for (const kind of ['7d_fable', '7d@astra'])
      expect(recoveryAt(account([limit(kind, { reset_at: undefined }), week]), model, NOW)).toBe(back)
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
    expect(weekly(fresh)).toEqual({ parts: [58, null], stale: false })
    const off = { ...view, credentials: view.credentials.map(c => c.id === 'claude-k' ? { ...c, disabled: true } : c) }
    expect(weekly(off)).toEqual({ parts: [58], stale: false })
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
      text: 'Fable 5.2 used up · on Opus 5.5',
      short: 'Fable 5.2 used up · on Opus 5.5',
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
    const [fell, kept, left] = ['Fable 5.2 used up · on Opus 5.5', 'Stayed on k••• · Retry succeeded', 'Switched d••• → k••• · d••• quota used up']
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
    const k = view.credentials[1]!
    const until = new Date(2026, 11, 25, 15, 59, 30).toISOString()
    expect(standingText(view, { ...k, use: 'off' }, NOW)).toBe('not used for now')
    expect(standingText(view, { ...k, use: 'off', use_until: until }, NOW)).toBe('not used for now, back 12/25 16:00')
    expect(standingText(view, { ...k, use: 'off', disabled: true }, NOW)).toBe('disabled')
    expect(standingText(view, { ...k, use: 'new' }, NOW)).toBe('new, not used yet')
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
      expect(standingText(view, { ...d, use }, NOW) === '', String(use)).toBe(used)
    }
    // A time that has passed is not said.
    expect(standingText(view, { ...d, use: 'off', use_until: iso(-H) }, NOW)).toBe('not used for now')
    expect(standingText(view, { ...d, use: 'another day' }, NOW)).toBe('not used for now')
  })

  test('the weekly readings and the count are of the accounts in use', () => {
    const [d, k] = SNAP.providers.claude!.credentials
    const view = (uses: (string | undefined)[], in_use: number, limited = true): SnapProvider => ({
      health: 'healthy', choice: { limited, when_used_up: 'stop', in_use, total: 3 },
      credentials: [{ ...d!, plan: 'Pro' }, { ...k!, plan: 'Pro' }, { ...k!, id: 'claude-m', label: 'm•••', plan: 'Pro' }].map((c, i) => ({ ...c, use: uses[i] })),
    })
    for (const third of ['off', 'new'] as const) {
      expect(weekly(view(['on', 'on', third], 2)), third).toEqual({ parts: [58, 93], stale: false })
      expect(choiceText(view(['on', 'on', third], 2)), third).toBe('2 of 3 accounts in use')
    }
    for (const second of ['lent', 'filling'] as const) expect(weekly(view(['on', second, 'off'], 2)).parts, second).toEqual([58, 93])
    expect(weekly(view(['on', 'off', 'off'], 1))).toEqual({ parts: [58], stale: false })
    expect(choiceText(view(['on', 'off', 'off'], 1))).toBe('Only d••• is used')
    expect(weekly(view(['off', 'new', 'off'], 0))).toEqual({ parts: [], stale: false })
    expect(choiceText(view(['off', 'new', 'off'], 0))).toBe('0 of 3 accounts in use')
    // Every account is disabled on the proxy, so there is none to count.
    expect(choiceText({ ...view(['on', 'off', 'off'], 0), choice: { limited: true, in_use: 0, total: 0 } })).toBe('')
    expect(choiceText(view([undefined, undefined, undefined], 3, false))).toBe('')
    expect(choiceText(SNAP.providers.claude!)).toBe('')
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

  test('an account that takes over says so only while another is left out', () => {
    const d = SNAP.providers.claude!.credentials[0]!
    const view: SnapProvider = { health: 'healthy', credentials: [d], choice: { limited: true, when_used_up: 'others', in_use: 1, total: 2 } }
    const says = (use: string, of = view, disabled = false) => standingText(of, { ...d, use, disabled }, NOW)
    expect(says('lent')).toBe('taking over for now')
    expect(says('filling')).toBe('taking over for now')
    expect(says('on')).toBe('')
    expect(says('off')).toBe('not used for now')
    expect(says('new')).toBe('new, not used yet')
    expect(says('off', view, true)).toBe('disabled')
    expect(says('lent', view, true)).toBe('')
    expect(says('lent', { ...view, choice: undefined })).toBe('')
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
