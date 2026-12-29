// The quota pane: this conversation, every account, and what happens when a provider has nothing
// left. An account that can work shows its quotas; one that cannot says when it can.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'

import { cells, wrapped, type Locale } from './copy'
import { backAt, gaugesOf, leftFigure, modelTitle, planTitle, stateOf, type Gauge, type Glance } from './glance'
import { inUse, providerTitle, type Palette } from './logic'
import { clockTime, phrases } from './phrases'
import type { BandInput, Facts } from './view'

type Els = Pick<Elements['terminal'], 'Box' | 'Text'>
/** A meter as the surface draws it: `fill` of it (0 to 1) in `color`, `cells` wide. */
export type Meter = (fill: number, cells: number, color: string) => RenderChildren

export function quotaPane(els: Els, P: Palette, i: BandInput, f: Facts, g: Glance, bodyColumns: number, meter: Meter): RenderElement {
  const { Box, Text } = els
  const { snap, now, cache } = i
  const locale: Locale = g.locale
  const say = phrases(locale)
  const cols = Math.max(34, Math.min(66, bodyColumns - 1))
  const dim = (text: string) => <Text color={P.dim}>{text}</Text>
  const rows: RenderChildren[] = []
  const gap = () => rows.push(<Text key={`gap-${rows.length}`}> </Text>)
  const ends = (key: string, left: RenderChildren, right: RenderChildren) => rows.push(<Box key={key} width={cols} justifyContent="space-between">{left}{right}</Box>)

  // Every meter of the pane shares its columns: name, figure, bar, and when it is full again.
  const listed = snap ? Object.entries(snap.providers).map(([provider, view]) => {
    const model = f.acct?.provider === provider ? f.model : ''
    const able = view.credentials.filter(c => !c.disabled && inUse(c) && c.tier < 3 && !c.unavailable)
    const resting = view.credentials.filter(c => !able.includes(c)).sort((a, b) => (backAt(a, model, now) || Infinity) - (backAt(b, model, now) || Infinity))
    const first = snap.expected?.[provider]
    able.sort((a, b) => Number(b.id === first) - Number(a.id === first) || a.order - b.order)
    return { provider, view, model, first, able: able.map(c => ({ c, gauges: gaugesOf(c, now, locale).map(x => (x.key.startsWith('7d_') ? { ...x, name: `${say('week')} ${x.name}` } : x)) })), resting }
  }) : []
  const own = g.gauges
  const all = [...own, ...listed.flatMap(p => p.able.flatMap(a => a.gauges))]
  const NAME = Math.max(...all.map(x => cells(x.name)), 6) + 2
  const FIGURE = Math.max(cells(say('left', '100%')), 5)
  // An account's first time says what it is, as its first figure does, where a bar still fits beside it.
  const whole = (x: Gauge) => (x.until ? say('resets', x.until) : '')
  const named = NAME + FIGURE + 4 + 6 + Math.max(0, ...all.map(x => cells(whole(x)))) <= cols
  const until = (x: Gauge, first: boolean) => (first && named ? whole(x) : x.until)
  const UNTIL = Math.max(0, ...all.map(x => cells(until(x, true))))
  const BAR = Math.min(28, cols - NAME - FIGURE - UNTIL - 4)
  const row = (key: string, x: Gauge, first: boolean, color: string, tail = until(x, first)) => rows.push(
    <Box key={key} width={cols} alignItems="center">
      <Box width={NAME} flexShrink={0}>{dim(x.name)}</Box>
      <Box width={FIGURE} flexShrink={0} justifyContent="flex-end"><Text bold color={x.level === 'near' ? P.yellow : x.level === 'gone' ? P.dim : P.fg}>{say('left', leftFigure(x.left))}</Text></Box>
      {BAR >= 5 ? <Box width={BAR + 4} paddingX={2} flexShrink={0} alignItems="center">{meter(x.left / 100, BAR, x.level === 'near' ? P.yellow : x.level === 'gone' ? P.dim : color)}</Box> : <Text> </Text>}
      {dim(tail)}
    </Box>,
  )

  ends('session', <Text bold color={P.fg}>{say('thisSession')}</Text>, dim([g.who, modelTitle(f.model)].filter(Boolean).join('  ')))
  if (g.message && !snap) rows.push(<Text key="why" color={P.fg}>{g.message.title}</Text>, ...(g.message.detail ? [<Text key="why-then" color={P.dim}>{g.message.detail}</Text>] : []))
  own.filter(x => x.room || !snap).forEach((x, n) => row(`own-${x.key}`, x, n === 0, x.room ? P.dim : P.fg))
  if (!f.isCodex && cache.lastAt && f.cache.state !== 'unknown') {
    const text = f.cache.state === 'cold' ? say('cacheGone')
      : say('cacheUntil', Math.ceil(f.cache.leftMs / 60_000), clockTime(now + f.cache.leftMs, now, locale))
    rows.push(<Text key="cache" color={P.dim}>{wrapped(text, cols).join('\n')}</Text>)
  }

  for (const { provider, view, model, first, able, resting } of listed) {
    if (!view.credentials.length) continue
    gap()
    rows.push(<Text key={`p-${provider}`} bold color={P.fg}>{providerTitle(provider)}</Text>)
    const nameWidth = Math.max(...view.credentials.map(c => cells(c.label))) + 2
    const who = (c: (typeof view.credentials)[number], color: string) => (
      <Box><Box width={nameWidth} flexShrink={0}><Text bold={color === P.fg} color={color}>{c.label}</Text></Box>{dim(planTitle(provider, c.plan))}</Box>
    )
    able.forEach(({ c, gauges }, n) => {
      if (n) gap()
      const turn = c.id === first && view.credentials.length > 1
      ends(`a-${c.id}`, who(c, P.fg), turn ? <Text color={P.green}>{say('startsHere')}</Text> : gauges.length ? null : dim(say('noReading')))
      gauges.forEach((x, k) => row(`a-${c.id}-${x.key}`, x, k === 0, turn ? P.green : P.fg))
    })
    if (able.length && resting.length) gap()
    for (const c of resting) ends(`r-${c.id}`, who(c, P.dim), dim(stateOf(c, model, now, locale)))
  }

  // What answers when a provider, or one of its models, has nothing left.
  const order = snap ? Object.entries(snap.config.fallback_map).flatMap(([from, steps]) => {
    const usable = steps.filter(s => !s.stop || s.offer)
    if (!usable.length) return []
    const [provider, pattern] = [from.slice(0, from.indexOf(':')), from.slice(from.indexOf(':') + 1)]
    const name = pattern === '*' ? providerTitle(provider) : modelTitle(pattern.replace(/-?\*$/, ''))
    return [{ name, text: say(usable[0]!.mode === 'ask' ? 'asks' : 'takes', usable.map(s => modelTitle(s.model)).join(locale.startsWith('zh') ? '、' : ', ')) }]
  }) : []
  if (order.length) {
    gap()
    for (const { name, text } of order) {
      const label = say('whenUsedUp', name)
      if (cells(label) + cells(text) + 2 <= cols) ends(`f-${name}`, dim(label), <Text color={P.fg}>{text}</Text>)
      else rows.push(<Text key={`f-${name}`} color={P.dim}>{label}</Text>, <Text key={`t-${name}`} color={P.fg}>{`  ${text}`}</Text>)
    }
  }
  return <Box flexDirection="column">{rows}</Box>
}
