// The band in the desktop app: the same three places as in the terminal, as one card in the app's own type.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'

import { SIGN } from './band-terminal'
import { cells } from './copy'
import { kept, leftFigure, type Gauge, type Glance, type Level, type Message } from './glance'
import { DESK } from './logic'
import { LOOK } from './look'
import type { Act } from './view'

type Els = Pick<Elements['desktop'], 'Box' | 'Text' | 'Button'>

const TRACK = 'promptBorder'
const signColor = (level: Level | 'ask') => level === 'near' ? DESK.yellow : level === 'stop' ? DESK.red : level === 'none' ? DESK.dim : DESK.fg

export function desktopGlance(els: Els, g: Glance, columns: number): RenderElement {
  const { Box, Text, Button } = els
  const card = LOOK === 'gauges'
  const dim = (text: string, key?: string) => <Text key={key} size="footnote" color={DESK.dim}>{text}</Text>
  const tone = (x: Gauge) => (x.level === 'near' ? DESK.yellow : x.level === 'gone' ? DESK.dim : DESK.fg)
  const bar = (x: Gauge, width: number | string) => (
    <Box key="bar" width={width} height={0.25} backgroundColor={TRACK}>
      {x.left > 0 ? <Box width={`${Math.max(2, Math.round(x.left))}%`} height="100%" backgroundColor={x.level === 'near' ? DESK.yellow : x.room || x.level === 'gone' ? DESK.dim : DESK.fg} /> : null}
    </Box>
  )
  const value = (x: Gauge) => <Text key="value" weight="semibold" tabular color={tone(x)}>{g.say('left', leftFigure(x.left))}</Text>
  const quiet = (a: Act) => <Button key={a.key} label={a.label} plain dimColor onPress={a.run!} />
  const push = (a: Act) => a.run ? <Button key={a.key} label={a.label} variant={a.main ? 'primary' : undefined} onPress={a.run} /> : dim(a.label, a.key)

  const who = g.who ? (
    <Box key="who" flexDirection={card ? 'column' : 'row'} flexShrink={0} columnGap={1} alignItems={card ? undefined : 'center'}>
      <Text><Text color={signColor(g.level)}>{SIGN[g.level]} </Text><Text weight="semibold">{g.who}</Text></Text>
      {card || !g.usual ? <Text size="footnote" color={g.note.tone === 'swap' ? DESK.aqua : g.note.tone === 'near' ? DESK.yellow : DESK.dim}>{g.note.text}</Text> : null}
    </Box>
  ) : null
  const controls = g.controls.length || g.offer ? (
    <Box key="controls" columnGap={0.5} flexShrink={columns < 70 ? 1 : 0} alignItems="center" flexWrap="wrap" justifyContent="flex-end">
      {g.offer ? <Button key={g.offer.key} label={g.offer.label} onPress={g.offer.run!} /> : null}
      {g.controls.map(quiet)}
    </Box>
  ) : null

  const message = (m: Message) => (
    <Box key="message" flexGrow={1} flexShrink={1} minWidth={0} columnGap={2} rowGap={1} flexWrap="wrap" alignItems="center">
      <Box flexDirection="column" minWidth={0} flexGrow={1}>
        <Text weight="medium">{g.who ? null : <Text color={signColor(m.level)}>{`${SIGN[m.level]} `}</Text>}{m.title}</Text>
        {m.detail ? dim(m.detail) : null}
      </Box>
      {m.acts.length ? <Box columnGap={1} flexShrink={0} flexWrap="wrap">{m.acts.map(push)}</Box> : null}
    </Box>
  )

  if (g.list) {
    const { title, choices, models } = g.list
    const name = 12
    return frame([
      <Box key="list" flexDirection="column" flexGrow={1} minWidth={0} gap={0.5}>
        <Box justifyContent="space-between" alignItems="center"><Text weight="medium">{title}</Text>{controls}</Box>
        {choices.map(c => (
          <Box key={`row-${c.key}`} alignItems="center" columnGap={1} height={1.5}>
            <Box width={name} flexShrink={0}><Text weight={c.run ? 'semibold' : 'regular'} color={c.run ? DESK.fg : DESK.dim}>{c.name}</Text></Box>
            <Box width={8} flexShrink={0}>{dim(c.plan)}</Box>
            <Box flexGrow={1} columnGap={2}>
              {c.state ? dim(c.state) : c.gauges.map((x, n) => (
                <Text key={x.key}><Text size="footnote" color={DESK.dim}>{`${x.name} `}</Text>{value(x)}<Text size="footnote" color={DESK.dim}>{x.until ? ` ${g.say('resets', x.until)}` : ''}</Text></Text>
              ))}
            </Box>
            {c.run ? <Button key={c.key} label={g.say('moveDo')} onPress={c.run} /> : null}
          </Box>
        ))}
        {models.map(m => (
          <Box key={`models-${m.provider}`} alignItems="center" columnGap={1}>
            <Box width={name} flexShrink={0}>{dim(m.provider)}</Box>
            <Box columnGap={0.5} flexWrap="wrap">{m.acts.map(push)}</Box>
          </Box>
        ))}
      </Box>,
    ])
  }

  // A tile keeps its name, figure, bar and time in 15 columns. Where the quotas do not have that much each, they
  // stand as text; the conversation's gauge goes first, then the bars, then the times: the figures always stay.
  const must = kept(g.gauges)
  const buttons = g.controls.reduce((sum, a) => sum + cells(a.label) * 0.8 + 2, g.offer ? cells(g.offer.label) * 0.8 + 3 : 0)
  const places = Math.floor((columns - 12 - buttons - Math.max(cells(g.who) + 2, cells(g.note.text) * 0.7)) / 18.5)
  const tiles = card && places >= must.length
  const room = columns - 28 - (g.usual ? 0 : cells(g.note.text) + 1) - (g.offer ? cells(g.offer.label) + 4 : 0)
  const needs = (list: Gauge[], extra: number): number => list.reduce((sum, x) => sum + cells(`${x.name}${g.say('left', leftFigure(x.left))}${x.until}`) + 4 + (x.room ? 0 : extra), 0)
  const bars = needs(g.gauges, 7) <= room
  const times = needs(must, 0) <= room
  const all = tiles ? places >= g.gauges.length : needs(g.gauges, 0) <= room
  const shown = all ? g.gauges : must
  const gauges = shown.map((x, n) => tiles
    ? (
      <Box key={x.key} flexGrow={1} width={0} minWidth={0} flexDirection="column">
        <Box justifyContent="space-between" columnGap={1}>
          <Text wrap="truncate-end"><Text size="footnote" color={x.level === 'near' ? DESK.yellow : DESK.dim}>{x.level === 'near' ? `${SIGN.near} ` : ''}</Text><Text size="footnote" color={DESK.dim}>{x.name}</Text></Text>
          {value(x)}
        </Box>
        <Box alignItems="center" columnGap={1}><Box flexGrow={1} width={0} minWidth={0}>{bar(x, '100%')}</Box>{dim(x.until ? (n === 0 && columns >= 100 ? g.say('resets', x.until) : x.until) : '\u00a0')}</Box>
      </Box>
    )
    : (
      <Box key={x.key} columnGap={1} alignItems="center" flexShrink={0}>
        {dim(x.name)}{value(x)}{x.room || !bars ? null : bar(x, 7)}{x.until && times ? dim(x.until) : null}
      </Box>
    ))
  const middle: RenderChildren[] = g.message ? [message(g.message)] : tiles ? gauges : [<Box key="gauges" flexGrow={1} columnGap={2} flexWrap="wrap" alignItems="center">{gauges}</Box>]
  return frame([who, ...middle, controls])

  function frame(children: RenderChildren[]): RenderElement {
    return card
      ? <Box key="band" borderStyle="round" columnGap={3} alignItems="center">{children}</Box>
      : <Box key="band" columnGap={2} paddingX={1} alignItems="center">{children}</Box>
  }
}
