// The band in a terminal, in character cells. Left: whose quota this session runs on. Middle: what
// is left of it or, in its place, the one thing that matters more. Right: the way to change or see more.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'

import { cells, wrapped } from './copy'
import { kept, leftFigure, type Choice, type Gauge, type Glance, type Level, type Message } from './glance'
import { C } from './logic'
import { LOOK } from './look'
import type { Act } from './view'

type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>

/** Each state has its own shape, so none is told by colour alone. */
export const SIGN: Record<Level | 'ask', string> = { ok: '●', near: '▲', stop: '■', none: '○', ask: '?' }
const signColor = (level: Level | 'ask') => level === 'near' ? C.yellow : level === 'stop' ? C.red : level === 'none' ? C.dim : level === 'ask' ? C.aqua : C.fg

/** "25% left"; the bare figure where there is no room for the word at each. */
const figure = (g: Gauge, g0: Glance, said: boolean) => (said ? g0.say('left', leftFigure(g.left)) : leftFigure(g.left))
const widthOf = (parts: string[]) => parts.reduce((n, p) => n + cells(p), 0)

export function terminalGlance(els: Els, g: Glance, columns: number): RenderElement {
  // One column of air before the engine's own [-] at the top right.
  const width = Math.max(20, columns - 1)
  return LOOK === 'gauges' && width >= 62 ? gaugesBand(els, g, width) : lineBand(els, g, width)
}

function kit(els: Els, g: Glance) {
  const { Box, Text, Button } = els
  const dim = (text: string, key?: string) => <Text key={key} color={C.dim}>{text}</Text>
  const fill = (x: Gauge) => (x.level === 'near' ? C.yellow : x.level === 'gone' ? C.dim : x.room ? C.dim : C.fg)
  /** What is left of it, long and visible; what is gone is track. */
  const bar = (x: Gauge, n: number) => {
    const full = x.left <= 0 ? 0 : Math.max(1, Math.min(n, Math.round((x.left / 100) * n)))
    return <Text key="bar"><Text color={fill(x)}>{'━'.repeat(full)}</Text><Text color={C.track}>{'━'.repeat(n - full)}</Text></Text>
  }
  const value = (x: Gauge, first: boolean) => <Text key="value" bold color={x.level === 'near' ? C.yellow : x.level === 'gone' ? C.dim : C.fg}>{figure(x, g, first)}</Text>
  /** A quiet way elsewhere: a word, dim until the pointer or the focus is on it. */
  const quiet = (a: Act) => <Button key={a.key} label={a.label} plain dimColor onPress={a.run!} />
  /** A decision: a button that looks like one. */
  const push = (a: Act) => a.run ? <Button key={a.key} label={a.label} variant={a.main ? 'primary' : undefined} onPress={a.run} /> : dim(a.label, a.key)
  const pushWidth = (acts: Act[]) => acts.reduce((n, a) => n + cells(a.label) + 4, 0) + 2 * Math.max(0, acts.length - 1)
  const acts = (list: Act[], key = 'acts') => <Box key={key} columnGap={2} flexWrap="wrap">{list.map(push)}</Box>
  return { Box, Text, Button, dim, bar, value, quiet, push, pushWidth, acts }
}

/** The account's sign and name, and what changed or comes next. */
const noteColor = (g: Glance) => (g.note.tone === 'swap' ? C.aqua : g.note.tone === 'near' ? C.yellow : C.dim)

/** The list of accounts and models, one to a line, in columns. `room` cells wide. */
function listRows(els: Els, g: Glance, room: number): RenderChildren[] {
  const { Box, Text, Button, dim, quiet, value } = kit(els, g)
  const { title, choices, models } = g.list!
  const name = Math.max(...choices.map(c => cells(c.name)), ...models.map(m => cells(m.provider)), 5) + 2
  let plan = Math.max(0, ...choices.map(c => cells(c.plan))) + 2
  // Written out where there is room: "Weekly 26% left, resets Fri 14:00"; else without the word at the time, then without the time.
  const until = (x: Gauge, detail: number) => (!x.until || !detail ? '' : detail > 1 ? g.say('resets', x.until) : x.until)
  const told = (c: Choice, detail: number) => c.gauges.map(x => [x.name, figure(x, g, true), until(x, detail)].filter(Boolean).join(' '))
  const pad = (text: string, n: number) => text + ' '.repeat(Math.max(0, n - cells(text)))
  // The columns of the figures line up between accounts, as far as there is room for them.
  const rows = choices.filter(c => c.run)
  let detail = 2
  const columnsOf = () => (rows[0]?.gauges ?? []).map((_, n) => Math.max(0, ...rows.map(c => cells(told(c, detail)[n] ?? ''))) + 3)
  const span = () => name + plan + columnsOf().reduce((a, b) => a + b, 0) - 3
  while (detail > 0 && span() > room) detail--
  if (span() > room) plan = 0
  const cols = columnsOf()
  return [
    <Text key="title" color={C.fg}>{title}</Text>,
    ...choices.map(c => c.run
      ? (
        <Box key={`row-${c.key}`}>
          <Button key={c.key} plain onPress={c.run}>
            <Text bold color={C.fg}>{pad(c.name, name)}</Text>
            {plan ? <Text color={C.dim}>{pad(c.plan, plan)}</Text> : null}
            {c.state ? <Text color={C.dim}>{c.state}</Text> : c.gauges.map((x, n) => {
              const then = until(x, detail)
              return <Text key={x.key}><Text color={C.dim}>{`${x.name} `}</Text>{value(x, true)}<Text color={C.dim}>{pad(then && ` ${then}`, (cols[n] ?? 0) - cells(`${x.name} ${figure(x, g, true)}`))}</Text></Text>
            })}
          </Button>
        </Box>
      )
      : <Text key={c.key} color={C.dim}>{pad(c.name, name) + (plan ? pad(c.plan, plan) : '') + c.state}</Text>),
    ...models.map(m => (
      <Box key={`models-${m.provider}`}>
        <Box width={name} flexShrink={0}>{dim(m.provider)}</Box>
        <Box columnGap={3} flexWrap="wrap">{m.acts.map(a => a.run ? <Button key={a.key} label={a.label} plain onPress={a.run} /> : dim(a.label, a.key))}</Box>
      </Box>
    )),
    ...(choices.length || models.length ? [] : [quiet({ key: 'none', label: g.say('nextNone') })]),
  ]
}

// -- two lines ---------------------------------------------------------------------------------

/** Two lines at all times: a gauge for each quota, as long as its place, with the time it is full again at its end. */
function gaugesBand(els: Els, g: Glance, width: number): RenderElement {
  const { Box, Text, dim, bar, value, quiet } = kit(els, g)
  const PAD = width >= 100 ? 2 : 1
  // Beside the list the note makes room where there is little.
  const note = g.list && width < 110 ? '' : g.note.text
  const whoText = Math.max(cells(g.who) + 2, cells(note) + 2)
  const controlsText = Math.max(g.controls.reduce((n, a) => n + cells(a.label) + 2, -2), g.offer ? cells(g.offer.label) : 0)
  // Where there is room the name keeps one width, so a note under it moves nothing beside it.
  const who = g.who ? (width >= 110 ? (g.locale.startsWith('zh') ? 27 : 28) : Math.min(whoText, 24) + 2 * PAD) : 0
  const right = g.controls.length || g.offer ? controlsText + 2 * PAD : 0
  const middle = width - (who ? who + 1 : 0) - (right ? right + 1 : 0)
  const tile = (key: string, w: number, children: RenderChildren) => (
    <Box key={key} width={w} flexShrink={0} paddingX={PAD} flexDirection="column" backgroundColor={C.tile}>{children}</Box>
  )

  let centre: RenderChildren[]
  if (g.list) centre = [tile('list', middle, listRows(els, g, middle - 2 * PAD))]
  else if (g.message) centre = [tile('message', middle, messageRows(els, g, g.message, middle - 2 * PAD, !who))]
  else {
    // Each gauge needs its name and figure on one line. The conversation's goes first where they do not all fit.
    const least = (x: Gauge) => Math.max(cells(x.name) + 1 + cells(figure(x, g, true)) + (x.level === 'near' ? 2 : 0), cells(x.until) + 6) + 2 * PAD
    let shown = [...g.gauges]
    const need = () => shown.reduce((n, x) => n + least(x), 0) + shown.length - 1
    while (shown.length > 1 && need() > middle) shown = kept(shown).length < shown.length ? kept(shown) : shown.filter(x => !x.room).length < shown.length ? shown.filter(x => !x.room) : shown.slice(0, -1)
    // Both quotas come before the offer, and before the bars.
    if (shown.length < g.gauges.filter(x => !x.room).length) return g.offer ? gaugesBand(els, { ...g, offer: null }, width) : lineBand(els, g, width)
    // Alike where that gives each what it needs, else what each needs and an even share of the rest.
    const free = middle - (shown.length - 1)
    const needs = shown.map(least)
    const alike = Math.floor(free / shown.length) >= Math.max(...needs)
    const base = alike ? shown.map(() => Math.floor(free / shown.length)) : needs.map(n => n + Math.floor(Math.max(0, free - needs.reduce((x, y) => x + y, 0)) / shown.length))
    const extra = free - base.reduce((x, y) => x + y, 0)
    centre = shown.map((x, n) => {
      const w = base[n]! + (n < extra ? 1 : 0)
      const inside = w - 2 * PAD
      // The first time says what it is, if its bar stays long enough to read.
      const whole = n === 0 && x.until ? g.say('resets', x.until) : ''
      const then = whole && inside - cells(whole) - 1 >= 6 ? whole : x.until
      const until = then ? cells(then) + 1 : 0
      return tile(x.key, w, [
        <Box key="top" justifyContent="space-between">
          <Text>{x.level === 'near' ? <Text color={C.yellow}>{`${SIGN.near} `}</Text> : null}<Text color={C.dim}>{x.name}</Text></Text>
          {value(x, true)}
        </Box>,
        <Box key="bottom" gap={1}>{bar(x, Math.max(1, inside - until))}{then ? dim(then) : null}</Box>,
      ])
    })
  }
  return (
    <Box key="band" flexDirection="column">
      <Box key="tiles" gap={1} width={width}>
        {who ? tile('who', who, [
          <Text key="name"><Text color={signColor(g.level)}>{SIGN[g.level]} </Text><Text bold color={C.fg}>{g.who}</Text></Text>,
          <Text key="note" color={noteColor(g)} wrap="truncate-end">{`  ${note}`}</Text>,
        ]) : null}
        {centre}
        {right ? tile('controls', right, [
          <Box key="ways" gap={2} justifyContent="flex-end">{g.controls.map(quiet)}</Box>,
          <Box key="offer" justifyContent="flex-end">{g.offer ? <els.Button key={g.offer.key} label={g.offer.label} plain onPress={g.offer.run!} /> : <Text> </Text>}</Box>,
        ]) : null}
      </Box>
    </Box>
  )
}

/** A message in two lines: what is the matter, then what follows from it with what can be done. */
function messageRows(els: Els, g: Glance, m: Message, room: number, signed: boolean): RenderChildren[] {
  const { Box, Text, dim, acts, pushWidth } = kit(els, g)
  const indent = signed ? 2 : 0
  const title = <Text key="title" color={C.fg}>{signed ? <Text color={signColor(m.level)}>{`${SIGN[m.level]} `}</Text> : null}{wrapped(m.title, room - indent).join(`\n${' '.repeat(indent)}`)}</Text>
  if (!m.detail && !m.acts.length) return [title, <Text key="blank"> </Text>]
  const beside = m.detail && m.acts.length ? cells(m.detail) + 3 + pushWidth(m.acts) <= room - indent : true
  return beside
    ? [title, <Box key="then" columnGap={3} paddingLeft={indent}>{m.detail ? dim(m.acts.length ? m.detail : wrapped(m.detail, room - indent).join('\n')) : null}{m.acts.length ? acts(m.acts) : null}</Box>]
    : [title, <Box key="then" paddingLeft={indent}>{dim(wrapped(m.detail!, room - indent).join('\n'))}</Box>, <Box key="do" paddingLeft={indent}>{acts(m.acts)}</Box>]
}

// -- one line ----------------------------------------------------------------------------------

/** One line at all times, set on the column the prompt's own text starts in; a message that needs an answer adds a second. */
function lineBand(els: Els, g: Glance, width: number): RenderElement {
  const { Box, Text, dim, bar, value, quiet, acts, pushWidth } = kit(els, g)
  const GAP = width < 90 ? 2 : 3
  const note = g.usual ? '' : g.note.text
  const lead = g.who ? 2 + cells(g.who) : 0
  const span = (list: Act[]) => list.reduce((n, a) => n + cells(a.label) + 2, -2)
  // The figures of the quotas come before the offer: without room for both, the offer waits for a wider terminal.
  const figures = g.gauges.filter(x => !x.room).reduce((n, x, k) => n + cells(x.name) + 1 + cells(figure(x, g, k === 0)) + GAP, 0)
  const offer = g.offer && lead + GAP + figures + span([...g.controls, g.offer]) <= width ? g.offer : null
  const controls = offer ? [...g.controls, offer] : g.controls
  const right = span(controls)
  const room = width - lead - (lead ? GAP : 0) - (right > 0 ? right + GAP : 0)
  const name = (withNote: boolean) => g.who ? (
    <Box key="who" flexShrink={0}><Text><Text color={signColor(g.level)}>{SIGN[g.level]} </Text><Text bold color={C.fg}>{g.who}</Text>{withNote && note ? <Text color={noteColor(g)}>{`  ${note}`}</Text> : null}</Text></Box>
  ) : null
  const ways = controls.length ? <Box key="ways" gap={2} flexShrink={0}>{g.controls.map(quiet)}{offer ? <els.Button key={offer.key} label={offer.label} plain onPress={offer.run!} /> : null}</Box> : null

  if (g.list) {
    return (
      <Box key="band" width={width} justifyContent="space-between">
        <Box gap={GAP}>{name(false)}<Box flexDirection="column">{listRows(els, g, room)}</Box></Box>
        {ways}
      </Box>
    )
  }
  if (g.message) {
    const m = g.message
    const signed = !g.who
    const sign = signed ? 2 : 0
    const oneLine = !m.detail && cells(m.title) + sign + (m.acts.length ? 3 + pushWidth(m.acts) : 0) <= room
    const title = <Text key="title" color={C.fg}>{signed ? <Text color={signColor(m.level)}>{`${SIGN[m.level]} `}</Text> : null}{wrapped(m.title, room - sign).join(`\n${' '.repeat(sign)}`)}</Text>
    const beside = m.detail && m.acts.length ? cells(m.detail) + 3 + pushWidth(m.acts) <= room + right : true
    return (
      <Box key="band" width={width} justifyContent="space-between">
        <Box gap={GAP}>
          {name(false)}
          <Box flexDirection="column">
            {oneLine ? <Box columnGap={3}>{title}{m.acts.length ? acts(m.acts) : null}</Box> : title}
            {oneLine ? null : (
              <Box key="then" paddingLeft={sign} columnGap={3} flexDirection={beside ? 'row' : 'column'}>
                {m.detail ? dim(beside && m.acts.length ? m.detail : wrapped(m.detail, room - sign).join('\n')) : null}
                {m.acts.length ? acts(m.acts) : null}
              </Box>
            )}
          </Box>
        </Box>
        {ways}
      </Box>
    )
  }

  // The richest line that fits: bars with the times, then without bars, then without the later
  // times, then without the conversation, then without what is loosest.
  const part = (x: Gauge, n: number, bars: number, times: boolean, words: boolean) => {
    const until = times && x.until ? x.until : ''
    if (x.room) bars = 0
    return {
      width: widthOf([x.name, figure(x, g, words || n === 0)]) + 1 + (bars ? bars + 1 : 0) + (until ? cells(until) + 1 : 0),
      node: <Box key={x.key} gap={1}>{dim(x.name)}{value(x, words || n === 0)}{bars ? bar(x, bars) : null}{until ? dim(until) : null}</Box>,
    }
  }
  const tries: { bars: number; times: number; rows: Gauge[]; bare?: boolean }[] = []
  const [must, quotas] = [kept(g.gauges), g.gauges.filter(x => !x.room)]
  for (const bars of [14, 10, 8, 6]) tries.push({ bars, times: 9, rows: g.gauges })
  tries.push({ bars: 0, times: 9, rows: g.gauges }, { bars: 0, times: 9, rows: must }, { bars: 0, times: 1, rows: must }, { bars: 0, times: 0, rows: must }, { bars: 0, times: 0, rows: must, bare: true }, { bars: 0, times: 0, rows: quotas, bare: true }, { bars: 0, times: 0, rows: quotas.slice(0, 1) })
  const reach = (t: (typeof tries)[number]) => t.rows.reduce((n, x, k) => n + part(x, k, t.bars, k < t.times, !t.bare).width, 0) + GAP * (t.rows.length - 1)
  const noted = note ? cells(note) + 2 : 0
  // Bars only where one fits beside any note, so that they do not come and go with it.
  // The note, too, comes after both quotas.
  const best = tries.slice(0, -1).find(t => reach(t) + (t.bars ? Math.max(noted, 24) : noted) <= room) ?? tries.find(t => reach(t) <= room) ?? tries.at(-1)!
  return (
    <Box key="band" width={width} justifyContent="space-between">
      <Box gap={GAP}>
        {name(reach(best) + noted <= room)}
        {best.rows.map((x, k) => part(x, k, best.bars, k < best.times, !best.bare).node)}
      </Box>
      {ways}
    </Box>
  )
}
