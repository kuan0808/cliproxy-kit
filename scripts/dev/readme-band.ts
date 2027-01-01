// Mounted by readme-pictures.ts in a copy of the band: prints what a terminal of 103 columns draws, in
// both languages, for a warm session and for one before a cold turn with its switch menu open.
import { mock, test } from 'claude-code/testing'
import type { Snap } from '../types'

const NOW = Date.parse('2026-10-04T12:00:00Z')
const MIN = 60_000
const H = 60 * MIN
const iso = (ms: number) => new Date(NOW + ms).toISOString()

const account = (id: string, label: string, order: number, fiveHour: number, week: number, weekEnds: number) => ({
  id, auth_index: String(order), label, plan: 'Max 20x', order, tier: 1, reason: 'weekly quota resets soonest',
  sessions: order === 1 ? 2 : 0, limiting_window: '7d',
  windows: [
    { kind: '5h', label: '5-hour', remaining: fiveHour, reset_at: iso(3 * H + 18 * MIN), observed_at: iso(68 * MIN), stale: false },
    { kind: '7d', label: 'Weekly', remaining: week, reset_at: iso(70 * MIN + weekEnds), observed_at: iso(68 * MIN), stale: false },
  ],
})
const SNAP = {
  schema_version: 1, boot_id: 'b1', expected: { claude: 'claude-a' }, sequence: 7, generated_at: iso(-5_000),
  config: {
    fallback_map: { 'claude:*': [{ provider: 'codex', model: 'gpt-6-sol', mode: 'ask', offer: 'offered' }] },
    transfer: 'suggest', min_five_hour_left_percent: 10, idle_poll_minutes: 10,
  },
  providers: {
    claude: {
      health: 'healthy',
      credentials: [
        account('claude-a', 'a•••', 1, 0.63, 0.76, 58 * H),
        account('claude-c', 'c•••', 2, 0.43, 0.19, 98 * H),
        account('claude-b', 'b•••', 3, 0.59, 0.66, 125 * H),
      ],
    },
    codex: {
      health: 'healthy',
      credentials: [{ id: 'codex-x', auth_index: '4', label: 'x•••', order: 1, tier: 1, reason: 'weekly quota resets soonest', sessions: 0, windows: [] }],
    },
  },
  sessions: {
    s1: {
      provider: 'claude', model: 'claude-opus-5-5', auth_id: 'claude-a', auth_label: 'a•••',
      binding_reason: 'weekly quota resets soonest', switch_imminent: false, takeover: 'claude-c',
      totals: { input: 0, output: 0, cache_read: 0, cache_creation: 0 },
      last: { input: 10, output: 5, cache_read: 115_000, cache_creation: 2_000 }, last_seen: iso(-10_000),
    },
  },
  acks: [],
  context_lengths: { 'claude-opus-5-5': 1_000_000, 'gpt-6-sol': 272_000 },
} as Snap
const MODELS = [
  { id: 'gpt-6.3-astra', owned_by: 'openai', created: 3 },
  { id: 'gpt-6.2-sol', owned_by: 'openai', created: 2 },
]

for (const lang of ['en', 'zh-TW']) for (const state of ['band', 'buttons']) {
  test(`readme ${lang} ${state}`, { timeoutMs: 120_000 }, async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const env: Record<string, string> = {
      HOME: '/fixture', ANTHROPIC_AUTH_TOKEN: 'sk-made-up', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      CLAUDE_CODE_PROMPT_CACHE_TTL: '1h', LANG: lang === 'en' ? 'en_US.UTF-8' : 'zh_TW.UTF-8',
    }
    on('env.get', (_$, e) => ({ value: env[e.name] }))
    on('session.id', () => ({ value: 's1' }))
    on('session.surfaces', () => ({ value: ['terminal'] }) as never)
    on('session.model', () => ({ value: 'opus[1m]' }))
    on('session.cwd', () => ({ value: '/fixture' }))
    on('session.root', () => ({ value: '/fixture' }))
    on('session.repo', () => ({ value: null }))
    on('session.usage', () => ({
      value: { startedAt: NOW - H, context: { tokens: 117_000, window: 1_000_000, percent: 11.7 }, rateLimits: [], cost: { usd: 1 } },
    }) as never)
    on('session.start', () => ({ cwd: '/fixture' }))
    on('command.register', (_$, e) => ({ value: { command: e.name } }))
    on('process.run', () => ({
      value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }))
    on('http.fetch', (_$, e) => {
      const body = e.url.endsWith('/band') ? { ...SNAP, generated_at: new Date(clock.now()).toISOString() } : { data: MODELS }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } }
    })
    on('turn.start', (_$, e) => ({ turnId: e.turnId }))
    on('turn.step', async function* (_$, e) {
      const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 115_000, cache_creation_input_tokens: 2_000 }
      return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage } as never
    })
    on('turn.complete', (_$, e) => ({ text: e.answer }))
    on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))

    await $.session.start({ cwd: '/fixture', surface: 'terminal', isInteractive: true } as never)
    await $.turn.start({ text: 'go on', turnId: 't1' } as never)
    for await (const chunk of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5' } as never)) void chunk
    await $.turn.complete({ turnId: 't1', answer: 'Done.', durationMs: 1, isAborted: false, reason: 'answer' } as never)
    if (state === 'buttons') for (let m = 0; m < 70; m++) await clock.advance(MIN)
    const ui = await $.ui.mount({
      plugin: 'quota-band', surface: 'terminal', component: 'AbovePrompt',
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 103, scroll: { offset: 0, bodyRows: 20 }, view: {} },
    })
    if (state === 'buttons') await ui.press({ key: 'switch' })
    console.log(`drawn ${lang} ${state} ${JSON.stringify(await ui.drawn())}`)
    await ui.unmount()
  })
}
