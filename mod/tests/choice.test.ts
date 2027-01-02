// What the band says of the accounts the reader chose: which are in use, which are left out and until
// when, and why nothing is sent. a•••, b••• and c••• are made up, and every time is on the local clock.
import { describe, expect, mock, test as kitTest } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine, FoundElement, TestBody } from 'claude-code/testing'

import { cells, translate, type Locale } from '../hooks/copy'
import { parseSnap, settingsOf } from '../hooks/logic'
import { bandFacts, type BandInput } from '../hooks/view'
import type { SessionInfo, Snap, SnapCred, SnapStop, UiState } from '../types'

const test = (name: string, body: TestBody) => kitTest(name, { timeoutMs: 120_000 }, body)
const MIN = 60_000
const H = 60 * MIN
const NOW = new Date(2026, 11, 23, 12, 0).getTime()
/** Friday at 16:00, when c••• comes back. */
const FRIDAY = new Date(2026, 11, 25, 16, 0).toISOString()
const BACK = '12/25 16:00'
const TODAY = new Date(2026, 11, 23, 14, 30).toISOString()
const iso = (ms: number) => new Date(NOW + ms).toISOString()
const LANGS = ['en', 'zh-TW', 'zh-CN', 'ru'] as const

const account = (name: string, order: number, week: number, more: Partial<SnapCred> = {}): SnapCred => ({
  id: `claude-${name}`, auth_index: String(order), label: `${name}•••`, plan: 'Max 20x', order, tier: 1, reason: 'ready', sessions: 0, limiting_window: '7d',
  windows: [
    { kind: '5h', label: '5-hour', remaining: 0.6, reset_at: iso(3 * H), observed_at: iso(-MIN), stale: false },
    { kind: '7d', label: 'Weekly', remaining: week, reset_at: iso(60 * H), observed_at: iso(-MIN), stale: false },
  ],
  ...more,
})
type State = { creds?: Partial<Record<'a' | 'b' | 'c', Partial<SnapCred>>>; choice?: [number, number]; on?: 'a' | 'c'; session?: Partial<Snap['sessions'][string]>; stop?: SnapStop; more?: Partial<Snap> }
const snapOf = ({ creds = {}, choice, on = 'a', session, stop, more }: State = {}): Snap => ({
  schema_version: 1, boot_id: 'b1', sequence: 7, generated_at: iso(0),
  config: { fallback_map: {}, transfer: 'suggest', min_five_hour_left_percent: 10, idle_poll_minutes: 10 },
  providers: { claude: {
    health: 'healthy',
    credentials: [account('a', 1, 0.8, creds.a), account('b', 2, 0.6, creds.b), account('c', 3, 0.1, creds.c)],
    ...(choice && { choice: { limited: true, when_used_up: 'stop', in_use: choice[0], total: choice[1] } }),
  } },
  sessions: { s1: {
    provider: 'claude', model: 'claude-opus-5-5', auth_id: `claude-${on}`, auth_label: `${on}•••`, binding_reason: 'ready', switch_imminent: false,
    totals: { input: 0, output: 0, cache_read: 0, cache_creation: 0 }, last: { input: 0, output: 0, cache_read: 0, cache_creation: 0 }, last_seen: iso(-MIN), ...session,
  } },
  acks: [], context_lengths: {}, ...(stop && { stop }), ...more,
})
const stop = (code: string, more: Partial<SnapStop> = {}): SnapStop => ({ code, reason: 'the plugin sentence', provider: 'claude', model: 'claude-opus-5-5', qualified: true, ...more })

const OFF = { use: 'off', use_until: FRIDAY }
const until: State = { creds: { a: { use: 'on' }, b: { use: 'on' }, c: OFF }, choice: [2, 3], session: { blocked: ['claude-c'], takeover: 'claude-b' } }
const only: State = { creds: { a: { use: 'on' }, b: { use: 'off' }, c: OFF }, choice: [1, 3], session: { blocked: ['claude-b', 'claude-c'] } }
const leaving: State = { ...until, on: 'c', session: { blocked: ['claude-c'], switch_imminent: true, switch_reason: 'not in use', next_auth_id: 'claude-a' } }
/** a••• has used up this model alone, and c••• serves it meanwhile: the plugin still counts it as off. */
const covering: State = { ...only, on: 'c', session: { blocked: ['claude-b'] } }
const usedUp: State = { ...only, stop: stop('used_up', { account: 'claude-a', retry_at: TODAY }) }
const allOff: State = {
  creds: { a: { use: 'off' }, b: { use: 'off' }, c: OFF }, choice: [0, 3], session: { blocked: ['claude-a', 'claude-b', 'claude-c'] },
  stop: stop('accounts_off', { account: 'claude-c', retry_at: FRIDAY }),
}
const unread: State = { more: { accounts_unread: true } }

/** A band over `snap` as Claude Code mounts it, and what it sent the proxy. */
const start = async ($: Engine, on: On, snap: Snap, surface: 'terminal' | 'desktop' = 'terminal', lang: string = 'en') => {
  const clock = mock.clock(on, { now: NOW })
  const live = { snap, commands: [] as string[] }
  const env: Record<string, string> = { HOME: '/fixture', ANTHROPIC_AUTH_TOKEN: 'sk-made-up', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', LANG: lang }
  on('env.get', (_$, e) => ({ value: env[e.name] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.surfaces', () => ({ value: [surface] }) as never)
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.cwd', () => ({ value: '/fixture' }))
  on('session.root', () => ({ value: '/fixture' }))
  on('session.repo', () => ({ value: null }))
  on('session.usage', () => ({ value: { startedAt: NOW - H, context: { tokens: 90_000, window: 1_000_000, percent: 9 }, rateLimits: [], cost: { usd: 1 } } }) as never)
  on('session.start', () => ({ cwd: '/fixture' }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('http.fetch', (_$, e) => {
    const command = (e as { headers?: Record<string, string> }).headers?.['X-Band-Command']
    if (command) live.commands.push(decodeURIComponent(command))
    const body = e.url.endsWith('/band') ? { ...live.snap, generated_at: new Date(clock.now()).toISOString() } : { data: [] }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  await $.session.start({ cwd: '/fixture', surface, isInteractive: true } as never)
  const mount = (bodyColumns: number, isWorking = false) => $.ui.mount({
    plugin: 'quota-band', surface, component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking, maxRows: 20, bodyColumns, scroll: { offset: 0, bodyRows: 20 }, view: {} },
  })
  const pane = (bodyColumns: number) => $.ui.mount({
    plugin: 'quota-band', surface, component: 'Pane', requestId: 'quota',
    props: { title: 'Accounts and quota', isFocused: true, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
  } as never)
  return { clock, live, mount, pane }
}

type Drawn = string | { type?: string; props?: Record<string, unknown>; children?: Drawn[] } | null | undefined
const textOf = (n: Drawn): string => typeof n === 'string' ? n : (n?.children ?? []).map(textOf).join('')
/** Each line of text under a node, controls left out. */
const linesIn = (n: Drawn): string[] => !n || typeof n === 'string' || n.type === 'Button' ? []
  : n.type === 'Text' ? [textOf(n)].filter(l => l.trim()) : (n.children ?? []).flatMap(linesIn)
const lines = (found: FoundElement | undefined) => linesIn(found as never)
/** The colour each piece of text under a node is drawn in, as [text, colour]. */
const inks = (n: Drawn, color?: unknown): [string, unknown][] => typeof n === 'string' ? [[n, color]]
  : (n?.children ?? []).flatMap(child => inks(child, n?.props?.color ?? color))

describe('a weekly total without a figure', () => {
  const fiveOnly = { use: 'on', absent: ['7d'], windows: account('a', 1, 1).windows.slice(0, 1) }
  for (const lang of LANGS) {
    test(`keeps the terminal card at three lines in ${lang}`, async ($, on) => {
      const { mount, live, clock } = await start($, on, snapOf(allOff), 'terminal', lang)
      const states: State[] = [
        allOff,
        { ...only, creds: { ...only.creds, a: fiveOnly } },
        { ...only, creds: { ...only.creds, a: { use: 'on', windows: [] } } },
      ]
      const zh = lang.startsWith('zh')
      const widths = [60, lang === 'ru' ? 156 : lang === 'en' ? 132 : 115]
      /** The cells inside the card at each of these widths. */
      const inner = [zh ? 19 : 18, lang === 'ru' ? 24 : lang === 'en' ? 20 : 18]
      const card = async (width: number) => {
        const ui = await mount(width)
        const found = lines(await ui.find({ key: 'all' })).filter(l => !/^[─━╸ ]+$/.test(l))
        await ui.unmount()
        return found
      }
      for (const state of states) {
        live.snap = snapOf(state)
        await clock.advance(10_000)
        for (const width of widths) {
          const [label, value, reason, ...rest] = await card(width)
          expect(value).toBe('—')
          expect(cells(`${label} ${value}`)).toBeLessThanOrEqual(17)
          expect(cells(reason!)).toBeLessThanOrEqual(18)
          expect(rest).toEqual([])
        }
      }
      live.snap = snapOf({ ...until, creds: { ...until.creds, b: { use: 'on', windows: [] } } })
      await clock.advance(10_000)
      for (const [n, width] of widths.entries()) {
        const [label, value] = await card(width)
        expect(cells(`${label} ${value}`)).toBeLessThanOrEqual(inner[n]!)
        // The label is shortened before the word that says a reading is missing.
        if (zh) expect(value).toBe(translate(lang)('incomplete'))
      }
      if (zh) expect((await card(51))[1]).toBe(translate(lang)('partial'))
    })
  }
})

test('a narrow Russian weekly total shortens its figure, then its label, and both only when neither is enough', async ($, on) => {
  const { mount } = await start($, on, snapOf(until), 'terminal', 'ru')
  // The cells inside the card at these widths: 36, 34, 30 and 29.
  for (const [width, label, value] of [
    [116, 'Всего за неделю', 'осталось 140% / 200%'],
    [110, 'Всего за неделю', 'осталось 140%/200%'],
    [98, 'За неделю', 'осталось 140% / 200%'],
    [95, 'За неделю', 'осталось 140%/200%'],
  ] as const) {
    const ui = await mount(width)
    expect(lines(await ui.find({ key: 'all' })).slice(0, 2)).toEqual([label, value])
    await ui.unmount()
  }
})

describe('each state, on both surfaces', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: nobody left out reads as it did before there was a choice`, async ($, on) => {
      const { mount, live, clock, pane } = await start($, on, snapOf(), surface)
      await clock.advance(10_000)
      const looks = async () => {
        const out: unknown[] = []
        for (const at of [mount(200), mount(200, true), mount(60), pane(72)]) {
          const ui = await at
          out.push(await ui.drawn())
          await ui.unmount()
        }
        return JSON.stringify(out).replace(/"handle":\d+|\d+[sm] ago|just now/g, '') // a press and an age differ by themselves
      }
      const before = await looks()
      expect(before).toContain('Weekly total')
      expect(before).not.toMatch(/in use|not used|Stopped/)
      // The same accounts from a plugin that says each is in use.
      live.snap = snapOf({ creds: { a: { use: 'on' }, b: { use: 'on' }, c: { use: 'on' } }, more: { accounts_unread: false } })
      await clock.advance(10_000)
      const after = await looks()
      expect(after).toBe(before)
    })

    test(`${surface}: the card says how many are in use, or the only one, and its total includes just those`, async ($, on) => {
      const { mount, live, clock } = await start($, on, snapOf(until), surface)
      const card = async () => {
        const ui = await mount(220)
        const found = lines(await ui.find({ key: 'all' }))
        await ui.unmount()
        return found.join(' | ')
      }
      expect(await card()).toMatch(/^Weekly total \| .*140% \/ 200% left.*2 of 3 accounts in use$/) // 80% and 60% left
      const folded = await mount(220)
      await folded.press({ key: 'view-line' })
      expect((await folded.find({ key: 'session' }))?.text).toContain('b••• can take over')
      await folded.press({ key: 'view-cards' })
      await folded.unmount()
      live.snap = snapOf({ ...until, creds: { ...until.creds, c: { ...OFF, same_as: 'claude-b' } }, choice: [2, 2] })
      await clock.advance(10_000)
      expect(await card()).toMatch(/140% \/ 200% left.*b••• can take over$/)
      live.snap = snapOf(only)
      await clock.advance(10_000)
      expect(await card()).toMatch(/80% \/ 100% left.*Only a••• is used$/)
      live.snap = snapOf(allOff)
      await clock.advance(10_000)
      expect(await card()).toMatch(/^Weekly total \| — \| No accounts in use$/)
      // A reading that is missing says why there is no total, among those in use.
      live.snap = snapOf({ ...until, creds: { ...until.creds, b: { use: 'on', windows: [] } } })
      await clock.advance(10_000)
      expect(await card()).toMatch(/^Weekly total \| incomplete.*2 of 3 accounts in use$/)
    })

    test(`${surface}: an empty weekly total distinguishes no limit from no seats`, async ($, on) => {
      const fiveOnly = { use: 'on', absent: ['7d'], windows: account('a', 1, 1).windows.slice(0, 1) }
      const snap = snapOf({ ...only, creds: { ...only.creds, a: fiveOnly } })
      const { mount, live, clock } = await start($, on, snap, surface)
      const check = async (value: string) => {
        const ui = await mount(220)
        const total = await ui.find({ key: 'all' })
        expect(lines(total)).toContain(value)
        if (surface === 'desktop') {
          const gauges = (node: Drawn): string[] =>
            !node || typeof node === 'string' ? []
              : node.type === 'Svg' ? [String(node.props?.source)]
              : (node.children ?? []).flatMap(gauges)
          const [ring] = gauges(total as never)
          expect(ring).toContain('<circle ')
          expect(ring!.match(/<circle /g)).toHaveLength(1)
        }
        await ui.unmount()
      }
      await check('no such limit · Only a••• is used')
      live.snap = snapOf(allOff)
      await clock.advance(10_000)
      await check('No accounts in use')
      // Nothing was read for the one in use: that is the missing reading.
      live.snap = snapOf({ ...only, creds: { ...only.creds, a: { use: 'on', windows: [] } } })
      await clock.advance(10_000)
      await check('No reading yet · Only a••• is used')
    })

    test(`${surface}: a conversation on an account that is left out says so, above and in the card`, async ($, on) => {
      const { mount, live, clock } = await start($, on, snapOf(leaving), surface)
      const ui = await mount(200)
      expect((await ui.find({ key: 'alert' }))?.text.trim()).toMatch(/^(! )?c••• · not used for now · Likely next a•••$/)
      expect(lines(await ui.find({ key: 'account' })).join(' ')).toContain(`not used for now, back ${BACK}`)
      expect(lines(await ui.find({ key: 'account' })).join(' ')).not.toContain('Max 20x')
      await ui.unmount()
      // It is as off while it serves this conversation's model for the ones in use.
      live.snap = snapOf({ ...leaving, session: { blocked: [] } })
      await clock.advance(10_000)
      const serving = await mount(200)
      expect(lines(await serving.find({ key: 'account' })).join(' ')).toContain(`not used for now, back ${BACK}`)
      await serving.unmount()
    })

    test(`${surface}: the menu names an account that is left out without a button, and drops one's button at the next read`, async ($, on) => {
      const { mount, live, clock } = await start($, on, snapOf(), surface)
      const ui = await mount(200)
      await ui.press({ key: 'switch' })
      expect(await ui.find({ key: 'to-claude-c' })).toBeDefined()
      live.snap = snapOf(until)
      await clock.advance(10_000)
      expect(await ui.find({ key: 'to-claude-c' })).toBeUndefined()
      expect(textOf((await ui.drawn()) as never)).toContain(`c••• not used for now, back ${BACK}`)
      expect(await ui.find({ key: 'to-claude-b' })).toBeDefined()
      await ui.unmount()
      expect(live.commands).toEqual([])
    })

    test(`${surface}: the pane counts them in the head and puts the state first, in grey`, async ($, on) => {
      const { pane, live, clock } = await start($, on, snapOf({ ...until, creds: { ...until.creds, b: { use: 'new' }, c: { ...OFF, tier: 3, unavailable: true, back_at: iso(3 * H + 20_000) } }, choice: [1, 3], session: { blocked: ['claude-b', 'claude-c'] } }), surface)
      const read = async (key: string, cols = 72) => {
        const ui = await pane(cols)
        const found = await ui.find({ key })
        await ui.unmount()
        return found
      }
      expect((await read('h-claude'))?.text).toBe('ClaudeOnly a••• is usedready')
      const status = await read('s-claude-c')
      expect(status?.text).toBe(`not used for now, back ${BACK} · Max 20x`)
      expect(inks(status as never).map(([, color]) => color)).toEqual(['inactive'])
      expect((await read('s-claude-b'))?.text).toBe('new, not used yet · Max 20x')
      live.snap = snapOf({ ...until, creds: { ...until.creds, a: { use: 'on', disabled: true, tier: 3 }, b: { use: 'filling' } } })
      await clock.advance(10_000)
      expect((await read('h-claude'))?.text).toBe('Claude2 of 3 accounts in useready')
      // Without room beside the health, which 36 columns do not have, the count has a line of its own.
      expect((await read('h-claude', 37))?.text).toBe('Claudeready')
      expect((await read('n-claude', 37))?.text).toBe('2 of 3 accounts in use')
      expect((await read('s-claude-b'))?.text).toBe('taking over for now · Max 20x')
      expect((await read('s-claude-a'))?.text).toBe('Max 20x · disabled')
    })

    test(`${surface}: a stop says who, why and until when, and where to change it`, async ($, on) => {
      const { mount, live, clock } = await start($, on, snapOf(usedUp), surface)
      const row = async (cols: number) => {
        const ui = await mount(cols)
        const found = await ui.find({ key: 'alert' })
        await ui.unmount()
        return found
      }
      const said = 'Stopped: a••• · Quota used up · Earliest retry 14:30'
      const wide = await row(140)
      expect(lines(wide).join(' ').replace(/\s+/g, ' ').replace(' · Change it', ' Change it')).toBe(`${surface === 'terminal' ? '! ' : ''}${said} Change it in Quota Pilot, Settings`)
      expect(inks(wide as never).find(([text]) => text.includes('Change it'))?.[1]).toBe(surface === 'terminal' ? 'text' : 'subtle')
      for (const width of [74, 40]) {
        const narrow = lines(await row(width)).join(' ').replace(/^! /, '').replace(/\s+/g, ' ')
        expect(narrow.replace(/ · /g, ' ')).toContain(said.replace(/ · /g, ' '))
        expect(narrow).not.toContain('Change it')
      }
      live.snap = snapOf(allOff)
      await clock.advance(10_000)
      expect((await row(140))?.text).toContain(`Stopped: All accounts are off · c••• back ${BACK}`)
    })

    test(`${surface}: a choice that could not be read is told last, with nothing to dismiss it, and comes back`, async ($, on) => {
      const said = 'Your choice of accounts could not be read. Every account is used.'
      const { mount, live, clock } = await start($, on, snapOf(unread), surface)
      const row = async () => {
        const ui = await mount(200)
        const found = { text: (await ui.find({ key: 'alert' }))?.text.trim().replace(/^! /, ''), ok: await ui.find({ key: 'alert-ok' }) }
        await ui.unmount()
        return found
      }
      expect(await row()).toEqual({ text: said, ok: undefined })
      live.snap = snapOf({ ...unread, session: { reminder: {
        episode: 'one', provider: 'claude', model: 'claude-opus-5-5', window: '7d', remaining: 0.1, below_percent: 20, observed_at: iso(-MIN), reset_at: iso(3 * H), valid_until: iso(3 * H),
      } } })
      await clock.advance(10_000)
      expect((await row()).text).toContain('Low quota')
      live.snap = snapOf(unread)
      await clock.advance(10_000)
      expect((await row()).text).toBe(said)
    })
  }
})

describe('an account that is off and serves one model is in neither the count nor the total', () => {
  for (const [lang, count, off] of [
    ['en', 'Only a••• is used', 'not used for now'],
    ['zh-TW', '只用 a•••', '先不用'],
    ['zh-CN', '只用 a•••', '先不用'],
    ['ru', 'Используется только a•••', 'пока не используется'],
  ] as const) {
    test(`in ${lang}`, async ($, on) => {
      const { mount, pane } = await start($, on, snapOf(covering), 'terminal', lang)
      const cards = await mount(220)
      const all = lines(await cards.find({ key: 'all' })).join(' | ')
      expect(all.replace(/ /g, '')).toContain('80%/100%') // a••• alone
      expect(all).toContain(count)
      expect(lines(await cards.find({ key: 'account' })).join(' ')).toContain(off)
      await cards.unmount()
      const list = await pane(72)
      expect((await list.find({ key: 'h-claude' }))?.text).toContain(count)
      expect((await list.find({ key: 's-claude-c' }))?.text).toStartWith(off)
      expect((await list.find({ key: 's-claude-b' }))?.text).toBe(`${off} · Max 20x`)
      await list.unmount()
    })
  }

  test('the switch menu still offers it, as the plugin accepts it', () => {
    const acts = facts({ ...covering, on: 'a' }, { ui: { ...UI, confirm: 'switch' } }).top?.acts ?? []
    expect(acts.find(a => a.key === 'to-claude-c')?.run).toBeDefined()
    expect(acts.find(a => a.key === 'not-claude-b')?.label).toBe('b••• not used for now · Max 20x')
  })
})

describe('two users of one account hold one line in the switch menu', () => {
  /** What the menu says beside a•••, where b••• is what c••• counts under. */
  const menu = (b: Partial<SnapCred>, c: Partial<SnapCred>, choice: [number, number], blocked: string[]) => {
    const state: State = { creds: { a: { use: 'on' }, b, c: { ...c, same_as: 'claude-b' } }, choice, session: { blocked } }
    return (facts(state, { ui: { ...UI, confirm: 'switch' } }).top?.acts ?? []).filter(a => /^(to|not)-/.test(a.key)).map(a => [a.key, Boolean(a.run)])
  }
  test('the one in use, where the one they count under is off', () => {
    expect(menu({ use: 'off' }, { use: 'on' }, [2, 2], ['claude-b'])).toEqual([['to-claude-c', true]])
  })
  test('the one they count under, where both are in use', () => {
    expect(menu({ use: 'on' }, { use: 'on' }, [2, 2], [])).toEqual([['to-claude-b', true]])
  })
  test('without a button, where both are off', () => {
    expect(menu({ use: 'off' }, { use: 'off' }, [1, 2], ['claude-b', 'claude-c'])).toEqual([['not-claude-b', false]])
  })
  test('the one in use says when its quota is back', () => {
    const spent = { use: 'on', tier: 3, unavailable: true, back_at: iso(3 * H + 20_000) }
    const state: State = { creds: { a: { use: 'on' }, b: { use: 'off' }, c: { ...spent, same_as: 'claude-b' } }, choice: [2, 2], session: { blocked: ['claude-b', 'claude-c'] } }
    const acts = facts(state, { ui: { ...UI, confirm: 'switch' } }).top?.acts ?? []
    expect(acts.find(a => a.key === 'not-claude-c')?.label).toBe('c••• back today 15:00 · Max 20x')
  })
})

const UI: UiState = {
  switchStep: '', confirm: '', move: null, held: '', coldDismissed: '', handoffDismissedAt: 0, afterHandoff: null, pending: [], notice: '', noticeIsError: false,
  busy: false, viewOverride: '', viewTurn: 0, turns: 1, dismissedSwitch: [], noticeLife: null,
}
const SESSION: SessionInfo = { id: 's1', model: 'claude-opus-5-5', effort: 'high', cwd: '/fixture', contextTokens: 90_000, contextWindow: 1_000_000, rateLimits: [], proxied: true, home: '/fixture' }
const facts = (state: State, over: Partial<BandInput> = {}, clientLocale: Locale = 'en', asked: Partial<UiState>[] = []) => bandFacts({
  snap: parseSnap(JSON.stringify(snapOf(state))), bandError: null, now: NOW, sess: { ...SESSION, clientLocale }, ui: UI, models: [], working: false, settings: settingsOf({}),
  cache: { lastAt: 0, prompt: 0, read: 0, creation: 0, input: 0, ttlMs: H, lastAnswer: '', model: '', route: '' }, live: { step: null, skew: 0 }, ...over,
}, { ui: patch => { asked.push(patch) }, send: () => undefined, handoff: () => undefined, quota: () => undefined, settings: () => undefined })

describe('the rows above', () => {
  test('a running retry covers a choice that could not be read', () => {
    const retry = { account: 'claude-a', cause: { kind: 'connection' }, first_failure_at: iso(-5_000), try: 1, try_started_at: iso(-5_000) }
    const live = { step: { turnId: 't1', index: 0, startedAt: NOW - 10_000, contentAt: 0 }, skew: 0 }
    expect(facts({ ...unread, session: { retry } }, { live, working: true }).top?.title).toContain('retrying it')
    expect(facts(unread, { live: { step: null, skew: 0 }, working: true }).top?.title).toContain('could not be read')
    // Claude Code signed in to Claude directly has no such choice.
    expect(facts(unread, { sess: { ...SESSION, proxied: false } }).top).toBeNull()
  })

  test('a session the proxy cannot verify keeps the stop, where to change it and why no switch is offered', () => {
    const row = facts({ ...usedUp, session: { ...usedUp.session, owner_unverified: true } }).top
    expect(row?.title).toBe('Stopped: a••• · Quota used up · Earliest retry 14:30')
    expect(row?.detail).toMatch(/^Change it in Quota Pilot, Settings · Can’t verify this session/)
  })

  test('a move off an account that is left out or disabled leaves the cache card warm and asks first', () => {
    const cache = { lastAt: NOW - MIN, prompt: 412_000, read: 400_000, creation: 12_000, input: 0, ttlMs: H, lastAnswer: '', model: 'claude-opus-5-5', route: '' }
    for (const [reason, why, state, confirm] of [
      ['resting after 2 failures', 'resting', 'cold', undefined], ['not in use', 'not used for now', 'warm', 'move'], ['disabled', 'disabled', 'warm', 'move'],
    ] as const) {
      const asked: Partial<UiState>[] = []
      const moving = facts({ ...leaving, session: { ...leaving.session, switch_reason: reason } }, { cache, ui: { ...UI, confirm: 'switch' } }, 'en', asked)
      expect([moving.top?.title, moving.cache.state], reason).toEqual([`c••• · ${why} · Likely next a•••`, state])
      moving.under?.acts.find(a => a.key === 'to-claude-a')?.run?.()
      expect(asked[0]?.confirm, reason).toBe(confirm)
    }
  })

  test('a move off an account that is left out and disabled says that it is disabled', () => {
    const gone: State = { ...leaving, creds: { ...leaving.creds, c: { ...OFF, disabled: true } } }
    expect(facts(gone).top?.title).toBe('c••• · disabled · Likely next a•••')
  })

  test('a move off an account that is left out says so, with no way back while it is off', () => {
    const moved = facts({ ...until, session: { blocked: ['claude-c'], last_switch: { from: 'claude-c', to: 'claude-a', at: iso(-MIN), kind: 'choice', cause: { reason: 'not in use' } } } }).top
    expect(moved?.title).toBe('Switched c••• → a••• · c••• not used for now')
    expect(moved?.acts).toEqual([])
  })
})

describe('a narrow band', () => {
  /** The words of a line that are wider than its room: a terminal would cut inside them. */
  const cutIn = (line: string, room: number) => line.split(' ').filter(word => cells(word) > room)
  for (const lang of LANGS) {
    test(`cuts inside no word in ${lang}, in the narrowest cards and in a row of 40 columns`, async ($, on) => {
      const { mount, pane, live, clock } = await start($, on, snapOf(until), 'terminal', lang)
      for (const state of [until, only, leaving, usedUp, allOff, unread, { ...only, stop: stop('signed_out', { account: 'claude-a' }) }]) {
        live.snap = snapOf(state)
        await clock.advance(10_000)
        const cards = await mount(60)
        for (const key of ['all', 'account']) {
          const tile = await cards.find({ key })
          const room = Number(tile?.props.width) - 2
          expect(room).toBeGreaterThan(0)
          expect(room).toBeLessThanOrEqual(20)
          for (const line of lines(tile)) expect([line, cutIn(line, room)]).toEqual([line, []])
        }
        await cards.unmount()
        const narrow = await mount(40)
        for (const line of lines(await narrow.find({ key: 'alert' }))) expect([line, cutIn(line.replace(/^! /, ''), 33)]).toEqual([line, []])
        await narrow.unmount()
        const list = await pane(37)
        for (const key of ['h-claude', 'n-claude', 's-claude-c']) for (const line of lines(await list.find({ key }))) expect([line, cutIn(line, 36)]).toEqual([line, []])
        await list.unmount()
      }
    })
  }
})
