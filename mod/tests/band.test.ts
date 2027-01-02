import { describe, expect, mock, test as kitTest } from 'claude-code/testing'
import type { EngineInterface, On, OpEventResult, RenderElement, RenderInput } from 'claude-code'
import type { Engine, FoundElement, MockClock, TestBody, TestOptions } from 'claude-code/testing'

/**
 * Every test may take a while on a loaded machine: the band refreshes on a 10-second clock, which
 * some tests run for hours. One that runs 6 seconds idle took 25 under a load average near 600.
 */
const test = (name: string, a: TestOptions | TestBody, b?: TestBody) =>
  typeof a === 'function' ? kitTest(name, { timeoutMs: 120_000 }, a) : kitTest(name, { timeoutMs: 120_000, ...a }, b!)

import type { BandError, Move, SessionInfo, Snap, SnapCred, SnapSwitch, SnapWindow, UiState } from '../types'
import { cells, duration } from '../hooks/copy'
import { C, parseSnap, settingsOf, stepAfter, stepClock } from '../hooks/logic'
import { quotaPane } from '../hooks/quota-pane'
import { cellBar, terminalBand } from '../hooks/terminal'
import { desktopBand } from '../hooks/desktop'
import { foldedReadings, tiles } from '../hooks/glance'
import { bandFacts, nextTurn } from '../hooks/view'
import { W } from '../hooks/wording'
import { moves, rows } from './wording-cases'

const NOW = Date.parse('2026-10-04T12:00:00Z')
const iso = (ms: number) => new Date(NOW + ms).toISOString()
const H = 3_600_000
/** Between a number and its unit, so a line never breaks there. */
const NB = '\u00a0'

const SNAP: Snap = {
  schema_version: 1,
  boot_id: 'b1',
  expected: { claude: 'claude-d' },
  sequence: 7,
  generated_at: iso(-5_000),
  config: { fallback_map: { 'claude:*': [{ provider: 'codex', model: 'gpt-6-sol', mode: 'ask', offer: 'offered' }] }, transfer: 'suggest', min_five_hour_left_percent: 10, idle_poll_minutes: 10 },
  providers: {
    claude: {
      health: 'healthy',
      credentials: [
        {
          id: 'claude-d', auth_index: '1', label: 'd•••', plan: 'Max 20x', order: 1, tier: 1, reason: 'weekly quota resets soonest', sessions: 2,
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

const SESSION: SessionInfo = {
  id: 's1', model: 'opus[1m]', effort: 'high', cwd: '/Users/me/Documents/developer/jesse',
  contextTokens: 420_000, contextWindow: 1_000_000, rateLimits: [],
  proxied: true, home: '/Users/me',
}

const BAND = (bodyColumns: number, isWorking: boolean, maxRows = 20) => ({
  component: 'AbovePrompt' as const,
  props: { hasSurvey: false, isCollapsed: false, isWorking, maxRows, bodyColumns, scroll: { offset: 0, bodyRows: maxRows }, view: {} },
})

/** Answer every call the band makes at session start, as Claude Code and the proxy would. */
const LOCAL_ENV = { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317', ANTHROPIC_AUTH_TOKEN: 'sk-local', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }

/** The transcript's titles, as grep finds them: a rename wins over Claude Code's title. */
const TITLED = '"aiTitle":"Login page"\n"customTitle":"Fix the \\"login\\" page"\n"aiTitle":"Later title"\n'
/** What the band's read of its transcript finds; a test sets it after `stubSession`. */
let transcript = TITLED
/** A device with no `sh`, as Windows: the band then reads the transcript's own file (`files`). */
let noShell = false
let textOnly = false
/** What the proxy's /band answers; a test sets it after `stubSession`. */
let snapshot: Snap
/** Whether each read of /band stamps the snapshot with the test clock's time, as a live proxy does. */
let stampReads = false
/** When set, how /band fails instead: refused, or not reached. */
let failure: OpEventResult<'http.fetch'> | Promise<OpEventResult<'http.fetch'>> | undefined
/** The reads the proxy takes and never answers, by URL: a connection accepted and then silent. */
let hang: RegExp | undefined
/** How many times the band read /band. */
let bandReads = 0
/** The proxy's model list. */
let models: { id: string; owned_by: string; created: number }[]
/** The URL and headers of the band's last read of /band, and every command its reads carried. */
let sentTo = ''
let sent: Record<string, string> = {}
/** The headers of every read of /band, in order, and the commands the band ran on this device. */
let reads: Record<string, string>[] = []
let runs: string[][] = []
let commands: Record<string, string>[] = []
/** The session's root and repository, as Claude Code reports them. */
let root: string
let repo: unknown
/** The session's id, which a `/clear` changes, and the rate limits Claude Code reports for a direct login. */
let currentId = SESSION.id
let selectedModel = SESSION.model
let limits: { kind: string; percentUsed: number; resetsAt?: string }[] = []
/** What the band's own model calls answer, and what it asked them. */
const FORK_OK = { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 412_000, cache_creation_input_tokens: 0 } } } as OpEventResult<'model.fork'>
let forkReply = FORK_OK
let forks: string[] = []
/** What else happens while the band's model call runs, or while a reply streams: the reader acting meanwhile. */
let duringFork: (() => unknown) | undefined
let duringStep: (() => unknown) | undefined
/** What else happens while the band asks the session's id or the surfaces it draws on, at the test clock's time. */
let duringId: ((now: number) => unknown) | undefined
let duringSurfaces: (() => unknown) | undefined
let duringFetch: ((url: string) => Promise<void>) | undefined
/** What else happens while a handoff's /clear runs, and whether Claude Code takes what it is given to send or fill. */
let duringClear: (() => Promise<unknown>) | undefined
let takesPrompt = true
let duringSubmit: (() => Promise<unknown>) | undefined
let refused: string[] = []
/** The files the band wrote, by `named` path, and the prompts it sent or put in the box. */
let files: Record<string, string> = {}
/** A path as these tests write it: Claude Code on Windows hands its hooks D:\Users\me for /Users/me, and
 * elsewhere C:/Users/me is a folder under the working one. */
const named = (path: string) => path.replaceAll('\\', '/').replace(/^.*[A-Z]:(?=\/)/, '')
/** A file's bytes, kept while its text stays, and the ranges the band read. */
let encoded = { text: '', bytes: new Uint8Array() }
const bytesOf = (text: string) => {
  if (encoded.text !== text) encoded = { text, bytes: new TextEncoder().encode(text) }
  return encoded.bytes
}
let ranges: [offset: number, length: number][] = []
let submitted: string[] = []
/** What the band registered with Claude Code: each command and its description. */
let registered: Record<string, string> = {}
let filled: string[] = []

/** How many of a one-line meter's cells are filled: the first run of its bar. */
const filledCells = (meter: FoundElement | undefined): number =>
  (meter?.text.match(/━/g)?.length ?? 0) + (meter?.text.includes('╸') ? .5 : 0)

/** A user record of a transcript, as the band's read of it lists one. */
const userRecord = (content: unknown) => JSON.stringify({ type: 'user', message: { role: 'user', content } })

/** What the hooks beneath the band draw. Without a survey the engine draws nothing of its own. */
type Beneath = ($: EngineInterface, e: RenderInput<'AbovePrompt'>) => RenderElement
const ENGINE_ONLY: Beneath = () => ({ type: 'engine', ref: 0 })

function stubSession(
  on: On,
  snap: Snap,
  env: Record<string, string> = LOCAL_ENV,
  contextTokens = 420_000,
  beneath: Beneath = ENGINE_ONLY,
): MockClock {
  // Read as each call comes, so a test can point Claude Code elsewhere mid-session.
  on('env.get', (_$, e) => ({ value: env[e.name] }))
  const clock = mock.clock(on, { now: NOW })
  transcript = TITLED
  noShell = false
  textOnly = false
  snapshot = snap
  failure = undefined
  hang = undefined
  stampReads = false
  models = []
  sentTo = ''
  sent = {}
  reads = []
  runs = []
  commands = []
  root = SESSION.cwd
  repo = null
  currentId = SESSION.id
  selectedModel = SESSION.model
  limits = []
  forkReply = FORK_OK
  forks = []
  duringFork = undefined
  duringStep = undefined
  duringId = undefined
  duringSurfaces = undefined
  duringFetch = undefined
  duringClear = undefined
  takesPrompt = true
  duringSubmit = undefined
  refused = []
  files = {}
  submitted = []
  filled = []
  registered = {}
  on('session.id', async () => {
    await duringId?.(clock.now())
    return { value: currentId }
  })
  on('session.surfaces', async () => {
    await duringSurfaces?.()
    return { value: ['desktop'] }
  })
  on('session.model', () => ({ value: selectedModel }))
  on('session.cwd', () => ({ value: SESSION.cwd }))
  on('session.usage', () => ({
    value: { startedAt: NOW - H, context: { tokens: contextTokens, window: 1_000_000, percent: contextTokens / 10_000 }, rateLimits: limits, cost: { usd: 4.2 } },
  }) as never)
  on('model.fork', async (_$, e) => {
    forks.push(e.prompt)
    await duringFork?.()
    return forkReply
  })
  on('fs.write', (_$, e) => {
    files[named(e.path)] = e.text
    return { value: undefined }
  })
  on('fs.read', (_$, e) => {
    const text = files[named(e.path)] ?? ''
    if (textOnly || e.as !== 'bytes') return { value: text }
    const at = e.offset ?? 0
    ranges.push([at, e.length ?? Infinity])
    return { value: { base64: bytesOf(text).subarray(at, at + (e.length ?? Infinity)).toBase64() } }
  })
  on('fs.stat', (_$, e) => ({ value: { size: bytesOf(files[named(e.path)] ?? '').length } as never }))
  on('command.run', async (_$, e) => {
    if (e.command === 'clear') {
      currentId = 's2'
      await duringClear?.()
    }
    return {} as never
  })
  on('prompt.submit', async (_$, e) => {
    await duringSubmit?.()
    if (!takesPrompt) return { text: e.text, drop: 'refused' } as never
    submitted.push(e.text)
    return { text: e.text }
  })
  on('prompt.fill', (_$, e) => {
    ;(takesPrompt ? filled : refused).push(e.text)
    return { isFilled: takesPrompt } as never
  })
  on('prompt.read', () => ({ value: { text: filled[filled.length - 1] ?? '', cursor: 0 } }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('process.run', (_$, e) => (runs.push([...e.argv]), noShell && e.argv[0] === 'sh' ? { deny: 'spawn sh ENOENT' } : {
    value: {
      exitCode: 0,
      stdout: e.argv[0] === 'date' ? '+0800\n'
        : e.argv[0] === 'sh' || e.argv[0]?.endsWith('powershell.exe') ? transcript
          : e.argv.includes('branch') ? 'main\n' : ' M a\n M b\n M c\n',
      stderr: '', isStdoutTruncated: false, isStderrTruncated: false,
    },
  }))
  const ok = (body: unknown) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } })
  on('http.fetch', async (_$, e) => {
    const silent = hang?.test(e.url) ? new Promise<never>(() => undefined) : undefined
    if (!e.url.endsWith('/band')) {
      await duringFetch?.(e.url)
      return silent ?? ok({ data: models })
    }
    bandReads++
    sentTo = e.url
    sent = { ...(e.init?.headers as Record<string, string> | undefined) }
    reads.push(sent)
    if (sent['X-Band-Command']) commands.push(JSON.parse(decodeURIComponent(sent['X-Band-Command'])))
    await duringFetch?.(e.url)
    return silent ?? failure ?? ok(stampReads ? { ...snapshot, generated_at: new Date(clock.now()).toISOString() } : snapshot)
  })
  on('session.root', () => ({ value: root }))
  on('session.repo', () => ({ value: repo as never }))
  on('command.register', (_$, e) => {
    registered[e.name] = e.description
    return { value: { command: e.name } }
  })
  on('session.start', () => ({ cwd: SESSION.cwd }))
  // Nothing sits beneath a test's hooks: this one stands for the engine, or for another mod.
  on('ui.render', { component: 'AbovePrompt' }, beneath)
  return clock
}

test('band draws its cards from the snapshot, in cells or as cards in the desktop app, and opens the switch menu', async ($, on) => {
  stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
    expect(await ui.find({ text: /d•••/ })).toBeDefined()
    expect(await ui.find({ text: /Week(ly)? total/ })).toBeDefined()
    expect(await ui.find({ text: /151%\s*\/\s*200% left/ })).toBeDefined()
    if (surface === 'terminal') {
      expect(await ui.find({ text: /^Max 20x$/ })).toBeDefined() // the plan, not the routing reason
      expect(await ui.find({ text: /^Opus 5\.5 1M( · high)?$/ })).toBeDefined()
    } else {
      // The account card says the plan and the model under the account; meters are rings.
      expect(await ui.find({ text: /^Max 20x$/ })).toBeDefined()
      expect(await ui.find({ text: /^Opus 5\.5 1M( · high)?$/ })).toBeDefined()
      expect(await ui.find({ text: /^420k \/ 1M$/ })).toBeDefined()
      expect((await ui.findAll({ type: 'Svg' })).length).toBeGreaterThanOrEqual(6)
      expect(await ui.find({ text: /━/ })).toBeUndefined() // no meter drawn in characters
    }
    expect(await ui.find({ key: 'quota' })).toBeDefined()
    expect(await ui.find({ key: 'compact' })).toBeUndefined() // a handoff replaced compacting
    await ui.press({ key: 'switch' })
    expect((await ui.find({ key: 'ask' }))?.text).toMatch(/switch account/i)
    expect(await ui.find({ key: 'to-claude-k' })).toBeDefined()
    await ui.press({ key: 'no' })
    expect(await ui.find({ key: 'ask' })).toBeUndefined()
    await ui.unmount()
  }
})

test('the terminal cards share one left edge, their controls stand apart, and every color follows the theme', async ($, on) => {
  stubSession(on, { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, switch_imminent: true, switch_reason: 'resting after 2 failures', next_auth_id: 'claude-k' } } })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  // A color of its own, rather than a theme key, is right in light or dark, never in both.
  const own = (node: Node | null | undefined): string[] => typeof node === 'object' && node
    ? [node.props?.color, node.props?.backgroundColor].filter((c): c is string => typeof c === 'string' && !/^[a-z_]+$/i.test(c)).concat(...(node.children ?? []).map(own))
    : []
  for (const cols of [100, 120, 150, 200]) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(cols, false) })
    await ui.press({ key: 'switch' })
    const keys = ['account', 'five', 'week', 'ctx', 'cache']
    const cards = await Promise.all(keys.map(key => ui.find({ key })))
    for (const [n, card] of cards.entries()) {
      expect(card, `${keys[n]} at ${cols}`).toBeDefined()
      expect(card!.props.paddingLeft ?? card!.props.paddingX, `${keys[n]} at ${cols}`).toBe(1)
    }
    const controls = (cards[0] as unknown as { children: Node[] }).children.at(-1) as Exclude<Node, string>
    expect(controls.children!.filter(Boolean)).toHaveLength(2)
    expect(Number(controls.props!.columnGap)).toBeGreaterThanOrEqual(1)
    expect(controls.props!.gap).toBeUndefined() // wrapped, they leave no blank line
    const above = await Promise.all(['alert', 'ask'].map(key => ui.find({ key })))
    for (const drawn of [...above, ...cards]) {
      expect(drawn).toBeDefined()
      expect(own(drawn as never)).toEqual([])
    }
    // The rows above are set apart from the cards they touch.
    for (const row of above) expect(row!.props.backgroundColor).not.toBe(cards[0]!.props.backgroundColor)
    await ui.press({ key: 'no' })
    await ui.unmount()
  }
})

test('the band holds its layout through a turn and folds when the host only grants two rows', async ($, on) => {
  stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const cols of [60, 100, 160]) for (const working of [true, false]) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(cols, working) })
    for (const key of ['account', 'five', 'week', 'ctx', 'cache', 'all']) expect(await ui.find({ key })).toBeDefined()
    expect((await ui.find({ key: 'account' }))?.text).toContain('d•••')
    expect((await ui.find({ key: 'ctx' }))?.text).toContain('Opus 5.5')
    await ui.unmount()
  }
  for (const rows of [1, 2]) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, true, rows) })
    expect(await ui.find({ key: 'tiles' })).toBeUndefined()
    expect(await ui.find({ text: /d•••/ })).toBeDefined()
    expect((await ui.find({ key: 'five' }))?.text).toContain('12% left')
    if (rows === 2) {
      expect((await ui.find({ key: 'week' }))?.text).toContain('58% left')
      expect((await ui.find({ key: 'five' }))?.text).toContain('resets today')
      expect((await ui.find({ key: 'session' }))?.text).toContain('Opus 5.5')
    }
    await ui.unmount()
  }
})

test('desktop folds below 54 columns and remembers both choices across turns', async ($, on) => {
  stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'desktop', isInteractive: true } as never)
  for (const width of [54, 60]) {
    const wide = await $.ui.mount({ plugin: 'quota-band', surface: 'desktop', ...BAND(width, false) })
    expect(await wide.find({ key: 'view-line' })).toBeDefined()
    if (width === 60) expect((await wide.find({ key: 'cards-0' }))?.children).toHaveLength(2)
    await wide.unmount()
  }
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'desktop', ...BAND(53, false) })
  expect(await ui.find({ key: 'ctx' })).toBeUndefined()
  await ui.press({ key: 'view-cards' })
  await reply($)
  expect(await ui.find({ key: 'ctx' })).toBeDefined()
  await ui.press({ key: 'view-line' })
  await reply($)
  expect(await ui.find({ key: 'view-cards' })).toBeDefined()
  await ui.unmount()
})

for (const fresh of [true, false]) {
  test(`desktop avatar uses the ${fresh ? 'expected' : 'next'} credential in both views`, async ($, on) => {
    const sessions: Snap['sessions'] = fresh ? {} : { s1: { ...SNAP.sessions.s1!, served_auth_id: 'claude-k' } }
    stubSession(on, { ...SNAP, sessions })
    await $.session.start({ cwd: SESSION.cwd, surface: 'desktop', isInteractive: true } as never)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'desktop', ...BAND(100, false) })
    for (const width of [38, 20]) {
      if (width === 20) await ui.press({ key: 'view-line' })
      const avatar = (await ui.findAll({ type: 'Svg' })).find(x => x.props.alt === 'Account')
      expect(avatar?.props.width).toBe(width)
      expect(avatar?.props.source).toContain('>d</text>')
    }
    await ui.unmount()
  })
}

test('wrapped card text prevents expansion beyond six rows at 55 columns', async ($, on) => {
  stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(55, false, 6) })
  expect(await ui.find({ key: 'tiles' })).toBeUndefined()
  expect(await ui.find({ key: 'view-cards' })).toBeUndefined()
  expect(await ui.find({ key: 'balances' })).toBeDefined()
  await ui.unmount()
})

test('a fresh session reads its context as used, empty and filling, in both views', async ($, on) => {
  // A new session's own prompt, tools and instructions: 62k of a 1M window.
  stubSession(on, SNAP, LOCAL_ENV, 62_400)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const cards = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect((await cards.find({ key: 'ctx' }))?.text).toContain('6% used')
  expect((await cards.find({ key: 'five' }))?.text).toContain('12% left')
  await cards.press({ key: 'view-line' })
  await cards.unmount()
  const line = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, true) })
  expect(await line.find({ key: 'ctx' })).toBeUndefined()
  expect((await line.find({ key: 'five' }))?.text).toContain('12% left')
  await line.press({ key: 'view-cards' })
  expect((await line.find({ key: 'ctx' }))?.text).toContain('6% used')
  await line.unmount()
})

test('band keeps what hooks beneath it draw, under it, and folds to one line to leave them room', async ($, on) => {
  // Another mod's band beneath this one, such as pasted image thumbnails.
  stubSession(on, SNAP, LOCAL_ENV, undefined, ($, e) => $.ui.resolve(e).Text({ children: '[Image #1]' }))
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const working of [false, true]) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, working) })
    expect(await ui.find({ text: /d•••/ })).toBeDefined()
    expect(await ui.find({ text: /^\[Image #1\]$/ })).toBeDefined()
    expect(await ui.find({ text: /^Week(ly)? total$/ })).toBeUndefined()
    await ui.unmount()
  }
  // Even in 60 columns both balances stay beside the other plugin.
  const narrow = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(60, true) })
  for (const key of ['session', 'balances', 'five', 'week']) expect(await narrow.find({ key })).toBeDefined()
  await narrow.unmount()
  // The cards stay one press away, with what lies beneath still under them.
  const idle = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  await idle.press({ key: 'view-cards' })
  expect(await idle.find({ text: /^Week(ly)? total$/ })).toBeDefined()
  expect(await idle.find({ text: /^\[Image #1\]$/ })).toBeDefined()
  await idle.unmount()
})

test('band whose proxy stopped shows its last snapshot, and why nothing newer came', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  failure = { deny: 'connect ECONNREFUSED 127.0.0.1:8317' }
  await clock.advance(3 * 60_000)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await ui.find({ text: /Connection failed · Retry/ })).toBeDefined()
  // The accounts it last said still show, not an empty band.
  expect(await ui.find({ text: /151%\s*\/\s*200% left/ })).toBeDefined()
  await ui.unmount()
})

test('a rejected key clears a previously loaded account and its switch controls', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await ui.find({ key: 'switch' })).toBeDefined()
  failure = { value: { status: 401, ok: false, headers: {}, text: '{}' } }
  await clock.advance(20_000)
  expect((await ui.find({ key: 'alert' }))?.text).toMatch(/^! Send a message, or check sign-in/)
  expect(await ui.find({ key: 'switch' })).toBeUndefined()
  expect(await ui.find({ text: /d•••/ })).toBeUndefined()
  // The next refusal, and one after the proxy was away, are of the same session.
  await clock.advance(20_000)
  expect((await ui.find({ key: 'alert' }))?.text).toMatch(/^! Send a message/)
  const refused = failure
  failure = { deny: 'connect ECONNREFUSED 127.0.0.1:8317' }
  await clock.advance(20_000)
  expect((await ui.find({ key: 'alert' }))?.text).toMatch(/^! Connection failed/)
  failure = refused
  await clock.advance(20_000)
  expect((await ui.find({ key: 'alert' }))?.text).toMatch(/^! Send a message/)
  await ui.unmount()
})

test('a key with no accepted request yet is no warning, in every language, and its first one brings the data', async ($, on) => {
  const said = {
    en: 'Send a message, or check sign-in', 'zh-TW': '先傳一則訊息，或檢查登入',
    'zh-CN': '先发一条消息，或检查登录', ru: 'Отправьте сообщение или проверьте вход',
  }
  const env: Record<string, string> = { ...LOCAL_ENV }
  const clock = stubSession(on, SNAP, env)
  failure = { value: { status: 401, ok: false, headers: {}, text: '{}' } }
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const [locale, text] of Object.entries(said)) {
    env.LC_ALL = `${locale.replace('-', '_')}.UTF-8`
    await clock.advance(20_000)
    expect((await rowText($)).trim()).toBe(`· ${text}`)
  }
  env.LC_ALL = 'en_US.UTF-8'
  failure = undefined
  await clock.advance(20_000)
  expect(await rowText($)).not.toMatch(/Send a message/)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await ui.find({ text: /d•••/ })).toBeDefined()
  await ui.unmount()
})

test('another key on the same session starts as a new one', async ($, on) => {
  const env: Record<string, string> = { ...LOCAL_ENV }
  const clock = stubSession(on, SNAP, env)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  failure = { value: { status: 401, ok: false, headers: {}, text: '{}' } }
  await clock.advance(20_000)
  expect(await rowText($)).toMatch(/^! Send a message/)
  env.ANTHROPIC_AUTH_TOKEN = 'sk-another'
  await clock.advance(20_000)
  expect(await rowText($)).toMatch(/^· Send a message/)
})

test('band that gets no quota data from the proxy says why', async ($, on) => {
  const clock = stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', ANTHROPIC_AUTH_TOKEN: 'sk-device', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' })
  // A key that has sent no request through the proxy yet.
  failure = { value: { status: 401, ok: false, headers: {}, text: '{"error":"a client key the proxy accepted in the last week is required"}' } }
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect((await ui.find({ key: 'alert' }))?.text).toMatch(/^· Send a message, or check sign-in/)
  await ui.unmount()
  const pane = await $.ui.mount({
    plugin: 'quota-band', surface: 'terminal', component: 'Pane', requestId: 'quota',
    props: { title: 'Accounts and quota', isFocused: true, bodyColumns: 56, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  } as never)
  expect(await pane.find({ text: /Send a message, or check sign-in/ })).toBeDefined()
  expect(await pane.find({ text: /Is the proxy plugin running/ })).toBeUndefined()
  await pane.unmount()
  // Then the proxy cannot be reached at all.
  failure = { deny: 'connect ECONNREFUSED 100.64.0.1:8317' }
  await clock.advance(10_000)
  const line = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, true) })
  expect(await line.find({ text: /Connection failed · Retry/ })).toBeDefined()
  await line.unmount()
})

test('a switch the proxy restarts under, or never answers, does not stay pending', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const notice = async () => {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
    const row = await ui.find({ key: 'notice' })
    await ui.unmount()
    return row?.text ?? ''
  }
  const switchToK = async () => {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
    await ui.press({ key: 'switch' })
    await ui.press({ key: 'to-claude-k' })
    await ui.unmount()
  }
  await switchToK()
  expect(await notice()).toMatch(/Switch to k•••…/)
  // The proxy restarts before acknowledging it: the new run never will.
  snapshot = { ...SNAP, boot_id: 'b2', sequence: 1 }
  await clock.advance(10_000)
  expect(await notice()).toMatch(/Unconfirmed. Check again./)
  // Again, and nothing reads it: a minute on it expires.
  await switchToK()
  await clock.advance(50_000)
  expect(await notice()).toMatch(/Switch to k•••…/)
  await clock.advance(20_000)
  expect(await notice()).toMatch(/Switch to k••• · Unconfirmed. Check again./)
})

/** The session as the proxy moved it, and the same move as a restarted proxy reports it. */
const movedFrom = (from: string, to: string, ago: number): Snap => ({
  ...SNAP,
  sessions: { s1: { ...SNAP.sessions.s1!, auth_id: to, served_auth_id: to, last_switch: { from, to, at: iso(-ago), kind: 'quota' } } },
})
/** Another run of the proxy, which knows the session and stamps its reads as of now. */
const restarted = (clock: MockClock, snap: Snap, boot = 'b2'): Snap => ({ ...snap, boot_id: boot, sequence: 1, generated_at: new Date(clock.now()).toISOString() })
const pressed = async ($: Engine, ...keys: string[]) => {
  for (const key of keys) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
    await ui.press({ key })
    await ui.unmount()
  }
}
const drawn = async ($: Engine, key: string) => {
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  const found = await ui.find({ key })
  await ui.unmount()
  return found !== undefined
}

test('a proxy restart keeps the dismissed note, the collapsed band and the cache reading, and tells a later move', async ($, on) => {
  const moved = movedFrom('claude-d', 'claude-k', 60_000)
  const clock = stubSession(on, moved)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  expect(await rowText($)).toMatch(/^· Switched d••• → k•••/)
  await pressed($, 'alert-ok', 'view-line')
  snapshot = restarted(clock, moved)
  await clock.advance(10_000)
  expect(await rowText($)).toBe('')
  expect(await drawn($, 'view-cards')).toBe(true) // still one line
  await pressed($, 'view-cards')
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  expect(await ui.find({ text: /^expires in 1h$/ })).toBeDefined() // the cache reading
  expect(await ui.find({ text: /^after the first reply$/ })).toBeUndefined()
  await ui.unmount()
  snapshot = { ...restarted(clock, movedFrom('claude-k', 'claude-d', 0)), sequence: 2 }
  await clock.advance(10_000)
  expect(await rowText($)).toMatch(/^· Switched k••• → d•••/)
  expect(commands).toHaveLength(0)
})

test('a proxy restart keeps the dismissed reminder, cold turn and handoff suggestion', async ($, on) => {
  const low: Snap = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, reminder: {
    episode: 'one', provider: 'claude', model: 'claude-opus-5-5', window: '5h',
    remaining: .12, below_percent: 20, observed_at: iso(-65_000), reset_at: iso(3 * H), valid_until: iso(3 * H),
  } } } }
  const clock = stubSession(on, low, LOCAL_ENV, 700_000)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  await minutes(clock, 70)
  // Each gives way to the next as it is dismissed.
  for (const [said, key] of [[/Low quota/, 'reminder-ok'], [/Next turn rebuilds the cache/, 'cold-ok'], [/70%/, 'handoff-ok']] as const) {
    expect(await rowText($)).toMatch(said)
    await pressed($, key)
  }
  expect(await rowText($)).toBe('')
  snapshot = restarted(clock, low)
  await clock.advance(10_000)
  expect(await rowText($)).toBe('')
})

test('a proxy restart closes the question about its accounts, not the one about the handoff', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  await pressed($, 'switch', 'to-claude-k') // the cache is warm: it asks first
  expect(await rowText($, 'ask')).toMatch(/Switch to k•••\?/)
  const old = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  snapshot = restarted(clock, SNAP)
  await clock.advance(10_000)
  expect(await rowText($, 'ask')).toBe('')
  expect(await old.find({ key: 'yes-move' })).toBeUndefined()
  await old.unmount()
  await minutes(clock, 70)
  await pressed($, 'alert-handoff')
  snapshot = restarted(clock, SNAP, 'b3')
  await clock.advance(10_000)
  expect(await rowText($, 'ask')).toMatch(/Create a summary for a new conversation\?/)
  expect(commands).toHaveLength(0)
})

test('a session the restarted proxy no longer knows starts over', async ($, on) => {
  const moved = movedFrom('claude-d', 'claude-k', 60_000)
  const clock = stubSession(on, moved)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  await pressed($, 'alert-ok', 'view-line')
  snapshot = restarted(clock, { ...moved, sessions: {} })
  await clock.advance(10_000)
  expect(await drawn($, 'view-cards')).toBe(false)
  snapshot = { ...restarted(clock, moved), sequence: 2 }
  await clock.advance(10_000)
  expect(await rowText($)).toMatch(/^· Switched d••• → k•••/)
})

for (const [lang, unlinked, unplaced] of [['en_US.UTF-8', 'No linked reply yet', 'No account yet'], ['zh_TW.UTF-8', '尚無已連結的回覆', '尚無帳號']] as const) {
  test(`${lang} says a session has no linked reply, or no account, never that a reply is awaited`, async ($, on) => {
    const none = { claude: { health: 'healthy', credentials: [] } }
    const clock = stubSession(on, { ...SNAP, expected: {}, providers: none, sessions: {} }, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const says = async (text: string) => {
      for (const surface of ['terminal', 'desktop'] as const) {
        const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(200, false) })
        expect(await ui.find({ text: new RegExp(text) })).toBeDefined()
        await ui.unmount()
      }
    }
    await says(unlinked)
    snapshot = { ...snapshot, sequence: 8, sessions: { s1: { ...SNAP.sessions.s1!, auth_id: '' } } }
    await clock.advance(10_000)
    await says(unplaced)
  })
}

const codexCred = (id: string, label: string) =>
  ({ id, auth_index: id, label, order: 1, tier: 1, reason: 'weekly quota resets soonest', sessions: 0, windows: [] })

test('a routed session keeps back beside switch, for another account or model of the route', async ($, on) => {
  const routed: Snap = {
    ...SNAP,
    providers: { ...SNAP.providers, codex: { health: 'healthy', credentials: [codexCred('codex-a', 'a•••'), codexCred('codex-b', 'b•••')] } },
    sessions: {
      s1: {
        ...SNAP.sessions.s1!, provider: 'codex', model: 'gpt-6.1-sol', requested_model: 'claude-opus-5-5', auth_id: 'codex-a', auth_label: 'a•••',
        route: { provider: 'codex', model: 'gpt-6.1-sol', auto: false, at: iso(-60_000) },
      },
    },
  }
  stubSession(on, routed)
  models = [
    { id: 'gpt-6.1-sol', owned_by: 'openai', created: 3 }, { id: 'gpt-6-astra', owned_by: 'openai', created: 1 },
    { id: 'claude-opus-5-5', owned_by: 'anthropic', created: 2 },
  ]
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await ui.find({ text: /gpt-6.1-sol/ })).toBeDefined()
  expect(await ui.find({ key: 'unroute' })).toBeDefined()
  await ui.press({ key: 'switch' })
  expect(await ui.find({ key: 'to-codex-b' })).toBeDefined()
  expect(await ui.find({ key: 'prov-claude' })).toBeUndefined() // `back to Claude` is that way
  await ui.press({ key: 'prov-codex' })
  expect(await ui.find({ text: /^gpt-6.1-sol \(now\)$/ })).toBeDefined()
  await ui.press({ key: 'model-gpt-6-astra' })
  expect((await ui.find({ key: 'ask' }))?.text).toContain('OpenAI')
  await ui.press({ key: 'yes-move' })
  expect(commands).toMatchObject([{ action: 'route', provider: 'codex', model: 'gpt-6-astra', session: 's1' }])
  await ui.unmount()
})

test('a narrow band keeps a way into the switch menu', async ($, on) => {
  stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const [cols, rows] of [[60, 20], [44, 1]] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(cols, true, rows) })
    expect(await ui.find({ key: 'view-cards' })).toBeUndefined() // too narrow for cards
    await ui.press({ key: 'switch' })
    expect(await ui.find({ key: 'to-claude-k' })).toBeDefined()
    await ui.press({ key: 'no' })
    await ui.unmount()
  }
})

test('the cache track drains while the session waits', async ($, on) => {
  const clock = stubSession(on, SNAP)
  on('turn.step', async function* () {
    return {
      turnId: 't1', index: 0, answer: 'Done.', toolUses: [], stopReason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 12_000 },
    } as never
  })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const cells = async () => {
    const line = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, true) })
    const meter = await line.find({ key: 'cache' })
    await line.unmount()
    return filledCells(meter)
  }
  expect(await cells()).toBe(0) // nothing cached before a reply
  for await (const chunk of $.turn.step({ turnId: 't1', index: 0, model: SESSION.model } as never)) void chunk
  const capacity = await cells()
  expect(capacity).toBeGreaterThan(0)
  // Eight minutes on, the proxy rewriting its snapshot as it does at least once a minute.
  for (let minute = 0; minute < 8; minute++) {
    snapshot = { ...SNAP, generated_at: new Date(clock.now()).toISOString() }
    await clock.advance(60_000)
  }
  expect(await cells()).toBe(Math.round(capacity * 52 / 60 * 2) / 2)
})

type Node = string | { type?: string; props?: Record<string, unknown>; children?: Node[] }
/** How many columns text takes in a terminal, where a Chinese character takes two. */
const columnsOf = (text: string) => [...text].reduce((n, c) => n + (/[\u3000-\u9fff\uff01-\uff60]/.test(c) ? 2 : 1), 0)
/** How many columns a row of the band takes with nothing in it wrapped or cut. */
const drawnWidth = (node: Node | null | undefined): number => {
  if (typeof node === 'string') return columnsOf(node)
  if (!node) return 0
  const { type, props = {}, children = [] } = node
  if (type === 'Button') return columnsOf(String(props.label))
  const parts = children.filter(Boolean).map(drawnWidth)
  const gaps = type === 'Text' ? 0 : Number(props.gap ?? props.columnGap ?? 0) * Math.max(0, parts.length - 1)
  const inside = props.flexDirection === 'column' ? Math.max(0, ...parts) : parts.reduce((a, b) => a + b, 0) + gaps
  const width = inside + 2 * Number(props.paddingX ?? 0) + Number(props.paddingLeft ?? 0)
  return typeof props.width === 'number' ? Math.max(props.width, width) : width
}

/** The lines of text under a node, as it breaks them: a button's label is not one. */
const linesIn = (node: Node | null | undefined): string[] => {
  if (!node || typeof node === 'string' || node.type === 'Button') return []
  const text = (n: Node): string => typeof n === 'string' ? n : (n?.children ?? []).map(text).join('')
  return node.type === 'Text' ? [text(node)].filter(line => line.trim()) : (node.children ?? []).flatMap(linesIn)
}

for (const lang of ['zh-TW', 'ru'] as const) for (const direct of [true, false]) {
  test(`folded terminal rows fit in ${lang} for ${direct ? 'direct' : 'proxied'} sessions`, async ($, on) => {
    const env = direct ? { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } : LOCAL_ENV
    const clock = stubSession(on, SNAP, { ...env, CLAUDE_CODE_PROMPT_CACHE_TTL: '1h', LANG: lang })
    limits = [{ kind: 'five_hour', percentUsed: 88, resetsAt: iso(3 * H + 20 * 60_000) }, { kind: 'seven_day', percentUsed: 42, resetsAt: iso(27 * H) }]
    stepReplies(on)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    await reply($)
    for (const wait of [6, 65]) {
      await minutes(clock, wait)
      for (const cols of [55, 60, 75, 100, 120, 150]) {
        const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(cols, true) })
        await ui.press({ key: 'view-line' })
        for (const key of ['session', 'balances']) {
          const row = await ui.find({ key })
          expect(row).toBeDefined()
          expect(drawnWidth(row as never), `${key} at ${cols}`).toBeLessThanOrEqual(cols)
        }
        expect(await ui.find({ key: 'cache' })).toBeUndefined()
        await ui.press({ key: 'view-cards' })
        expect(await ui.find({ key: 'cache' })).toBeDefined()
        await ui.unmount()
      }
    }
  })
}

test('band names the account a session on a Claude Code alias will get, before the proxy has seen it', async ($, on) => {
  // Claude Code reports the model as /model shows it: `opus[1m]`.
  stubSession(on, { ...SNAP, sessions: {} })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await ui.find({ text: /^expected d•••$/ })).toBeDefined()
  expect(await ui.find({ text: /^no quota data$/ })).toBeUndefined()
  await ui.unmount()
})

test('band on another device reads the snapshot over the network and sends its commands with it', async ($, on) => {
  const clock = stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', ANTHROPIC_AUTH_TOKEN: 'sk-device', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' })
  // No settings hook beneath; the session started in jesse, then /cd moved its root elsewhere.
  on('classic.SessionStart', () => ({}))
  on('classic.UserPromptSubmit', () => ({}))
  repo = { root: '/Users/me/Documents/developer', remote: 'git@github.com:me/jesse.git', internal: false }
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  expect(sentTo).toBe('https://mac.tailnet.ts.net:8317/v0/resource/plugins/quota-pilot/band')
  expect(sent.Authorization).toBe('Bearer sk-device')

  // The proxy cannot read this device's transcript: the band says what the session is, in
  // headers. Resumed, no event says a title, so the transcript's is read (a rename wins).
  await $.classic.SessionStart({ session_id: SESSION.id, transcript_path: '/Users/me/.claude/projects/p/s1.jsonl', source: 'resume' })
  root = '/Users/me/elsewhere'
  await clock.advance(10_000)
  expect(sent).toEqual({
    Authorization: 'Bearer sk-device',
    'X-Band-Session': 's1',
    'X-Band-Model': 'opus%5B1m%5D',
    'X-Band-Title': 'Fix%20the%20%22login%22%20page',
    'X-Band-Cwd': '%2FUsers%2Fme%2FDocuments%2Fdeveloper%2Fjesse',
    'X-Band-Root': '%2FUsers%2Fme%2FDocuments%2Fdeveloper',
    'X-Band-Repo': 'github.com%2Fme%2Fjesse',
  })
  // A title a hook event says is the one sent, and the folder it started in stays.
  await $.classic.UserPromptSubmit({ session_id: SESSION.id, prompt: 'hi', session_title: 'Login revamp' })
  await clock.advance(10_000)
  expect(sent['X-Band-Title']).toBe('Login%20revamp')
  expect(sent['X-Band-Cwd']).toBe('%2FUsers%2Fme%2FDocuments%2Fdeveloper%2Fjesse')

  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await ui.find({ text: /151%\s*\/\s*200% left/ })).toBeDefined()
  // A switch goes with the next read of /band, for this session, and settles by the snapshot's
  // acknowledgement.
  await ui.press({ key: 'switch' })
  await ui.press({ key: 'to-claude-k' })
  await ui.unmount()
  expect(commands).toMatchObject([{ session: 's1', boot_id: 'b1', action: 'switch', auth_id: 'claude-k' }])
  snapshot = { ...SNAP, acks: [{ command_id: commands[0]!.command_id!, session: 's1', status: 'applied', at: new Date().toISOString() }] }
  await clock.advance(10_000)
  const after = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect((await after.find({ key: 'notice' }))?.text).toMatch(/Switch to k•••: done/)
  expect(commands).toHaveLength(1) // sent once
  await after.unmount()
})

test('a switch whose read fails goes with the next read, and not after its wait ends', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  // The read that carries the switch fails, as across a proxy restart; the reads after it work.
  duringFetch = async url => {
    if (url.endsWith('/band') && commands.length === 1 && !failure) failure = { deny: 'connection closed' }
  }
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  await ui.press({ key: 'switch' })
  await ui.press({ key: 'to-claude-k' })
  await ui.unmount()
  expect(commands).toHaveLength(1)
  duringFetch = undefined
  failure = undefined
  await clock.advance(10_000)
  expect(commands).toHaveLength(2)
  expect(commands[1]!.command_id).toBe(commands[0]!.command_id)
  snapshot = { ...SNAP, acks: [{ command_id: commands[0]!.command_id!, session: 's1', status: 'applied', at: new Date().toISOString() }] }
  await clock.advance(10_000)
  const after = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect((await after.find({ key: 'notice' }))?.text).toMatch(/Switch to k•••: done/)
  await after.unmount()

  // A switch whose reads fail until its wait ends is not sent once the proxy answers again.
  snapshot = SNAP
  const again = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  duringFetch = async url => {
    if (url.endsWith('/band') && commands.length === 3 && !failure) failure = { deny: 'connection closed' }
  }
  await again.press({ key: 'switch' })
  await again.press({ key: 'to-claude-k' })
  await again.unmount()
  for (let i = 0; i < 7; i++) await clock.advance(10_000) // past its minute's wait, every read failing
  const sent = commands.length
  expect(sent).toBeGreaterThan(3) // it went with the failing reads meanwhile
  duringFetch = undefined
  failure = undefined
  for (let i = 0; i < 3; i++) await clock.advance(10_000)
  expect(commands).toHaveLength(sent)
})

for (const ending of ['fails', 'answers without a snapshot'] as const) {
  test(`a switch whose read gives up while its request stays open, which then ${ending}, goes with the next read`, async ($, on) => {
    const clock = stubSession(on, SNAP)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    // The read that carries the switch meets a proxy that takes the request and stays silent.
    let end: (reply: OpEventResult<'http.fetch'>) => void = () => undefined
    duringFetch = async url => {
      if (url.endsWith('/band') && commands.length === 1 && !failure) failure = new Promise(resolve => { end = resolve })
    }
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
    await ui.press({ key: 'switch' })
    await ui.press({ key: 'to-claude-k' })
    await ui.unmount()
    expect(commands).toHaveLength(1)
    duringFetch = undefined
    await clock.advance(3_000) // the read gives up; its request stays open
    failure = undefined
    await clock.advance(10_000) // the reads meanwhile do not send it again
    expect(commands).toHaveLength(1)
    end(ending === 'fails' ? { deny: 'connection closed' } : { value: { status: 502, ok: false, headers: {}, text: 'Bad Gateway' } })
    await clock.settle()
    expect(commands).toHaveLength(2)
    expect(commands[1]!.command_id).toBe(commands[0]!.command_id)
    snapshot = { ...SNAP, acks: [{ command_id: commands[0]!.command_id!, session: 's1', status: 'applied', at: new Date().toISOString() }] }
    await clock.advance(10_000)
    const after = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
    expect((await after.find({ key: 'notice' }))?.text).toMatch(/Switch to k•••: done/)
    await after.unmount()
  })
}

test('band forgets the conversation it leaves, on a resume as on a clear', async ($, on) => {
  stubSession(on, SNAP)
  // A reply that wrote and read the prompt cache, as the engine reports it.
  const WROTE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 12_000 }
  let usage = WROTE
  on('turn.step', async function* () {
    return { turnId: 't1', index: 0, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage } as never
  })
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const cacheText = async () => {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
    const waiting = await ui.find({ text: /^waiting$/ })
    await ui.unmount()
    return waiting ? 'waiting' : 'warm'
  }
  // A reply that neither read nor wrote the cache, as one under the smallest cached prompt, says
  // nothing of it.
  usage = { input_tokens: 900, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  for await (const chunk of $.turn.step({ turnId: 't1', index: 0, model: SESSION.model } as never)) void chunk
  expect(await cacheText()).toBe('waiting')
  usage = WROTE
  for (const reason of ['clear', 'resume'] as const) {
    for await (const chunk of $.turn.step({ turnId: 't1', index: 0, model: SESSION.model } as never)) void chunk
    expect(await cacheText()).toBe('warm')
    await $.session.end({ reason, sessionId: SESSION.id } as never)
    expect(await cacheText()).toBe('waiting')
  }
})

test('band reads a proxy without api-keys with no key of its own', async ($, on) => {
  stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  expect(sentTo).toBe('https://mac.tailnet.ts.net:8317/v0/resource/plugins/quota-pilot/band')
  expect(sent.Authorization).toBeUndefined()
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await ui.find({ text: /151%\s*\/\s*200% left/ })).toBeDefined()
  await ui.unmount()
})

test('band reloaded mid-session learns its transcript from the next prompt', async ($, on) => {
  const clock = stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', ANTHROPIC_AUTH_TOKEN: 'sk-device', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' })
  on('classic.UserPromptSubmit', () => ({}))
  root = '/Users/me/notes'
  // No start event: the band loaded after the session began.
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  expect(sent['X-Band-Title']).toBeUndefined()
  await $.classic.UserPromptSubmit({ session_id: SESSION.id, prompt: 'hi', transcript_path: '/Users/me/.claude/projects/p/s1.jsonl' })
  await clock.advance(10_000)
  expect(sent['X-Band-Title']).toBe('Fix%20the%20%22login%22%20page')
  expect(sent['X-Band-Cwd']).toBe('%2FUsers%2Fme%2Fnotes')
  expect(sent['X-Band-Root']).toBeUndefined()
  expect(sent['X-Band-Repo']).toBeUndefined()
})

test('band on another device names a session Claude Code has not titled by its first request', async ($, on) => {
  const clock = stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', ANTHROPIC_AUTH_TOKEN: 'sk-device', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' })
  on('classic.SessionStart', () => ({}))
  root = '/Users/me'
  // Claude Code titles no request under ten characters: "hi" leaves the session untitled. What
  // it writes first (a caveat, a command, an image) is passed over, as the proxy's Mac does.
  const requests = [
    userRecord('Caveat: The messages below were generated by the user while running local commands.'),
    userRecord('<command-name>/model</command-name>'),
    userRecord([{ type: 'image', source: {} }, { type: 'text', text: '  ⁣hi\nthere' }]),
    userRecord('a later request'),
  ].join('\n') + '\n'
  transcript = requests
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await $.classic.SessionStart({ session_id: SESSION.id, transcript_path: '/Users/me/.claude/projects/p/s1.jsonl', source: 'startup' })
  await clock.advance(10_000)
  expect(sent['X-Band-Title']).toBe('hi')
  // A longer request later gets the session Claude Code's title, which then names it.
  transcript = '"aiTitle":"Greeting and setup"\n' + requests
  await clock.advance(60_000)
  expect(sent['X-Band-Title']).toBe('Greeting%20and%20setup')
})

test('band on Windows, with no sh and its home in USERPROFILE, names the session and keeps the handoff in that home', async ($, on) => {
  const clock = stubSession(on, SNAP, { USERPROFILE: 'C:\\Users\\me', ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', ANTHROPIC_AUTH_TOKEN: 'sk-device', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' })
  noShell = true
  on('classic.SessionStart', () => ({}))
  stepReplies(on)
  root = 'C:\\Users\\me'
  const path = '/Users/me/.claude/projects/p/s1.jsonl'
  // Longer than two parts of the file: the title is in the last one, the first request in the first.
  files[path] = userRecord('hi') + '\n' + `${'x'.repeat(1023)}\n`.repeat(10 * 1024)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await $.classic.SessionStart({ session_id: SESSION.id, transcript_path: 'C:' + path.replaceAll('/', '\\'), source: 'startup' })
  await clock.advance(10_000)
  expect(sent['X-Band-Title']).toBe('hi')
  files[path] += '{"type":"custom-title","customTitle":"Fix the \\"login\\" page","sessionId":"s1"}\n{"type":"ai-title","aiTitle":"Later title"}\n'
  await clock.advance(60_000)
  expect(sent['X-Band-Title']).toBe('Fix%20the%20%22login%22%20page')
  await reply($)
  forkReply = { value: { isAnswered: true, text: '## Goal\nShip.', usage: { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 9, cache_creation_input_tokens: 0 } } } as never
  await $.command.run({ command: 'handoff', args: '', origin: { kind: 'composer' }, presentation: 'inline' } as never)
  for (let k = 0; k < 20 && !submitted.length; k++) await clock.settle()
  expect(Object.keys(files).filter(f => /^\/Users\/me\/\.cache\/cliproxy-kit\/handoff\/s1-[^/]+\.md$/.test(f)).length).toBe(1)
})

test('Windows without sh on a Claude Code that reads only whole text files still names a session', async ($, on) => {
  const clock = stubSession(on, SNAP, { USERPROFILE: 'C:\\Users\\me', SYSTEMROOT: 'C:\\Windows', ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', ANTHROPIC_AUTH_TOKEN: 'sk-device' })
  noShell = textOnly = true
  on('classic.SessionStart', () => ({}))
  const path = 'C:\\Users\\me\\.claude\\projects\\p\\s1.jsonl'
  files['/Users/me/.claude/projects/p/s1.jsonl'] = userRecord('Check the ledger')
  transcript = userRecord('Check the ledger') + '\r\n'
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await $.classic.SessionStart({ session_id: SESSION.id, transcript_path: path, source: 'startup' })
  await clock.advance(10_000)
  expect(sent['X-Band-Title']).toBe('Check%20the%20ledger')
  transcript = '"customTitle":"帳本"\r\n'
  await clock.advance(60_000)
  expect(sent['X-Band-Title']).toBe(encodeURIComponent('帳本'))
})

test('band whose sh fails on macOS or Linux reads the transcript no other way', async ($, on) => {
  const clock = stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', ANTHROPIC_AUTH_TOKEN: 'sk-device', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' })
  noShell = true
  ranges = []
  on('classic.SessionStart', () => ({}))
  const path = `${SESSION.home}/.claude/projects/p/s1.jsonl`
  files[path] = `${userRecord('hi')}\n`
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await $.classic.SessionStart({ session_id: SESSION.id, transcript_path: path, source: 'startup' })
  await clock.advance(10_000)
  expect(runs.some(argv => argv[0] === 'sh' && argv.includes(path))).toBe(true)
  expect(sent['X-Band-Title']).toBe(undefined)
  expect(ranges).toEqual([])
})

{
  const MiB = 1_048_576
  const filler = (bytes: number) => `${'x'.repeat(1023)}\n`.repeat(bytes / 1024)
  const asked = '請修登入頁'.repeat(3)
  const later = `${userRecord('later')}\n`
  const where: [what: string, before: () => string, title: string | undefined][] = [
    // A request of 4 MiB or more is passed over, and the next one lies across two parts, its letters too.
    ['after one of over 4 MiB', () => `${userRecord('é'.repeat(5 * MiB))}\n${filler(4 * MiB)}`, asked],
    ['across two parts', () => filler(4 * MiB - 1024) + `${'x'.repeat(949)}\n`, asked],
    ['past the first 64 MiB', () => filler(64 * MiB), undefined],
  ]
  for (const [what, before, title] of where) {
    test(`band with no sh looks for the first request as the shell does: ${what}`, async ($, on) => {
      const clock = stubSession(on, SNAP, { USERPROFILE: 'C:\\Users\\me', ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', ANTHROPIC_AUTH_TOKEN: 'sk-device', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' })
      noShell = true
      ranges = []
      on('classic.SessionStart', () => ({}))
      root = 'C:\\Users\\me'
      const path = '/Users/me/.claude/projects/p/s1.jsonl'
      files[path] = `${before()}${userRecord(asked)}\n${later}${filler(9 * MiB)}`
      await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
      await $.classic.SessionStart({ session_id: SESSION.id, transcript_path: 'C:' + path.replaceAll('/', '\\'), source: 'startup' })
      await clock.advance(10_000)
      expect(sent['X-Band-Title']).toBe(title && encodeURIComponent(title))
      expect(ranges.length).toBeGreaterThan(2)
      expect(Math.max(...ranges.map(([, length]) => length))).toBeLessThanOrEqual(4 * MiB) // more is refused
    })
  }
}

test('a reset in place waiting for a second reading shows on the tile and in the pane when it counts', async ($, on) => {
  // d•••'s weekly reading fell with its reset time unchanged: the plugin holds the figure before
  // it until a second reading confirms the fall, in 3 minutes at the latest. k•••'s wait is over:
  // what it shows is what counts.
  const confirming = (id: string, by: number) => (c: SnapCred) => c.id === id
    ? { ...c, windows: c.windows.map(w => (w.kind === '7d' ? { ...w, confirming: { remaining: 1, by: iso(by) } } : w)) }
    : c
  const snap: Snap = {
    ...SNAP,
    providers: {
      claude: {
        ...SNAP.providers.claude!,
        credentials: SNAP.providers.claude!.credentials.map(confirming('claude-d', 3 * 60_000)).map(confirming('claude-k', -1_000)),
      },
    },
  }
  stubSession(on, snap)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
    expect(await ui.find({ text: /^42%( used)?$/ })).toBeDefined()
    // A terminal tile is narrower than the caption, which breaks between its parts.
    const reset = new Date(NOW + 27 * H).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const weekly = (await ui.find({ key: 'week' }))?.text
    expect(weekly).toMatch(/58% left.*counted in 3 min.*resets /)
    expect(weekly).toEndWith(reset)
    await ui.unmount()
    for (const bodyColumns of [72, 56]) {
      const pane = await $.ui.mount({
        plugin: 'quota-band', surface, component: 'Pane', requestId: 'quota',
        props: { title: 'Accounts and quota', isFocused: true, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
      } as never)
    expect((await pane.find({ key: 'w-claude-d-7d' }))?.text).toMatch(/58% left.*counted in 3 min.*resets /)
    expect((await pane.find({ key: 'w-claude-k-7d' }))?.text).toMatch(/93% left.*resets /)
      await pane.unmount()
    }
  }
})

test('quota pane lists every window kind for every account and says what the settings do', async ($, on) => {
  const snap: Snap = {
    ...SNAP,
    providers: {
      claude: {
        ...SNAP.providers.claude!,
        credentials: SNAP.providers.claude!.credentials.map(c =>
          c.id === 'claude-k'
            ? { ...c, windows: [...c.windows, { kind: '7d_fable', label: 'Weekly Fable', remaining: 1, reset_at: iso(30 * 24 * H), observed_at: iso(-60_000), stale: false }] }
            : { ...c, absent: ['7d_opus'] }),
      },
    },
  }
  stubSession(on, snap)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({
      plugin: 'quota-band', surface, component: 'Pane', requestId: 'quota',
      props: { title: 'Accounts and quota', isFocused: true, bodyColumns: 56, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
    } as never)
    expect(await pane.find({ text: /^not reported yet$/ })).toBeDefined() // d••• has not said a Fable window
    // A limit no account reports, one says it has not: its row is there to say so.
    expect(await pane.find({ text: /^Weekly Opus$/ })).toBeDefined()
    expect(await pane.find({ text: /^no such limit$/ })).toBeDefined()
    expect(await pane.find({ text: /^this session · Expected for new sessions$/ })).toBeDefined()
    expect(await pane.find({ text: /^Any Claude model used up$/ })).toBeDefined()
    expect(await pane.find({ text: /^1\. gpt-6-sol \(Codex\) · your choice in the band$/ })).toBeDefined()
    // Every bar leaves the longest caption beside one its whole line.
    const bars = await Promise.all(['w-claude-d-5h', 'w-claude-d-7d_fable', 'w-claude-k-7d'].map(key => pane.find({ key })))
    const widths = bars.map(row => {
      const group = (row?.props.flexDirection === 'column' ? row.children[0] : row) as Exclude<Node, string>
      return Number((group.children![2] as Exclude<Node, string>).props?.width)
    })
    expect(new Set(widths).size).toBe(1)
    expect(widths[0]).toBeGreaterThanOrEqual(8)
    await pane.unmount()
  }
})

test('each pane account shows its oldest reading once, independent of other accounts and providers', async ($, on) => {
  const snap: Snap = JSON.parse(JSON.stringify(SNAP))
  const [d, k] = snap.providers.claude!.credentials
  d!.windows[0]!.observed_at = iso(-22_000)
  d!.windows[1]!.observed_at = iso(-25 * 60_000)
  k!.windows[0]!.observed_at = iso(-7 * 60_000)
  snap.providers.codex = { health: 'healthy', credentials: [
    { ...k!, id: 'codex-x', label: 'x•••', windows: [{ ...k!.windows[0]!, observed_at: iso(-22_000) }] },
    { ...k!, id: 'codex-y', label: 'y•••', windows: [] },
  ] }
  stubSession(on, snap)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({ plugin: 'quota-band', surface, ...PANE_MOUNT } as never)
    expect((await pane.find({ key: 'c-claude-d' }))?.text).toContain('25m ago')
    expect((await pane.find({ key: 'c-claude-k' }))?.text).toContain('7m ago')
    expect((await pane.find({ key: 'c-codex-x' }))?.text).toContain('just now')
    expect(linesIn(await pane.drawn() as never).filter(line => /just now|\dm ago/.test(line))).toHaveLength(3)
    await pane.unmount()
  }
})

for (const [lang, five, weekly, extra, stale, incomplete, age, reset, left] of [
  ['en', '5-hour', 'Weekly', '30-day · Secondary', 'stale', 'incomplete', '1m ago', 'resets', '100% left'],
  ['zh-TW', '5 小時', '每週', '30 天 · 次要時段', '資料過時', '讀數不完整', `1${NB}分鐘前`, '重設', '剩 100%'],
  ['ru', '5 часов', 'Неделя', '30 дней · Второй лимит', 'устарело', 'неполные данные', `1${NB}мин назад`, 'сброс', 'Осталось 100%'],
] as const) {
  const at = (hours: number, minutes = 0) => new Date(NOW + hours * H + minutes * 60000)
  const clock = (d: Date) => d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const day = (d: Date) => d.toLocaleDateString(lang, { month: 'numeric', day: 'numeric' }) +
    (lang === 'zh-TW' ? ' ' + d.toLocaleDateString(lang, { weekday: 'short' }) : '')
  const date = (d: Date) => lang === 'zh-TW' ? `${day(d)} ${clock(d)} 重設` : `${reset} ${day(d)} ${clock(d)}`
  const today = clock(at(3, 20))
  const captions = [
    [five, stale + ' · ' + (lang === 'zh-TW' ? `今天 ${today} 重設` : lang === 'ru' ? `сброс сегодня в ${today}` : `resets today ${today}`)],
    [weekly, incomplete + ' · ' + date(at(27))], [extra, date(at(98))],
  ] as const
  test(`the quota pane in ${lang} keeps each caption whole, beside its meter or under it, at any width`, async ($, on) => {
    const window = (kind: string, remaining: number, reset: number, stale = false): SnapWindow =>
      ({ kind, label: kind, remaining, reset_at: iso(reset), observed_at: iso(-60_000), stale })
    const x: SnapCred = {
      ...SNAP.providers.claude!.credentials[0]!, incomplete: true, limiting_window: '7d',
      windows: [window('5h', 0, 3 * H + 20 * 60_000, true), window('7d', 0.58, 27 * H), window('30d#secondary', 0.4, 98 * H)],
    }
    stubSession(on, { ...SNAP, providers: { claude: { health: 'healthy', credentials: [x] } } }, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const texts = (node: Node): string[] => typeof node === 'string' ? [node]
      : node.type === 'Text' ? [(node.children ?? []).map(c => texts(c).join('')).join('')] : (node.children ?? []).filter(Boolean).flatMap(texts)
    for (const surface of ['terminal', 'desktop'] as const) for (const bodyColumns of [40, 56, 80, 120]) {
      const at = `${surface} at ${bodyColumns} columns`
      const cols = Math.max(36, (surface === 'desktop' ? Math.floor(bodyColumns * .89) : bodyColumns) - 1)
      const pane = await $.ui.mount({ plugin: 'quota-band', surface, ...PANE_MOUNT, props: { ...PANE_MOUNT.props, bodyColumns } } as never)
      expect((await pane.find({ key: 'c-claude-d' }))?.text).toContain(age)
      const below: { caption: string; bar: number; indents: number[] }[] = []
      for (const [k, kind] of ['5h', '7d', '30d#secondary'].entries()) {
        const [label, caption] = captions[k]!
        const row = (await pane.find({ key: `w-claude-d-${kind}` })) as unknown as Exclude<Node, string>
        expect(drawnWidth(row), `${label}, ${at}`).toBeLessThanOrEqual(cols)
        const under = row.props?.flexDirection === 'column'
        const [name] = (under ? (row.children![0] as typeof row) : row).children as [typeof row]
        const nameWidth = Number(name.props?.width)
        expect(texts(name).join(' ')).toBe(label)
        for (const part of texts(name)) expect(nameWidth, `${label}, ${at}`).toBeGreaterThan(columnsOf(part))
        // One line where a bar of six cells still fits beside the caption.
        expect(under, `${label}, ${at}`).toBe(nameWidth + columnsOf(left) + 3 + 6 + columnsOf(caption) > cols)
        const lines = texts(row).slice(texts(under ? row.children![0]! : row).length - (under ? 0 : 1))
        expect(lines.join(' · '), at).toBe(caption)
        if (columnsOf(caption) <= cols) expect(lines, at).toEqual([caption])
        if (under) below.push({ caption, bar: nameWidth + columnsOf(left) + 2, indents: row.children!.slice(1).map(line => Number((line as typeof row).props?.paddingLeft)) })
      }
      // The captions under their meters share one column: the bar's where all of them fit there.
      const fits = below.every(({ caption, bar }) => bar + columnsOf(caption) <= cols)
      for (const { caption, bar, indents } of below) expect([...new Set(indents)], `${caption}, ${at}`).toEqual([fits ? bar : 0])
      for (const key of ['h-claude', 'c-claude-d', 's-claude-d']) expect(drawnWidth((await pane.find({ key })) as never), `${key}, ${at}`).toBeLessThanOrEqual(cols)
      for (let k = 0; k < 4; k++) {
        const row = (await pane.find({ key: `set-${k}` })) as unknown as Exclude<Node, string>
        expect(row, `set-${k}, ${at}`).toBeDefined()
        // Beside its name a value keeps room to read; under it, it wraps only between words.
        if (row.props?.flexDirection === 'column') for (const word of texts(row).flatMap(line => line.split(' '))) expect(columnsOf(word) + 2, `set-${k}, ${at}`).toBeLessThanOrEqual(cols)
        else expect(cols - Number((row.children![0] as typeof row).props?.width), `set-${k}, ${at}`).toBeGreaterThanOrEqual(24)
      }
      await pane.unmount()
    }
  })
}

for (const [lang, counted] of [['zh-TW', `3${NB}分鐘內確認`], ['zh-CN', `3${NB}分钟内确认`], ['ru', `проверка через 3${NB}мин`]] as const) {
  test(`a reading waiting for its second keeps the minutes and their unit together in ${lang}`, async ($, on) => {
    const snap: Snap = JSON.parse(JSON.stringify(SNAP))
    for (const w of snap.providers.claude!.credentials[0]!.windows) if (w.kind === '7d') w.confirming = { remaining: 1, by: iso(3 * 60_000) }
    stubSession(on, snap, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
      expect((await ui.find({ key: 'week' }))?.text, surface).toContain(counted)
      await ui.unmount()
    }
  })
}

for (const [lang, cold, warm, size] of [
  ['ru', '≈$3,30', '$0,08', '1,2M / 1M'],
  ['en', '≈$3.30', '$0.08', '1.2M / 1M'],
  ['zh-TW', '≈$3.30', '$0.08', '1.2M / 1M'],
  ['zh-CN', '≈$3.30', '$0.08', '1.2M / 1M'],
] as const) {
  test(`both bands write a cold turn's price and the context's size with the decimal mark of ${lang}`, async ($, on) => {
    const clock = stubSession(on, SNAP, { ...LOCAL_ENV, LANG: lang }, 1_234_567)
    stepReplies(on)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    await reply($)
    await minutes(clock, 70)
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(200, false) })
      const alert = (await ui.find({ key: 'alert' }))?.text ?? ''
      expect(alert, surface).toContain(cold)
      expect(alert, surface).toContain(warm)
      const cache = (await ui.find({ key: 'cache' }))?.text
      expect(cache, surface).toContain('412k')
      expect(cache, surface).toContain(cold.slice(1))
      if (surface === 'desktop') expect((await ui.find({ key: 'ctx' }))?.text).toContain(size)
      await ui.unmount()
    }
  })
}

for (const [lang, any, family, one, ask] of [
  ['en', 'Any Claude model used up', 'claude-fable models used up', 'claude-haiku-5-5 used up', 'your choice in the band'],
  ['zh-TW', '任何 Claude 模型已用完', 'claude-fable 系列模型已用完', 'claude-haiku-5-5 已用完', '在額度列選擇'],
  ['zh-CN', '任何 Claude 模型已用完', 'claude-fable 系列模型已用完', 'claude-haiku-5-5 已用完', '在额度栏选择'],
  ['ru', 'Любая модель Claude: квота исчерпана', 'Модели claude-fable: квота исчерпана', 'claude-haiku-5-5: квота исчерпана', 'выберите в строке квоты'],
] as const) {
  test(`the quota pane says in ${lang} whose quota starts each replacement order`, async ($, on) => {
    const step = { provider: 'codex', model: 'gpt-6-sol', mode: 'ask', offer: 'offered' } as const
    stubSession(on, {
      ...SNAP,
      config: { ...SNAP.config, fallback_map: { 'claude:*': [step], 'claude:claude-fable*': [step], 'claude:claude-haiku-5-5': [step] } },
    }, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...PANE_MOUNT } as never)
    for (const text of [any, family, one, `1. gpt-6-sol (Codex) · ${ask}`]) expect(await pane.findAll({ text }), text).not.toHaveLength(0)
    await pane.unmount()
  })
}

for (const [lang, floor, said] of [
  ['en', 12.5, 'less than 12.5% left over 5 hours'],
  ['en', 99.99, 'less than 99.99% left over 5 hours'],
  ['zh-TW', 12.5, '5 小時額度剩不到 12.5% 的帳號'],
  ['ru', 12.5, 'за 5 ч осталось менее 12,5%'],
] as const) {
  test(`the quota pane says in ${lang} what a floor of ${floor}% avoids, with the reader's decimal mark`, async ($, on) => {
    stubSession(on, { ...SNAP, config: { ...SNAP.config, min_five_hour_left_percent: floor } }, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    for (const surface of ['terminal', 'desktop'] as const) {
      const pane = await $.ui.mount({ plugin: 'quota-band', surface, ...PANE_MOUNT } as never)
      expect(await pane.findAll({ text: said }), surface).not.toHaveLength(0)
      await pane.unmount()
    }
  })
}

for (const [lang, title, settings, opened, writing, quota, handoff, from] of [
  ['en', 'Accounts and quota', 'quota-band settings', 'Quota pane opened.', 'Writing the handoff note…', /^Show proxy accounts, 5-hour and weekly quota windows, and fallback routes$/, /^Hand off to a new session: a note on this one is saved/, 'Continue from this handoff note (saved at PATH):'],
  ['zh-TW', '帳號與額度', 'quota-band 設定', '已開啟額度面板。', '正在撰寫摘要…', /^顯示 proxy 帳號、5 小時與每週額度，以及替代模型順序$/, /^交接到新對話：/, '請從這份交接摘要繼續（儲存於 PATH）：'],
  ['zh-CN', '账号与额度', 'quota-band 设置', '已打开额度面板。', '正在撰写摘要…', /^显示代理账号、5 小时与每周额度，以及替代模型顺序$/, /^交接到新对话：/, '请从这份交接摘要继续（保存于 PATH）：'],
  ['ru', 'Аккаунты и квоты', 'Настройки quota-band', 'Панель квот открыта.', 'Создаётся резюме…', /^Показать аккаунты прокси, квоты за 5 часов и неделю/, /^Передать работу в новый диалог:/, 'Продолжите с этого резюме (сохранено в PATH):'],
] as const) {
  test(`Claude Code gets the band's commands, titles and replies in ${lang}`, async ($, on) => {
    const env: Record<string, string> = { ...LOCAL_ENV, LANG: lang }
    const titles: string[] = []
    on('ui.open', (_$, e) => {
      titles.push(String(e.title))
      return { value: undefined } as never
    })
    const clock = stubSession(on, SNAP, env)
    stepReplies(on)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    expect(Object.keys(registered).sort()).toEqual(['handoff', 'quota'])
    expect(registered.quota).toMatch(quota)
    expect(registered.handoff).toMatch(handoff)
    const run = (command: string) => $.command.run({ command, args: '', origin: { kind: 'composer' }, presentation: 'inline' } as never)
    expect((await run('quota') as { text?: string }).text).toBe(opened)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
    await ui.press({ key: 'quota' })
    await ui.unmount()
    await reply($)
    expect((await run('handoff') as { text?: string }).text).toBe(writing)
    for (let k = 0; k < 20 && !submitted.length; k++) await clock.settle()
    expect(submitted.at(-1)?.split('\n')[0]).toBe(from.replace('PATH', Object.keys(files)[0]!))
    env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
    await clock.advance(10_000)
    const direct = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
    await direct.press({ key: 'settings' })
    await direct.unmount()
    expect(titles).toEqual([title, title, settings])
  })
}

test('switch walks from the provider to its newest models and routes the session', async ($, on) => {
  const snap: Snap = {
    ...SNAP,
    providers: {
      ...SNAP.providers,
      codex: { health: 'healthy', credentials: [{ id: 'codex-k', auth_index: '3', label: 'k•••', order: 1, tier: 1, reason: 'weekly quota resets soonest', sessions: 0, windows: [] }] },
    },
  }
  stubSession(on, snap)
  models = [
    { id: 'gpt-6.1-sol', owned_by: 'openai', created: 3 }, { id: 'gpt-6-astra', owned_by: 'openai', created: 1 },
    { id: 'gpt-6-sol', owned_by: 'openai', created: 2 }, { id: 'gpt-image-2', owned_by: 'openai', created: 4 },
  ]
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  await ui.press({ key: 'switch' })
  expect((await ui.find({ key: 'ask' }))?.text).toMatch(/switch account/i)
  await ui.press({ key: 'prov-codex' })
  expect(await ui.find({ key: 'model-gpt-6.1-sol' })).toBeDefined()
  expect(await ui.find({ key: 'model-gpt-6-astra' })).toBeDefined()
  expect(await ui.find({ key: 'model-gpt-6-sol' })).toBeUndefined() // an older sol
  expect(await ui.find({ key: 'model-gpt-image-2' })).toBeUndefined()
  await ui.press({ key: 'model-gpt-6.1-sol' })
  expect((await ui.find({ key: 'ask' }))?.text).toContain('OpenAI')
  await ui.press({ key: 'yes-move' })
  expect(commands).toMatchObject([{ action: 'route', provider: 'codex', model: 'gpt-6.1-sol', session: 's1' }])
  await ui.unmount()
})


test('under transfer off the menu offers no provider, and a suspended route keeps back', async ($, on) => {
  const codex = { health: 'healthy', credentials: [{ id: 'codex-k', auth_index: '3', label: 'k•••', order: 1, tier: 1, reason: 'weekly quota resets soonest', sessions: 0, windows: [] }] }
  const note = 'Routes to another provider are off in the policy. Press the Back button in the band to leave the route.'
  const off: Snap = {
    ...SNAP,
    config: { ...SNAP.config, fallback_map: {}, transfer: 'off' },
    providers: { ...SNAP.providers, codex },
    sessions: {
      s1: {
        ...SNAP.sessions.s1!, requested_model: 'claude-opus-5-5', route_note: note,
        route: { provider: 'codex', model: 'gpt-6.1-sol', auto: false, at: iso(-60_000) },
      },
    },
  }
  stubSession(on, off)
  models = [{ id: 'gpt-6.1-sol', owned_by: 'openai', created: 3 }] // listed, yet not offered
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await ui.find({ text: /^→ gpt-6.1-sol$/ })).toBeUndefined() // the next turn does not run it
  expect(await ui.find({ text: /Route paused/ })).toBeDefined()
  await ui.press({ key: 'switch' })
  expect(await ui.find({ key: 'to-claude-k' })).toBeDefined() // the account switch stays
  expect(await ui.find({ key: 'prov-codex' })).toBeUndefined()
  await ui.press({ key: 'unroute' })
  expect(commands).toMatchObject([{ action: 'unroute', session: 's1' }])
  await ui.unmount()
})

test('under transfer manual the menu keeps every provider it lists', async ($, on) => {
  const codex = { health: 'healthy', credentials: [{ id: 'codex-k', auth_index: '3', label: 'k•••', order: 1, tier: 1, reason: 'weekly quota resets soonest', sessions: 0, windows: [] }] }
  stubSession(on, { ...SNAP, config: { ...SNAP.config, fallback_map: {}, transfer: 'manual' }, providers: { ...SNAP.providers, codex } })
  models = [{ id: 'gpt-6.1-sol', owned_by: 'openai', created: 3 }]
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  await ui.press({ key: 'switch' })
  await ui.press({ key: 'prov-codex' })
  await ui.press({ key: 'model-gpt-6.1-sol' })
  expect((await ui.find({ key: 'ask' }))?.text).toContain('OpenAI')
  await ui.press({ key: 'yes-move' })
  expect(commands).toMatchObject([{ action: 'route', provider: 'codex', model: 'gpt-6.1-sol', session: 's1' }])
  await ui.unmount()
})

test('the chosen view stays put while waiting and working', async ($, on) => {
  stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const working = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, true) })
  expect(await working.find({ key: 'view-line' })).toBeDefined()
  expect(await working.find({ text: /^Week(ly)? total$/ })).toBeDefined()
  await working.unmount()
  // Folding remains available when the turn is idle.
  const idle = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await idle.find({ text: /^Week(ly)? total$/ })).toBeDefined()
  await idle.press({ key: 'view-line' })
  expect(await idle.find({ text: /^Week(ly)? total$/ })).toBeUndefined()
  expect(await idle.find({ key: 'view-cards' })).toBeDefined()
  await idle.unmount()
  // Too narrow for cards: nothing to open.
  const narrow = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(45, true) })
  expect(await narrow.find({ key: 'view-cards' })).toBeUndefined()
  await narrow.unmount()
})


/** A reply that read 400k of the conversation from the cache and wrote 12k: the cache is warm. */
const WARM_STEP = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 12_000 }
/** One turn of the reader's: it starts, Claude replies, it ends. */
let turnNo = 0
const reply = async ($: Engine) => {
  const turnId = `t${++turnNo}`
  await $.turn.start({ text: 'go on', turnId } as never)
  for await (const chunk of $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5' } as never)) void chunk
  await $.turn.complete({ turnId, answer: 'Done.', durationMs: 1, isAborted: false, reason: 'answer' } as never)
}
const stepReplies = (on: On) => on('turn.step', async function* (_$, e) {
  await duringStep?.()
  return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage: WARM_STEP } as never
})

const routeSnapshotForReply = (target: string, sequence: number): Snap => ({
  ...SNAP,
  sequence,
  config: { ...SNAP.config, fallback_map: { 'claude:claude-fable*': [{ provider: 'claude', model: target || 'claude-opus-5-5', mode: 'auto' }] } },
  sessions: { s1: {
    ...SNAP.sessions.s1!, model: target || 'claude-fable-5-2', requested_model: 'claude-fable-5-2',
    served_auth_id: 'claude-d',
    route: target ? { provider: 'claude', model: target, from: 'claude-fable-5-2', auto: true, at: iso(sequence > 7 ? 5_000 : -2 * H) } : undefined,
  } },
})
/** Moves the clock on minute by minute, the proxy writing its snapshot as it does. */
const minutes = async (clock: MockClock, n: number) => {
  for (let m = 0; m < n; m++) {
    snapshot = { ...snapshot, generated_at: new Date(clock.now()).toISOString() }
    await clock.advance(60_000)
  }
}
const rowText = async ($: Engine, key = 'alert') => {
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  const row = await ui.find({ key })
  await ui.unmount()
  return row?.text ?? ''
}
const composer = (text: string, extra: Record<string, unknown> = {}) => ({ text, origin: { kind: 'composer' }, wait: false, ...extra }) as never

test("band in the desktop app, signed in to Claude directly, shows that account's own limits and asks no proxy", async ($, on) => {
  stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })
  limits = [{ kind: 'five_hour', percentUsed: 31, resetsAt: iso(2 * H) }, { kind: 'seven_day', percentUsed: 12, resetsAt: iso(50 * H) }]
  await $.session.start({ cwd: SESSION.cwd, surface: 'desktop', isInteractive: true } as never)
  expect(sentTo).toBe('') // no /band read: there is no proxy
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
    expect(await ui.find({ text: /proxy|quota-pilot|404/ })).toBeUndefined()
    expect(await ui.find({ text: /claude\.ai/ })).toBeDefined()
    expect(await ui.find({ text: /^69% left$/ })).toBeDefined() // the 5-hour limit, as Claude Code reports it
    expect(await ui.find({ text: /^88% left$/ })).toBeDefined()
    expect(await ui.find({ key: 'switch' })).toBeUndefined() // no accounts to switch to, or to list
    expect(await ui.find({ key: 'quota' })).toBeUndefined()
    expect(await ui.find({ text: /^Week(ly)? total$/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('band on a direct login to a plan with no 5-hour limit leaves its tile out, once Claude Code has reported its limits', async ($, on) => {
  const clock = stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const band = async () => {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
    const tiles = [(await ui.find({ key: 'five' }))?.text ?? '', (await ui.find({ key: 'week' }))?.text ?? '']
    await ui.unmount()
    return tiles
  }
  // Before any reply Claude Code reports no limit at all: nothing is known yet.
  expect((await band())[0]).toMatch(/after the first reply/)
  limits = [{ kind: 'seven_day', percentUsed: 12, resetsAt: iso(50 * H) }]
  await clock.advance(10_000)
  const [five, week] = await band()
  expect(five).toBe('')
  expect(week).toMatch(/88% left/)
  const desk = await $.ui.mount({ plugin: 'quota-band', surface: 'desktop', ...BAND(100, false) })
  const rows = await Promise.all(['cards-0', 'cards-1'].map(key => desk.find({ key })))
  expect(rows.map(r => r?.children.length)).toEqual([1, 3])
  expect(await desk.find({ key: 'five' })).toBeUndefined()
  expect(await desk.find({ key: 'fable' })).toBeUndefined()
  await desk.unmount()
  // The pane says it, once.
  const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...PANE_MOUNT } as never)
  expect((await pane.findAll({ type: 'Text', text: /No 5-hour limit$/ })).length).toBe(1)
  await pane.unmount()
})

const WEEK: SnapWindow = { kind: '7d', label: 'Weekly', remaining: 0.36, reset_at: iso(62 * H), observed_at: iso(-60_000), stale: false }
const FABLE: SnapWindow = { kind: '7d_fable', label: 'Weekly Fable', remaining: 0.84, reset_at: iso(110 * H), observed_at: iso(-60_000), stale: false }
const FIVE = SNAP.providers.claude!.credentials[0]!.windows[0]!

/** The snapshot with both accounts on a plan of these windows, which says it has none of `absent`, and the session on `model`. */
const onPlan = (windows: SnapWindow[], absent: string[], model: string): Snap => ({
  ...SNAP,
  providers: { claude: { ...SNAP.providers.claude!, credentials: SNAP.providers.claude!.credentials.map(c => ({ ...c, plan: 'Ultra', windows, absent })) } },
  sessions: { s1: { ...SNAP.sessions.s1!, model } },
})

type Drawn = { props?: { key?: string }; children?: unknown[] }
const keyOf = (node: unknown) => String((node as Drawn).props?.key ?? '')
/** The band's tiles in a terminal `columns` wide, row by row, each by its key. */
const tileRows = async ($: Engine, columns: number): Promise<string[][]> => {
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(columns, false) })
  const tiles = await ui.find({ key: 'tiles' })
  await ui.unmount()
  const rows = (tiles?.children ?? []) as Drawn[]
  return rows.some(r => keyOf(r).startsWith('row-')) ? rows.map(r => (r.children ?? []).map(keyOf)) : [rows.map(keyOf)]
}

test('a plan without a 5-hour limit has no 5-hour tile, card or meter; the pane keeps per-account rows', async ($, on) => {
  stubSession(on, onPlan([WEEK], ['5h', '7d_fable', '7d_opus', '7d_sonnet'], 'claude-opus-5-5'))
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    for (const working of [false, true]) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, working) })
      expect(await ui.find({ text: /^(5-hour|5h)$/ })).toBeUndefined()
      expect(await ui.find({ text: /no such limit/ })).toBeUndefined()
      expect(await ui.find({ text: /^36% left$/ })).toBeDefined() // the week stays
      await ui.unmount()
    }
  }
  expect(await tileRows($, 160)).toEqual([['account', 'week', 'fable', 'ctx', 'cache', 'all']])
  expect(await tileRows($, 100)).toEqual([['account', 'week', 'fable'], ['ctx', 'cache', 'all']])
  expect(await tileRows($, 80)).toEqual([['account', 'week', 'fable'], ['ctx', 'cache', 'all']])
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({ plugin: 'quota-band', surface, ...PANE_MOUNT } as never)
    for (const id of ['claude-d', 'claude-k']) {
      for (const kind of ['5h', '7d_fable', '7d_opus', '7d_sonnet']) {
        expect((await pane.find({ key: `w-${id}-${kind}` }))?.text).toMatch(/no such limit$/)
      }
    }
    expect((await pane.findAll({ type: 'Text', text: /^Weekly$/ })).length).toBe(2)
    await pane.unmount()
  }
})

for (const model of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5']) {
  test(`a plan without a 5-hour limit shows Fable beside the week on ${model}, even with more left`, async ($, on) => {
    // As Claude's Ultra reports it: no 5-hour limit, and Fable's week with more left than the week.
    stubSession(on, onPlan([WEEK, FABLE], ['5h', '7d_opus', '7d_sonnet'], model))
    selectedModel = model
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
      const [week, fable] = [await ui.find({ key: 'week' }), await ui.find({ key: 'fable' })]
      const day = (hours: number) => new Date(NOW + hours * H).toLocaleDateString('en', { month: 'numeric', day: 'numeric' })
      expect(week?.text).toMatch(/Weekly.*36% left/)
      expect(week?.text).toContain('resets ' + day(62))
      expect(week?.text).not.toMatch(/Fable/)
      expect(fable?.text).toMatch(/Weekly Fable.*84% left/)
      expect(fable?.text).toContain('resets ' + day(110))
      await ui.unmount()
      // On one line: the week, then Fable's.
      const line = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, true) })
      expect((await line.find({ key: 'week' }))?.text).toMatch(/36% left/)
      expect((await line.find({ key: 'fable' }))?.text).toMatch(/84% left/)
      await line.unmount()
    }
    // In the place the 5-hour tile had.
    expect(await tileRows($, 160)).toEqual([['account', 'week', 'fable', 'ctx', 'cache', 'all']])
    // At their narrowest the tiles have no room for "used" beside "Weekly Fable": every figure goes without.
    const tight = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(142, false) })
    expect((await tight.find({ key: 'fable' }))?.text).toMatch(/^Weekly Fable84% left━/)
    expect((await tight.find({ key: 'week' }))?.text).toMatch(/^Weekly36% left━/)
    expect((await tight.find({ key: 'ctx' }))?.text).toMatch(/^Context42% used━/)
    await tight.unmount()
    expect(await tileRows($, 100)).toEqual([['account', 'week', 'fable'], ['ctx', 'cache', 'all']])
  })
}

test("Fable stays visible when tighter and across model changes; other models keep their weekly limit", async ($, on) => {
  const tight = { ...FABLE, remaining: 0.1 }
  const clock = stubSession(on, onPlan([WEEK, tight], ['5h', '7d_opus', '7d_sonnet'], 'claude-fable-5-2'))
  selectedModel = 'claude-fable-5-2'
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect((await ui.find({ key: 'week' }))?.text).toMatch(/^Weekly36% left/)
  expect((await ui.find({ key: 'fable' }))?.text).toMatch(/^Weekly Fable10% left/)
  await ui.unmount()
  // Too narrow for both: the one with less left stays.
  const narrow = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(44, true, 1) })
  expect(await narrow.find({ key: 'fable' })).toBeDefined()
  expect(await narrow.find({ key: 'week' })).toBeUndefined()
  await narrow.unmount()
  selectedModel = 'claude-opus-5-5'
  snapshot = { ...onPlan([WEEK, tight], ['5h', '7d_opus', '7d_sonnet'], 'claude-opus-5-5'), sequence: 8 }
  await clock.advance(10_000)
  for (const surface of ['terminal', 'desktop'] as const) {
    const opus = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
    expect((await opus.find({ key: 'fable' }))?.text).toMatch(/^Weekly Fable10% left/)
    expect((await opus.find({ key: 'week' }))?.text).toMatch(/^Weekly36% left/)
    await opus.unmount()
  }
  // A model with a weekly limit of its own and no tile for it still shows that one while it is the tighter.
  snapshot = { ...onPlan([WEEK, FABLE, { ...tight, kind: '7d_opus', label: 'Weekly Opus' }], ['5h'], 'claude-opus-5-5'), sequence: 9 }
  await clock.advance(10_000)
  const own = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect((await own.find({ key: 'week' }))?.text).toMatch(/^Weekly Opus10% left/)
  expect((await own.find({ key: 'fable' }))?.text).toMatch(/^Weekly Fable84% left/)
  await own.unmount()
})

test('the expected account shows Fable before the first proxied request', async ($, on) => {
  stubSession(on, { ...onPlan([WEEK, FABLE], ['5h'], 'claude-opus-5-5'), sessions: {} })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
    expect((await ui.find({ key: 'account' }))?.text).toMatch(/expected/)
    expect((await ui.find({ key: 'fable' }))?.text).toMatch(/Weekly Fable.*84% left/)
    expect(await ui.find({ key: 'five' })).toBeUndefined()
    await ui.unmount()
  }
})

test('Fable follows Claude account ownership across Codex routes, expected picks and returns', async ($, on) => {
  const claude = onPlan([WEEK, FABLE], ['5h'], 'claude-opus-5-5')
  const providers = {
    ...claude.providers,
    codex: { ...SNAP.providers.claude!, credentials: [{
      ...SNAP.providers.claude!.credentials[0]!, id: 'codex-a', label: 'a•••',
      plan: 'Plus', windows: [WEEK], absent: ['5h'],
    }] },
  }
  const routed = {
    ...SNAP.sessions.s1!, provider: 'codex', model: 'gpt-6.1-sol',
    requested_model: 'claude-opus-5-5', auth_id: 'codex-a', auth_label: 'a•••',
    route: { provider: 'codex', model: 'gpt-6.1-sol', auto: false, at: iso(-60_000) },
  }
  const clock = stubSession(on, { ...claude, providers })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const states: { model: string; sessions: Snap['sessions']; fable: boolean }[] = [
    { model: SESSION.model, sessions: claude.sessions, fable: true },
    { model: SESSION.model, sessions: { s1: routed }, fable: false },
    { model: SESSION.model, sessions: { s1: { ...routed, auth_id: 'removed' } }, fable: false },
    { model: 'gpt-6.1-sol', sessions: {}, fable: false },
    { model: 'gpt-6.1-sol', sessions: { s1: { ...routed, requested_model: 'gpt-6.1-sol', route: undefined } }, fable: false },
    { model: SESSION.model, sessions: claude.sessions, fable: true },
  ]
  for (const state of states) {
    selectedModel = state.model
    snapshot = { ...claude, providers, expected: { codex: 'codex-a' }, sessions: state.sessions, sequence: snapshot.sequence + 1 }
    await clock.advance(10_000)
    for (const surface of ['terminal', 'desktop'] as const) {
      for (const working of [false, true]) {
        const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, working) })
        expect(Boolean(await ui.find({ key: 'fable' }))).toBe(state.fable)
        if (state.sessions.s1?.auth_id === 'removed') {
          expect(await ui.find({ text: /Removed account/ })).toBeDefined()
          expect(await ui.find({ text: /36% left/ })).toBeUndefined()
        } else {
          expect((await ui.find({ key: 'week' }))?.text).toMatch(/36% left/)
        }
        expect(await ui.find({ key: 'five' })).toBeUndefined()

        expect(await ui.find({ text: /not reported yet/ })).toBeUndefined()
        await ui.unmount()
      }
    }
  }
})

test('an account with no Fable limit of its own says so in the tile, and one not read yet says that', async ($, on) => {
  const clock = stubSession(on, onPlan([WEEK], ['5h', '7d_fable', '7d_opus', '7d_sonnet'], 'claude-fable-5-2'))
  selectedModel = 'claude-fable-5-2'
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
    const fable = (await ui.find({ key: 'fable' }))?.text ?? ''
    expect(fable).toMatch(/^Weekly Fable.*no separate limit\s*$/)
    expect(fable).not.toMatch(/%/) // no figure where there is no limit
    await ui.unmount()
    // One line has meters only: none for a limit the account lacks.
    const line = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, true) })
    expect(await line.find({ key: 'fable' })).toBeDefined()
    await line.unmount()
  }
  snapshot = { ...onPlan([WEEK], ['5h'], 'claude-fable-5-2'), sequence: 8 }
  await clock.advance(10_000)
  const unread = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect((await unread.find({ key: 'fable' }))?.text).toMatch(/not reported yet/)
  await unread.unmount()
})

test('a plan with a 5-hour limit retains two quota tiles and the tighter weekly reading', async ($, on) => {
  const clock = stubSession(on, onPlan([FIVE, WEEK, FABLE], ['7d_opus', '7d_sonnet'], 'claude-fable-5-2'))
  selectedModel = 'claude-fable-5-2'
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  expect(await tileRows($, 165)).toEqual([['account', 'five', 'week', 'ctx', 'cache', 'all']])
  expect(await tileRows($, 120)).toEqual([['account', 'five', 'week'], ['ctx', 'cache', 'all']])
  expect(await tileRows($, 100)).toEqual([['account', 'five', 'week'], ['ctx', 'cache', 'all']])
  for (const remaining of [0.84, 0.1]) {
    snapshot = { ...onPlan([FIVE, WEEK, { ...FABLE, remaining }], ['7d_opus', '7d_sonnet'], 'claude-fable-5-2'), sequence: snapshot.sequence + 1 }
    await clock.advance(10_000)
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
      expect(await ui.find({ key: 'fable' })).toBeUndefined()
      expect((await ui.find({ key: 'five' }))?.text).toMatch(/5-hour.*12% left/)
      expect((await ui.find({ key: 'week' }))?.text).toMatch(remaining === 0.84 ? /Weekly36% left/ : /Weekly Fable10% left/)
      await ui.unmount()
      const line = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, true) })
      expect(await line.find({ key: 'fable' })).toBeUndefined()
      expect(await line.find({ key: 'five' })).toBeDefined()
      expect((await line.find({ key: 'week' }))?.text).toMatch(remaining === 0.84 ? /36% left/ : /10% left/)
      await line.unmount()
    }
  }
})

test('a cold turn is told before it is sent: why, how much it rewrites, and what it costs', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  expect(await rowText($)).toBe('')
  // Past the hour the cache keeps: the next turn writes it all again.
  await minutes(clock, 70)
  expect(await rowText($)).toMatch(/^! Cache expired 10m ago.*Next turn rebuilds the cache.*rewrites 412k tokens.*≈\$3\.30 \(\$0\.08 warm\)\s*hand off\s*ok$/)
  // A narrower terminal gets the same amounts.
  const narrow = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(120, false) })
  expect((await narrow.find({ key: 'alert' }))?.text).toMatch(/^! Cache expired 10m ago.*Next turn rebuilds the cache.*rewrites 412k tokens.*≈\$3\.30 \(\$0\.08 warm\)\s*hand off\s*ok$/)
  await narrow.unmount()
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  await ui.press({ key: 'cold-ok' })
  expect(await ui.find({ key: 'alert' })).toBeUndefined() // dismissed for this cold spell
  await ui.unmount()
})

test('three cold warning rows and three chooser rows leave only the remaining height for cards', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  await minutes(clock, 70)
  for (const [rows, key] of [[7, 'short'], [10, 'balances'], [12, 'tiles']] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(103, false, rows) })
    await ui.press({ key: 'switch' })
    expect(await ui.find({ key: 'cold-ok' })).toBeDefined()
    expect(await ui.find({ key: 'to-claude-k' })).toBeDefined()
    expect(await ui.find({ key }), String(rows)).toBeDefined()
    expect(await ui.find({ key: 'view-cards' })).toBeUndefined()
    await ui.press({ key: 'no' })
    await ui.unmount()
  }
})

test('the turn that pays for a cold cache is not told the next one starts cold', async ($, on) => {
  const steps = { first: NO_CONTENT as unknown }
  on('turn.step', async function* (_$, e) {
    yield steps.first as never
    return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage: WARM_STEP } as never
  })
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  await minutes(clock, 70)
  expect(await rowText($)).toMatch(/^! Cache expired 10m ago/)
  // The reader sends a message without pressing ok: its first step waits, then answers.
  const step = await holdStep($, 'cold', NO_CONTENT, steps)
  snapshot = { ...snapshot, generated_at: new Date(clock.now()).toISOString() }
  await clock.advance(10_000)
  for (const surface of ['terminal', 'desktop'] as const) expect(await liveText($, 200, surface)).toBe('')
  // Another terminal switches the session meanwhile: that is the following turn's cost.
  snapshot = { ...snapshot, sequence: 8, generated_at: new Date(clock.now()).toISOString(), sessions: { s1: {
    ...SNAP.sessions.s1!, auth_id: 'claude-k', served_auth_id: 'claude-d',
    last_switch: { from: 'claude-d', to: 'claude-k', at: new Date(clock.now()).toISOString(), kind: 'user' },
  } } }
  await clock.advance(10_000)
  for (const surface of ['terminal', 'desktop'] as const) expect(await liveText($, 200, surface)).toMatch(/Account changed.*Next turn rebuilds the cache/)
  await step.next()
})

test('a switch while the cache is warm says what it costs, and can hand off first', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  await ui.press({ key: 'switch' })
  await ui.press({ key: 'to-claude-k' })
  expect((await ui.find({ key: 'ask' }))?.text).toMatch(/Switch to k•••\?\s*The next turn then starts cold: it rewrites 412k tokens, ≈\$3\.30/)
  expect(commands).toHaveLength(0) // nothing sent yet
  await ui.press({ key: 'yes-move' })
  expect(commands).toMatchObject([{ action: 'switch', auth_id: 'claude-k' }])
  await ui.unmount()
  // The proxy moves the session: its next turn is cold, which the reader chose, so the notice
  // does not tell it again.
  snapshot = { ...SNAP, sequence: 8, sessions: { s1: { ...SNAP.sessions.s1!, auth_id: 'claude-k', served_auth_id: 'claude-d' } } }
  await clock.advance(10_000)
  expect(await rowText($)).toBe('')
})

test('a move the reader did not choose is told', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  // The proxy moved the session on its own: d••• stopped answering.
  snapshot = { ...SNAP, sequence: 8, sessions: { s1: { ...SNAP.sessions.s1!, auth_id: 'claude-k', served_auth_id: 'claude-d' } } }
  await clock.advance(10_000)
  expect(await rowText($)).toMatch(/Account changed.*rewrites 412k tokens/)
})

test('a session on an API key straight to Anthropic counts a 5-minute cache', async ($, on) => {
  stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: 'sk-ant-test' })
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  expect(await ui.find({ text: /^expires in 5m$/ })).toBeDefined()
  await ui.unmount()
})

test('a routed session is not taken for one whose model changed', async ($, on) => {
  const routed: Snap = {
    ...SNAP,
    providers: { ...SNAP.providers, codex: { health: 'healthy', credentials: [{ id: 'codex-a', auth_index: '9', label: 'a•••', order: 1, tier: 1, reason: '', sessions: 1, windows: [] }] } },
    sessions: { s1: { ...SNAP.sessions.s1!, provider: 'codex', model: 'gpt-6.1-sol', requested_model: 'claude-opus-5-5', auth_id: 'codex-a', served_auth_id: 'codex-a', route: { provider: 'codex', model: 'gpt-6.1-sol', auto: false, at: iso(-60_000) } } },
  }
  stubSession(on, routed)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  expect(await rowText($)).toBe('')
})

for (const [transition, before, after] of [
  ['creation', '', 'claude-opus-5-5'],
  ['replacement', 'claude-opus-5-5', 'claude-sonnet-5-5'],
  ['return', 'claude-opus-5-5', ''],
] as const) {
  test(`a cached reply confirms route ${transition}, so its next turn is not told as cold`, async ($, on) => {
    const clock = stubSession(on, routeSnapshotForReply(before, 7), { ...LOCAL_ENV, CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' })
    selectedModel = 'claude-fable-5-2'
    stampReads = true
    stepReplies(on)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    await clock.advance(5_000)
    duringStep = () => { snapshot = routeSnapshotForReply(after, 8) }
    await $.turn.start({ text: 'go on', turnId: 'r1' } as never)
    for await (const chunk of $.turn.step({ turnId: 'r1', index: 0, model: 'claude-fable-5-2' } as never)) void chunk
    await $.turn.complete({ turnId: 'r1', answer: 'Done.', durationMs: 1, isAborted: false, reason: 'answer' } as never)
    await clock.settle()
    expect(await rowText($)).not.toContain('Next turn rebuilds the cache')
  })
}

for (const confirmation of ['network failure', 'missing session', 'a read that gave up'] as const) {
  test(`an unconfirmed cached reply records an unknown route after ${confirmation}`, async ($, on) => {
    const clock = stubSession(on, routeSnapshotForReply('', 7), { ...LOCAL_ENV, CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' })
    selectedModel = 'claude-fable-5-2'
    stampReads = true
    stepReplies(on)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    await clock.advance(5_000)
    duringStep = () => {
      snapshot = routeSnapshotForReply('claude-opus-5-5', 8)
      if (confirmation === 'network failure') failure = { deny: 'connect ECONNREFUSED 127.0.0.1:8317' }
      else if (confirmation === 'missing session') snapshot = { ...snapshot, sessions: {} }
      else hang = /\/band$/
    }
    await $.turn.start({ text: 'go on', turnId: 'r1' } as never)
    const stepped = (async () => {
      for await (const chunk of $.turn.step({ turnId: 'r1', index: 0, model: 'claude-fable-5-2' } as never)) void chunk
    })()
    // The step's read gives up at the deadline.
    if (confirmation === 'a read that gave up') await clock.advance(3_000)
    await stepped
    await $.turn.complete({ turnId: 'r1', answer: 'Done.', durationMs: 1, isAborted: false, reason: 'answer' } as never)
    await clock.settle()
    failure = undefined
    hang = undefined
    snapshot = routeSnapshotForReply('claude-opus-5-5', 9)
    await clock.advance(10_000)
    expect(await rowText($)).not.toContain('Next turn rebuilds the cache')
  })
}

test('a resume while confirming a reply cannot restore the old cache or effort', async ($, on) => {
  const clock = stubSession(on, routeSnapshotForReply('', 7))
  selectedModel = 'claude-fable-5-2'
  stepReplies(on)
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  duringStep = () => {
    duringId = async () => {
      duringId = undefined
      await $.session.end({ reason: 'resume', sessionId: SESSION.id } as never)
      currentId = 's-other'
    }
  }
  await $.turn.start({ text: 'go on', turnId: 'r1' } as never)
  for await (const chunk of $.turn.step({ turnId: 'r1', index: 0, model: 'claude-fable-5-2', effort: 'max' } as never)) void chunk
  await clock.settle()
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  expect(await ui.find({ text: /^waiting$/ })).toBeDefined()
  expect(await ui.find({ text: /max/ })).toBeUndefined()
  await ui.unmount()
})

test('a handoff runs once however often it is asked, and leaves a conversation that changed meanwhile', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  // While the note is written the reader resumes another conversation.
  forkReply = { value: { isAnswered: true, text: '## Goal\nShip it.', usage: { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 412_000, cache_creation_input_tokens: 0 } } } as never
  duringFork = () => { currentId = 's-other' }
  const ask = () => $.command.run({ command: 'handoff', args: 'and then the tests', origin: { kind: 'composer' }, presentation: 'inline' } as never)
  await Promise.all([ask(), ask()])
  for (let k = 0; k < 20 && !filled.length; k++) await clock.settle()
  expect(forks).toHaveLength(1)
  expect(currentId).toBe('s-other') // not cleared
  expect(submitted).toEqual([])
  expect(filled).toEqual(['and then the tests']) // the message is back in the prompt
  expect(await rowText($, 'notice')).toMatch(/Note saved at ~\/.*; the conversation changed or went on while it was written, so it was not cleared/)
})

test('a handoff whose message names a file puts it all in the prompt, for Enter to send', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  forkReply = { value: { isAnswered: true, text: '## Goal\nShip it.', usage: { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 412_000, cache_creation_input_tokens: 0 } } } as never
  await $.command.run({ command: 'handoff', args: 'fix @src/auth.ts', origin: { kind: 'composer' }, presentation: 'inline' } as never)
  for (let k = 0; k < 20 && !filled.length; k++) await clock.settle()
  expect(currentId).toBe('s2')
  expect(submitted).toEqual([])
  expect(filled.at(-1)).toMatch(/## Goal\nShip it\.\n\n---\n\nfix @src\/auth\.ts$/)
  expect(await rowText($, 'notice')).toMatch(/^· New session ready: press Enter to start from the note saved at ~\/.*\.md/)
})

test('handoff writes the note, saves it, clears, and starts the new session from it with the message given', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  forkReply = { value: { isAnswered: true, text: '## Goal\nShip the login page.', usage: { input_tokens: 5, output_tokens: 90, cache_read_input_tokens: 412_000, cache_creation_input_tokens: 0 } } } as never
  await $.command.run({ command: 'handoff', args: 'then the signup page', origin: { kind: 'composer' }, presentation: 'inline' } as never)
  // The command answers at once; the handoff goes on after it.
  for (let k = 0; k < 20 && !submitted.length; k++) await clock.settle()
  expect(forks[0]).toMatch(/Goal \(what the user wants, and why\); Done/)
  expect(forks[0]).toMatch(/then the signup page/)
  const path = Object.keys(files)[0] ?? ''
  expect(path).toMatch(/^\/Users\/me\/\.cache\/cliproxy-kit\/handoff\/s1-\d{8}-\d{6}\.md$/)
  expect(files[path]).toBe('## Goal\nShip the login page.')
  expect(currentId).toBe('s2') // cleared
  expect(submitted.at(-1)).toBe(`Continue from this handoff note (saved at ${path}):\n\n## Goal\nShip the login page.\n\n---\n\nthen the signup page`)
  expect(await rowText($, 'notice')).toMatch(/Handed off: the new session starts from ~\/\.cache\/cliproxy-kit\/handoff\/s1-/)
})

test('hand off first: the switch waits for the new session, then moves it', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  forkReply = { value: { isAnswered: true, text: '## Goal\nShip it.', usage: { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 412_000, cache_creation_input_tokens: 0 } } } as never
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  await ui.press({ key: 'switch' })
  await ui.press({ key: 'to-claude-k' })
  await ui.press({ key: 'handoff-move' })
  await ui.unmount()
  for (let k = 0; k < 20 && !submitted.length; k++) await clock.settle()
  expect(currentId).toBe('s2')
  // The proxy refuses a command for a session it has not seen: nothing goes yet.
  await clock.advance(10_000)
  expect(commands).toHaveLength(0)
  // The note's turn ran through the proxy: the new session moves.
  snapshot = { ...SNAP, sequence: 9, sessions: { ...SNAP.sessions, s2: { ...SNAP.sessions.s1! } } }
  await clock.advance(10_000)
  expect(commands).toMatchObject([{ action: 'switch', auth_id: 'claude-k', session: 's2' }])
  await clock.advance(10_000)
  expect(commands).toHaveLength(1) // once
})

/** What the proxy answers once it no longer knows the session's owner, each way it can happen. */
const LOST: [string, () => void][] = [
  ['a changed boot_id', () => { snapshot = { ...SNAP, boot_id: 'b2', sequence: 1 } }],
  ['a rejected key', () => { failure = { value: { status: 401, ok: false, headers: {}, text: '{}' } } }],
]
const NOTE = { value: { isAnswered: true, text: '## Goal\nShip it.', usage: { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 412_000, cache_creation_input_tokens: 0 } } } as never
const NOTE_PATH = /~\/\.cache\/cliproxy-kit\/handoff\/s1-\d{8}-\d{6}\.md/
const handoff = ($: Engine, args = '') => $.command.run({ command: 'handoff', args, origin: { kind: 'composer' }, presentation: 'inline' } as never)
const settled = async ($: Engine, clock: MockClock) => {
  for (let k = 0; k < 40 && !/\.md/.test(await rowText($, 'notice')); k++) await clock.settle()
  return rowText($, 'notice')
}

test('a proxy without Quota Pilot neither stops a handoff nor hides that it runs', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  failure = { value: { status: 404, ok: false, headers: {}, text: '' } }
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  forkReply = NOTE
  // The note takes longer than several reads of /band, each a 404.
  const seen: string[] = []
  duringFork = async () => {
    for (let k = 0; k < 4; k++) {
      await clock.advance(10_000)
      seen.push(`${await rowText($)}|${await rowText($, 'notice')}`)
    }
  }
  await handoff($, 'then the signup page')
  expect(await settled($, clock)).toMatch(NOTE_PATH)
  expect(seen).toEqual(Array(4).fill('! Enable Quota Pilot|· Writing the handoff note…'))
  expect(currentId).toBe('s2')
  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toMatch(/## Goal\nShip it\.\n\n---\n\nthen the signup page$/)
})

test('a proxy that keeps refusing leaves an open question and the cache reading', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  failure = { value: { status: 404, ok: false, headers: {}, text: '' } }
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  // Past the hour the cache keeps: still known, read after read.
  await minutes(clock, 70)
  failure = undefined
  await clock.advance(10_000)
  expect(await rowText($)).toMatch(/^! Cache expired 10m ago/)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  await ui.press({ key: 'alert-handoff' })
  failure = { value: { status: 404, ok: false, headers: {}, text: '' } }
  await clock.advance(10_000) // the snapshot goes, once, with what was open on it
  await ui.unmount()
  await clock.advance(30_000)
  expect(await rowText($)).toBe('! Enable Quota Pilot')
})

for (const [name, lose] of LOST) {
  for (const surface of ['before', 'after'] as const) {
    test(`${name} ${surface} the conversation ends, while /clear runs, loses neither the note nor the message`, async ($, on) => {
      const clock = stubSession(on, SNAP)
      stepReplies(on)
      on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
      await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
      await reply($)
      forkReply = NOTE
      const end = () => $.session.end({ reason: 'clear', sessionId: SESSION.id } as never)
      duringClear = async () => {
        if (surface === 'after') await end()
        lose()
        await clock.advance(20_000)
        expect(await rowText($, 'notice')).toMatch(/^· Writing the handoff note…/)
        if (surface === 'before') await end()
      }
      await handoff($, 'then the signup page')
      expect(await settled($, clock)).toMatch(/^· Handed off: the new session starts from ~\/\.cache\/cliproxy-kit\/handoff\/s1-/)
      expect(submitted).toHaveLength(1)
      expect(submitted[0]).toMatch(/## Goal\nShip it\.\n\n---\n\nthen the signup page$/)
    })
  }

  test(`${name} during a handoff discards its queued switch alone, and says so`, async ($, on) => {
    const clock = stubSession(on, SNAP)
    stepReplies(on)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    await reply($)
    forkReply = NOTE
    duringFork = async () => {
      lose()
      await clock.advance(10_000)
    }
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
    await ui.press({ key: 'switch' })
    await ui.press({ key: 'to-claude-k' })
    await ui.press({ key: 'handoff-move' })
    await ui.unmount()
    const said = await settled($, clock)
    expect(said).toMatch(NOTE_PATH)
    expect(said).toMatch(/ · Switch to k••• · Not applied/)
    expect(submitted).toHaveLength(1)
    failure = undefined
    snapshot = { ...SNAP, boot_id: 'b2', sequence: 9, sessions: { ...SNAP.sessions, s2: SNAP.sessions.s1! } }
    await clock.advance(20_000)
    expect(commands).toHaveLength(0)
  })
}

for (const [name, lose] of LOST) for (const sends of [true, false]) {
  test(`${name} while the note is ${sends ? 'sent' : 'put in the prompt'} says the switch was not applied`, async ($, on) => {
    const clock = stubSession(on, SNAP)
    stepReplies(on)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    await reply($)
    forkReply = NOTE
    takesPrompt = sends
    duringSubmit = async () => {
      lose()
      await clock.advance(10_000)
    }
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
    await ui.press({ key: 'switch' })
    await ui.press({ key: 'to-claude-k' })
    await ui.press({ key: 'handoff-move' })
    await ui.unmount()
    const said = await settled($, clock)
    expect(said).toMatch(NOTE_PATH)
    expect(said).toMatch(/ · Switch to k••• · Not applied/)
    expect(submitted).toHaveLength(sends ? 1 : 0)
    failure = undefined
    snapshot = { ...SNAP, boot_id: 'b2', sequence: 9, sessions: { ...SNAP.sessions, s2: SNAP.sessions.s1! } }
    await clock.advance(20_000)
    expect(commands).toHaveLength(0)
  })
}

test('a proxy lost after the handoff keeps the words that name its note, and drops the switch it left', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  forkReply = NOTE
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  await ui.press({ key: 'switch' })
  await ui.press({ key: 'to-claude-k' })
  await ui.press({ key: 'handoff-move' })
  await ui.unmount()
  expect(await settled($, clock)).not.toContain('Not applied')
  snapshot = { ...SNAP, boot_id: 'b2', sequence: 9, sessions: { ...SNAP.sessions, s2: SNAP.sessions.s1! } }
  await clock.advance(20_000)
  const said = await rowText($, 'notice')
  expect(said).toMatch(NOTE_PATH)
  expect(said).toMatch(/ · Switch to k••• · Not applied/)
  expect(commands).toHaveLength(0)
})

test('a handoff whose note could be neither sent nor put in the prompt names the note and offers the message again', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  forkReply = NOTE
  takesPrompt = false
  await handoff($, 'then the signup page')
  expect(await settled($, clock)).toMatch(/New session started\. Note saved at ~/)
  expect(filled).toHaveLength(0)
  expect(refused.at(-1)).toBe('then the signup page')
})

test('a reply of the conversation a resume left is not taken for the new one', async ($, on) => {
  stubSession(on, SNAP)
  stepReplies(on)
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  // While the reply streams the reader resumes another conversation.
  duringStep = () => $.session.end({ reason: 'resume', sessionId: SESSION.id } as never)
  await reply($)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  expect(await ui.find({ text: /^waiting$/ })).toBeDefined() // nothing known of the new one's cache
  await ui.unmount()
  // Nor its end: the new conversation has had no turn.
  const after = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  await after.press({ key: 'view-line' })
  await after.unmount()
  const viewed = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  expect(await viewed.find({ text: /^Week(ly)? total$/ })).toBeUndefined() // still the view chosen for this turn
  await viewed.unmount()
})

test('a resumed conversation whose cache expired is told cold before its first message', async ($, on) => {
  stubSession(on, SNAP)
  on('classic.SessionStart', () => ({}))
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await $.classic.SessionStart({ session_id: SESSION.id, source: 'resume', model: 'claude-opus-5-5', context_tokens: 412_000, seconds_since_last_response: 2 * 3600, prompt_cache_likely_expired: true } as never)
  expect(await rowText($)).toMatch(/^! Cache expired 1h ago.*rewrites 412k tokens/)
})

test('a handoff leaves a conversation that went on while its note was written', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  forkReply = { value: { isAnswered: true, text: '## Goal\nShip it.', usage: { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 412_000, cache_creation_input_tokens: 0 } } } as never
  // The reader sends another message meanwhile: the note does not cover its turn.
  duringFork = () => $.turn.start({ text: 'one more thing', turnId: 't-more' } as never)
  await $.command.run({ command: 'handoff', args: '', origin: { kind: 'composer' }, presentation: 'inline' } as never)
  for (let k = 0; k < 20 && !(await rowText($, 'notice')); k++) await clock.settle()
  expect(currentId).toBe(SESSION.id)
  expect(await rowText($, 'notice')).toMatch(/went on while it was written, so it was not cleared/)
})

test("a handoff note follows the reader's own prompt when there is one, and the built-in one else", async ($, on) => {
  const clock = stubSession(on, SNAP, { ...LOCAL_ENV, CLAUDE_CONFIG_DIR: '/Users/me/.config/claude' })
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  forkReply = { value: { isAnswered: true, text: '- ship it', usage: { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 412_000, cache_creation_input_tokens: 0 } } } as never
  // Under CLAUDE_CONFIG_DIR, as Claude Code's own folder; blank, it is none.
  files['/Users/me/.config/claude/quota-band/handoff-prompt.md'] = '  \n'
  duringFork = async () => {
    expect(await rowText($, 'notice')).toMatch(/^· Writing the handoff note…/)
  }
  await $.command.run({ command: 'handoff', args: '', origin: { kind: 'composer' }, presentation: 'inline' } as never)
  for (let k = 0; k < 20 && !submitted.length; k++) await clock.settle()
  expect(forks[0]).toMatch(/^Write a handoff note so a new session can carry on this work/)
  // The reader's own: it replaces how the note is written; the context still follows it.
  currentId = SESSION.id
  submitted = []
  files['/Users/me/.config/claude/quota-band/handoff-prompt.md'] = 'Three bullet points: what is done, what is next, what to avoid.\n'
  duringFork = async () => {
    expect(await rowText($, 'notice')).toMatch(/^· Writing the handoff note with your prompt…/)
  }
  await $.command.run({ command: 'handoff', args: 'then the tests', origin: { kind: 'composer' }, presentation: 'inline' } as never)
  for (let k = 0; k < 20 && !submitted.length; k++) await clock.settle()
  expect(forks[1]).toMatch(/^Three bullet points: what is done, what is next, what to avoid\.\n\nYour latest reply, which may be missing from this request, was:\nDone\.\n\nThe new session gets this message from the user right after the note:\nthen the tests$/)
})

test('with confirmColdAbove 0 a switch while the cache is warm asks first', { options: { confirmColdAbove: 0 } }, async ($, on) => {
  stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(200, false) })
    await ui.press({ key: 'switch' })
    await ui.press({ key: 'to-claude-k' })
    expect(await ui.find({ key: 'yes-move' })).toBeDefined()
    expect(commands).toHaveLength(0) // nothing sent before the reader says so
    await ui.press({ key: 'no' })
    await ui.unmount()
  }
})

test('a number stays on the line of its unit', () => {
  for (const [lang, said] of [['zh-TW', [`1${NB}天`, `3${NB}小時`]], ['zh-CN', [`1${NB}天`, `3${NB}小时`]], ['ru', [`1${NB}дн.`, `3${NB}ч`]]] as const)
    expect(duration('1d 3h', lang).split(' ')).toEqual([...said])
  expect(duration('40m', 'zh-TW').split(' ')).toHaveLength(1)
})

const PANE_MOUNT = { component: 'Pane', requestId: 'quota', props: { title: 'Accounts and quota', isFocused: true, bodyColumns: 72, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} } }

test('the pane says which fallback no account serves, and which the plugin could not check', async ($, on) => {
  stubSession(on, {
    ...SNAP,
    config: {
      ...SNAP.config,
      fallback_map: {
        'claude:claude-fable*': [
          { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto', stop: 'unserved' },
          { provider: 'codex', model: 'gpt-6-sol', mode: 'ask', stop: 'unchecked' },
        ],
        'claude:claude-haiku*': [{ provider: 'claude', model: 'claude-sonnet-5-5', mode: 'auto' }],
        'claude:claude-opus*': [{ provider: 'codex', model: 'gpt-6.1-sol', mode: 'ask', offer: 'offered' }],
      },
    },
  })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...PANE_MOUNT } as never)
  expect(await pane.find({ text: /^claude-fable models used up$/ })).toBeDefined()
  expect(await pane.find({ text: /^1\. claude-opus-5-5 \(Claude\) · no account serves it$/ })).toBeDefined()
  expect(await pane.find({ text: /^2\. gpt-6-sol \(Codex\) · not checked$/ })).toBeDefined()
  expect(await pane.find({ text: /^claude-haiku models used up$/ })).toBeDefined()
  expect(await pane.find({ text: /^1\. claude-sonnet-5-5 \(Claude\)$/ })).toBeDefined()
  expect(await pane.find({ text: /^1\. gpt-6\.1-sol \(Codex\) · your choice in the band$/ })).toBeDefined()
  await pane.unmount()
})

// While every Codex account serving the offered target is used up the plugin marks the step used up
// and the band shows no choice; once a reading has quota left it is a choice again.
for (const [offer, words] of [['used_up', /^1\. gpt-6-sol \(Codex\) · used up$/], ['offered', /^1\. gpt-6-sol \(Codex\) · your choice in the band$/]] as const) {
  test(`the pane words an offered step the plugin marks ${offer}`, async ($, on) => {
    stubSession(on, { ...SNAP, config: { ...SNAP.config, fallback_map: { 'claude:*': [{ provider: 'codex', model: 'gpt-6-sol', mode: 'ask', offer }] } } })
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...PANE_MOUNT } as never)
    expect(await pane.find({ text: words })).toBeDefined()
    expect(await pane.find({ text: offer === 'used_up' ? /your choice in the band/ : /used up for now/ })).toBeUndefined()
    await pane.unmount()
  })
}

test('the pane shows a skipped question and the next local step', async ($, on) => {
  stubSession(on, {
    ...SNAP,
    config: {
      ...SNAP.config,
      transfer: 'manual',
      fallback_map: {
        'claude:claude-fable*': [
          { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
          { provider: 'codex', model: 'gpt-6-sol', mode: 'ask', stop: 'transfer_manual' },
          { provider: 'claude', model: 'claude-sonnet-5-5', mode: 'auto' },
        ],
      },
    },
  })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...PANE_MOUNT } as never)
  expect(await pane.find({ text: /^1\. claude-opus-5-5 \(Claude\)$/ })).toBeDefined()
  expect(await pane.find({ text: /^2\. gpt-6-sol \(Codex\) · manual switch only$/ })).toBeDefined()
  expect(await pane.find({ text: /^3\. claude-sonnet-5-5 \(Claude\)$/ })).toBeDefined()
  expect(await pane.find({ text: /your choice in the band/ })).toBeUndefined()
  await pane.unmount()
})

test('the pane shows a step after one the walk would choose as an ordinary backup', async ($, on) => {
  stubSession(on, {
    ...SNAP,
    config: {
      ...SNAP.config,
      fallback_map: {
        'claude:claude-fable*': [
          { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
          { provider: 'claude', model: 'claude-sonnet-5-5', mode: 'auto' },
        ],
      },
    },
  })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...PANE_MOUNT } as never)
  expect(await pane.find({ text: /^2\. claude-sonnet-5-5 \(Claude\)$/ })).toBeDefined()
  expect(await pane.find({ text: /stops/ })).toBeUndefined()
  await pane.unmount()
})

test('the pane marks every step after the one that ends the walk', async ($, on) => {
  stubSession(on, {
    ...SNAP,
    config: {
      ...SNAP.config,
      fallback_map: {
        'claude:claude-fable*': [
          { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto', stop: 'target_unread' },
          { provider: 'claude', model: 'claude-sonnet-5-5', mode: 'auto', after: 1 },
          { provider: 'codex', model: 'gpt-6-sol', mode: 'ask', after: 1 },
        ],
      },
    },
  })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...PANE_MOUNT } as never)
  expect(await pane.find({ text: /^1\. claude-opus-5-5 \(Claude\) · quota unknown$/ })).toBeDefined()
  expect(await pane.find({ text: /^2\. claude-sonnet-5-5 \(Claude\) · stops after step 1$/ })).toBeDefined()
  expect(await pane.find({ text: /^3\. gpt-6-sol \(Codex\) · stops after step 1$/ })).toBeDefined()
  await pane.unmount()
})

test("the pane lists the band's settings, on both surfaces", async ($, on) => {
  stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({ plugin: 'quota-band', surface, ...PANE_MOUNT } as never)
    expect(await pane.find({ text: /^from 60% of the context$/ })).toBeDefined()
    expect(await pane.find({ text: /^from 100k tokens, while the cache is warm$/ })).toBeDefined()
    await pane.unmount()
  }
})

test("a session signed in directly gets a settings control, and its pane shows the band's settings", async ($, on) => {
  stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })
  await $.session.start({ cwd: SESSION.cwd, surface: 'desktop', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
    expect(await ui.find({ key: 'settings' })).toBeDefined()
    await ui.unmount()
    const pane = await $.ui.mount({ plugin: 'quota-band', surface, ...PANE_MOUNT } as never)
    expect(await pane.find({ text: /direct login/ })).toBeDefined()
    expect(await pane.find({ text: /^A switch asks first$/ })).toBeDefined()
    await pane.unmount()
  }
})

test('a direct quota pane keeps the handoff question and context alert out of its error line', async ($, on) => {
  stubSession(on, SNAP, { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }, 620_000)
  await $.session.start({ cwd: SESSION.cwd, surface: 'desktop', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
    const pane = await $.ui.mount({ plugin: 'quota-band', surface, ...PANE_MOUNT } as never)
    expect((await pane.find({ key: 'ctx' }))?.text).toContain('62% used')
    expect(await pane.find({ key: 'error' })).toBeUndefined()
    await ui.press({ key: 'alert-handoff' })
    expect(await ui.find({ key: 'yes-handoff' })).toBeDefined()
    expect(await pane.find({ key: 'error' })).toBeUndefined()
    await ui.press({ key: 'no' })
    await pane.unmount()
    await ui.unmount()
  }
})

test('desktop pane draws a positive fraction below half a percent and leaves zero empty', async ($, on) => {
  const snap: Snap = JSON.parse(JSON.stringify(SNAP))
  const [five, week] = snap.providers.claude!.credentials[0]!.windows
  five!.remaining = 0.004
  week!.remaining = 0
  const other = snap.providers.claude!.credentials[1]!.windows
  other[0]!.remaining = 0.625
  other[1]!.remaining = 0.58
  stubSession(on, snap)
  await $.session.start({ cwd: SESSION.cwd, surface: 'desktop', isInteractive: true } as never)
  const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'desktop', ...PANE_MOUNT } as never)
  const fills = (node: Node): number[] => {
    if (!node || typeof node === 'string') return []
    if (node.props?.height === '100%') return [parseFloat(String(node.props.width))]
    return (node.children ?? []).flatMap(fills)
  }
  const low = await pane.find({ key: 'w-claude-d-5h' })
  expect(low?.text).toContain('<1% left')
  expect(fills(low as never)).toEqual([1])
  expect(fills(await pane.find({ key: 'w-claude-d-7d' }) as never)).toEqual([])
  expect(fills(await pane.find({ key: 'w-claude-k-5h' }) as never)).toEqual([63])
  expect(fills(await pane.find({ key: 'w-claude-k-7d' }) as never)).toEqual([58])
  await pane.unmount()
})

test("without quota data from the proxy the pane still shows the band's settings", async ($, on) => {
  stubSession(on, SNAP)
  failure = { value: { status: 404, ok: false, headers: {}, text: '' } }
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...PANE_MOUNT } as never)
  expect(await pane.find({ text: /Enable Quota Pilot/ })).toBeDefined()
  expect(await pane.find({ text: /^Handoff suggested$/ })).toBeDefined()
  await pane.unmount()
})

test('a move says why from its record, in a short form where the row would not fit, on both surfaces', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const m of moves) {
    snapshot = {
      ...SNAP,
      generated_at: new Date(clock.now()).toISOString(),
      sessions: { s1: { ...SNAP.sessions.s1!, auth_id: 'claude-k', served_auth_id: 'claude-k', last_switch: { from: 'claude-d', to: 'claude-k', at: new Date(clock.now() - 60_000).toISOString(), ...m.switch } } },
    }
    // A rest's end, from the band's now, which a read moves on 10 s.
    if (m.until_in !== undefined) {
      const until = new Date(clock.now() + 10_000 + m.until_in).toISOString()
      snapshot.sessions.s1!.last_switch!.cause = { ...m.switch.cause, until }
      const view = SNAP.providers.claude!
      const credentials = view.credentials.map(c => c.id === 'claude-d' ? { ...c, rest: { until, moments: 2 } } : c)
      snapshot.providers = { ...SNAP.providers, claude: { ...view, credentials } }
    }
    await clock.advance(10_000)
    const full = `Switched d••• → k••• · ${m.why}`
    const short = `Switched d••• → k••• · ${m.short}`
    const wide = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
    expect((await wide.find({ key: 'alert' }))?.text, m.name).toMatch(new RegExp(`^· ${esc(full)}\\s*ok$`))
    expect(await wide.find({ key: 'switch-back' }), m.name).toBeUndefined() // no listing since d••• failed
    await wide.unmount()
    // At 80 columns (a 79-column row) the row and its control fit on one line: padding, the mark,
    // the words, a space and ok.
    const fits = (t: string) => 4 + 2 + t.length + 2 + 'ok'.length + 2 <= 79
    const words = fits(full) ? full : short
    expect(fits(words), `${m.name}: "${words}" does not fit 80 columns`).toBe(true)
    for (const surface of ['terminal', 'desktop'] as const) {
      const narrow = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(80, false) })
      expect((await narrow.find({ key: 'alert' }))?.text, `${m.name} on the ${surface}`).toMatch(new RegExp(`${esc(words)}\\s*(ok|Ok)$`))
      await narrow.unmount()
    }
  }
})

test('a move offers switch back while the plugin says the account it left can take the session, by today\'s switch', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const moved = (kind: string, switchBack?: string) => ({
    ...SNAP,
    generated_at: new Date(clock.now()).toISOString(),
    sessions: {
      s1: {
        ...SNAP.sessions.s1!, auth_id: 'claude-k', served_auth_id: 'claude-k', switch_back: switchBack,
        last_switch: { from: 'claude-d', to: 'claude-k', at: new Date(clock.now() - 60_000).toISOString(), kind, cause: { kind: 'overloaded', status: 529, count: 1 } },
      },
    },
  })
  // d••• reads ready (tier 1) but the plugin names no switch_back: no button, whatever the tier.
  snapshot = moved('failed')
  await clock.advance(10_000)
  expect(await rowText($)).toMatch(/^· Switched d••• → k••• · d••• was busy\s*ok$/)
  // Never on the user's own switch.
  snapshot = moved('user', 'claude-d')
  await clock.advance(10_000)
  expect(await rowText($)).toMatch(/^· Switched d••• → k••• · switched by you\s*ok$/)
  snapshot = moved('failed', 'claude-d')
  await clock.advance(10_000)
  expect(await rowText($)).toMatch(/^· Switched d••• → k••• · d••• was busy\s*switch back\s*ok$/)
  // The desktop card's avatar keeps the label's case: k•••, not K•••.
  const desk = await $.ui.mount({ plugin: 'quota-band', surface: 'desktop', ...BAND(160, false) })
  const marks = (await desk.findAll({ type: 'Svg' })).map(x => String(x.props.source))
  expect(marks.some(m => m.includes('>k</text>'))).toBe(true)
  expect(marks.some(m => m.includes('>K</text>'))).toBe(false)
  await desk.unmount()
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  await ui.press({ key: 'switch-back' })
  expect(commands).toMatchObject([{ action: 'switch', auth_id: 'claude-d' }])
  await ui.unmount()
})

test('a session on a resting account is warned of its move, which counts as cold, and the cards say when it is tried again', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  const until = () => new Date(clock.now() + 4 * 60_000 + 10_000).toISOString()
  const resting = (imminent: boolean): Snap => ({
    ...SNAP,
    generated_at: new Date(clock.now()).toISOString(),
    providers: {
      claude: {
        ...SNAP.providers.claude!,
        // Resting ranks it after k•••, which can serve.
        credentials: [
          SNAP.providers.claude!.credentials[1]!,
          { ...SNAP.providers.claude!.credentials[0]!, reason: 'resting after 2 failures', back_at: until(), rest: { until: until(), moments: 2, last_kind: 'overloaded' } },
        ],
      },
    },
    sessions: { s1: { ...SNAP.sessions.s1!, ...(imminent ? { switch_imminent: true, switch_reason: 'resting after 2 failures', next_auth_id: 'claude-k' } : {}) } },
  })
  // No account known to take it: no warning, and the next turn is not cold for it.
  snapshot = resting(false)
  await clock.advance(10_000)
  expect(await rowText($)).toBe('')
  let cards = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  expect(await cards.find({ text: /^rewrites / })).toBeUndefined()
  await cards.unmount()
  snapshot = resting(true)
  await clock.advance(10_000)
  expect(await rowText($)).toMatch(/^! d••• · resting · Likely next k•••/)
  // The cache card counts the move's turn as cold.
  cards = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  expect(await cards.find({ text: /^resting · back in 4m$/ })).toBeDefined()
  expect((await cards.find({ key: 'cache' }))?.text).toMatch(/rewrites 412k.*API estimate \$3\.30/)
  await cards.unmount()
  const narrow = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(80, false) })
  expect((await narrow.find({ key: 'alert' }))?.text).toMatch(/^! d••• · resting · Likely next k•••/)
  await narrow.unmount()
  // Offered to a session on another account, it says the same.
  snapshot = { ...resting(false), sessions: { s1: { ...SNAP.sessions.s1!, auth_id: 'claude-k' } } }
  await clock.advance(10_000)
  const menu = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  await menu.press({ key: 'switch' })
  expect((await menu.find({ key: 'to-claude-d-row' }))?.text).toMatch(/^Use d•••.*resting · back in 4m · /)
  await menu.press({ key: 'no' })
  await menu.unmount()
  snapshot = resting(true)
  await clock.advance(10_000)
  // The pane says why it rests and when it is tried again, as for a limited account.
  const pane = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...PANE_MOUNT } as never)
  expect((await pane.find({ key: 's-claude-d' }))?.text).toContain('back in 4m')
  await pane.unmount()
})

test('a session whose retry got no answer is warned of its move, which counts as cold', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  snapshot = {
    ...SNAP,
    generated_at: new Date(clock.now()).toISOString(),
    sessions: { s1: { ...SNAP.sessions.s1!, switch_imminent: true, switch_reason: 'got no answer', next_auth_id: 'claude-k', takeover: 'claude-k' } },
  }
  await clock.advance(10_000)
  expect(await rowText($)).toMatch(/^! d••• · No answer · Likely next k•••/)
  // It fits 80 columns; narrower, its short form.
  const narrow = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(60, false) })
  expect((await narrow.find({ key: 'alert' }))?.text).toMatch(/^! d••• · No answer · Likely next k•••/)
  await narrow.unmount()
  const cards = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  expect((await cards.find({ key: 'cache' }))?.text).toMatch(/rewrites 412k.*API estimate \$3\.30/)
  await cards.unmount()
})

// ---- while a turn waits: the live rows ----

const TEXT = { kind: 'text', index: 0, text: 'Looking' }

/** The row while Claude works, at `cols` columns: an alert, or the row of another `key`. */
const liveText = async ($: Engine, cols = 200, surface: 'terminal' | 'desktop' = 'terminal', key = 'alert') => {
  const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(cols, true) })
  const row = await ui.find({ key })
  await ui.unmount()
  return row?.text ?? ''
}

/**
 * The snapshot while the plugin retries d••• after it lost its connection `ago` ms before the
 * proxy's now: the retry starts at once.
 */
const retrying = (proxyNow: number, ago: number, extra: Record<string, unknown> = {}): Snap => ({
  ...SNAP,
  generated_at: new Date(proxyNow).toISOString(),
  sessions: {
    s1: {
      ...SNAP.sessions.s1!, takeover: 'claude-k',
      retry: {
        account: 'claude-d', cause: { kind: 'connection', wait_ms: 900 }, first_failure_at: new Date(proxyNow - ago).toISOString(), try: 1,
        try_started_at: new Date(proxyNow - ago).toISOString(), ...extra,
      },
    },
  },
})

test('the band passes its main step through, every chunk in order, and keeps no step after it (an engine chunk is the engine\'s: tested at stepAfter)', async ($, on) => {
  on('turn.step', async function* (_$, e) {
    yield TEXT as never
    yield { kind: 'text', index: 0, text: 'more' } as never
    return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage: WARM_STEP } as never
  })
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  snapshot = retrying(clock.now(), 10_000)
  await clock.advance(2_000)
  await $.turn.start({ text: 'go on', turnId: 't1' } as never)
  const seen: unknown[] = []
  for await (const c of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5' } as never)) seen.push(c)
  expect(seen).toEqual([TEXT, { kind: 'text', index: 0, text: 'more' }])
  // No step runs: no retry row, though the plugin still names one.
  expect(await liveText($)).toBe('')
})

test('after a retry kept the session, a note says so for 15 minutes', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const kept = (cause: Record<string, unknown>, after: number, cacheRead: number): Snap => ({
    ...SNAP, generated_at: new Date(clock.now()).toISOString(),
    sessions: { s1: { ...SNAP.sessions.s1!, retry_outcome: { account: 'claude-d', cause, tries: 1, after_ms: after, cache_read: cacheRead, at: new Date(clock.now() - 1_000).toISOString() } } },
  })
  for (const [cause, after, read, row] of [
    [{ kind: 'overloaded', status: 529 }, 61_000, 400_000, 'Stayed on d••• after a busy service · Retry succeeded 61s later; cache kept'],
    [{ kind: 'connection' }, 100, 400_000, 'Stayed on d••• after a lost connection · Retry succeeded; cache kept'],
    [{ kind: 'hang', wait_ms: 135_000 }, 300, 400_000, 'Stayed on d••• after a 2m 15s hang · Retry succeeded; cache kept'],
    [{ kind: 'overloaded', status: 529 }, 61_000, 0, 'Stayed on d••• after a busy service · Retry succeeded 61s later'],
  ] as const) {
    snapshot = kept(cause, after, read)
    await clock.advance(10_000)
    expect(await rowText($)).toMatch(new RegExp(`^· ${row.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*ok$`))
  }
  await clock.advance(15 * 60_000)
  snapshot = { ...snapshot, generated_at: new Date(clock.now()).toISOString() }
  await clock.advance(10_000)
  expect(await rowText($)).toBe('')
})


// The live rows at the view, with the clocks set as a step would leave them.
describe('the live rows', () => {
  const act = { ui: () => undefined, send: () => undefined, handoff: () => undefined, quota: () => undefined, settings: () => undefined }
  const ui: UiState = {
    switchStep: '', confirm: '', move: null, held: '', coldDismissed: '', handoffDismissedAt: 0, afterHandoff: null,
    pending: [], notice: '', noticeIsError: false, busy: false, viewOverride: '', viewTurn: 0, turns: 1, dismissedSwitch: [],
    noticeLife: null,
  }
  const cache = { lastAt: NOW - 60_000, prompt: 160_000, read: 150_000, creation: 10_000, input: 10, ttlMs: H, lastAnswer: '', model: 'claude-opus-5-5', route: '' }
  /** The row at band time NOW, the band's clock `skew` ahead of the proxy's, its step as given. */
  const row = (snap: Snap, step: { startedAt: number; contentAt: number } | null, skew = 0) =>
    bandFacts({
      snap, bandError: null, now: NOW, sess: SESSION, cache, ui, models: [], working: true, settings: settingsOf({}),
      live: { step: step && { turnId: 't1', index: 0, ...step }, skew },
    }, act).top
  const proxy = (skew: number) => NOW - skew

  test('a proxied pane waiting for its first read gives a reason without a band alert', () => {
    const els = { Box: 'Box', Text: 'Text', Button: 'Button' } as never
    const i = { snap: null, bandError: null, now: NOW, sess: SESSION, cache, ui, models: [], working: false,
      settings: settingsOf({}), live: { step: null, skew: 0 } }
    const pane = quotaPane(els, C, i, bandFacts(i, act), 80, cellBar(els))
    expect(JSON.stringify(pane)).toContain('Waiting for a fresh reading')
  })

  test('card and pane round cache time to the nearest positive minute and keep the local expiry', () => {
    const now = new Date(2026, 11, 29, 8, 12).getTime()
    const els = { Box: 'Box', Text: 'Text', Button: 'Button' } as never
    for (const [seconds, minutes, expiry] of [[745, 12, '08:24'], [750, 13, '08:25'], [20, 1, '08:12']] as const) {
      const i = { snap: SNAP, bandError: null, now, sess: SESSION, cache: { ...cache, lastAt: now - H + seconds * 1000 },
        ui, models: [], working: false, settings: settingsOf({}), live: { step: null, skew: 0 } }
      const facts = bandFacts(i, act)
      expect(tiles(i, facts).find(x => x.key === 'cache')?.caption).toBe(`expires in ${minutes}m`)
      const pane = quotaPane(els, C, i, facts, 80, cellBar(els))
      expect(JSON.stringify(pane)).toContain(`Cache expires in ${minutes} min · today ${expiry}`)
    }
  })

  test('a recovery, quota reset and cache expiry at 00:46:20 share the same date and minute', () => {
    const now = new Date(2026, 11, 31, 23, 50, 20).getTime()
    const at = new Date(2027, 0, 1, 0, 46, 20).toISOString()
    const snap: Snap = JSON.parse(JSON.stringify(SNAP))
    const [d, k] = snap.providers.claude!.credentials
    d!.windows[0]!.reset_at = at
    k!.tier = 3
    k!.unavailable = true
    k!.back_at = at
    const i = { snap, bandError: null, now, sess: SESSION, cache: { ...cache, lastAt: now - 4 * 60_000 },
      ui: { ...ui, confirm: 'switch' as const }, models: [], working: false, settings: settingsOf({}), live: { step: null, skew: 0 } }
    const facts = bandFacts(i, act)
    const data = tiles(i, facts)
    expect(data.find(x => x.key === 'all')?.caption).toBe('k••• back 1/1 00:46')
    expect(data.find(x => x.key === 'five')?.caption).toBe('resets 1/1 00:46')
    expect(facts.top?.acts.find(a => a.key === 'not-claude-k')?.label).toStartWith('k••• back 1/1 00:46')
    const els = { Box: 'Box', Text: 'Text', Button: 'Button' } as never
    expect(JSON.stringify(quotaPane(els, C, i, facts, 80, cellBar(els)))).toContain('Cache expires in 56 min · 1/1 00:46')
  })

  test('a usable low account keeps its colours until the model blocks it', () => {
    const snap: Snap = JSON.parse(JSON.stringify(SNAP))
    const current = snap.providers.claude!.credentials[0]!
    current.tier = 3
    current.reason = '5-hour quota low'
    current.windows[0]!.remaining = .08
    const input = { snap, bandError: null, now: NOW, sess: SESSION, cache, ui, models: [], working: false,
      settings: settingsOf({}), live: { step: null, skew: 0 } }
    const tones = () => {
      const data = tiles(input, bandFacts(input, act))
      return ['five', 'week', 'all'].map(key => data.find(tile => tile.key === key)?.parts[0]?.tone)
    }
    expect(tones()).toEqual(['red', 'yellow', 'yellow'])
    snap.sessions.s1!.blocked = [current.id]
    expect(tones()).toEqual(['dim', 'dim', 'dim'])
  })

  const inputOf = (snap: Snap, more = {}) => ({
    snap, bandError: null, now: NOW, sess: SESSION, cache, ui, models: [], working: false,
    settings: settingsOf({}), live: { step: null, skew: 0 }, ...more,
  })

  test('the menu and the weekly total name a known return while another limit is not read again yet', () => {
    const snap: Snap = JSON.parse(JSON.stringify(SNAP))
    const k = snap.providers.claude!.credentials[1]!
    const week = k.windows.find(w => w.kind === '7d')!
    const five = k.windows.find(w => w.kind === '5h')!
    Object.assign(k, { tier: 3, unavailable: true, back_at: iso(48 * H), stale_coverage: true })
    Object.assign(week, { remaining: 0, reset_at: iso(48 * H) })
    Object.assign(five, { remaining: 1, reset_at: undefined, stale: true })
    const shown = () => {
      const input = inputOf(snap, { ui: { ...ui, confirm: 'switch' as const } })
      const facts = bandFacts(input, act)
      return [facts.top?.acts.find(a => a.key === 'not-claude-k')?.label, tiles(input, facts).find(x => x.key === 'all')?.caption]
    }
    for (const text of shown()) expect(text).toMatch(/^k••• back .*\d\d:\d\d/)
    week.reset_at = undefined
    expect(shown()[0]).toStartWith('k••• · unavailable')
    expect(shown()[1]).toBe('No confirmed successor')
  })

  test('the weekly total counts every known week while another window of an account is pending', () => {
    const snap: Snap = JSON.parse(JSON.stringify(SNAP))
    const [d, k] = snap.providers.claude!.credentials
    d!.incomplete = true
    d!.windows[0]!.confirming = true
    d!.windows[1]!.remaining = .58
    k!.windows.find(w => w.kind === '7d')!.remaining = .26
    const total = () => {
      const input = inputOf(snap)
      return tiles(input, bandFacts(input, act)).find(x => x.key === 'all')
    }
    expect(total()?.value).toBe('84% / 200% left')
    expect(total()?.parts.map(p => p.tone)).toEqual(['yellow', 'red'])
    d!.windows[1]!.confirming = true
    expect(total()?.value).toBe('incomplete')
  })

  test('only a row that names the next account takes its name out of the folded band', () => {
    const named = (session: Partial<Snap['sessions'][string]>, more = {}) => {
      const input = inputOf({ ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, takeover: 'claude-k', ...session } } }, more)
      const facts = bandFacts(input, act)
      return { title: facts.top?.title ?? '', takeover: foldedReadings(tiles(input, facts), facts).takeover }
    }
    const moved = named({ last_switch: { from: 'claude-k', to: 'claude-d', at: iso(-60_000), kind: 'idle' } as SnapSwitch })
    expect(moved.title).toContain('k•••')
    expect(moved.takeover).toBe('k••• can take over')
    const leaving = named({ switch_imminent: true, switch_reason: 'got no answer', next_auth_id: 'claude-k' })
    expect(leaving.title).toContain('Likely next k•••')
    expect(leaving.takeover).toBeFalsy()
    const step = { turnId: 't1', index: 0, startedAt: NOW - 20_000, contentAt: 0 }
    const retry = { account: 'claude-d', cause: { kind: 'hang' as const, wait_ms: 15_000 }, first_failure_at: iso(-5_000), try_started_at: iso(-4_000), tries: 1 }
    for (const clientLocale of ['en', 'zh-TW', 'zh-CN', 'ru'] as const) {
      const retrying = named({ retry } as never, { working: true, live: { step, skew: 0 }, sess: { ...SESSION, clientLocale } })
      expect(retrying.title).toContain('k•••')
      // The English row drops the name where it does not fit, so the folded line keeps it.
      expect(Boolean(retrying.takeover)).toBe(clientLocale === 'en')
    }
  })

  test('the way back names the model chosen now, not the one of the last turn', () => {
    const snap: Snap = { ...SNAP, sessions: { s1: {
      ...SNAP.sessions.s1!, provider: 'codex', model: 'gpt-6.1-sol', requested_model: 'claude-opus-5-5',
      route: { provider: 'codex', model: 'gpt-6.1-sol', auto: false, at: iso(-60_000) },
    } } }
    const move: Move = { action: 'route', fields: { provider: 'codex', model: 'gpt-6-sol' }, text: 'Switch to gpt-6-sol' }
    const facts = (model: string) => bandFacts(inputOf(snap, { sess: { ...SESSION, model }, ui: { ...ui, confirm: 'move', move } }), act)
    for (const [model, name] of [['opus[1m]', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5']] as const) {
      expect(facts(model).controls.unroute?.label).toContain(name)
      expect([facts(model).top, facts(model).under].find(r => r?.key === 'ask')?.detail).toContain(name)
    }
  })

  test('a limit of a direct login without a reset ends without a separator', () => {
    const els = { Box: 'Box', Text: 'Text', Button: 'Button' } as never
    const i = inputOf(SNAP, { snap: null, sess: { ...SESSION, proxied: false, rateLimits: [{ kind: 'seven_day', percentUsed: 40 }] } })
    const pane = JSON.stringify(quotaPane(els, C, i as never, bandFacts(i as never, act), 80, cellBar(els)))
    expect(pane).toContain('60% left')
    expect(pane).not.toMatch(/· *"/)
  })

  test('a cold cache keeps words and figures apart on a narrow terminal', () => {
    const els = { Box: 'Box', Text: 'Text', Button: 'Button' } as never
    for (const clientLocale of ['en', 'ru'] as const) {
      const i = inputOf(SNAP, { sess: { ...SESSION, clientLocale }, cache: { ...cache, prompt: 412_000, lastAt: NOW - 2 * H } })
      const facts = bandFacts(i as never, act)
      const drawn = JSON.stringify(terminalBand(els, i as never, facts, act, { bodyColumns: 60, maxRows: 30, beneath: false }, null as never))
      expect(drawn).not.toMatch(/[a-zа-я](412k|\$3)/)
      expect(drawn).toContain(clientLocale === 'en' ? 'cold' : 'холодный')
      expect(drawn).toContain('API ≈$')
    }
  })

  test('the band uses the serialized core offer despite quota windows with no reset', () => {
    const offered: Snap = {
      ...SNAP,
      config: { ...SNAP.config, fallback_map: { 'claude:claude-fable*': [{ provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' }], 'claude:*': [{ provider: 'codex', model: 'gpt-6-sol', mode: 'ask', offer: 'offered' }] } },
      providers: { claude: { ...SNAP.providers.claude!, credentials: SNAP.providers.claude!.credentials.map(c => ({
        ...c, windows: [...c.windows, ...['7d_fable', '7d_opus'].map(kind => ({
          kind, label: kind, remaining: 0, observed_at: iso(0), stale: false,
        }))],
      })) }, codex: { health: 'healthy', credentials: [{ ...SNAP.providers.claude!.credentials[0]!, id: 'codex-x', auth_index: '3', label: 'x•••' }] } },
      sessions: { s1: { ...SNAP.sessions.s1!, model: 'claude-fable-5-2', generation: 0, fallback: { provider: 'codex', model: 'gpt-6-sol', source: 'claude-fable-5-2', episode: 'q1', status: 'pending' } } },
    }
    const snap = parseSnap(JSON.stringify(offered))!
    const input = {
      snap, bandError: null, now: NOW, sess: { ...SESSION, model: 'fable[1m]' },
      cache: { ...cache, prompt: 0, lastAt: 0 }, ui, models: [], working: false,
      settings: settingsOf({}),
      live: { step: null, skew: 0 },
    }
    const sent: Move[] = []
    const facts = bandFacts(input, { ...act, send: move => sent.push(move) })
    expect(facts.top?.detail.includes('OpenAI')).toBe(true)
    expect(facts.top?.acts.map(a => a.label)).toEqual(['Keep Fable 5.2', 'Use gpt-6-sol'])
    facts.top?.acts[1]?.run?.()
    expect(sent).toMatchObject([{ action: 'use', fields: { provider: 'codex', model: 'gpt-6-sol', source: 'claude-fable-5-2', episode: 'q1' }, offer: { generation: 0 } }])
    const none: Snap = {
      ...snap,
      providers: { claude: { ...snap.providers.claude!, health: 'exhausted', credentials: snap.providers.claude!.credentials.map(c => ({
        ...c, windows: c.windows.map(w => w.kind === '7d' ? { ...w, remaining: 0 } : w),
      })) } },
      sessions: { s1: { ...snap.sessions.s1!, fallback: undefined } },
    }
    expect(bandFacts({ ...input, snap: none }, act).top?.acts.some(a => a.key === 'route') ?? false).toBe(false)
    expect(bandFacts({ ...input, sess: { ...input.sess, model: 'claude-sonnet-5-5' } }, act).top?.acts.some(a => a.key === 'route') ?? false).toBe(false)
    const routed: Snap = { ...snap, sessions: { s1: {
      ...snap.sessions.s1!, model: 'claude-opus-5-5', requested_model: 'claude-fable-5-2',
      route: { provider: 'claude', model: 'claude-opus-5-5', from: 'claude-fable-5-2', auto: true, at: iso(0) },
    } } }
    const next = bandFacts({ ...input, snap: routed }, act)
    expect(next.top?.acts.some(a => a.key === 'route') ?? false).toBe(false)
  })

  test('a selection that names no model keeps the model, the stop and the route last seen', () => {
    const session = { ...SNAP.sessions.s1!, requested_model: 'claude-opus-5-5', served_auth_id: 'claude-d', served_model: 'claude-opus-5-5' }
    const route = { provider: 'codex', model: 'gpt-6-sol', from: 'claude-opus-5-5', auto: true, at: iso(-60_000) }
    const stop = { code: 'all_resting', reason: '', provider: 'claude', model: 'claude-opus-5-5', retry_at: iso(H), qualified: false }
    const reminder = {
      episode: 'low', provider: 'claude', model: 'claude-opus-5-5', window: '5h', remaining: 0.08,
      below_percent: 10, reset_at: iso(H), observed_at: iso(-60_000), valid_until: iso(H),
    }
    const facts = (model: string, over: Partial<Snap>, cached = {}) => bandFacts({
      snap: { ...SNAP, ...over }, bandError: null, now: NOW, sess: { ...SESSION, model },
      cache: { ...cache, model: 'claude-opus-5-5', route: '', ...cached }, ui, models: [], working: false,
      settings: settingsOf({}), live: { step: null, skew: 0 },
    }, act)
    const cases: [string, Partial<Snap>, object, (f: ReturnType<typeof bandFacts>) => void][] = [
      ['unchanged', { sessions: { s1: session } }, {}, f => {
        expect(f.account).toBe('d•••')
        expect(f.top?.detail ?? '').not.toContain('Next turn rebuilds the cache')
      }],
      ['live stop', { sessions: { s1: session }, stop } as Partial<Snap>, {}, f => expect(f.top?.title).toMatch(/^All resting · may still start/)],
      ['active route', { sessions: { s1: { ...session, provider: 'codex', model: 'gpt-6-sol', route } } }, { route: 'gpt-6-sol' }, f => {
        expect(f.route).toBe('gpt-6-sol')
        expect(f.ctx?.window).toBe(272_000)
        expect(f.controls.unroute).toBeDefined()
      }],
      ['paused route', { sessions: { s1: { ...session, route, route_note: 'paused' } } }, {}, f => {
        expect(f.route).toBe('')
        expect(f.top?.title).toBe('Route paused')
      }],
      ['reminder', { sessions: { s1: { ...session, reminder } } } as Partial<Snap>, {}, f => expect(f.top?.title).toBe('Low quota')],
    ]
    for (const [name, over, cached, check] of cases) {
      const named = facts('claude-opus-5-5', over, cached)
      check(named)
      for (const alias of ['default', 'best', 'opusplan']) {
        const f = facts(alias, over, cached)
        check(f)
        expect({ name, facts: JSON.stringify(f) }).toEqual({ name, facts: JSON.stringify(named) })
      }
    }
  })

  test('a model-scoped route follows the local model selection before another proxy turn', () => {
    const route = { provider: 'claude', model: 'claude-opus-5-5', from: 'claude-fable-5-2', auto: true, at: iso(-60_000) }
    const snap: Snap = {
      ...SNAP,
      sessions: { s1: { ...SNAP.sessions.s1!, requested_model: 'claude-fable-5-2', route } },
      context_lengths: { ...SNAP.context_lengths, 'claude-opus-5-5': 300_000 },
    }
    const input = (model: string) => ({
      snap, bandError: null, now: NOW, sess: { ...SESSION, model, contextWindow: 700_000 },
      cache: { ...cache, model: 'claude-fable-5-2', route: 'claude-opus-5-5' }, ui, models: [], working: true,
      settings: settingsOf({}),
      live: { step: null, skew: 0 },
    })
    for (const model of ['claude-sonnet-5-5', 'sonnet[1m]', 'claude-opus-5-5', 'opus', 'claude-fable-5-1', 'claude-fable-5-2-20261109']) {
      const i = input(model)
      const facts = bandFacts(i, act)
      expect(facts.route).toBe('')
      expect(facts.model).toBe(model.replace('[1m]', ''))
      expect(facts.ctx?.window).toBe(700_000)
      expect(facts.controls.unroute).toBeUndefined()
      // A turn runs: a model picked before it is that turn's cost, not the next one's.
      expect(facts.top).toBeNull()
      const cachedOpus = model === 'claude-opus-5-5' || model === 'opus'
      const alert = bandFacts({ ...i, working: false }, act).top
      if (cachedOpus) expect(alert?.title).toBe('Context 60% used')
      else expect(alert?.detail).toContain('Next turn rebuilds the cache')
      expect(bandFacts({ ...i, ui: { ...ui, confirm: 'switch' } }, act).top?.acts.some(a => a.key === 'unroute')).toBe(false)
      if (model === 'claude-sonnet-5-5') {
        expect(facts.cache.cost).toEqual({ cold: 0.64, warm: 0.016 })
        expect(nextTurn(i).cold?.reason).toBe('model')
      }
      if (model === 'claude-opus-5-5' || model === 'opus') expect(nextTurn(i).cold).toBeNull()
    }
    for (const model of ['claude-fable-5-2', 'fable[1m]', 'fable(high)', 'claude-fable-5-2(high)']) {
      const i = input(model)
      const facts = bandFacts(i, act)
      expect(facts.route).toBe('claude-opus-5-5')
      expect(facts.model).toBe('claude-opus-5-5')
      expect(facts.ctx?.window).toBe(300_000)
      expect(facts.controls.unroute).toBeDefined()
      expect(facts.top?.title).toContain('on Opus 5.5')
      expect(nextTurn(i).cold).toBeNull()
      expect(bandFacts({ ...i, ui: { ...ui, confirm: 'switch' } }, act).top?.acts.find(a => a.key === 'unroute')?.label).toBe('Back to Fable 5.2')
    }
    for (const from of [undefined, '']) {
      const manual: Snap = { ...snap, sessions: { s1: { ...snap.sessions.s1!, route: { ...route, from, auto: false } } } }
      const facts = bandFacts({ ...input('claude-sonnet-5-5'), snap: manual }, act)
      expect(facts.route).toBe('claude-opus-5-5')
      expect(facts.controls.unroute).toBeDefined()
    }
    for (const route_note of [undefined, 'Automatic fallback is suspended.']) {
      const i = {
        ...input(route.from),
        snap: { ...snap, sessions: { s1: { ...snap.sessions.s1!, model: route.from, route_note } } },
      }
      const facts = bandFacts(i, act)
      expect(facts.route).toBe('')
      expect(facts.model).toBe(route.from)
      expect(facts.ctx?.window).toBe(700_000)
      expect(facts.cache.cold?.reason).toBe('moved')
      expect(facts.top?.title).toBe(route_note ? 'Route paused' : undefined)
      expect(facts.controls.unroute).toBeDefined()
      const asked = bandFacts({ ...i, ui: { ...ui, confirm: 'switch' } }, act)
      expect(asked.top?.title).toBe(route_note ? 'Route paused' : 'switch account')
      expect((route_note ? asked.under : asked.top)?.acts.find(a => a.key === 'unroute')?.label).toBe('Back to Fable 5.2')
    }
  })

  test('running: how long the retry has run', () => {
    for (const skew of [0, 60_000, -60_000]) {
      const snap = retrying(proxy(skew), 45_000, { cause: { kind: 'hang', wait_ms: 135_000 }, try: 1, try_started_at: new Date(proxy(skew) - 40_000).toISOString() })
      const r = row(snap, { startedAt: NOW - 200_000, contentAt: 0 }, skew)
      expect(r?.title, `skew ${skew}`).toBe('d••• hung for 2m 15s · retrying it, 40s so far · may try k••• next')
      expect(r?.short).toBe('d••• hung · retrying it, 40s so far')
    }
  })

  for (const [locale, failed, silent, busy] of [
    ['zh-TW', '請求失敗', '尚未回應', '服務忙碌中'],
    ['zh-CN', '请求失败', '尚未响应', '服务繁忙'],
    ['ru', 'Сбой запроса', 'Нет ответа', 'Сервис занят'],
  ] as const) {
    test(`a retry in ${locale} names only a cause its record holds, while it runs and once it worked`, () => {
      for (const [cause, said] of [
        [{ kind: 'other', status: 418 }, failed], [{}, failed], [{ kind: 'hang' }, silent], [{ kind: 'overloaded', status: 529 }, busy],
      ] as const) {
        const title = (snap: Snap, step: { startedAt: number; contentAt: number } | null) => bandFacts({
          snap, bandError: null, now: NOW, sess: { ...SESSION, clientLocale: locale }, cache, ui, models: [], working: true, settings: settingsOf({}),
          live: { step: step && { turnId: 't1', index: 0, ...step }, skew: 0 },
        }, act).top?.title.split(' · ').slice(0, 2)
        expect(title(retrying(NOW, 10_000, { cause }), { startedAt: NOW - 20_000, contentAt: 0 }), JSON.stringify(cause)).toEqual(['d•••', said])
        const kept = { account: 'claude-d', cause, tries: 1, after_ms: 300, cache_read: 0, at: iso(-60_000) }
        expect(title({ ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, retry_outcome: kept } } }, null), JSON.stringify(cause)).toEqual(['d•••', said])
      }
    })
  }

  test('only while the main step has had no content since the failure, whatever the clocks', () => {
    for (const skew of [0, 60_000, -60_000]) {
      const snap = retrying(proxy(skew), 10_000) // the failure 10 s ago, on the band's clock
      expect(row(snap, { startedAt: NOW - 60_000, contentAt: NOW - 9_500 }, skew)?.title, `skew ${skew}: content after`).not.toMatch(/lost its connection/)
      expect(row(snap, { startedAt: NOW - 60_000, contentAt: NOW - 30_000 }, skew)?.title, `skew ${skew}: content before`).toMatch(/^d••• lost its connection/)
      expect(row(snap, null, skew)?.title ?? '', `skew ${skew}: no step`).not.toMatch(/lost its connection/)
    }
  })

  test('the step\'s chunks as they come: an engine chunk is no answer, content is', () => {
    const start = { turnId: 't1', index: 0, startedAt: NOW - 100_000, contentAt: 0 }
    for (const skew of [0, 60_000, -60_000]) {
      // Claude Code's retry marker 5 s after the failure, then content 60 s after the marker.
      const snap = retrying(proxy(skew), 70_000)
      const marker = stepAfter(start, { kind: 'engine' }, NOW - 65_000)
      expect(row(snap, marker, skew)?.title, `skew ${skew}: the marker alone`).toMatch(/^d••• lost its connection/)
      expect(row(snap, stepAfter(marker, { kind: 'text' }, NOW - 5_000), skew)?.title ?? '', `skew ${skew}: content`).not.toMatch(/lost its connection/)
      // A side request's retry while the main step streams: content came after the failure.
      let streaming = start
      for (const at of [NOW - 60_000, NOW - 30_000, NOW - 2_000]) streaming = stepAfter(streaming, { kind: 'text' }, at)!
      expect(row(retrying(proxy(skew), 10_000), streaming, skew)?.title ?? '', `skew ${skew}: streaming`).not.toMatch(/lost its connection/)
    }
    // The hang watch: a retry marker at 20 s, and the row at 30 s.
    const plain = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, takeover: 'claude-k' } } }
    const watched = stepAfter({ ...start, startedAt: NOW - 30_000 }, { kind: 'engine' }, NOW - 10_000)
    expect(row(plain, watched)?.title).toBe('no answer for 30s · if it fails, a retry or another account takes over')
  })

  test('the hang watch: no answer for 30 s, naming no account', () => {
    const plain = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, takeover: 'claude-k' } } }
    let r = row(plain, { startedAt: NOW - 46_000, contentAt: 0 })
    expect(r?.title).toBe('no answer for 46s · if it fails, a retry or another account takes over')
    expect(r?.short).toBe('no answer for 46s')
    // No account known to take over: the short row alone. The provider's only account too.
    r = row(SNAP, { startedAt: NOW - 46_000, contentAt: 0 })
    expect(r?.title).toBe('no answer for 46s')
    expect(row(plain, { startedAt: NOW - 29_000, contentAt: 0 })?.title ?? '').not.toMatch(/no answer/)
    expect(row(plain, { startedAt: NOW - 46_000, contentAt: NOW - 40_000 })?.title ?? '').not.toMatch(/no answer/)
    // A retry of this session's account replaces it.
    expect(row(retrying(NOW, 10_000), { startedAt: NOW - 46_000, contentAt: 0 })?.title).toMatch(/^d••• lost its connection/)
  })
})

test('a localized move names the account it left beside the reason, wide and narrow, on both surfaces', async ($, on) => {
  const env: Record<string, string> = { ...LOCAL_ENV }
  const clock = stubSession(on, SNAP, env)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  type Case = { switch: Omit<SnapSwitch, 'from' | 'to' | 'at'>; until_in?: number; removed?: boolean; said: Record<string, string>; short?: Record<string, string> }
  const FAILED = { 'zh-TW': 'd••• 請求失敗', 'zh-CN': 'd••• 请求失败', ru: 'd••• сбой запроса' }
  const UNRECORDED = { 'zh-TW': '未記錄原因', 'zh-CN': '未记录原因', ru: 'Причина не записана' }
  const SILENT = { 'zh-TW': 'd••• 尚未回應', 'zh-CN': 'd••• 尚未响应', ru: 'd••• нет ответа' }
  const cases: Case[] = [
    { switch: { kind: 'quota', cause: { reason: 'weekly quota used up' } }, said: { 'zh-TW': 'd••• 額度已用完', 'zh-CN': 'd••• 额度已用完', ru: 'd••• квота исчерпана' } },
    { switch: { kind: 'sign-in', cause: { kind: 'sign-in', status: 401, count: 1 } }, said: { 'zh-TW': 'd••• 登入遭拒', 'zh-CN': 'd••• 登录被拒', ru: 'd••• вход отклонён' } },
    { switch: { kind: 'model', cause: { kind: 'model', status: 404, model: 'claude-opus-5-5' } }, said: { 'zh-TW': 'd••• opus-5-5 無法使用', 'zh-CN': 'd••• opus-5-5 不可用', ru: 'd••• opus-5-5 недоступен' } },
    { switch: { kind: 'choice', cause: { reason: 'not in use' } }, said: { 'zh-TW': 'd••• 先不用', 'zh-CN': 'd••• 先不用', ru: 'd••• пока не используется' } },
    { switch: { kind: 'gone', cause: { reason: 'disabled' } }, said: { 'zh-TW': 'd••• 已停用', 'zh-CN': 'd••• 已停用', ru: 'd••• отключён' } },
    { switch: { kind: 'gone', cause: { reason: 'removed' } }, removed: true, said: { 'zh-TW': '原帳號已移除', 'zh-CN': '原账号已移除', ru: 'прежний аккаунт удалён' } },
    {
      switch: { kind: 'rest', cause: { kind: 'overloaded', status: 529, count: 2 } }, until_in: 300_000,
      said: { 'zh-TW': `d••• 服務忙碌中 × 2 · 5${NB}分鐘後重試`, 'zh-CN': `d••• 服务繁忙 × 2 · 5${NB}分钟后重试`, ru: `d••• сервис занят × 2 · повтор через 5${NB}мин` },
      short: { 'zh-TW': 'd••• 暫停中', 'zh-CN': 'd••• 暂停中', ru: 'd••• на паузе' },
    },
    { switch: { kind: 'left-out', cause: { kind: 'sign-in', status: 401 } }, said: { 'zh-TW': 'd••• 登入遭拒', 'zh-CN': 'd••• 登录被拒', ru: 'd••• вход отклонён' } },
    { switch: { kind: 'left-out', cause: { kind: 'other', status: 418 } }, said: FAILED },
    { switch: { kind: 'left-out' }, said: { 'zh-TW': 'Proxy 未提供 d•••', 'zh-CN': '代理未提供 d•••', ru: 'Прокси не предложил d•••' } },
    { switch: {}, said: UNRECORDED },
    { switch: { kind: '' }, said: UNRECORDED },
    { switch: { kind: 'quota' }, said: { 'zh-TW': 'd••• 額度已用完', 'zh-CN': 'd••• 额度已用完', ru: 'd••• квота исчерпана' } },
    { switch: { kind: 'sign-in' }, said: { 'zh-TW': 'd••• 登入遭拒', 'zh-CN': 'd••• 登录被拒', ru: 'd••• вход отклонён' } },
    { switch: { kind: 'model' }, said: { 'zh-TW': 'd••• 此模型無法使用', 'zh-CN': 'd••• 此模型不可用', ru: 'd••• модель недоступна' } },
    { switch: { kind: 'gone' }, said: { 'zh-TW': 'd••• 已移除', 'zh-CN': 'd••• 已移除', ru: 'd••• удалён' } },
    { switch: { kind: 'failed' }, said: FAILED },
    { switch: { kind: 'failed', cause: { kind: 'other', status: 418, count: 1 } }, said: FAILED },
    { switch: { kind: 'failed', cause: { kind: 'server', status: 503, count: 1 } }, said: { 'zh-TW': 'd••• 服務錯誤', 'zh-CN': 'd••• 服务错误', ru: 'd••• ошибка сервиса' } },
    {
      switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 1 } },
      said: { 'zh-TW': `d••• 尚未回應 · 2${NB}分 15${NB}秒`, 'zh-CN': `d••• 尚未响应 · 2${NB}分 15${NB}秒`, ru: `d••• нет ответа · 2${NB}мин 15${NB}с` }, short: SILENT,
    },
    { switch: { kind: 'failed', cause: { kind: 'hang', count: 1 } }, said: SILENT },
    {
      switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 2 } },
      said: { 'zh-TW': 'd••• 尚未回應 × 2', 'zh-CN': 'd••• 尚未响应 × 2', ru: 'd••• нет ответа × 2' }, short: SILENT,
    },
    {
      switch: { kind: 'rest', cause: { count: 2 } }, until_in: 300_000,
      said: { 'zh-TW': `d••• 請求失敗 × 2 · 5${NB}分鐘後重試`, 'zh-CN': `d••• 请求失败 × 2 · 5${NB}分钟后重试`, ru: `d••• сбой запроса × 2 · повтор через 5${NB}мин` },
      short: { 'zh-TW': 'd••• 暫停中', 'zh-CN': 'd••• 暂停中', ru: 'd••• на паузе' },
    },
    { switch: { kind: 'rest' }, said: FAILED },
    { switch: { kind: 'user' }, said: { 'zh-TW': '你已手動切換', 'zh-CN': '你已手动切换', ru: 'Ваш выбор' } },
    { switch: { kind: 'idle' }, said: { 'zh-TW': '閒置時切換', 'zh-CN': '空闲时切换', ru: 'Смена при простое' } },
  ]
  const to: Record<string, string> = { 'zh-TW': '已切換至 k•••', 'zh-CN': '已切换到 k•••', ru: 'Переход на k•••' }
  const width = (text: string) => [...text].reduce((n, c) => n + (/[\u3000-\u9fff\uff01-\uff60]/.test(c) ? 2 : 1), 0)
  for (const locale of Object.keys(to)) {
    env.LC_ALL = `${locale.replace('-', '_')}.UTF-8`
    for (const c of cases) {
      const until = new Date(clock.now() + 10_000 + (c.until_in ?? 0)).toISOString()
      const view = SNAP.providers.claude!
      const credentials = view.credentials.filter(x => !c.removed || x.id !== 'claude-d')
        .map(x => (c.until_in && x.id === 'claude-d' ? { ...x, rest: { until, moments: 2 } } : x))
      snapshot = {
        ...SNAP,
        generated_at: new Date(clock.now()).toISOString(),
        providers: { ...SNAP.providers, claude: { ...view, credentials } },
        sessions: { s1: { ...SNAP.sessions.s1!, auth_id: 'claude-k', served_auth_id: 'claude-k', last_switch: { from: 'claude-d', to: 'claude-k', at: new Date(clock.now() - 60_000).toISOString(), ...c.switch } } },
      }
      await clock.advance(10_000)
      const full = `${to[locale]} · ${c.said[locale]}`
      const short = `${to[locale]} · ${c.short?.[locale] ?? c.said[locale]}`
      expect((await rowText($)).replace(/(知道了|ОК)$/, '').trim(), `${locale} ${JSON.stringify(c.switch)}`).toBe(`· ${full}`)
      for (const surface of ['terminal', 'desktop'] as const) {
        const narrow = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(60, false) })
        const text = (await narrow.find({ key: 'alert' }))?.text ?? ''
        await narrow.unmount()
        const drawn = text.includes(full) ? full : short
        expect(text, `${locale} ${c.switch.kind} on the ${surface}`).toContain(drawn)
        expect(width(drawn), `${locale} ${drawn}`).toBeLessThanOrEqual(60 - 6 - width(locale === 'ru' ? 'ОК' : '知道了') - 5)
      }
    }
  }
})

// Every live row and note in the wording table reads as its cases say, and fits one line at 80
// columns, in full or short, as the terminal counts it: padding, the mark, its words and its
// controls (`ok` on a note).
test('the wording table reads as its cases say, and each row fits 80 columns', () => {
  const controls: Record<string, string[]> = { kept: ['ok'], moved: ['ok'] }
  expect(rows.length).toBeGreaterThan(0)
  for (const r of rows) {
    // A row's words, or a notice's text alone.
    const entry = W[r.row] as unknown
    const out = (typeof entry === 'function' ? entry(...r.args.map(a => (a === null ? undefined : a))) : entry) as string | { text?: string; title?: string; detail?: string; short?: string }
    const words = typeof out === 'string' ? { text: out, short: undefined } : out.title ? { text: `${out.title} ${out.detail}`, short: out.short } : { text: out.text!, short: out.short }
    expect(words.text, r.name).toBe(r.text)
    expect(words.short, r.name).toBe(r.short)
    const acts = controls[r.row] ?? []
    const fits = (t: string) => 4 + 2 + t.length + 2 + acts.reduce((n, a) => n + a.length + 2, 0) <= 80
    expect(fits(words.text) || fits(words.short ?? ''), `${r.name} at 80 columns`).toBe(true)
  }
})

/**
 * Starts main turn `turnId` and holds its step at its first chunk, as a step waiting on its request
 * does: the step runs, with `chunk` its only one so far.
 */
const holdStep = async ($: Engine, turnId: string, chunk: unknown, steps: { first: unknown }) => {
  steps.first = chunk
  await $.turn.start({ text: 'go on', turnId } as never)
  const it = $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5' } as never)[Symbol.asyncIterator]()
  await it.next()
  return it
}

/** A step's first chunk that is not content, as a test can yield one (the engine's own it cannot). */
const NO_CONTENT = { kind: 'stop', stopReason: 'end_turn', usage: null }

test('the live rows draw while a step waits, on the terminal and in the desktop app, in full or short at 80 columns', async ($, on) => {
  const steps = { first: TEXT as unknown }
  on('turn.step', async function* (_$, e) {
    yield steps.first as never
    return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage: WARM_STEP } as never
  })
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  /** The row at 160 and 80 columns, on the terminal then the desktop app. */
  const drawn = async () => {
    const out: string[] = []
    for (const surface of ['terminal', 'desktop'] as const) for (const cols of [160, 80]) out.push((await liveText($, cols, surface)).trim())
    return out
  }
  // Content, then a lost connection 5 s later: its retry runs at once.
  let step = await holdStep($, 't1', TEXT, steps)
  snapshot = { ...retrying(clock.now() + 10_000, 5_000), sequence: 8 }
  await clock.advance(10_000)
  // In full at 160 columns; at 80 the terminal's short form where the full one does not fit.
  const live = (full: string, short = full) => [`! ${full}`, `! ${short}`, full, full]
  expect(await drawn()).toEqual(live('d••• lost its connection · retrying it, 5s so far · may try k••• next'))
  // A hang's retry, read 10 s later.
  snapshot = { ...retrying(clock.now() + 10_000, 6_000, { cause: { kind: 'hang', wait_ms: 135_000 } }), sequence: 9 }
  await clock.advance(10_000)
  expect(await drawn()).toEqual(live('d••• hung for 2m 15s · retrying it, 6s so far · may try k••• next'))
  // Content from the retry clears it.
  expect((await step.next()).done).toBe(true)
  expect(await drawn()).toEqual(['', '', '', ''])
  // A step with no content for 30 s: the hang watch, until its end.
  snapshot = { ...SNAP, sequence: 10, generated_at: new Date(clock.now()).toISOString(), sessions: { s1: { ...SNAP.sessions.s1!, takeover: 'claude-k' } } }
  await clock.advance(10_000)
  step = await holdStep($, 't2', NO_CONTENT, steps)
  await clock.advance(29_000)
  expect(await drawn()).toEqual(['', '', '', ''])
  // It counts at each redraw, every 2 s.
  await clock.advance(3_000)
  expect(await drawn()).toEqual(live('no answer for 32s · if it fails, a retry or another account takes over'))
  await step.next()
  expect(await drawn()).toEqual(['', '', '', ''])
})

// ---- what came of a command goes by itself, and never hides a warning ----

/** Switches the session to k••• from the menu on the drawn band. */
const switchToK = async ($: Engine) => {
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  await ui.press({ key: 'switch' })
  await ui.press({ key: 'to-claude-k' })
  await ui.unmount()
}

/** The proxy applied the band's last command; the snapshot says nothing else new. */
const applied = (clock: MockClock) => {
  const at = new Date(clock.now()).toISOString()
  snapshot = { ...snapshot, sequence: snapshot.sequence + 1, acks: [...snapshot.acks, { command_id: commands[commands.length - 1]!.command_id!, session: 's1', status: 'applied', at }] }
}

/** The session's account read as used up: it moves to k••• once d••• refuses. */
const USED_UP: Snap = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, switch_imminent: true, switch_reason: 'weekly quota used up', next_auth_id: 'claude-k' } } }
const USED_UP_ROW = '! d••• · Quota used up · Likely next k•••'

test('a switch that worked says so for 5 s and goes without a press; a command on its way has no ok', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await switchToK($)
  // On its way: nothing to dismiss yet.
  expect(await rowText($, 'notice')).toBe('· Switch to k•••…')
  applied(clock)
  await clock.advance(10_000)
  expect(await rowText($, 'notice')).toBe('· Switch to k•••: doneok')
  await clock.advance(4_000)
  expect(await rowText($, 'notice')).toBe('· Switch to k•••: doneok')
  await clock.advance(1_000)
  expect(await rowText($, 'notice')).toBe('')
})

test('a done notice keeps its full 5 s after a /band answer delayed by 2 s', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await switchToK($)
  applied(clock)
  let release: (reply: OpEventResult<'http.fetch'>) => void = () => undefined
  failure = new Promise<OpEventResult<'http.fetch'>>(resolve => { release = resolve })
  await clock.advance(10_000)
  await clock.advance(2_000)
  failure = undefined
  release({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(snapshot) } })
  await clock.settle()
  expect(await rowText($, 'notice')).toBe('· Switch to k•••: doneok')
  await clock.advance(4_999)
  expect(await rowText($, 'notice')).toBe('· Switch to k•••: doneok')
  await clock.advance(1)
  expect(await rowText($, 'notice')).toBe('')
})

test('a done notice restored one second after acknowledgement expires at five seconds without another read', async ($, on) => {
  const clock = stubSession(on, SNAP)
  const text = 'Switch to k•••: done'
  const stored: UiState = {
    switchStep: '', confirm: '', move: null, held: '', coldDismissed: '', handoffDismissedAt: 0, afterHandoff: null,
    pending: [], notice: text, noticeIsError: false, busy: false,
    viewOverride: '', viewTurn: 0, turns: 0, dismissedSwitch: [],
    noticeLife: { text, short: '', until: NOW + 4_000 },
  }
  let restored = false
  on('state.get', async (_$, e, next) => {
    const r = await next(e)
    return e.plugin === 'quota-band' && e.key === 'ui' && !restored && 'value' in r
      ? { value: { value: stored, version: r.value?.version ?? 0 } }
      : r
  })
  on('state.set', (_$, e, next) => {
    if (e.plugin === 'quota-band' && e.key === 'ui') restored = true
    return next(e)
  })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const reads = bandReads
  expect(await rowText($, 'notice')).toBe('· Switch to k•••: doneok')
  await clock.advance(3_999)
  expect(await rowText($, 'notice')).toBe('· Switch to k•••: doneok')
  await clock.advance(1)
  expect(await rowText($, 'notice')).toBe('')
  expect(bandReads).toBe(reads)
})

test('a done notice never covers an account read as used up, even with its 5 s left', async ($, on) => {
  const clock = stubSession(on, USED_UP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  expect(await rowText($)).toBe(USED_UP_ROW)
  await switchToK($)
  applied(clock)
  await clock.advance(10_000)
  expect(await rowText($, 'notice')).toBe('')
  expect(await rowText($)).toBe(USED_UP_ROW)
  await clock.advance(5_000)
  expect(await rowText($, 'notice')).toBe('')
  expect(await rowText($)).toBe(USED_UP_ROW)
})

test('a done notice nobody dismissed does not cover an unreachable proxy', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await switchToK($)
  applied(clock)
  await clock.advance(10_000)
  expect(await rowText($, 'notice')).toBe('· Switch to k•••: doneok')
  failure = { deny: 'connect ECONNREFUSED 127.0.0.1:8317' }
  await clock.advance(10_000)
  // The network's own words, without the host's name for the call (Claude Code 2.1.323).
  expect(await rowText($)).toBe('! Connection failed · Retry')
})

test('a done notice nobody dismissed does not cover a running retry', async ($, on) => {
  const steps = { first: TEXT as unknown }
  on('turn.step', async function* (_$, e) {
    yield steps.first as never
    return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage: WARM_STEP } as never
  })
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await switchToK($)
  applied(clock)
  await clock.advance(10_000)
  expect(await rowText($, 'notice')).toBe('· Switch to k•••: doneok')
  // The next turn's request lost its connection to d•••, and its retry runs.
  const step = await holdStep($, 'w1', NO_CONTENT, steps)
  snapshot = { ...retrying(clock.now() + 10_000, 3_000), sequence: snapshot.sequence + 1 }
  await clock.advance(10_000)
  expect(await liveText($)).toBe('! d••• lost its connection · retrying it, 3s so far · may try k••• next')
  expect(await rowText($, 'notice')).toBe('')
  await step.return(undefined as never)
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface}: a control pressed while a retry runs opens under it, and its switch shows on its way`, async ($, on) => {
    const steps = { first: TEXT as unknown }
    on('turn.step', async function* (_$, e) {
      yield steps.first as never
      return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage: WARM_STEP } as never
    })
    const clock = stubSession(on, SNAP)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const step = await holdStep($, 'w1', NO_CONTENT, steps)
    snapshot = { ...retrying(clock.now() + 10_000, 3_000), sequence: 8 }
    await clock.advance(10_000)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, true) })
    const rows = async () => [(await ui.find({ key: 'alert' }))?.text ?? '', (await ui.find({ key: 'ask' }))?.text ?? '', (await ui.find({ key: 'notice' }))?.text ?? '']
    await ui.press({ key: 'switch' })
    let [alert, ask, notice] = await rows()
    expect(alert).toContain('d••• lost its connection')
    expect(ask).toMatch(/switch account/i)
    expect(notice).toBe('')
    await ui.press({ key: 'to-claude-k' })
    ;[alert, ask, notice] = await rows()
    expect(alert).toContain('d••• lost its connection')
    expect(ask).toBe('')
    expect(notice).toContain('Switch to k•••…')
    await ui.unmount()
    await step.return(undefined as never)
  })
}

test('a notice whose time ended is not drawn again after a /clear or a reload of the band', async ($, on) => {
  const clock = stubSession(on, SNAP)
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await switchToK($)
  applied(clock)
  await clock.advance(10_000)
  expect(await rowText($, 'notice')).toBe('· Switch to k•••: doneok')
  await clock.advance(5_000)
  expect(await rowText($, 'notice')).toBe('')
  await $.session.end({ reason: 'clear', sessionId: SESSION.id } as never)
  expect(await rowText($, 'notice')).toBe('')
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  expect(await rowText($, 'notice')).toBe('')
})

test('ok on the fallback note and on the move note, in turn: neither comes back', async ($, on) => {
  const route = { provider: 'claude', model: 'claude-opus-5-5', auto: true, from: 'claude-fable-5-2', at: iso(-60_000) }
  const clock = stubSession(on, {
    ...SNAP,
    sessions: { s1: {
      ...SNAP.sessions.s1!, model: 'claude-opus-5-5', requested_model: 'claude-fable-5-2', route, auth_id: 'claude-k', auth_label: 'k•••',
      last_switch: { from: 'claude-d', to: 'claude-k', at: iso(-5 * 60_000), kind: 'quota', cause: { reason: 'Weekly Fable quota used up' } },
    } },
  })
  selectedModel = 'claude-fable-5-2'
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ok = async () => {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
    await ui.press({ key: 'alert-ok' })
    await ui.unmount()
  }
  expect(await rowText($)).toMatch(/^· Fable 5.2 used up · on Opus 5.5/)
  await ok()
  expect(await rowText($)).toBe('· Switched d••• → k••• · d••• quota used upok')
  await ok()
  expect(await rowText($)).toBe('')
  await clock.advance(10_000)
  expect(await rowText($)).toBe('')
  for (let n = 0; n < 10; n++) {
    const at = new Date(clock.now()).toISOString()
    const session = snapshot.sessions.s1!
    snapshot = { ...snapshot, sequence: snapshot.sequence + 1, sessions: { s1: {
      ...session,
      ...(n % 2 === 0
        ? { last_switch: { ...session.last_switch!, at } }
        : { retry_outcome: { account: 'claude-k', cause: { kind: 'overloaded', status: 529 }, tries: 1, after_ms: 61_000, cache_read: 400_000, at } }),
    } } }
    await clock.advance(10_000)
    expect(await rowText($)).toMatch(n % 2 === 0 ? /^· Switched d•••/ : /^· Stayed on k•••/)
    await ok()
    expect(await rowText($)).toBe('')
  }
})

for (const representation of ['local selection', 'proxied turn'] as const) {
  for (const note of ['move', 'stayed'] as const) {
    test(`a fallback dismissal survives ${note} dismissal during a suspended route after ${representation}`, async ($, on) => {
      const route = { provider: 'claude', model: 'claude-opus-5-5', auto: true, from: 'claude-fable-5-2', at: iso(-60_000) }
      const session: Snap['sessions'][string] = {
        ...SNAP.sessions.s1!, model: route.model, requested_model: route.from, route, auth_id: 'claude-k', auth_label: 'k•••',
        ...(note === 'move'
          ? { last_switch: { from: 'claude-d', to: 'claude-k', at: iso(-60_000), kind: 'quota', cause: { reason: 'Weekly Fable quota used up' } } }
          : { retry_outcome: { account: 'claude-k', cause: { kind: 'overloaded', status: 529 }, tries: 1, after_ms: 61_000, cache_read: 400_000, at: iso(-60_000) } }),
      }
      const clock = stubSession(on, { ...SNAP, sessions: { s1: session } })
      selectedModel = route.from
      await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
      const ok = async () => {
        const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
        await ui.press({ key: 'alert-ok' })
        await ui.unmount()
      }
      expect(await rowText($)).toMatch(/^· Fable 5.2 used up/)
      await ok()
      selectedModel = 'claude-sonnet-5-5'
      if (representation === 'proxied turn') snapshot = { ...snapshot, sequence: snapshot.sequence + 1, sessions: { s1: { ...session, model: selectedModel, requested_model: selectedModel, route: undefined } } }
      await clock.advance(10_000)
      expect(await rowText($)).toMatch(note === 'move' ? /^· Switched d•••/ : /^· Stayed on k•••/)
      await ok()
      selectedModel = route.from
      snapshot = { ...snapshot, sequence: snapshot.sequence + 1, sessions: { s1: session } }
      await clock.advance(10_000)
      expect(await rowText($)).toBe('')
      const at = new Date(clock.now()).toISOString()
      snapshot = { ...snapshot, sequence: snapshot.sequence + 1, sessions: { s1: {
        ...session, model: route.from, route: undefined,
        ...(note === 'move'
          ? { last_switch: { ...session.last_switch!, at } }
          : { retry_outcome: { ...session.retry_outcome!, at } }),
      } } }
      await clock.advance(10_000)
      await ok()
      snapshot = { ...snapshot, sequence: snapshot.sequence + 1, sessions: { s1: session } }
      await clock.advance(10_000)
      expect(await rowText($)).toMatch(/^· Fable 5.2 used up/)
    })
  }
}

describe('a notice and the warnings', () => {
  const act = { ui: () => undefined, send: () => undefined, handoff: () => undefined, quota: () => undefined, settings: () => undefined }
  const HANDED = 'Handed off: the new session starts from ~/.cache/cliproxy-kit/handoff/s1.md'
  const ui: UiState = {
    switchStep: '', confirm: '', move: null, held: '', coldDismissed: '', handoffDismissedAt: 0, afterHandoff: null,
    pending: [], notice: HANDED, noticeIsError: false, busy: false, viewOverride: '', viewTurn: 0, turns: 1, dismissedSwitch: [],
    noticeLife: null,
  }
  const cache = { lastAt: 0, prompt: 0, read: 0, creation: 0, input: 0, ttlMs: H, lastAnswer: '', model: 'claude-opus-5-5', route: '' }
  const above = (patch: Partial<UiState>, world: { snap?: Snap; bandError?: BandError; step?: { startedAt: number; contentAt: number }; cold?: true } = {}) =>
    bandFacts({
      snap: world.snap ?? SNAP, bandError: world.bandError ?? null, now: NOW, sess: SESSION, cache: world.cold ? { ...cache, prompt: 100_000, lastAt: NOW - 2 * H } : cache, ui: { ...ui, ...patch }, models: [], working: Boolean(world.step),
      settings: settingsOf({}), live: { step: world.step ? { turnId: 't1', index: 0, ...world.step } : null, skew: 0 },
    }, act)
  const top = (...given: Parameters<typeof above>) => above(...given).top
  const takeover: Snap = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, takeover: 'claude-k' } } }
  /** Each warning a notice must not cover, with how its row begins. */
  const warnings: [string, Parameters<typeof top>[1], RegExp][] = [
    ['a read error', { bandError: { kind: 'network' } }, /^Connection failed · Retry/],
    ['an HTTP error', { bandError: { kind: 'status', status: 404 } }, /^Enable Quota Pilot/],
    ['an invalid snapshot', { bandError: { kind: 'body' } }, /^Waiting for a fresh reading/],
    ['a running retry', { snap: retrying(NOW, 10_000), step: { startedAt: NOW - 20_000, contentAt: 0 } }, /^d••• lost its connection · retrying it/],
    ["the plugin's warning", { snap: USED_UP }, /^d••• · Quota used up/],
    ['the hang watch', { snap: takeover, step: { startedAt: NOW - 45_000, contentAt: 0 } }, /^no answer for 45s/],
    ['a cold next turn', { cold: true }, /^Cache expired/],
  ]

  test('a row with an action under way counts the working text of its language, on both surfaces', () => {
    const els = { Box: 'Box', Text: 'Text', Button: 'Button', Svg: 'Svg' } as never
    for (const [locale, working] of [['zh-TW', '處理中…'], ['ru', 'обработка…']] as const) {
      const i = {
        snap: SNAP, bandError: null, now: NOW, sess: { ...SESSION, clientLocale: locale }, cache, ui, models: [], working: false,
        settings: settingsOf({}), live: { step: null, skew: 0 },
      }
      const busy = { key: 'notice', tone: 'info', title: 'x'.repeat(40), detail: '', short: 'brief', acts: [] as never[], busy: true } as const
      const facts = { ...bandFacts(i, act), top: busy, under: null, extra: null }
      const texts = { terminal: [] as string[], desktop: [] as string[] }
      const room = { terminal: 4 + 2 + 40 + 2, desktop: 6 + 40 + 2 }
      for (const spare of [-1, 0]) {
        const site = { maxRows: 1, beneath: false }
        const cols = (surface: 'terminal' | 'desktop') => room[surface] + columnsOf(working) + spare
        texts.terminal.push(JSON.stringify(terminalBand(els, i, facts, act, { ...site, bodyColumns: cols('terminal') }, null as never)))
        texts.desktop.push(JSON.stringify(desktopBand(els, i, facts, act, { ...site, bodyColumns: cols('desktop') }, null as never)))
      }
      for (const [short, full] of Object.values(texts)) {
        expect(short, locale).toContain('brief')
        expect(full, locale).toContain(busy.title)
        expect(short!.toLowerCase(), locale).toContain(working)
      }
    }
  })

  test('live retry, hang and low quota outrank menus and history', () => {
    const step = { startedAt: NOW - 45_000, contentAt: 0 }
    expect(top({ confirm: 'switch' }, { snap: retrying(NOW, 10_000), step })?.title).toContain('retrying')
    const snap: Snap = { ...SNAP, sessions: { s1: {
      ...SNAP.sessions.s1!,
      fallback: { status: 'ended', provider: 'codex', episode: 'old', source: 'claude-opus-5-5', model: 'gpt-6-sol' },
      reminder: { episode: 'live', provider: 'claude', model: 'claude-opus-5-5', window: '5h',
        remaining: .12, below_percent: 20, observed_at: iso(-60_000), reset_at: iso(H), valid_until: iso(H) },
    } } }
    expect(top({}, { snap, step })?.title).toContain('no answer for 45s')
    expect(top({}, { snap })?.title).toBe('Low quota')
    expect(top({ dismissedReminders: ['live'] }, { snap })?.title).toContain('gpt-6-sol')
  })

  test('completed notices immediately yield to every warning, even with time left', () => {
    for (const [name, world, row] of warnings) {
      for (const notice of [HANDED, 'Switch to k•••: done', 'Switch to k•••: rejected', 'Switch to k••• · Unconfirmed. Check again.', 'Switch to k•••: the proxy restarted before confirming it']) {
        expect(top({ notice }, world)?.title, name).toMatch(row)
        expect(top({ notice, noticeLife: { text: notice, short: '', until: NOW + 5_000 } }, world)?.title, name).toMatch(row)
      }
    }
    expect(top({})).toMatchObject({ key: 'notice', title: HANDED, close: { label: 'ok' } })
    expect(top({ noticeLife: { text: HANDED, short: '', until: NOW + 1 } })).toMatchObject({ key: 'notice', title: HANDED })
    expect(top({ noticeLife: { text: HANDED, short: '', until: NOW } })).toBeNull()
  })

  test('what the reader has under way shows under every warning', () => {
    const sending = { id: 'c1', text: 'Switch to k•••', boot: 'b1', at: NOW - 30_000 }
    for (const [name, world, pattern] of warnings) {
      const busy = above({ busy: true }, world)
      expect(busy.top?.title, name).toMatch(pattern)
      expect(busy.under, name).toMatchObject({ key: 'notice', title: HANDED, busy: true, close: undefined })
      // The warning offers no second handoff while one runs.
      expect(busy.top?.acts, name).toEqual([])
      const sent = above({ notice: 'Switch to k•••…', pending: [sending] }, world)
      expect(sent.top?.title, name).toMatch(pattern)
      expect(sent.under, name).toMatchObject({ key: 'notice', title: 'Switch to k•••…', close: undefined })
      const failed = above({ notice: 'Switch to k••• · Not applied', noticeIsError: true }, world)
      expect(failed.top?.title, name).toMatch(pattern)
      expect(failed.under, name).toMatchObject({ title: 'Switch to k••• · Not applied', close: { label: 'ok' } })
      expect(above({}, world).under, name).toBeNull() // one that worked yields
      // but a handoff's words name the note, which a proxy that went away must not hide
      expect(above({ handoffNotice: HANDED }, world).under, name).toMatchObject({ title: HANDED, close: { label: 'ok' } })
    }
  })

  test('a question opened under a warning shows, and one the proxy must answer waits for its data', () => {
    for (const [name, world, pattern] of warnings) {
      const handoff = above({ confirm: 'handoff' }, world)
      expect(handoff.top?.title, name).toMatch(pattern)
      expect(handoff.top?.acts, name).toEqual([])
      expect(handoff.under, name).toMatchObject({ key: 'ask', acts: [{ key: 'no' }, { key: 'yes-handoff' }] })
      const menu = above({ confirm: 'switch' }, world)
      expect(menu.top?.title, name).toMatch(pattern)
      if (world?.bandError) expect(menu.under, name).toBeNull()
      else expect(menu.under?.acts.map(a => a.key), name).toContain('to-claude-k')
    }
    // With no warning the question leads, over what still runs.
    expect(above({ confirm: 'switch', busy: true })).toMatchObject({ top: { key: 'ask' }, under: { key: 'notice', busy: true } })
  })

  test('a route ending on the same account changes only the model', () => {
    const facts = bandFacts({
      snap: SNAP, bandError: null, now: NOW, sess: SESSION, ui: { ...ui, notice: '' },
      cache: { ...cache, route: 'claude-sonnet-5-5', prompt: 100_000, lastAt: NOW - 60_000 },
      models: [], working: false, settings: settingsOf({}), live: { step: null, skew: 0 },
    }, act)
    expect(facts.top?.title).toBe('Model changed')
  })

  test('a cold spell while Claude works is told only for a move that waits for the next turn', () => {
    const step = { startedAt: NOW - 10_000, contentAt: 0 }
    const spell = (session: Partial<Snap['sessions'][string]>, on = step) => above({ notice: '' }, {
      cold: true, step: on, snap: { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, ...session } } },
    }).top?.title
    expect(spell({})).toBeUndefined() // the expired cache: this turn rewrites it
    const moved = (kind: string, ago: number) => ({
      auth_id: 'claude-k', served_auth_id: 'claude-d', last_switch: { from: 'claude-d', to: 'claude-k', at: iso(-ago), kind },
    })
    expect(spell(moved('user', 60_000))).not.toBe('Account changed') // switched before this request
    expect(spell(moved('quota', 5_000))).not.toBe('Account changed') // the proxy moved it to serve this request
    expect(spell(moved('user', 5_000))).toBe('Account changed') // switched since
    const route = (ago: number, auto: boolean) => ({
      auth_id: 'claude-k', served_auth_id: 'claude-d', route: { provider: 'claude', model: 'claude-sonnet-5-5', auto, at: iso(-ago) },
    })
    expect(spell(route(5_000, false))).toBe('Account changed')
    expect(spell(route(60_000, false))).toBeUndefined()
  })
})

// ---- a read of the proxy has a deadline ----

/** Runs a main step that answers at once, unawaited: `returned` says when the band gave its result back. */
const stepOn = ($: Engine, turnId: string) => {
  const run = { returned: false, done: Promise.resolve() }
  run.done = (async () => {
    for await (const chunk of $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5' } as never)) void chunk
    run.returned = true
  })()
  return run
}

test('a /band the proxy never answers gives up after 3 s: the step returns, the row says why, and the next read clears it', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  hang = /\/band$/
  const reads = bandReads
  await $.turn.start({ text: 'go on', turnId: 'h1' } as never)
  const step = stepOn($, 'h1')
  await clock.advance(2_999)
  expect(step.returned).toBe(false) // the step waits for the band's read, up to the deadline
  await clock.advance(1)
  expect(step.returned).toBe(true)
  await step.done
  expect(await rowText($)).toBe('! Connection failed · Retry')
  // The single flight is free: the next periodic read is made, and a good answer clears the error.
  hang = undefined
  await clock.advance(10_000)
  expect(bandReads).toBeGreaterThan(reads + 1)
  expect(await rowText($)).toBe('')
})

test('a model list the proxy never answers gives up after 3 s: the read of /band goes on, and so do later refreshes', async ($, on) => {
  const clock = stubSession(on, SNAP)
  hang = /\/v1\/models$/
  const reads = bandReads
  const started = $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await clock.settle()
  expect(bandReads).toBe(reads)
  await clock.advance(3_000)
  await started
  expect(bandReads).toBe(reads + 1)
  // The band shows quota, and the switch menu its accounts.
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect(await ui.find({ text: /151%\s*\/\s*200% left/ })).toBeDefined()
  await ui.press({ key: 'switch' })
  expect(await ui.find({ key: 'to-claude-k' })).toBeDefined()
  await ui.unmount()
  // A full refresh again, which gives up on the list the same way.
  const quota = $.command.run({ command: 'quota', args: '', origin: { kind: 'composer' }, presentation: 'inline' } as never)
  await clock.advance(3_000)
  await quota
  expect(bandReads).toBe(reads + 2)
  await clock.advance(10_000)
  expect(bandReads).toBe(reads + 3)
})

for (const [endpoint, withCommand] of [['/band', false], ['/band', true], ['/v1/models', false]] as const) {
  test(`${endpoint} has at most three open reads${withCommand ? ' including a command' : ''}, and a freed slot permits a fresh successful read`, async ($, on) => {
    const clock = stubSession(on, SNAP)
    const releases: (() => void)[] = []
    let holding = false
    let calls = 0
    let open = 0
    let peak = 0
    duringFetch = async url => {
      if (!url.endsWith(endpoint)) return
      calls++
      open++
      peak = Math.max(peak, open)
      try {
        if (holding) await new Promise<void>(resolve => { releases.push(resolve) })
      } finally {
        open--
      }
    }
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const initial = calls
    holding = true
    if (withCommand) await switchToK($)
    for (let n = 0; n < 8; n++) {
      if (endpoint === '/band') await clock.advance(10_000)
      else {
        const quota = $.command.run({ command: 'quota', args: '', origin: { kind: 'composer' }, presentation: 'inline' } as never)
        await clock.advance(3_000)
        await quota
      }
    }
    await clock.advance(3_000)
    expect(calls - initial).toBe(3)
    expect(open).toBe(3)
    expect(peak).toBe(3)
    if (endpoint === '/band') expect(await rowText($)).toBe('! Connection failed · Retry')
    if (withCommand) expect(await rowText($, 'notice')).toContain('Unconfirmed')
    holding = false
    releases.shift()!()
    await clock.settle()
    expect(open).toBe(2)
    if (endpoint === '/band') await clock.advance(10_000)
    else await $.command.run({ command: 'quota', args: '', origin: { kind: 'composer' }, presentation: 'inline' } as never)
    expect(calls - initial).toBe(4)
    expect(await rowText($)).toBe('')
    expect(open).toBe(2)
    for (const release of releases) release()
    await clock.settle()
  })
}

for (const [first, second] of [['switch', 'route'], ['route', 'unroute'], ['unroute', 'switch']] as const) {
  for (const outcome of ['answered', 'failed'] as const) {
    test(`a timed-out ${first} cannot be overtaken by ${second} until its request ${outcome}, while reads and steps go on`, async ($, on) => {
      const routed: Snap = {
        ...SNAP,
        providers: { ...SNAP.providers, codex: { health: 'healthy', credentials: [
          { id: 'codex-a', auth_index: '3', label: 'a•••', order: 1, tier: 1, reason: '', sessions: 0, windows: [] },
          { id: 'codex-b', auth_index: '4', label: 'b•••', order: 2, tier: 1, reason: '', sessions: 0, windows: [] },
        ] } },
        sessions: { s1: {
          ...SNAP.sessions.s1!, provider: 'codex', model: 'gpt-6.1-sol', requested_model: 'claude-opus-5-5', auth_id: 'codex-a', auth_label: 'a•••',
          route: { provider: 'codex', model: 'gpt-6.1-sol', auto: false, at: iso(-60_000) },
        } },
      }
      const clock = stubSession(on, routed)
      models = [{ id: 'gpt-6.1-sol', owned_by: 'openai', created: 2 }, { id: 'gpt-6-astra', owned_by: 'openai', created: 1 }]
      stepReplies(on)
      let release: (reply: OpEventResult<'http.fetch'>) => void = () => undefined
      const held = new Promise<OpEventResult<'http.fetch'>>(resolve => { release = resolve })
      await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
      const pick = async (action: typeof first | typeof second) => {
        const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
        if (action === 'unroute') await ui.press({ key: 'unroute' })
        else {
          await ui.press({ key: 'switch' })
          if (action === 'switch') await ui.press({ key: 'to-codex-b' })
          else {
            await ui.press({ key: 'prov-codex' })
            await ui.press({ key: 'model-gpt-6-astra' })
            expect((await ui.find({ key: 'ask' }))?.text).toContain('OpenAI')
            // The confirmation returns the send promise. Expire its request on the mock clock.
            const sending = ui.press({ key: 'yes-move' })
            if (action === first) {
              await clock.settle()
              await clock.advance(3_000)
            }
            await sending
          }
        }
        await ui.unmount()
      }
      failure = held
      await pick(first)
      if (first !== 'route') await clock.advance(3_000)
      expect(commands.map(c => c.action)).toEqual([first])
      failure = undefined
      await clock.advance(7_000)
      await pick(second)
      const readCount = bandReads
      await clock.advance(30_000)
      expect(bandReads).toBeGreaterThan(readCount)
      expect(commands.map(c => c.action)).toEqual([first])
      await $.turn.start({ text: 'go on', turnId: 'ordered' } as never)
      const step = stepOn($, 'ordered')
      await clock.advance(3_000)
      expect(step.returned).toBe(true)
      await step.done
      release(outcome === 'failed'
        ? { deny: 'connection closed' }
        : { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(snapshot) } })
      await clock.settle()
      // One whose request failed goes again, still ahead of the next.
      expect(commands.map(c => c.action)).toEqual(outcome === 'failed' ? [first, first, second] : [first, second])
    })
  }
}

for (const where of [/\/v1\/models$/, /\/band$/]) {
  test(`a step that ends while a full refresh hangs on ${where.source.includes('models') ? 'the model list' : '/band'} returns within the deadline`, async ($, on) => {
    const clock = stubSession(on, SNAP)
    stepReplies(on)
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    hang = where
    const quota = $.command.run({ command: 'quota', args: '', origin: { kind: 'composer' }, presentation: 'inline' } as never)
    await clock.settle()
    await $.turn.start({ text: 'go on', turnId: 'h1' } as never)
    const step = stepOn($, 'h1')
    await clock.advance(3_000)
    expect(step.returned).toBe(true)
    await step.done
    hang = undefined
    await clock.advance(3_000)
    await quota
  })
}

test('chunks within a second of each other cost one write of the step, and no host call after it', async ($, on) => {
  // The step's state read and written, counted where the host answers them (the mock clock owns `clock.now`).
  const calls = { get: 0, set: 0 }
  const marks: (typeof calls)[] = []
  let clock: MockClock | undefined
  on('turn.step', async function* (_$, e) {
    yield TEXT as never
    marks.push({ ...calls })
    for (let n = 0; n < 20; n++) yield { kind: 'text', index: 0, text: ` ${n}` } as never
    marks.push({ ...calls })
    await clock!.advance(1_000)
    yield { kind: 'text', index: 0, text: ' a second later' } as never
    marks.push({ ...calls })
    return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage: WARM_STEP } as never
  })
  clock = stubSession(on, SNAP)
  on('state.get', (_$, e, next) => {
    if ((e as { key?: string }).key === 'live') calls.get++
    return next(e)
  })
  on('state.set', (_$, e, next) => {
    if ((e as { key?: string }).key === 'live') calls.set++
    return next(e)
  })
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await $.turn.start({ text: 'go on', turnId: 'c1' } as never)
  for await (const chunk of $.turn.step({ turnId: 'c1', index: 0, model: 'claude-opus-5-5' } as never)) void chunk
  const [first, within, later] = marks as [typeof calls, typeof calls, typeof calls]
  expect(first.get).toBeGreaterThan(0)
  expect(first.set).toBeGreaterThan(0)
  expect(within).toEqual(first)
  expect(later).toEqual({ get: within.get + 1, set: within.set + 1 })
})

// ---- a session's details go only to a proxy that answered as quota-pilot ----

const DEVICE_ENV = { HOME: SESSION.home, ANTHROPIC_BASE_URL: 'https://mac.tailnet.ts.net:8317', ANTHROPIC_AUTH_TOKEN: 'sk-device', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }
const ABOUT = ['X-Band-Title', 'X-Band-Cwd', 'X-Band-Root', 'X-Band-Repo']
/** Whether a read carried any of the session's title, folder, repository root or remote. */
const toldAbout = (headers: Record<string, string>) => ABOUT.some(h => h in headers)
/** The shell the band runs over a transcript for its title. */
const shells = () => runs.filter(argv => argv[0] === 'sh')

test('the first read of a base URL carries the key, the session and the model; after a snapshot, the next carries the rest', async ($, on) => {
  const clock = stubSession(on, SNAP, DEVICE_ENV)
  on('classic.SessionStart', () => ({}))
  repo = { root: '/Users/me/Documents/developer', remote: 'git@github.com:me/jesse.git', internal: false }
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await $.classic.SessionStart({ session_id: SESSION.id, transcript_path: '/Users/me/.claude/projects/p/s1.jsonl', source: 'resume' })
  expect(reads).toEqual([{ Authorization: 'Bearer sk-device', 'X-Band-Session': 's1', 'X-Band-Model': 'opus%5B1m%5D' }])
  expect(shells()).toEqual([])
  await clock.advance(10_000)
  expect(reads[1]).toEqual({
    Authorization: 'Bearer sk-device',
    'X-Band-Session': 's1',
    'X-Band-Model': 'opus%5B1m%5D',
    'X-Band-Title': 'Fix%20the%20%22login%22%20page',
    'X-Band-Cwd': '%2FUsers%2Fme%2FDocuments%2Fdeveloper%2Fjesse',
    'X-Band-Root': '%2FUsers%2Fme%2FDocuments%2Fdeveloper',
    'X-Band-Repo': 'github.com%2Fme%2Fjesse',
  })
})

for (const [name, answer] of [
  ['401', { value: { status: 401, ok: false, headers: {}, text: '{"error":"invalid api key"}' } }],
  ['404', { value: { status: 404, ok: false, headers: {}, text: 'not found' } }],
  ['a page that is not a snapshot', { value: { status: 200, ok: true, headers: {}, text: '<html>a gateway</html>' } }],
  ['JSON that is not a snapshot', { value: { status: 200, ok: true, headers: {}, text: '{"object":"list","data":[]}' } }],
] as const) {
  test(`a base URL that answers ${name} never receives the session's title, folder or repository, and no shell reads the transcript`, async ($, on) => {
    const clock = stubSession(on, SNAP, DEVICE_ENV)
    on('classic.SessionStart', () => ({}))
    on('classic.UserPromptSubmit', () => ({}))
    repo = { root: '/Users/me/Documents/developer', remote: 'git@github.com:me/jesse.git', internal: false }
    failure = answer as OpEventResult<'http.fetch'>
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    await $.classic.SessionStart({ session_id: SESSION.id, transcript_path: '/Users/me/.claude/projects/p/s1.jsonl', source: 'resume' })
    await $.classic.UserPromptSubmit({ session_id: SESSION.id, prompt: 'hi', session_title: 'Login revamp' })
    await clock.advance(3 * 60_000)
    expect(reads.length).toBeGreaterThan(10)
    expect(reads.filter(toldAbout)).toEqual([])
    expect(reads.every(h => h['X-Band-Session'] === 's1' && h['X-Band-Model'] === 'opus%5B1m%5D')).toBe(true)
    expect(shells()).toEqual([])
  })
}

test('a change of base URL in a running session starts over', async ($, on) => {
  const env = { ...DEVICE_ENV }
  const clock = stubSession(on, SNAP, env)
  on('classic.UserPromptSubmit', () => ({}))
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await $.classic.UserPromptSubmit({ session_id: SESSION.id, prompt: 'hi', session_title: 'Login revamp' })
  await clock.advance(10_000)
  expect(reads.map(toldAbout)).toEqual([false, true])
  // Claude Code pointed at another gateway, which answers no snapshot: it is told nothing.
  env.ANTHROPIC_BASE_URL = 'https://gateway.example.com'
  failure = { value: { status: 404, ok: false, headers: {}, text: '' } }
  await clock.advance(30_000)
  expect(sentTo).toBe('https://gateway.example.com/v0/resource/plugins/quota-pilot/band')
  expect(reads.slice(2).map(toldAbout)).toEqual([false, false, false])
  // Once it answers with a snapshot, the next read carries them.
  failure = undefined
  await clock.advance(20_000)
  expect(reads.slice(5).map(toldAbout)).toEqual([false, true])
})

// ---- next up names an account that can take the session's model ----

test("the Accounts tile gives coverage and the menu shows eligible targets", async ($, on) => {
  const [d, k] = SNAP.providers.claude!.credentials as [SnapCred, SnapCred]
  const fableWeek = (remaining: number) => ({ kind: '7d_fable', label: 'Weekly Fable', remaining, reset_at: iso(50 * H), observed_at: iso(-60_000), stale: false })
  // A Fable session: k•••'s Fable week is used up (its plain week at 7%), x•••'s at 60%.
  const snap: Snap = {
    ...SNAP,
    providers: { claude: { ...SNAP.providers.claude!, credentials: [
      d,
      { ...k, windows: [...k.windows, fableWeek(0)] },
      { ...k, id: 'claude-x', auth_index: '3', label: 'x•••', order: 3, limiting_window: '7d_fable', windows: [...k.windows, fableWeek(0.4)] },
    ] } },
    sessions: { s1: { ...SNAP.sessions.s1!, model: 'claude-fable-5-2', blocked: ['claude-k'] } },
  }
  stubSession(on, snap)
  selectedModel = 'claude-fable-5-2'
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  expect((await ui.find({ key: 'all' }))?.text.replace(/\s/g, '')).toContain('/300%left')
  expect(await ui.find({ text: /next up: k•••/ })).toBeUndefined()
  await ui.press({ key: 'switch' })
  expect((await ui.find({ key: 'to-claude-x-row' }))?.text).toMatch(/Use x•••.*Weekly Fable 40% left/)
  expect(await ui.find({ key: 'to-claude-k' })).toBeUndefined()
  expect((await ui.find({ key: 'ask' }))?.text).toMatch(/k••• back .*\d\d:\d\d/)
  await ui.unmount()
})

// The C3 stop reason (ticket 32): the row the band shows for the stop the plugin gives, where it
// sits among the other rows, and the band's ways to move that it leaves as they were.
describe('stop reasons', () => {
  const act = { ui: () => undefined, send: () => undefined, handoff: () => undefined, quota: () => undefined, settings: () => undefined }
  const ui: UiState = {
    switchStep: '', confirm: '', move: null, held: '', coldDismissed: '', handoffDismissedAt: 0, afterHandoff: null,
    pending: [], notice: '', noticeIsError: false, busy: false, viewOverride: '', viewTurn: 0, turns: 1, dismissedSwitch: [],
    noticeLife: null,
  }
  const cache = { lastAt: NOW - 60_000, prompt: 0, read: 0, creation: 0, input: 10, ttlMs: H, lastAnswer: '', model: 'claude-opus-5-5', route: '' }
  const top = (snap: Snap, sess: SessionInfo = SESSION, now = NOW) => bandFacts({
    snap, bandError: null, now, sess, cache, ui, models: [], working: false, settings: settingsOf({}), live: { step: null, skew: 0 },
  }, act).top
  const cooling = { code: 'cooling', reason: 'the proxy holds back every account for the model', provider: 'claude', model: 'claude-opus-5-5', retry_at: iso(3 * 60_000), qualified: false }

  test('a new session and a session the proxy has seen get the same row, for the model the band asks about', () => {
    const fresh: Snap = { ...SNAP, sessions: {}, stop: cooling }
    const want = 'Proxy cooldown · Earliest retry ' + new Date(NOW + 180_000).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    expect(top(fresh)?.title).toBe(want)
    expect(top(fresh)?.tone).toBe('warn')
    expect(top(fresh)?.acts).toEqual([]) // nothing to press, and nothing to dismiss: it goes when it stops being true
    expect(top(fresh)?.close).toBeUndefined()
    expect(top({ ...SNAP, stop: cooling })?.title).toBe(want)
    // Another model than the one the band named: the band waits for its next read.
    expect(top(fresh, { ...SESSION, model: 'claude-sonnet-5-5' })).toBeNull()
    expect(top({ ...SNAP, sessions: {} })).toBeNull()
    expect(top(SNAP)).toBeNull()
  })

  test('all resting advises waiting on an unqualified path and preserves the last resort', () => {
    // Built on the local clock, so the expected 14:25 holds in every time zone.
    const at = new Date(2026, 9, 4, 14, 25).getTime()
    const resting = { ...cooling, code: 'all_resting', reason: 'every account offered is resting', retry_at: new Date(at).toISOString() }
    for (const sessions of [{}, SNAP.sessions]) {
      const row = top({ ...SNAP, sessions, stop: resting }, SESSION, at - 8 * 60_000)
      expect(row?.title).toBe('All resting · may still start · Earliest retry 14:25')
      expect(row?.acts).toEqual([])
    }
    expect(top({ ...SNAP, sessions: {}, stop: resting }, SESSION, at)?.title).not.toContain('14:25')
    // Seconds past the minute round up, as the plugin's reason says it: never a minute early.
    const late = { ...resting, retry_at: new Date(at + 37_000).toISOString() }
    expect(top({ ...SNAP, sessions: {}, stop: late }, SESSION, at - 8 * 60_000)?.title).toBe(
      'All resting · may still start · Earliest retry 14:26'
    )
  })

  // docs/band.md: a session the proxy cannot verify keeps the stop row and its retry time, and the
  // row adds that no switch is offered.
  test('an unverified session keeps the stop row and its retry time', () => {
    const retry = new Date(NOW + 180_000).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const unverified: Snap = { ...SNAP, stop: cooling, sessions: { s1: { ...SNAP.sessions.s1!, owner_unverified: true } } }
    for (const [sess, detail] of [
      [SESSION, 'Can’t verify this session, so no switch to Codex is offered.'],
      [{ ...SESSION, zhTW: true }, '無法驗證這段對話，因此不提供改用 Codex。'],
    ] as const) {
      const row = top(unverified, sess)
      expect(row?.title).toBe(`Proxy cooldown · Earliest retry ${retry}`)
      expect(row?.detail).toBe(detail)
      expect(row?.wrap).toBe(true)
    }
    const noted: Snap = { ...unverified, sessions: { s1: { ...unverified.sessions.s1!, route_note: 'gpt-6-sol cannot take this conversation' } } }
    expect(top(noted)?.title).toBe('Proxy cooldown · Earliest retry ' + retry)
    expect(top({ ...noted, stop: undefined })?.title).toBe('No replacement available')
    expect(top({ ...SNAP, stop: cooling })?.detail).toBe('')
  })

  // docs/band.md: the control that ends a route has one label per locale, whoever started the
  // route and whatever outcome the session last had.
  test('the control that ends a route has one label for every route', () => {
    const q = { provider: 'codex', model: 'gpt-6-sol', source: 'claude-opus-5-5', episode: 'q1' } as const
    const menu = { provider: 'codex', model: 'gpt-6-sol', auto: false, at: iso(-60_000) }
    const routes: [string, Snap['sessions'][string]['route'], Snap['sessions'][string]['fallback']][] = [
      ['a Switch menu route', menu, undefined],
      ['a menu route after a refused question', menu, { ...q, status: 'refused' }],
      ['a menu route after an expired question', menu, { ...q, status: 'expired', reason: 'source_available' }],
      ['a menu route after an ended route', menu, { ...q, status: 'ended', reason: 'user' }],
      ['a mapped route', menu, { ...q, status: 'accepted' }],
      ['a paused mapped route', menu, { ...q, status: 'suspended' }],
    ]
    for (const [sess, label] of [[SESSION, 'Back to Opus 5.5'], [{ ...SESSION, clientLocale: 'zh-TW' }, '換回 Opus 5.5']] as const) {
      for (const [name, route, fallback] of routes) {
        const doc: Snap = {
          ...SNAP,
          providers: { ...SNAP.providers, codex: { health: 'healthy', credentials: [{ ...SNAP.providers.claude!.credentials[0]!, id: 'codex-x', auth_index: '3', label: 'x•••' }] } },
          sessions: { s1: { ...SNAP.sessions.s1!, provider: 'codex', model: 'gpt-6-sol', requested_model: 'claude-opus-5-5', auth_id: 'codex-x', route, fallback } },
        }
        const facts = bandFacts({
          snap: doc, bandError: null, now: NOW, sess, cache, ui, models: [], working: false, settings: settingsOf({}), live: { step: null, skew: 0 },
        }, act)
        expect([name, facts.controls.unroute?.label]).toEqual([name, label])
      }
    }
  })

  // An episode the owner closed by another route has nothing left to check.
  test('a replaced route says it ended, with no invitation to check again', () => {
    const replaced: Snap = {
      ...SNAP, config: { ...SNAP.config, transfer: 'suggest' },
      sessions: { s1: { ...SNAP.sessions.s1!, fallback: { provider: 'codex', model: 'gpt-6-sol', source: 'claude-opus-5-5', episode: 'q1', status: 'ended', reason: 'replaced' } } },
    }
    expect(top(replaced)?.title).toBe('Route ended · gpt-6-sol')
    expect(top(replaced)?.detail).toBe('')
  })

  // docs/band.md: a row the proxy wrote by itself names the cause; "Check again" belongs to a press.
  for (const [status, reason, en, zh] of [
    ['ended', 'source_available', 'Quota came back.', '額度已恢復。'],
    ['expired', 'source_available', 'Quota came back.', '額度已恢復。'],
    ['ended', 'target_unserved', 'Codex model unavailable.', 'Codex 模型無法使用。'],
  ] as const) {
    test(`a ${status} row with ${reason} names its cause without asking to check again`, () => {
      const doc: Snap = {
        ...SNAP, config: { ...SNAP.config, transfer: 'suggest' },
        sessions: { s1: { ...SNAP.sessions.s1!, fallback: { provider: 'codex', model: 'gpt-6-sol', source: 'claude-opus-5-5', episode: 'q1', status, reason } } },
      }
      expect(top(doc)?.detail).toBe(en)
      expect(top(doc, { ...SESSION, zhTW: true })?.detail).toBe(zh)
    })
  }

  test("the session's own warnings go first, and the stop goes before a note", () => {
    const fallback: Snap = {
      ...SNAP, stop: { ...cooling, model: 'claude-fable-5-2' },
      providers: { ...SNAP.providers, codex: { health: 'healthy', credentials: [{ ...SNAP.providers.claude!.credentials[0]!, id: 'codex-s', auth_index: '3', label: 'x•••' }] } },
      sessions: { s1: { ...SNAP.sessions.s1!, model: 'claude-fable-5-2', generation: 0, fallback: { provider: 'codex', model: 'gpt-6-sol', source: 'claude-fable-5-2', episode: 'q1', status: 'pending' } } },
    }
    const fable = { ...SESSION, model: 'fable[1m]' }
    const used = top(fallback, fable)
    expect(used?.detail.includes('OpenAI')).toBe(true)
    expect(used?.acts.map(a => a.label)).toEqual(['Keep Fable 5.2', 'Use gpt-6-sol'])
    const moved: Snap = {
      ...SNAP, stop: cooling,
      sessions: { s1: { ...SNAP.sessions.s1!, last_switch: { from: 'claude-k', to: 'claude-d', at: iso(-60_000), kind: 'user' } } },
    }
    expect(top(moved)?.title).toMatch(/^Proxy cooldown/)
    expect(top({ ...moved, stop: undefined })?.title).toBe('Switched k••• → d••• · switched by you')
  })
})

// S3: with a stop shown, the alert's `use <model>`, the switch menu and back send what they did
// before, and still do after the proxy's account list changes under a live band.
test('both ways to move and back stay as they were beside a stop, and after a live change of accounts', async ($, on) => {
  const codex = (id: string, label: string) => ({ id, auth_index: id, label, order: 1, tier: 1, reason: 'weekly quota resets soonest', sessions: 0, windows: [] })
  const routed = (creds: SnapCred[], stop: Snap['stop']): Snap => ({
    ...SNAP,
    providers: { ...SNAP.providers, codex: { health: 'healthy', credentials: creds } },
    sessions: {
      s1: {
        ...SNAP.sessions.s1!, provider: 'codex', model: 'gpt-6.1-sol', requested_model: 'claude-opus-5-5', auth_id: 'codex-a', auth_label: 'a•••',
        route: { provider: 'codex', model: 'gpt-6.1-sol', auto: false, at: iso(-60_000) },
      },
    },
    stop,
  })
  const rate = { code: 'rate_limited', reason: 'too many requests', provider: 'codex', model: 'gpt-6.1-sol', retry_at: iso(60_000), qualified: false }
  const clock = stubSession(on, routed([codex('codex-a', 'a•••'), codex('codex-b', 'b•••')], rate))
  models = [{ id: 'gpt-6.1-sol', owned_by: 'openai', created: 3 }, { id: 'gpt-6-astra', owned_by: 'openai', created: 1 }, { id: 'claude-opus-5-5', owned_by: 'anthropic', created: 2 }]
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const walk = async (other: string, row: RegExp) => {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
    expect((await ui.find({ key: 'alert' }))?.text).toMatch(row)
    await ui.press({ key: 'switch' })
    expect(await ui.find({ key: `to-${other}` })).toBeDefined()
    await ui.press({ key: 'prov-codex' })
    await ui.press({ key: 'model-gpt-6-astra' })
    expect((await ui.find({ key: 'ask' }))?.text).toContain('OpenAI')
    await ui.press({ key: 'yes-move' })
    await ui.press({ key: 'unroute' })
    await ui.unmount()
  }
  await walk('codex-b', /^.*Rate limited · Earliest retry/)
  expect(commands).toMatchObject([{ action: 'route', provider: 'codex', model: 'gpt-6-astra', session: 's1' }, { action: 'unroute', session: 's1' }])
  // The proxy's list changes: b••• leaves, c••• comes, and the stop becomes the proxy's cooldown. It
  // acknowledges both commands (the session stays routed, as a refusal would leave it), whose notes
  // then go by themselves.
  const acks = commands.map(c => ({ command_id: c.command_id!, session: 's1', status: 'rejected', reason: 'synthetic', at: new Date(clock.now()).toISOString() }))
  commands = []
  snapshot = { ...routed([codex('codex-a', 'a•••'), codex('codex-c', 'c•••')], { ...rate, code: 'cooling', retry_at: new Date(clock.now() + 3 * 60_000).toISOString() }), acks, sequence: 8, generated_at: new Date(clock.now()).toISOString() }
  await clock.advance(10_000)
  await walk('codex-c', /^.*Proxy cooldown/)
  expect(commands).toMatchObject([{ action: 'route', provider: 'codex', model: 'gpt-6-astra', session: 's1' }, { action: 'unroute', session: 's1' }])
})

const selector = 'sel-0123456789abcdef01234567'
const payer = SNAP.providers.claude!.credentials[1]!
const extraSnap = (): Snap => ({
  ...SNAP,
  sessions: {
    s1: {
      ...SNAP.sessions.s1!, generation: 0,
      extra_offer: { selector, reason_code: 'conditional', targets: [payer.id] },
    },
  },
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(surface + ' records one conditional choice without sending a turn or switching', async ($, on) => {
    const doc = extraSnap()
    stubSession(on, doc)
    selectedModel = doc.sessions.s1!.model
    await $.session.start({ cwd: SESSION.cwd, surface, isInteractive: true } as never)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(120, false) })
    expect(await ui.find({ text: /sel-0123456789abcdef01234567/ })).toBeUndefined()
    expect(await ui.find({ text: /may charge/ })).toBeDefined()
    duringFetch = async url => {
      if (!url.endsWith('/band') || !commands.length) return
      const command_id = commands[0]!.command_id!
      const expires_at = iso(600_000)
      snapshot = {
        ...doc, sequence: 8, generated_at: iso(0),
        sessions: { s1: {
          ...doc.sessions.s1!, extra_offer: { selector, chosen: payer.id },
          extra_choice: { command_id, status: 'pending', expires_at },
        } },
        acks: [{ command_id, action: 'extra_usage', session: 's1', account: payer.id, model: selectedModel, status: 'applied', reason: 'conditional', generation: 0, at: iso(0), expires_at }],
      }
    }
    await ui.press({ key: 'extra-' + payer.id })
    expect(commands).toHaveLength(1)
    expect(commands[0]).toMatchObject({
      action: 'extra_usage', session: 's1', auth_id: payer.id, generation: 0, boot_id: 'b1', model: selectedModel,
    })
    expect(await ui.find({ text: /Pending · k••• · expires in 10 minutes/ })).toBeDefined()
    expect(await ui.find({ text: /: done/ })).toBeUndefined()
    expect(await ui.find({ text: /d•••/ })).toBeDefined()
    expect([...forks, ...submitted, ...filled, ...runs]).toHaveLength(0)
  })
}

for (const [lang, variant, uncovered] of [
  ['en_US.UTF-8', 'This variant is unsupported', 'Another model in this turn lacks permission'],
  ['zh_TW.UTF-8', '此模型版本不支援單次指定', '這一輪有其他模型尚未授權'],
] as const) {
  test(lang + ' gives a reason for skipping extra usage, never a button from words', async ($, on) => {
    const doc = extraSnap()
    const clock = stubSession(on, doc, { ...LOCAL_ENV, LANG: lang })
    selectedModel = doc.sessions.s1!.model
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    for (const [code, words] of [
      ['extra_model_variant', variant], ['extra_model_uncovered', uncovered],
      ['ambiguous', /Shared session|多個用戶端/], ['included_unknown', /Refresh|更新/],
      ['included_service', /Included quota|方案額度/], ['extra_scope_inactive', /lacks permission|尚未獲得授權/],
      ['extra_pick_unjoined', /verify|確認/], ['extra_unavailable', /eligible|指定/],
      ['Prefer k•••', /Unconfirmed|尚未確認/],
    ] as const) {
      const extra_offer = {
        reason_code: code, targets: [payer.id], selector: code === 'ambiguous' ? undefined : selector,
        reason: 'conditional secret-canary',
      }
      snapshot = { ...doc, sequence: snapshot.sequence + 1, sessions: { s1: { ...doc.sessions.s1!, extra_offer } } }
      await clock.advance(10_000)
      for (const surface of ['terminal', 'desktop'] as const) {
        const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(44, false) })
        const text = (await ui.find({ key: 'extra' }))?.text ?? ''
        expect(text.replace(/\s+/g, ' ')).toMatch(typeof words === 'string' ? new RegExp(words) : words)
        expect(text).not.toMatch(/secret-canary|Prefer k/)
        if (code === 'ambiguous') expect(text).not.toMatch(/sel-/)
        expect(await ui.find({ key: 'extra-' + payer.id })).toBeUndefined()
        await ui.unmount()
      }
    }
    expect(commands).toHaveLength(0)
  })
}

test('manual choice follows the server clock, including a missing deadline and closure', async ($, on) => {
  const doc = extraSnap()
  const clock = stubSession(on, doc)
  selectedModel = doc.sessions.s1!.model
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const [status, expires_at, reason_code, words] of [
    ['pending', iso(60_000), undefined, /expires in 1 minute/],
    ['pending', undefined, undefined, /Unconfirmed/],
    ['pending', iso(0), undefined, /expired/],
    ['closed', iso(0), 'expired', /expired/],
    ['closed', iso(-601_000), 'expired', null],
    ['closed', iso(60_000), 'included_service', /Included quota/],
    ['closed', iso(60_000), 'extra_scope_inactive', /lacks permission/],
    ['closed', iso(60_000), 'not_offered', /Account unavailable/],
    ['closed', iso(60_000), 'secret-canary', /Unconfirmed/],
  ] as const) {
    snapshot = { ...doc, generated_at: iso(0), sequence: snapshot.sequence + 1, sessions: { s1: {
      ...doc.sessions.s1!, extra_offer: { selector, chosen: payer.id },
      extra_choice: { command_id: 'press', status, expires_at, reason_code },
    } } }
    await clock.advance(10_000)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(80, false) })
    const row = await ui.find({ key: 'extra' })
    if (words) {
      expect(row?.text).toMatch(words)
      expect(row?.text).not.toMatch(/secret-canary/)
    } else expect(row).toBeUndefined()
    expect(await ui.find({ key: 'extra-' + payer.id })).toBeUndefined()
    await ui.unmount()
  }
})

test('a stale or refused press never claims a switch or exposes the server reason', async ($, on) => {
  const doc = extraSnap()
  stubSession(on, doc)
  selectedModel = doc.sessions.s1!.model
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const busy = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(80, true) })
  expect(await busy.find({ key: 'extra-' + payer.id })).toBeUndefined()
  await busy.unmount()
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(80, false) })
  duringFetch = async url => {
    if (url.endsWith('/band') && commands.length) snapshot = {
      ...doc, sequence: 8,
      acks: [{ command_id: commands[0]!.command_id!, status: 'rejected', reason: 'secret-canary', at: iso(0) }],
    }
  }
  await ui.press({ key: 'extra-' + payer.id })
  expect(await ui.find({ text: /Unconfirmed/ })).toBeDefined()
  expect(await ui.find({ text: /secret-canary|: done/ })).toBeUndefined()
  expect(commands).toHaveLength(1)
})

test('no preference with missing proof, changed model or 1M selection', async ($, on) => {
  const doc = extraSnap()
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'desktop', isInteractive: true } as never)
  for (const [model, generation, name] of [
    [doc.sessions.s1!.model, undefined, selector], ['sonnet', 0, selector],
    ['opus[1m]', 0, selector], [doc.sessions.s1!.model, 0, 'secret-canary'],
  ] as const) {
    selectedModel = model
    snapshot = { ...doc, sequence: snapshot.sequence + 1, sessions: { s1: {
      ...doc.sessions.s1!, generation, extra_offer: { ...doc.sessions.s1!.extra_offer, selector: name },
    } } }
    await clock.advance(10_000)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'desktop', ...BAND(80, false) })
    expect(await ui.find({ key: 'extra-' + payer.id })).toBeUndefined()
    expect(await ui.find({ text: /secret-canary/ })).toBeUndefined()
    await ui.unmount()
  }
})

// Names and ids the row shows as they are in either language.
const kept = /sel-[a-f0-9]{24}|claude-opus-5-5|Claude|proxy|[a-z]•••/g
const latin = (text: string) => /[A-Za-z]/.test(text.replace(kept, ''))
const cjk = (text: string) => /[\u3000-\u9fff\uff00-\uffef]/.test(text)

for (const [lang, words] of [
  ['en_US.UTF-8', {
    sending: 'Sending…',
    restarted: 'Unconfirmed. Check again.',
    unanswered: 'Unconfirmed. Check status.',
    refused: 'Unconfirmed. Check status.',
    rejected: 'Not applied: the model changed. Check again.',
    changed: [
      ['extra_main_uncovered', 'Allow this model in Settings'], ['extra_pick_unjoined', "Couldn't verify the last request"],
      ['ambiguous', 'Shared session. Use a new one.'], ['included_service', 'Included quota available'],
      ['extra_other_provider', 'This session is now routed to another provider'],
    ],
  }],
  ['zh_TW.UTF-8', {
    sending: '傳送中…',
    restarted: '尚未確認，請重新確認',
    unanswered: '尚未確認，請查看狀態',
    refused: '尚未確認，請查看狀態',
    rejected: '未套用：模型已變更，請重新確認',
    changed: [
      ['extra_main_uncovered', '請先在設定中允許這個模型'], ['extra_pick_unjoined', '無法確認上一輪請求'],
      ['ambiguous', '多個用戶端共用這段對話，請另開對話'], ['included_service', '尚有方案額度'],
      ['extra_other_provider', '這段對話目前改走其他供應商'],
    ],
  }],
] as const) {
  test(lang + ' tells every outcome of a press in the row\'s one language', async ($, on) => {
    const doc = extraSnap()
    const clock = stubSession(on, doc, { ...LOCAL_ENV, LANG: lang })
    selectedModel = doc.sessions.s1!.model
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const zh = lang.startsWith('zh')
    const shown: string[] = []
    const look = async () => {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
      // The band's own dismiss control stays as on every other notice.
      const ok = (await ui.find({ key: 'dismiss' }))?.text ?? ''
      const notice = (await ui.find({ key: 'notice' }))?.text ?? ''
      shown.push(ok ? notice.slice(0, notice.lastIndexOf(ok)) : notice, (await ui.find({ key: 'extra' }))?.text ?? '')
      await ui.unmount()
      return notice
    }
    const press = async () => {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
      const button = await ui.find({ key: 'extra-' + payer.id })
      shown.push(button?.text ?? '', (await ui.find({ key: 'extra' }))?.text ?? '')
      await ui.press({ key: 'extra-' + payer.id })
      await ui.unmount()
    }
    await press()
    expect(await look()).toContain(words.sending)
    await clock.advance(50_000)
    expect(await look()).toContain(words.sending)
    await clock.advance(20_000)
    expect(await look()).toContain(words.unanswered)
    duringFetch = async url => {
      if (url.endsWith('/band') && commands.length === 2) snapshot = { ...doc, boot_id: 'b2', sequence: 1 }
    }
    await press()
    expect(await look()).toContain(words.restarted)
    duringFetch = async url => {
      if (url.endsWith('/band') && commands.length === 3) snapshot = {
        ...snapshot, sequence: 2,
        acks: [{ command_id: commands[2]!.command_id!, status: 'rejected', reason: 'stale', at: iso(0) }],
      }
    }
    await press()
    expect(await look()).toContain(words.refused)
    // A receipt that answers this very command says it was not applied, and why.
    duringFetch = async url => {
      if (url.endsWith('/band') && commands.length === 4) snapshot = {
        ...snapshot, sequence: 3,
        acks: [{ command_id: commands[3]!.command_id!, action: 'extra_usage', session: 's1', account: payer.id,
          model: selectedModel, status: 'rejected', reason: 'invalid_command', generation: 1, at: iso(0) }],
      }
    }
    await press()
    expect(await look()).toContain(words.rejected)
    // What changed between the read and the press, as the proxy names it.
    for (const [i, [reason, text]] of words.changed.entries()) {
      duringFetch = async url => {
        if (url.endsWith('/band') && commands.length === 5 + i) snapshot = {
          ...snapshot, sequence: 4 + i,
          acks: [{ command_id: commands[4 + i]!.command_id!, action: 'extra_usage', session: 's1', account: payer.id,
            model: selectedModel, status: 'rejected', reason, generation: 0, at: iso(0) }],
        }
      }
      await press()
      const notice = await look()
      expect(notice).toContain(text)
      expect(notice).not.toContain(reason)
    }
    expect(commands).toHaveLength(4 + words.changed.length)
    expect(shown.filter(Boolean).length).toBeGreaterThan(8)
    for (const text of shown) {
      if (zh) expect(latin(text), text).toBe(false)
      else expect(cjk(text), text).toBe(false)
    }
  })

  test(lang + ' names the true reason a changed model or a non-Claude account has no button', async ($, on) => {
    const zh = lang.startsWith('zh')
    const doc = extraSnap()
    const clock = stubSession(on, doc, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const reason = async () => {
      await clock.advance(10_000)
      const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
      const text = (await ui.find({ key: 'extra' }))?.text ?? ''
      expect(await ui.find({ key: 'extra-' + payer.id })).toBeUndefined()
      await ui.unmount()
      return text
    }
    // The last main turn ran on Opus; the owner then picks Sonnet with /model.
    selectedModel = 'sonnet'
    const changed = await reason()
    expect(changed).toContain(zh ? '請先用這個模型送出一輪' : 'Send a turn on this model first')
    expect(changed).not.toMatch(/variant|變體/)
    // The 1M beta on the same model is a variant.
    selectedModel = 'opus[1m]'
    expect(await reason()).toContain(zh ? '此模型版本不支援單次指定' : 'This variant is unsupported')
    // A literal 1M request, an alias and a Claude route kept since the last turn are variants, not a change.
    const variant = zh ? '此模型版本不支援單次指定' : 'This variant is unsupported'
    const route = { provider: 'claude', model: 'claude-opus-5-5', auto: true, from: 'claude-fable-5-2', at: iso(-60_000) }
    const sent = (asked: string, served: string, routed?: typeof route) => ({
      ...doc, sequence: snapshot.sequence + 1, sessions: { s1: {
        ...doc.sessions.s1!, model: served, requested_model: asked, route: routed,
        extra_offer: { selector, reason_code: 'extra_model_variant' },
      } },
    })
    for (const [asked, served, routed] of [
      ['claude-opus-5-5[1m]', 'claude-opus-5-5[1m]', undefined], ['opus', 'claude-opus-5-5', undefined],
      ['claude-fable-5-2', 'claude-opus-5-5', route],
    ] as const) {
      selectedModel = asked
      snapshot = sent(asked, served, routed)
      const text = await reason()
      expect(text).toContain(variant)
      expect(text).not.toMatch(/Send a turn|先用這個模型/)
    }
    // Choosing the route's target directly leaves the route: the last request asked for another model.
    selectedModel = 'claude-opus-5-5'
    snapshot = sent('claude-fable-5-2', 'claude-opus-5-5', route)
    const left = await reason()
    expect(left).toContain(zh ? '請先用這個模型送出一輪' : 'Send a turn on this model first')
    expect(left).not.toMatch(/variant|變體/)
    // Back to the plain model after a 1M turn is a change: the variant no longer applies.
    selectedModel = 'claude-opus-5-5'
    snapshot = sent('claude-opus-5-5[1m]', 'claude-opus-5-5[1m]')
    expect(await reason()).toContain(zh ? '請先用這個模型送出一輪' : 'Send a turn on this model first')
    // Routed to Codex, the plugin says variant; the account is the reason.
    selectedModel = doc.sessions.s1!.model
    snapshot = {
      ...doc, sequence: snapshot.sequence + 1,
      providers: { ...doc.providers, codex: { health: 'healthy', credentials: [{ id: 'codex-a', auth_index: '9', label: 'a•••', order: 1, tier: 1, reason: '', sessions: 1, windows: [] }] } },
      sessions: { s1: {
        ...doc.sessions.s1!, provider: 'codex', model: 'gpt-6.1-sol', requested_model: 'claude-opus-5-5', auth_id: 'codex-a', auth_label: 'a•••',
        route: { provider: 'codex', model: 'gpt-6.1-sol', auto: false, at: iso(-60_000) },
        extra_offer: { selector, reason_code: 'extra_model_variant' },
      } },
    }
    const codex = await reason()
    expect(codex).toBe('')
    expect(codex).not.toMatch(/variant|變體/)
    expect(commands).toHaveLength(0)
  })
}

// Both surfaces draw the same localized reminder.
// A narrow band keeps what the warning is about in the row's short form.
for (const [lang, full, balance] of [
  ['en', /Low quota.*5-hour · 12% left · 1m ago/, '12% left'],
  ['zh-CN', /额度偏低.*5 小时 · 剩 12% · 1\s分钟前/, '剩 12%'],
  ['ru', /Мало квоты.*5 часов · осталось 12% · 1\sмин назад/, 'осталось 12%'],
  ['zh-TW', /額度偏低.*5 小時 · 剩 12% · 1\s分鐘前/, '剩 12%'],
] as const) {
  for (const surface of ['desktop', 'terminal'] as const) {
    test(`A reminder stays dismissed across polls on ${surface} in ${lang}`, async ($, on) => {
      const reading = {
        episode: 'one', provider: 'claude', model: 'claude-opus-5-5', window: '5h',
        remaining: .12, below_percent: 20, observed_at: iso(-65_000), reset_at: iso(H), valid_until: iso(60_000),
      }
      const snap = { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, reminder: reading } } }
      const clock = stubSession(on, snap, { ...LOCAL_ENV, LANG: lang })
      stampReads = true
      await $.session.start({ cwd: SESSION.cwd, surface, isInteractive: true } as never)
      const narrow = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(36, false) })
      const brief = linesIn((await narrow.find({ key: 'alert' })) as never).join(' · ')
      expect(brief).toContain(balance)
      await narrow.unmount()
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, false) })
      const row = async () => (await ui.find({ key: 'alert' }))?.text ?? ''
      expect(await row()).toMatch(full)
      // The same dismiss control as every other alert on the band, in the row's language.
      const ok = lang === 'ru' ? 'ОК' : lang.startsWith('zh') ? '知道了' : surface === 'desktop' ? 'Ok' : 'ok'
      expect((await ui.find({ key: 'reminder-ok' }))?.text).toBe(ok)
      await ui.press({ key: 'reminder-ok' })
      await clock.advance(20_000)
      expect(bandReads).toBeGreaterThan(1)
      expect(await row()).not.toMatch(full)
      reading.episode = 'next'
      reading.observed_at = iso(-35_000)
      await clock.advance(10_000)
      expect(await row()).toMatch(full)
      reading.valid_until = iso(15_000)
      await clock.advance(10_000)
      expect(await ui.find({ key: 'reminder-ok' })).toBeUndefined()
      expect(commands).toEqual([])
      expect(forks).toEqual([])
      expect(submitted).toEqual([])
      await ui.unmount()
    })
  }
}

for (const [lang, short, ok] of [
  ['en', ['Low', '5-hour', '12% left', '1m ago'], 'ok'],
  ['zh-TW', ['額度偏低', '5 小時', '剩 12%', `1${NB}分鐘前`], '知道了'],
  ['zh-CN', ['额度偏低', '5 小时', '剩 12%', `1${NB}分钟前`], '知道了'],
  ['ru', ['Мало квоты', '5 часов', 'осталось 12%', `1${NB}мин назад`], 'ОК'],
] as const) {
  test(`a narrow terminal keeps the ${lang} reminder's parts and its button whole`, async ($, on) => {
    const reading = {
      episode: 'one', provider: 'claude', model: 'claude-opus-5-5', window: '5h',
      remaining: .12, below_percent: 20, observed_at: iso(-65_000), reset_at: iso(H), valid_until: iso(60_000),
    }
    stubSession(on, { ...SNAP, sessions: { s1: { ...SNAP.sessions.s1!, reminder: reading } } }, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    // Claude Code hands the band about 5 columns fewer than the terminal has.
    for (let cols = 30; cols <= 46; cols++) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(cols, false) })
      const row = (await ui.find({ key: 'alert' })) as unknown as Exclude<Node, string>
      const lines = linesIn(row).map(line => line.replace(/^! /, ''))
      const actual = lines.join(' ').replace(/[\s·]+/g, ' ').trim().replace(/^Low quota /, 'Low ')
      expect(actual).toBe(short.join(' ').replace(/\s+/g, ' '))
      for (const line of linesIn(row)) expect(columnsOf(line)).toBeLessThanOrEqual(cols - 2)
      expect((await ui.find({ key: 'reminder-ok' }))?.text).toBe(ok)
      await ui.unmount()
    }
  })
}

for (const [lang, reset] of [['zh-TW', '重設'], ['zh-CN', '重置']] as const) {
  test(`the desktop cards in ${lang} show a local reset clock at both widths`, async ($, on) => {
    stubSession(on, SNAP, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface: 'desktop', isInteractive: true } as never)
    for (const cols of [100, 160]) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'desktop', ...BAND(cols, false) })
      for (const [key, hours, minutes] of [['five', 3, 20], ['week', 27, 0]] as const) {
        const d = new Date(NOW + hours * H + minutes * 60_000)
        const clock = d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        const caption = linesIn((await ui.find({ key })) as never).slice(2)
        expect(caption[0]).toContain(clock + ' ' + reset)
      }
      await ui.unmount()
    }
  })
}

// Check the history and cache warning before decline in every client locale.
const EN_OFFER = ['Keep Opus 5.5', 'full history', 'cache', 'Back to Opus 5.5', 'Kept current model'] as const
for (const [lang, [keep, history, cache, back, kept]] of [
  ['en', EN_OFFER], ['zh-CN', ['沿用 Opus 5.5', '完整对话', '缓存', '换回 Opus 5.5', '已沿用当前模型']],
  ['ru', ['Оставить Opus 5.5', 'всю историю', 'кэш', 'Вернуть Opus 5.5', 'Модель сохранена']],
  ['zh-TW', ['沿用 Opus 5.5', '完整對話', '快取', '換回 Opus 5.5', '已沿用目前模型']],
] as const) {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(`Declining the Codex offer on ${surface} in ${lang} sends no turn`, async ($, on) => {
      const source = 'claude-opus-5-5'
      const q = { source, episode: 'offer1', provider: 'codex', model: 'gpt-6-sol', status: 'pending' } as const
      const doc: Snap = {
        ...SNAP, config: { ...SNAP.config, transfer: 'suggest' },
        sessions: { s1: { ...SNAP.sessions.s1!, generation: 7, model: source, fallback: q } },
      }
      const clock = stubSession(on, doc, { ...LOCAL_ENV, LANG: lang })
      selectedModel = source
      stampReads = true
      await $.session.start({ cwd: SESSION.cwd, surface, isInteractive: true } as never)
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(40, false) })
      const row = async () => (await ui.find({ key: 'alert' }))?.text ?? ''
      for (const text of [keep, history, cache, back, 'Codex', 'OpenAI', q.model]) expect((await row()).replace(/\s/g, '')).toContain(text.replace(/\s/g, ''))
      expect(commands).toEqual([])
      await ui.press({ key: 'keep' })
      await clock.settle()
      expect(commands).toMatchObject([{ action: 'keep', source, episode: 'offer1', model: q.model, provider: 'codex', generation: 7 }])
      snapshot = {
        ...doc, sessions: { s1: { ...doc.sessions.s1!, fallback: { ...q, status: 'refused' } } },
        acks: [{ command_id: commands[0]!.command_id!, session: 's1', status: 'applied', at: iso(0) }],
      }
      await clock.advance(20_000)
      expect(await row()).toContain(kept)
      expect(await ui.find({ key: 'route' })).toBeUndefined()
      expect(commands).toHaveLength(1)
      expect(submitted).toEqual([])
      expect(forks).toEqual([])
      await ui.unmount()
    })
  }
}

// docs/band.md: an ended route says why, until OK.
for (const [lang, ended, cause] of [
  ['en', 'Route ended · gpt-6-sol', 'Model changed.'],
  ['zh-TW', '已結束替代模型 · gpt-6-sol', '模型已變更。'],
] as const) {
  test(`An ended Codex route names its cause in ${lang}`, async ($, on) => {
    const source = 'claude-opus-5-5'
    const q = { source, episode: 'offer1', provider: 'codex', model: 'gpt-6-sol', status: 'ended', reason: 'model_changed' } as const
    const doc: Snap = {
      ...SNAP, config: { ...SNAP.config, transfer: 'suggest' },
      sessions: { s1: { ...SNAP.sessions.s1!, generation: 7, model: 'claude-sonnet-5-5', fallback: q } },
    }
    const clock = stubSession(on, doc, { ...LOCAL_ENV, LANG: lang })
    selectedModel = 'claude-sonnet-5-5'
    stampReads = true
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(80, false) })
    const row = async () => (await ui.find({ key: 'alert' }))?.text ?? ''
    expect(await row()).toContain(ended)
    expect(await row()).toContain(cause)
    await ui.press({ key: 'alert-ok' })
    await clock.advance(20_000)
    expect(await row()).not.toContain(ended)
    expect(commands).toEqual([])
    await ui.unmount()
  })
}

for (const surface of ['desktop', 'terminal'] as const) {
  for (const [lang, identify, cancel] of [
    ['en_US', 'Identify this client', 'Cancel preference'],
    ['zh_TW', '辨識這個用戶端', '取消單次指定'],
    ['zh_CN', '识别这个客户端', '取消单次指定'],
    ['ru_RU', 'Определить клиент', 'Отменить выбор'],
  ] as const) {
    test(surface + lang + ' reveals the client on demand and cancels only the displayed choice', async ($, on) => {
      const doc = extraSnap()
      const row = doc.sessions.s1!
      row.extra_offer = { selector }
      const clock = stubSession(on, doc, { ...LOCAL_ENV, LANG: lang })
      selectedModel = row.model
      await $.session.start({ cwd: SESSION.cwd, surface, isInteractive: true } as never)
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(44, false) })
      expect(await ui.find({ text: /sel-0123/ })).toBeUndefined()
      await ui.press({ key: 'switch' })
      expect((await ui.find({ key: 'identify' }))?.text).toContain(identify)
      await ui.press({ key: 'identify' })
      expect(await ui.find({ text: /sel-0123/ })).toBeDefined()
      expect(commands).toHaveLength(0)
      await ui.press({ key: 'no' })
      snapshot = { ...doc, sequence: 8, generated_at: iso(0), sessions: { s1: {
        ...row, extra_choice: { command_id: 'first', status: 'pending', model: row.model, account: payer.id, expires_at: iso(300_000) },
      } } }
      await clock.advance(10_000)
      if (lang === 'ru_RU') {
        for (const [minutes, unit] of [[1, 'минуту'], [3, 'минуты'], [8, 'минут']] as const) {
          snapshot = { ...snapshot, sequence: snapshot.sequence + 1, generated_at: iso(0), sessions: { s1: {
            ...row, extra_choice: { ...snapshot.sessions.s1!.extra_choice!, expires_at: iso(minutes * 60_000) },
          } } }
          await clock.advance(10_000)
          expect((await ui.find({ key: 'extra' }))?.text).toContain(`${minutes}${NB}${unit}`)
        }
      }
      if (lang.startsWith('zh')) expect((await ui.find({ key: 'extra' }))?.text).toContain(`5${NB}${lang === 'zh_TW' ? '分鐘' : '分钟'}`)
      expect((await ui.find({ key: 'cancel-preference' }))?.text).toContain(cancel)
      await ui.press({ key: 'cancel-preference' })
      expect(commands).toMatchObject([{ action: 'cancel_preference', choice_id: 'first', auth_id: payer.id, model: row.model }])
      await ui.unmount()
    })
  }
}

for (const [lang, last, next, period, stale, left, stop] of [
  ['en', 'Last', 'Next', '30-day', 'stale', '3% left', 'All resting'],
  ['zh-TW', '上一輪', '下一輪', '30 天', '資料過時', '剩 3%', '全部暫停'],
  ['zh-CN', '上一轮', '下一轮', '30 天', '数据过时', '剩 3%', '全部暂停'],
  ['ru', 'Последний', 'Следующий', '30 дней', 'устарело', 'осталось 3%', 'Все на паузе'],
] as const) for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface} ${lang} keeps the actual account and limiting reading while busy`, async ($, on) => {
    const snap: Snap = JSON.parse(JSON.stringify(SNAP))
    snap.sessions.s1!.served_auth_id = 'claude-k'
    const cred = snap.providers.claude!.credentials[0]!
    cred.windows.push({ ...cred.windows[0]!, kind: '30d', label: '30d', remaining: .03, stale: true, observed_at: iso(-40 * 60_000) })
    cred.limiting_window = '30d'
    snap.stop = { code: 'all_resting', reason: '', retry_at: iso(600000), model: 'claude-opus-5-5', qualified: false }
    stubSession(on, snap, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface, isInteractive: true } as never)
    for (const width of [40, 160]) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(width, width === 40) })
      const tree = JSON.stringify(await ui.drawn())
      expect(tree).toContain(`${last} k•••`)
      expect(tree).toContain(`${next} d•••`)
      const limit = await ui.find({ key: 'limit' })
      for (const part of [left, stale]) expect(limit?.text).toContain(part)
      if (width === 160) {
        expect(limit?.text).toContain(period)
        expect(limit?.text).toContain('40')
        expect(limit?.text).toMatch(/\d\d:20/)
      }
      expect(tree).not.toContain('97%')
      expect((await ui.find({ key: 'alert' }))?.text).toContain(stop)
      await ui.unmount()
    }
  })
}

for (const [lang, context, quota, cache] of [
  ['en', '42% used', '12% left', 'Cache'],
  ['zh-TW', '已用 42%', '剩 12%', '快取'],
  ['zh-CN', '已用 42%', '剩 12%', '缓存'],
  ['ru', '42% исп.', 'осталось 12%', 'Кэш'],
] as const) {
  test(`desktop ${lang} keeps quota accessible as text and puts context and cache one press away`, async ($, on) => {
    const clock = stubSession(on, SNAP, { ...LOCAL_ENV, LANG: lang })
    stepReplies(on)
    await $.session.start({ cwd: SESSION.cwd, surface: 'desktop', isInteractive: true } as never)
    await reply($)
    await minutes(clock, 70)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'desktop', ...BAND(160, true) })
    expect((await ui.find({ key: 'ctx' }))?.text).toContain(context)
    expect((await ui.find({ key: 'cache' }))?.text).toContain(cache)
    await ui.press({ key: 'view-line' })
    expect((await ui.find({ key: 'five' }))?.text).toContain(quota)
    for (const key of ['ctx', 'cache']) expect(await ui.find({ key })).toBeUndefined()
    await ui.press({ key: 'view-cards' })
    expect((await ui.find({ key: 'ctx' }))?.text).toContain(context)
    expect((await ui.find({ key: 'cache' }))?.text).toContain(cache)
    await ui.unmount()
  })
}

test('a stale weekly total names the accounts in use before the stale warning', async ($, on) => {
  const snap: Snap = JSON.parse(JSON.stringify(SNAP))
  const view = snap.providers.claude!
  view.choice = { limited: true, in_use: 2, total: 3, when_used_up: 'stop' }
  view.credentials.push({ ...view.credentials[1]!, id: 'claude-c', auth_index: '3', label: 'c•••', use: 'off' })
  view.credentials[1]!.windows[1]!.stale = true
  snap.sessions.s1!.takeover = 'claude-k'
  stubSession(on, snap)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(240, false) })
    expect((await ui.find({ key: 'all' }))?.text).toContain('2 of 3 accounts in use · stale')
    await ui.unmount()
  }
})

test('a failed refresh hides open targets and marks the retained pane stale', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  await ui.press({ key: 'switch' })
  expect(await ui.find({ key: 'to-claude-k' })).toBeDefined()
  failure = { value: { status: 500, ok: false, headers: {}, text: '' } }
  await clock.advance(10_000)
  expect(await ui.find({ key: 'to-claude-k' })).toBeUndefined()
  const pane = await $.ui.mount({
    plugin: 'quota-band', surface: 'terminal', component: 'Pane', requestId: 'quota',
    props: { title: 'Accounts and quota', isFocused: true, bodyColumns: 90, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  } as never)
  expect((await pane.find({ key: 'w-claude-d-5h' }))?.text).toContain('stale')
  await pane.unmount()
  await ui.unmount()
})

test('a lost session invalidates late command callbacks and personal notices', async ($, on) => {
  const clock = stubSession(on, SNAP)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  let end: (reply: OpEventResult<'http.fetch'>) => void = () => undefined
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(160, false) })
  await ui.press({ key: 'switch' })
  failure = new Promise(resolve => { end = resolve })
  await ui.press({ key: 'to-claude-k' })
  await clock.advance(3_000)
  failure = undefined
  snapshot = { ...SNAP, sessions: {}, expected: {} }
  await clock.advance(10_000)
  expect((await ui.find({ key: 'notice' }))?.text).toContain('Unconfirmed')
  expect(await ui.find({ text: /k•••/ })).toBeUndefined()
  end({ deny: 'connection closed' })
  snapshot = { ...SNAP, sequence: 9 }
  await clock.advance(20_000)
  expect(commands).toHaveLength(1)
  await ui.unmount()
})

for (const surface of ['desktop', 'terminal'] as const) {
  test(surface + ' distinguishes a routed estimate from a binding', async ($, on) => {
    const row = { ...SNAP.sessions.s1!, auth_id: '', served_auth_id: 'claude-d', provider: 'codex',
      model: 'gpt-6-sol', route: { provider: 'codex', model: 'gpt-6-sol', auto: false, at: iso(0) } }
    const cred = { ...SNAP.providers.claude!.credentials[0]!, id: 'x', label: 'x•••', limiting_window: '30d',
      incomplete: true, windows: [{ kind: '30d', label: '30d', remaining: .3, stale: false, observed_at: iso(-780_000) }] }
    const snap = { ...SNAP, providers: { ...SNAP.providers, codex: { health: 'healthy', credentials: [cred] } },
      sessions: { s1: row }, expected: { codex: 'x' } }
    stubSession(on, snap)
    await $.session.start({ cwd: SESSION.cwd, surface, isInteractive: true } as never)
    for (const working of [true, false]) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(160, working) })
      const tree = JSON.stringify(await ui.drawn())
      for (const who of ['Last d•••', 'expected x•••']) expect(tree).toContain(who)
      expect(tree).not.toContain('Next x•••')
      expect(tree).toContain('13m ago')
      expect(tree).toContain('incomplete')
      await ui.unmount()
    }
  })
}

for (const surface of ['terminal', 'desktop'] as const) for (const lang of ['en', 'zh-TW', 'ru']) {
  test(`${surface} ${lang} keeps a switch target's whole reading inside a narrow row`, async ($, on) => {
    const snap: Snap = JSON.parse(JSON.stringify(SNAP))
    const k = snap.providers.claude!.credentials.find(c => c.id === 'claude-k')!
    k.limiting_window = k.windows[0]!.kind
    k.stale_coverage = true
    stubSession(on, snap, { ...LOCAL_ENV, LANG: lang })
    await $.session.start({ cwd: SESSION.cwd, surface, isInteractive: true } as never)
    const texts: string[] = []
    for (const width of [160, 40]) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(width, false) })
      await ui.press({ key: 'switch' })
      const button = (await ui.find({ key: 'to-claude-k' }))!.text
      texts.push((await ui.find({ key: 'to-claude-k-row' }))!.text)
      if (width === 40) {
        expect(button.trim()).toContain('k•••')
        await ui.press({ key: 'to-claude-k' })
        expect(commands).toMatchObject([{ action: 'switch', auth_id: 'claude-k' }])
      } else await ui.press({ key: 'no' })
      await ui.unmount()
    }
    // The same account, window, share, state, age and reset, on one line or folded.
    const [line, folded] = texts.map(s => s.replace(/[\s·]+/g, ''))
    expect(folded).toBe(line)
  })
}

test('a pool-only response closes an unsubmitted move even if the session returns', async ($, on) => {
  const clock = stubSession(on, SNAP)
  stepReplies(on)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  await reply($)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(200, false) })
  await ui.press({ key: 'switch' })
  await ui.press({ key: 'to-claude-k' })
  expect(await ui.find({ key: 'yes-move' })).toBeDefined()
  snapshot = { ...SNAP, sessions: {} }
  await clock.advance(10_000)
  expect(await ui.find({ key: 'yes-move' })).toBeUndefined()
  expect(await ui.find({ text: /expected d•••/ })).toBeDefined()
  snapshot = SNAP
  await clock.advance(10_000)
  expect(await ui.find({ key: 'yes-move' })).toBeUndefined()
  expect(commands).toHaveLength(0)
  await ui.unmount()
})

for (const reason of ['clear', 'resume'] as const) {
  test(reason + ' discards a sending notice and any late command', async ($, on) => {
    const clock = stubSession(on, SNAP)
    on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    let release: (result: OpEventResult<'http.fetch'>) => void = () => undefined
    failure = new Promise(resolve => { release = resolve })
    await switchToK($)
    await clock.advance(3_000)
    expect(commands).toHaveLength(1)
    failure = undefined
    currentId = 's2'
    snapshot = { ...SNAP, sessions: { s2: SNAP.sessions.s1! }, sequence: 8 }
    await $.session.end({ reason, sessionId: SESSION.id } as never)
    release({ deny: 'connection closed' })
    await clock.advance(20_000)
    expect(await rowText($, 'notice')).toBe('')
    expect(commands).toHaveLength(1)
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(surface + ' rounds the remaining share and weekly total once', async ($, on) => {
    const credentials = SNAP.providers.claude!.credentials.map((c, i) => ({
      ...c, plan: 'Pro', windows: c.windows.map(w => ({ ...w, remaining: i ? .64 : .625 })),
    }))
    stubSession(on, { ...SNAP, providers: { claude: { ...SNAP.providers.claude!, credentials } } })
    await $.session.start({ cwd: SESSION.cwd, surface, isInteractive: true } as never)
    const pane = await $.ui.mount({ plugin: 'quota-band', surface, ...PANE_MOUNT } as never)
    expect((await pane.find({ key: 'w-claude-d-5h' }))?.text).toContain('63% left')
    await pane.unmount()
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(200, false) })
    expect((await ui.find({ key: 'all' }))?.text).toContain('127% / 200% left')
    await ui.unmount()
  })
}

for (const surface of ['terminal', 'desktop'] as const) for (const routed of [false, true]) {
  test(`${surface} keeps ${routed ? 'return' : 'paid cancellation'} after transfer is disabled in the model menu`, async ($, on) => {
    const source = 'claude-opus-5-5'
    const codex = 'gpt-6.1-sol'
    const doc: Snap = {
      ...SNAP,
      providers: { ...SNAP.providers, codex: { health: 'healthy', credentials: [codexCred('codex-a', 'a•••')] } },
      sessions: { s1: {
        ...SNAP.sessions.s1!, generation: 1,
        ...(routed ? {
          provider: 'codex', model: codex, requested_model: source, auth_id: 'codex-a',
          route: { provider: 'codex', model: codex, auto: false, from: source, at: iso(-60_000) },
        } : {
          extra_choice: { command_id: 'first', status: 'pending' as const, model: source, account: 'claude-d', expires_at: iso(300_000) },
        }),
      } },
    }
    const clock = stubSession(on, doc)
    selectedModel = source
    models = [{ id: codex, owned_by: 'openai', created: 3 }]
    await $.session.start({ cwd: SESSION.cwd, surface, isInteractive: true } as never)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface, ...BAND(80, false) })
    const key = routed ? 'unroute' : 'cancel-preference'
    expect(await ui.find({ key })).toBeDefined()
    await ui.press({ key: 'switch' })
    await ui.press({ key: 'prov-codex' })
    expect(await ui.find({ key: 'ask' })).toBeDefined()
    snapshot = { ...doc, sequence: 8, config: { ...doc.config, transfer: 'off' } }
    if (routed) snapshot.sessions = { s1: { ...doc.sessions.s1!, provider: 'claude', model: source, auth_id: 'claude-d', route_note: 'off' } }
    await clock.advance(10_000)
    expect(await ui.find({ key: 'ask' })).toBeUndefined()
    expect(commands).toEqual([])
    await ui.press({ key })
    expect(commands.map(c => c.action)).toEqual([routed ? 'unroute' : 'cancel_preference'])
    await ui.unmount()
  })
}

for (const total of ['90%/400%', '151%/200%']) {
  test(`Russian cards keep ${total} and all readings inside a 60 or 61 column terminal`, async ($, on) => {
    const snap: Snap = JSON.parse(JSON.stringify(SNAP))
    if (total === '90%/400%') {
      const [d, k] = snap.providers.claude!.credentials
      snap.providers.claude!.credentials = [0.64, 0.26, 0, 0].map((remaining, n) => ({
        ...(n ? k! : d!), id: n ? 'other-' + n : 'claude-d', order: n + 1, auth_index: String(n + 1),
        windows: d!.windows.map(w => w.kind === '7d' ? { ...w, remaining } : w),
      }))
    }
    stubSession(on, snap, { ...LOCAL_ENV, LANG: 'ru' })
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    for (const width of [55, 56]) {
      const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(width, false) })
      for (const row of [['account', 'five', 'week'], ['ctx', 'cache', 'all']]) {
        let span = 2
        for (const key of row) {
          const tile = await ui.find({ key })
          expect(tile, key).toBeDefined()
          const cols = Number(tile!.props.width)
          span += cols
          const lines = linesIn(tile as never)
          if (key === 'all') expect(lines).toContain('осталось ' + total)
          for (const line of lines.slice(0, 2)) expect(columnsOf(line), key).toBeLessThanOrEqual(cols - 2)
        }
        expect(span).toBe(width)
      }
      await ui.unmount()
    }
  })
}

test('one available row follows the session limit even when an unrelated model has none left', async ($, on) => {
  const snap = onPlan([WEEK, { ...FABLE, remaining: 0 }], ['5h'], 'claude-opus-5-5')
  snap.providers.claude!.credentials[0]!.limiting_window = '7d'
  stubSession(on, snap)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(55, false, 1) })
  expect((await ui.find({ key: 'week' }))?.text).toContain('36% left')
  expect(await ui.find({ key: 'fable' })).toBeUndefined()
  await ui.unmount()
})

for (const lang of ['en', 'zh-TW', 'zh-CN', 'ru'] as const) {
  for (const variant of ['move', 'model', 'fable', 'takeover', 'route'] as const) {
    test(`folded ${lang} keeps the answering model, controls and quota after a ${variant} change`, async ($, on) => {
      const fable = variant === 'fable'
      const routed = variant === 'route'
      const snap = onPlan(fable ? [WEEK, FABLE] : [FIVE, WEEK], fable ? ['5h'] : [], 'claude-opus-5-5')
      snap.providers.claude!.credentials[1]!.label = 'p0•••'
      const session = snap.sessions.s1!
      session.served_auth_id = variant === 'move' ? 'claude-k' : 'claude-d'
      session.served_model = variant === 'move' || routed ? 'claude-opus-5-5' : 'claude-sonnet-5-5'
      if (variant === 'takeover') session.takeover = 'claude-k'
      if (routed) {
        snap.providers.codex = { health: 'healthy', credentials: [
          { ...codexCred('codex-a', 'a•••'), windows: [FIVE, WEEK], limiting_window: '7d' },
        ] }
        snap.sessions.s1 = { ...session, provider: 'codex', auth_id: 'codex-a', auth_label: 'a•••',
          model: 'gpt-6.3-astra', requested_model: 'claude-opus-5-5',
          route: { provider: 'codex', model: 'gpt-6.3-astra', auto: false, from: 'claude-opus-5-5', at: iso(-60_000) } }
      }
      stubSession(on, snap, { ...LOCAL_ENV, LANG: lang }, 8_000)
      await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
      for (const width of [55, 59, 64, 195]) for (const rows of [1, 2, 30]) {
        const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(width, false, rows) })
        if (rows === 30) await ui.press({ key: 'view-line' })
        const identity = await ui.find({ key: rows === 1 ? 'short' : 'session' })
        const balances = await ui.find({ key: 'balances' })
        expect(!!balances).toBe(rows !== 1)
        for (const row of [identity, balances]) {
          if (row) expect(drawnWidth(row as never), row.text).toBeLessThanOrEqual(width)
        }
        expect(identity?.text).toContain(routed ? 'a•••' : 'd•••')
        expect(identity?.text).toContain(routed ? 'gpt-6.3-astra' : 'Opus 5.5')
        const left = lang === 'ru' ? /осталось|ост\./g : lang === 'en' ? /left/g : /剩/g
        expect((balances ?? identity)!.text.match(left)).toHaveLength(rows === 1 ? 1 : 2)
        if (variant === 'move' && rows > 1) expect(identity?.text).toContain('p0•••')
        if (variant === 'takeover' && rows > 1) expect(identity?.text).toMatch(/p0••• (can take over|可接手)|(?:Backup:|備援|备用|Замена:) p0•••/)
        if (width === 195) expect(identity?.text).toContain(variant === 'move' ? 'p0•••' : routed ? 'Opus 5.5' : 'Sonnet 5.5')
        if (rows > 1 || fable || routed) expect((await ui.find({ key: 'week' }))?.text).toMatch(/^(Weekly|Неделя|每週|每周|7).*36%/)
        if (!fable && (rows > 1 || !routed)) expect((await ui.find({ key: 'five' }))?.text).toMatch(/^5.*12%/)
        if (fable && rows > 1) expect((await ui.find({ key: 'fable' }))?.text).toMatch(/Fable.*84%/)
        expect(await ui.find({ key: 'switch' })).toBeDefined()
        expect(await ui.find({ key: 'quota' })).toBeDefined()
        if (routed) expect((await ui.find({ key: 'unroute' }))?.props.label).toMatch(/^(Back|換回|换回|Вернуть|Назад)/)
        if (rows === 30) await ui.press({ key: 'view-cards' })
        await ui.unmount()
      }
    })
  }
}

for (const lang of ['en', 'zh-TW', 'zh-CN', 'ru'] as const) {
  for (const takeover of [false, true]) {
    test(`narrow ${lang} band fits the host after an account and model change${takeover ? ' with takeover' : ''}`, async ($, on) => {
      const snap = onPlan([
        { ...FIVE, stale: true }, { ...WEEK, stale: takeover },
        { ...FIVE, kind: '30d', label: '30-day', remaining: .11, stale: takeover },
      ], [], 'claude-opus-5-5')
      snap.providers.claude!.credentials[0]!.limiting_window = '30d'
      snap.providers.claude!.credentials[1]!.label = 'p0•••'
      const session = snap.sessions.s1!
      session.served_auth_id = 'claude-k'
      session.served_model = 'claude-sonnet-5-5'
      if (takeover) session.takeover = 'claude-k'
      stubSession(on, snap, { ...LOCAL_ENV, LANG: lang }, 8_000)
      await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
      for (const width of [30, 34, 38, 42, 50]) for (const rows of [4, 5]) {
        const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(width, true, rows) })
        const identity = await ui.find({ key: 'session' })
        const balances = await ui.find({ key: 'balances' })
        expect(identity?.text).toContain('d•••')
        expect(identity?.text).toContain('Opus 5.5')
        for (const figure of ['11%', '12%', '36%']) expect(balances?.text).toContain(figure)
        for (const key of ['switch', 'quota']) expect(await ui.find({ key })).toBeDefined()
        let height = 0
        for (const row of [identity!, balances!]) {
          let end = width
          const gap = Number(row.props.columnGap ?? 0)
          for (const child of (row.children ?? []) as Node[]) {
            if (!child) continue
            const size = drawnWidth(child)
            const start = end + gap
            if (start + size > width) {
              height += Math.ceil(size / width)
              end = size
            } else end = start + size
          }
        }
        expect(height, `${width} columns, ${rows} rows`).toBeLessThanOrEqual(rows)
        if (lang === 'ru' && !takeover && width === 42 && rows === 5) {
          expect(identity?.text).toContain('Последний p0••• Sonnet 5.5 · Следующий d•••')
          expect(balances?.text).toContain('устарело')
        }
        await ui.unmount()
      }
    })
  }
}

for (const variant of ['extended', 'blocked', 'routed', 'changed'] as const) {
  test(`both folded rows fit a 60-column terminal with ${variant} limits`, async ($, on) => {
    const routed = variant === 'routed' || variant === 'changed'
    const snap = variant === 'extended'
      ? onPlan([FIVE, WEEK, { ...FIVE, remaining: .11, kind: '30d' }], [], 'claude-opus-5-5')
      : onPlan([{ ...WEEK, remaining: 0 }, { ...FABLE, remaining: 1 }], ['5h'], 'claude-opus-5-5')
    snap.providers.claude!.credentials[0]!.limiting_window = variant === 'extended' ? '30d' : '7d'
    if (routed) {
      snap.providers.codex = { health: 'healthy', credentials: [{ ...codexCred('codex-a', 'a•••'), windows: [WEEK], absent: ['5h'] }] }
      snap.sessions.s1 = { ...snap.sessions.s1!, provider: 'codex', model: 'gpt-6.3-astra', requested_model: 'claude-opus-5-5', auth_id: 'codex-a',
        ...(variant === 'changed' ? { served_auth_id: 'claude-d', served_model: 'claude-opus-5-5' } : {}),
        route: { provider: 'codex', model: 'gpt-6.3-astra', auto: false, from: 'claude-opus-5-5', at: iso(-60_000) } }
    }
    stubSession(on, snap, { ...LOCAL_ENV, LANG: routed ? 'en' : 'ru' })
    models = [{ id: 'gpt-6-astra', owned_by: 'openai', created: 2 }]
    await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
    const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(55, false) })
    await ui.press({ key: 'view-line' })
    for (const key of ['session', 'balances']) {
      const row = await ui.find({ key })
      expect(row).toBeDefined()
      expect(drawnWidth(row as never), row?.text).toBeLessThanOrEqual(55)
    }
    if (routed) {
      const identity = (await ui.find({ key: 'session' }))?.text
      expect(identity).toContain('gpt-6.3-astra')
      if (variant === 'changed') expect(identity).toContain('Last d••• Opus 5.5 · Next a•••')
      expect(await ui.find({ key: 'unroute' })).toBeDefined()
    } else {
      const row = (await ui.find({ key: 'balances' }))!.text
      expect(row.match(/осталось/g)?.length).toBe(variant === 'extended' ? 3 : 2)
      if (variant === 'blocked') expect(row).toContain('Квота исчерпана')
    }
    await ui.unmount()
  })
}

test('a narrow warning explains why the session cannot change provider', async ($, on) => {
  const snap: Snap = {
    ...SNAP,
    stop: { code: 'used_up', reason: '', provider: 'claude', model: 'claude-opus-5-5', retry_at: iso(H), account: 'claude-d', qualified: true },
    sessions: { s1: { ...SNAP.sessions.s1!, owner_unverified: true } },
  }
  stubSession(on, snap)
  await $.session.start({ cwd: SESSION.cwd, surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ plugin: 'quota-band', surface: 'terminal', ...BAND(75, false) })
  const warning = linesIn(await ui.find({ key: 'alert' }) as never).join(' ')
  expect(warning).toContain('Can’t verify this session')
  expect(warning).toContain('no switch to Codex')
  await ui.unmount()
})
