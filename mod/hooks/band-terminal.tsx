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

const figure = (x: Gauge, g: Glance) => g.say('left', leftFigure(x.left))

/** Eighth-cell resolution. Empty cells are outlines, never a second solid colour. */
export function remainingBar(els: Els) {
  const { Text } = els
  return (fraction: number, width: number, color: string) => {
    const eighths = Math.round(Math.min(1, Math.max(0, fraction)) * width * 8)
    const fill = '█'.repeat(Math.floor(eighths / 8)) + ' ▏▎▍▌▋▊▉'[eighths % 8]!.trim()
    return <Text key="bar"><Text color={color}>{fill}</Text><Text color={C.track}>{'┈'.repeat(width - fill.length)}</Text></Text>
  }
}

export function terminalGlance(els: Els, g: Glance, columns: number): RenderElement {
  // One column of air before the engine's own [-] at the top right.
  const width = Math.max(20, columns - 1)
  return LOOK === 'gauges' ? gaugesBand(els, g, width) : lineBand(els, g, width)
}

function kit(els: Els, g: Glance) {
  const { Box, Text, Button } = els
  const dim = (text: string, key?: string) => <Text key={key} color={C.dim}>{text}</Text>
  const fill = (x: Gauge) => (x.level === 'near' ? C.yellow : x.level === 'gone' ? C.dim : x.room ? C.dim : C.fg)
  const meter = remainingBar(els)
  const bar = (x: Gauge, n: number) => meter(x.left / 100, n, fill(x))
  const value = (x: Gauge) => <Text key="value" bold color={x.level === 'near' ? C.yellow : x.level === 'gone' ? C.dim : C.fg} backgroundColor={x.level === 'near' && g.list ? C.row : undefined}>{figure(x, g)}</Text>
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
  const { Box, Text, Button, dim, value } = kit(els, g)
  const { title, choices, models } = g.list!
  const name = cells(g.say('choose', '')) + 4 + Math.max(...choices.map(c => cells(c.name)), ...models.map(m => cells(m.provider)), 5) + 2
  let plan = Math.max(0, ...choices.map(c => cells(c.plan))) + 2
  // Written out where there is room: "Weekly 26% left, resets Fri 14:00"; else without the word at the time, then without the time.
  const until = (x: Gauge, detail: number) => (!x.until || !detail ? '' : detail > 1 ? g.say('resets', x.until) : x.until)
  const told = (c: Choice, detail: number) => c.gauges.map(x => [x.name, figure(x, g), until(x, detail)].filter(Boolean).join(' '))
  const pad = (text: string, n: number) => text + ' '.repeat(Math.max(0, n - cells(text)))
  // The columns of the figures line up between accounts, as far as there is room for them.
  const rows = choices.filter(c => c.run)
  let detail = 2
  const columnsOf = () => (rows[0]?.gauges ?? []).map((_, n) => Math.max(0, ...rows.map(c => cells(told(c, detail)[n] ?? ''))) + 3)
  const span = () => name + plan + columnsOf().reduce((a, b) => a + b, 0) - 3
  while (detail > 0 && span() > room) detail--
  if (span() > room) plan = 0
  const cols = columnsOf()
  const stack = span() > room
  return [
    <Text key="title" color={C.fg}>{title}</Text>,
    ...choices.map(c => c.run
      ? (
        <Box key={`row-${c.key}`} flexDirection={stack ? 'column' : 'row'}>
          <Button key={c.key} plain onPress={c.run}>
            <Text bold color={C.fg}>{pad(`[ ${g.say('choose', c.name)} ]`, name)}</Text>
            {plan ? <Text color={C.dim}>{pad(c.plan, plan)}</Text> : null}
            {c.state ? <Text color={C.dim}>{c.state}</Text> : stack ? null : c.gauges.map((x, n) => {
              const then = until(x, detail)
              return <Text key={x.key}><Text color={C.dim}>{`${x.name} `}</Text>{value(x)}<Text color={C.dim}>{pad(then && ` ${then}`, (cols[n] ?? 0) - cells(`${x.name} ${figure(x, g)}`))}</Text></Text>
            })}
          </Button>
          {stack ? <Box columnGap={2} flexWrap="wrap">{c.gauges.map(x => <Text key={x.key}>{x.name} {value(x)}</Text>)}</Box> : null}
        </Box>
      )
      : <Text key={c.key} color={C.dim}>{pad(c.name, name) + (plan ? pad(c.plan, plan) : '') + c.state}</Text>),
    ...models.map(m => (
      <Box key={`models-${m.provider}`}>
        <Box width={name} flexShrink={0}>{dim(m.provider)}</Box>
        <Box columnGap={3} flexWrap="wrap">{m.acts.map(a => a.run ? <Button key={a.key} label={a.label} plain onPress={a.run} /> : dim(a.label, a.key))}</Box>
      </Box>
    )),
    ...(choices.length || models.length ? [] : [dim(g.say('nextNone'), 'none')]),
  ]
}

// -- two lines ---------------------------------------------------------------------------------

const span = (list: Act[]) => list.reduce((n, a) => n + cells(a.label) + 2, -2)

/** Two rows, with the same scale under every remaining figure. Stack the controls
 * before giving up either reset. Short terminals put the note on a line of its own. */
function gaugesBand(els: Els, g: Glance, width: number): RenderElement {
  const { Box, Text, dim, bar, value, quiet } = kit(els, g)
  const pad = width >= 124 ? 2 : 1
  const stacked = width < 86 && !g.offer
  const note = g.list ? '' : g.note.text
  const account = g.say('account', g.who)
  const who = g.who && !g.list ? Math.max(cells(account) + 2, cells(note), width >= 70 ? 17 : 0) + 2 * pad : 0
  const actions = stacked ? Math.max(0, ...g.controls.map(a => cells(a.label))) : span(g.controls)
  const right = g.controls.length || g.offer ? Math.max(actions, cells(g.offer?.label ?? '')) + 2 * pad : 0
  const middle = width - (who ? who + 1 : 0) - (right ? right + 1 : 0)
  // The lighter theme surface keeps warning text above 4.5:1 in a 256-colour terminal.
  const tile = (key: string, w: number, children: RenderChildren, warning = false) => (
    <Box key={key} width={w} flexShrink={0} paddingX={pad} flexDirection="column" backgroundColor={warning ? C.row : C.tile}>{children}</Box>
  )

  if ((g.list || g.message) && width < 84) return lineBand(els, g, width)
  let centre: RenderChildren[]
  if (g.list) centre = [tile('list', middle, listRows(els, g, middle - 2 * pad))]
  else if (g.message) centre = [tile('message', middle, messageRows(els, g, g.message, middle - 2 * pad, !who), g.message.level === 'near')]
  else {
    const least = (x: Gauge) => Math.max(cells(x.name) + 1 + cells(figure(x, g)), cells(x.until)) + 2 * pad
    let shown = g.gauges
    const space = () => Math.floor((middle - (shown.length - 1)) / shown.length)
    if (shown.some(x => least(x) > space())) shown = kept(shown)
    if (!shown.length || shown.some(x => least(x) > space())) return compactBand(els, g, width, true)
    const w = space()
    const inside = w - 2 * pad
    const reset = (x: Gauge) => x.until && g.say('resets', x.until)
    const available = (label: (x: Gauge) => string) => inside - Math.max(...shown.map(x => label(x) ? cells(label(x)) + 1 : 0))
    const time = available(reset) >= 4 ? reset : (x: Gauge) => x.until
    const track = Math.min(26, available(time))
    if (track < 4) return compactBand(els, g, width, true)
    centre = shown.map((x, n) => {
      const warn = x.level === 'near'
      const then = time(x)
      return tile(x.key, w + (n < middle - shown.length * (w + 1) + 1 ? 1 : 0), [
        <Box key="top" justifyContent="space-between">
          <Text color={warn ? C.fg : C.dim}>{x.name}</Text>
          {value(x)}
        </Box>,
        <Box key="bottom" justifyContent="space-between">{bar(x, track)}{then ? (warn ? <Text color={C.fg}>{then}</Text> : dim(then)) : null}</Box>,
      ], warn)
    })
  }
  return (
    <Box key="band" gap={1} width={width}>
      {who ? tile('who', who, [
        <Text key="name"><Text color={signColor(g.level)}>{SIGN[g.level]} </Text><Text bold color={C.fg}>{account}</Text></Text>,
        <Text key="note" color={g.level === 'near' && g.note.tone === 'plain' ? C.fg : noteColor(g)}>{note}</Text>,
      ], g.level === 'near') : null}
      {centre}
      {right ? tile('controls', right, [
        <Box key="ways" columnGap={2} flexDirection={stacked ? 'column' : 'row'} justifyContent="flex-end">{g.controls.map(quiet)}</Box>,
        g.offer ? <Box key="offer" justifyContent="flex-end"><els.Button key={g.offer.key} label={g.offer.label} plain onPress={g.offer.run!} /></Box> : null,
      ]) : null}
    </Box>
  )
}

/** Full width for both limits. Never drop the takeover, answering model or way back. */
function compactBand(els: Els, g: Glance, width: number, gauges: boolean): RenderElement {
  const { Box, Text, dim, bar, value, quiet } = kit(els, g)
  const must = kept(g.gauges)
  // At phone widths put the time on the very same row as its quota. Size both
  // meters from the longest label, number and reset, never from the amount left.
  if (gauges && !g.offer && must.length === 2 && !must.some(x => x.room) && g.controls.length === 2) {
    const account = g.say('account', g.who)
    const note = g.note.short ?? g.note.text
    const left = Math.max(cells(account) + 1, cells(note))
    const right = Math.max(...g.controls.map(a => cells(a.label)))
    const name = Math.max(...must.map(x => cells(x.name)))
    const number = Math.max(...must.map(x => cells(figure(x, g))))
    const reset = must.map(x => x.until ? g.say('resets', x.until).replace(/(?<=[日一二三四五六天]) (?=\d+:)|(?<=\d) (?=重[設置])/g, '') : '')
    const time = Math.max(...reset.map(cells))
    const size = Math.min(12, width - left - name - number - right - time - 5)
    if (size >= 4) return (
      <Box key="band" width={width} flexDirection="column">
        {must.map((x, n) => (
          <Box key={x.key} columnGap={1}>
            <Box width={left} flexShrink={0}>{n ? <Text color={noteColor(g)}>{note}</Text> :
              <Text><Text color={signColor(g.level)}>{SIGN[g.level]}</Text><Text bold color={C.fg}>{account}</Text></Text>}</Box>
            <Box width={name} flexShrink={0}>{dim(x.name)}</Box>
            <Box width={number} flexShrink={0} justifyContent="flex-end">{value(x)}</Box>
            {bar(x, size)}
            <Box width={time} flexShrink={0}>{dim(reset[n]!)}</Box>
            {quiet(g.controls[n]!)}
          </Box>
        ))}
      </Box>
    )
  }
  // Long translations can put a context warning beside the actions instead.
  const total = must.reduce((n, x) => n + cells(x.name) + 1 + cells(figure(x, g)) + 2, -2)
  const context = total >= width ? must.find(x => x.room) : undefined
  const rows = must.filter(x => x !== context)
  const length = rows.reduce((n, x) => n + cells(x.name) + 1 + cells(figure(x, g)) + 2, -2)
  const named = g.say('account', g.who)
  const label = length + cells(named) + 4 <= width && !g.usual ? named : g.who
  const includeName = length + cells(label) + 4 <= width
  const free = width - length - (includeName ? cells(label) + 4 : 0)
  const track = gauges ? Math.min(12, Math.floor(free / rows.length) - 1) : 0
  const who = <Text key="who"><Text color={signColor(g.level)}>{SIGN[g.level]} </Text><Text bold color={C.fg}>{label}</Text></Text>
  const offer = g.offer ? <els.Button key={g.offer.key} label={g.offer.label} plain onPress={g.offer.run!} /> : null
  const until = rows.find(x => !x.room && x.until)
  const reset = until ? g.say('resets', until.until) : ''
  const room = width - span(g.controls) - (g.offer ? cells(g.offer.label) + 2 : 0) - 2
  const note = !g.usual || (!context && cells(g.note.text) + (includeName ? 0 : cells(g.who) + 4) <= room) ? g.note.text : ''
  const hasTime = !context && includeName && reset && cells(reset) + cells(note) + 3 <= room
  const later = rows[1]?.until ?? ''
  const both = hasTime && later && cells(reset) + cells(later) + cells(note) + 5 <= room
  const weekly = both && cells(reset) + cells(g.say('resets', later)) + 5 <= room && g.usual
  return (
    <Box key="band" width={width} flexDirection="column">
      <Box columnGap={2} flexWrap="wrap" justifyContent="space-between">
        {includeName ? who : null}
        {rows.map(x => <Box key={x.key} gap={1} flexShrink={0}>{dim(x.name)}{value(x)}{track >= 4 ? bar(x, track) : null}</Box>)}
      </Box>
      <Box columnGap={2} flexWrap="wrap" justifyContent="space-between">
        {!includeName ? who : null}
        {context ? <Text>{context.name} {value(context)}</Text> : null}
        {note && !weekly ? <Text color={noteColor(g)}>{note}</Text> : null}
        {hasTime ? dim(reset) : null}
        {both ? dim(weekly ? g.say('resets', later) : later) : null}
        <Box columnGap={2} flexWrap="wrap">{g.controls.map(quiet)}{offer}</Box>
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

/** The text alternative. Give an important note its own line before dropping a limit. */
function lineBand(els: Els, g: Glance, width: number): RenderElement {
  const { Box, Text, dim, value, quiet, acts, pushWidth } = kit(els, g)
  const GAP = width < 90 ? 2 : 3
  const note = g.usual ? '' : g.note.text
  const lead = g.who && !g.list ? 2 + cells(g.who) : 0
  const offer = g.offer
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
        <Box flexDirection="column" width={room}>{listRows(els, g, room)}</Box>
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

  const part = (x: Gauge, times: boolean, short = false) => {
    const label = short && x.key === '7d' ? g.say('week') : short && x.key === '5h' && !g.locale.startsWith('zh') ? g.say('five') : x.name
    const until = times && x.until ? g.say('resets', x.until) : ''
    return {
      width: cells(label) + cells(figure(x, g)) + 1 + (until ? cells(until) + 1 : 0),
      node: <Box key={x.key} gap={1}>{dim(label)}{value(x)}{until ? dim(until) : null}</Box>,
    }
  }
  const must = kept(g.gauges)
  const layouts = [g.gauges.map(x => part(x, true)), must.map(x => part(x, true)), must.map(x => part(x, false)), must.map(x => part(x, false, true))]
  const best = layouts.find(rows => rows.reduce((sum, x) => sum + x.width + GAP, -GAP) + (note ? cells(note) + 2 : 0) <= room)
  if (!best) return compactBand(els, g, width, false)
  return (
    <Box key="band" width={width} justifyContent="space-between">
      <Box gap={GAP}>{name(true)}{best.map(x => x.node)}</Box>
      {ways}
    </Box>
  )
}
