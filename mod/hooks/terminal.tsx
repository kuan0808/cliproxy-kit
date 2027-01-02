// The terminal drawing shares the same data across width changes. Each track represents one
// complete window, or an equal part of the weekly total. A positive fraction always leaves ink.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'
import { cells, linesOf, wrapped } from './copy'
import { controls, foldedReadings, modelLine, tiles, type Part, type Tile, type Tone } from './glance'
import { C, isFable } from './logic'
import { modelTitle, phrases } from './phrases'
import type { Act, BandInput, Do, Facts, Row } from './view'

type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>
export type BandSite = { bodyColumns: number; maxRows: number; beneath: boolean }

export function cellBar(els: Els) {
  const { Text } = els
  return (fraction: number, width: number, color: string, rule = false) => {
    if (rule) return <Text color={C.track}>{'─'.repeat(width)}</Text>
    const halves = fraction > 0 ? Math.max(1, Math.round(Math.min(1, fraction) * width * 2)) : 0
    const fill = '━'.repeat(Math.floor(halves / 2)) + (halves % 2 ? '╸' : '')
    return <Text><Text color={color}>{fill}</Text><Text color={C.track}>{'─'.repeat(width - fill.length)}</Text></Text>
  }
}

const partsPerLine = (width: number) => Math.max(1, Math.floor((width + 1) / 2))

function pieces(els: Els, parts: Part[], width: number) {
  const { Box, Text } = els
  const bar = cellBar(els)
  const count = Math.min(parts.length, partsPerLine(width))
  const each = Math.floor((width + 1) / count) - 1
  return (
    <Box columnGap={1} flexWrap="wrap" justifyContent="space-between">
      {parts.map(({ fill, tone }, n) => (
        <Box key={`p${n}`}>
          {fill === null ? <Text color={C.dim}>{'─'.repeat(each)}</Text> : bar(fill, each, C[tone])}
        </Box>
      ))}
    </Box>
  )
}

const sizeOf = (actions: Act[]) => actions.reduce((width, a) => width + 1 + cells(a.label), -1)
const compactValue = (tile: Tile) => tile.shortValue ?? tile.value.replace(' / ', '/')

function flowRows(labels: string[], room: number, gap = 1) {
  let rows = 0
  let used = 0
  for (const label of labels) {
    const width = cells(label)
    if (used && used + gap + width <= room) used += gap + width
    else {
      rows += width <= room ? 1 : wrapped(label, room).reduce((n, s) => n + Math.ceil(cells(s) / room), 0)
      used = Math.min(width, room)
    }
  }
  return rows
}

export function terminalBand(els: Els, i: BandInput, f: Facts, act: Do, site: BandSite, below: RenderElement): RenderElement {
  const { Box, Text, Button } = els
  const { t } = f
  const width = Math.max(20, site.bodyColumns)
  const dim = (s: string) => <Text color={C.dim}>{s}</Text>
  const figure = (s: string, tone: Tone) => (
    <Text bold color={tone === 'dim' ? C.dim : C.fg}>{s}</Text>
  )
  const link = (a: Act) => a.run
    ? <Button key={a.key} label={a.label} plain onPress={a.run} />
    : <Text key={a.key} color={C.dim}>{a.label}</Text>
  const actions = (list: Act[]) => <Box columnGap={1} flexWrap="wrap" justifyContent="space-between">{list.map(link)}</Box>
  const line = (s: string, n: number) => <Text key={String(n)} color={C.fg}>{s}</Text>

  function notice(row: Row) {
    const buttons = [...row.acts, ...(row.close ? [row.close] : [])]
    const mark = row.tone === 'warn' ? '! ' : row.tone === 'ask' ? '? ' : '· '
    const markTone = row.tone === 'warn' ? i.snap?.stop?.qualified ? C.red : C.yellow : C.aqua
    const menu = row.key === 'ask' && i.ui.confirm === 'switch'
    const ask = row.tone === 'ask' || row.key === 'extra'
    const room = width - 4
    const text = [row.title, row.detail].filter(Boolean).join(' · ')
    const inline = !ask && !row.busy && cells(text) + sizeOf(buttons) + buttons.length + 3 <= room
    const need = row.busy ? cells(t('working…')) + 4 : sizeOf(buttons) + buttons.length + 6
    const brief = !row.wrap && !ask && row.short && cells(text) + need > room ? row.short : ''
    const message = brief || (inline ? text : row.title)
    const lines = brief ? linesOf(brief.split(' · '), room).flatMap(s => wrapped(s, room)) : wrapped(message, room)
    const press = (a: Act) => a.run
      ? <Button key={a.key} label={a.label} variant={a.main ? 'primary' : undefined} onPress={a.run} />
      : <Text key={a.key} color={C.fg}>{a.label}</Text>
    const detail = !brief && !inline && row.detail ? wrapped(row.detail, room).map(line) : []
    let height = lines.length + detail.length + Number(!!row.busy)
    const items = inline ? [] : buttons.map(a => {
      if (a.parts && a.run) {
        const [label, reading] = a.parts
        const parts = wrapped(reading, room)
        height += parts.length + Number(cells(label) + 4 + Math.max(...parts.map(cells)) > room)
        return (
          <Box key={`${a.key}-row`} columnGap={2} flexWrap="wrap">
            {press({ ...a, label })}
            <Box flexDirection="column">{parts.map(line)}</Box>
          </Box>
        )
      }
      if (menu) height += flowRows([a.label], room)
      return ask ? press(a) : link(a)
    })
    if (!inline && !menu) height += flowRows(buttons.map(a => ask && a.run ? `[${a.label}]` : a.label), room, 2)
    const node = (
      <Box key={row.key} width={width} paddingX={1} backgroundColor={C.row} flexDirection="column">
        <Box justifyContent="space-between" gap={1}>
          <Box flexDirection="column">
            {lines.map((text, n) => (
              <Text key={String(n)} color={C.fg}>{n ? '  ' : <Text bold color={markTone}>{mark}</Text>}{text}</Text>
            ))}
          </Box>
          {inline ? <Box gap={2}>{buttons.map(link)}</Box> : null}
        </Box>
        {detail.length ? <Box paddingLeft={2} flexDirection="column">{detail}</Box> : null}
        {row.busy ? dim(t('working…')) : null}
        {!inline && buttons.length ? (
          <Box paddingLeft={2} flexDirection={menu ? 'column' : 'row'} columnGap={2} flexWrap="wrap" alignItems="flex-start">
            {items}
          </Box>
        ) : null}
      </Box>
    )
    return { height, node }
  }
  const blocks = [f.top, f.under, f.extra].filter((r): r is Row => !!r).map(notice)
  const content = tiles(i, f)
  const one = (content.length !== 5 || width >= 115) && width >= (f.locale === 'ru' ? 26 : f.locale === 'en' ? 22 : 19) * (content.length + 1)
  const notices = blocks.map(b => b.node)
  const room = site.maxRows - blocks.reduce((n, b) => n + b.height, 0)
  const view = i.ui.viewTurn === i.ui.turns ? i.ui.viewOverride : ''
  const columns = one ? content.length + 1 : content.length === 6 && width >= 68 ? 4 : 3
  const cardActions = controls(i, f, act, false, false)

  function account(w: number) {
    const inner = w - 2
    const controlsHere = sizeOf(cardActions) > inner ? controls(i, f, act, false, false, true) : cardActions
    const back = controlsHere.filter(a => a.key === 'unroute')
    const rest = controlsHere.filter(a => a.key !== 'unroute')
    const height = flowRows([t('Account'), f.account], inner)
      + flowRows([f.note || ' ', ...back.map(a => a.label)], inner)
      + flowRows(rest.map(a => a.label), inner)
    const node = (
      <Box key="account" width={w} paddingX={1} flexDirection="column" backgroundColor={C.tile}>
        <Box justifyContent="space-between" columnGap={1} flexWrap="wrap">
          {dim(t('Account'))}<Text bold color={C.fg}>{f.account}</Text>
        </Box>
        <Box columnGap={1} justifyContent="space-between" flexWrap="wrap">{dim(f.note || ' ')}{back.map(link)}</Box>
        {actions(rest)}
      </Box>
    )
    return { height, node }
  }

  function tile(x: Tile, w: number, track: number) {
    // On a narrow host the final blank cell can hold the last character of a reset.
    const inner = w - 2
    const edge = cells(x.caption) === inner + 1 && !x.compact
    const compact = compactValue(x)
    const short = x.short ?? x.label
    // A word shortened says less, so the label gives way before it; a figure loses only its spaces.
    const shortLabel = [short, x.value] as const
    const shortValue = [x.label, compact] as const
    const [label, value] = [
      [x.label, x.value] as const,
      ...(x.shortValue ? [shortLabel, shortValue] : [shortValue, shortLabel]),
    ].find(pair => cells(pair.join(' ')) <= inner) ?? [short, compact]
    const shorter = x.compact ?? x.caption
    const caption = cells(x.caption) <= inner ? x.caption : x.key === 'ctx' && cells(shorter) > inner
      ? shorter.replace(' · ', ' ') : shorter
    // Break a long date at a space before splitting a two-character word such as 重設.
    const lines = edge || cells(caption) <= inner ? [caption] : caption.split(' · ').flatMap(part => {
      const clock = part.search(/ \d\d:\d\d /)
      const last = clock > 0 ? clock : part.lastIndexOf(' ')
      if (cells(part) > inner && last > 0 && cells(part.slice(0, last)) <= inner && cells(part.slice(last + 1)) <= inner)
        return [part.slice(0, last), part.slice(last + 1)]
      return wrapped(part, inner)
    })
    const barWidth = x.key === 'all' || x.key === 'ctx' || x.key === 'cache' ? inner : Math.min(track, inner)
    const bars = Math.max(1, Math.ceil(x.parts.length / partsPerLine(barWidth)))
    const height = flowRows([label, value], inner) + bars + lines.length
    const node = (
      <Box key={x.key} width={w} paddingLeft={1} paddingRight={edge ? 0 : 1} flexDirection="column" backgroundColor={C.tile}>
        <Box width={inner} justifyContent="space-between" columnGap={1} flexWrap="wrap">
          {dim(label)}{figure(value, x.tone)}
        </Box>
        {x.parts.length ? pieces(els, x.parts, barWidth) : dim(' ')}
        {lines.map((part, n) => <Text key={String(n)} color={C.dim}>{part || ' '}</Text>)}
      </Box>
    )
    return { height, node }
  }

  const items = [null, ...content]
  const rows: RenderChildren[] = []
  let rowsNeeded = 0
  // Split the spare cells in exactly the same places on both rows. Give the last
  // column enough room for all four seats and the recovery time.
  const floor = Math.floor((width + 1) / columns) - 1
  const extra = width + 1 - (floor + 1) * columns
  const full = Array.from({ length: columns }, (_, n) => floor + (n >= columns - extra ? 1 : 0))
  // In the tightest six-card layout, borrow room from the two short labels
  // to keep the model, effort and total intact. Both rows use the same widths.
  if (!one && columns === 3 && floor < 20 && width >= 54) {
    if (f.controls.unroute) {
      full[0] = 19
      full[1] = 16
      full[2] = width - 37
    } else if (f.locale?.startsWith('zh')) {
      full[0] = Math.min(19, Math.max(17, width - 40))
      full[2] = Math.min(21, Math.max(20, width - 38))
      full[1] = width - 2 - full[0] - full[2]
    }
    const total = items[5]
    if (f.locale === 'ru' && total?.key === 'all') {
      full[2] = Math.max(full[2]!, cells(compactValue(total)) + 2)
      const rest = width - 2 - full[2]
      full[1] = Math.max(15, rest - full[0]!)
      full[0] = rest - full[1]
    }
  }
  if (one && columns === 6 && floor < 21) {
    // Reserve space for a dated reset, e.g. 1/3 週日 21:00 重設.
    const spare = width - 115
    const extra = Math.min(3, Math.floor(spare / 3))
    full.splice(0, 6, 17 + extra, 17 + extra, 21, 20, 15 + spare - 2 * extra, 20)
  }
  const track = Math.min(...full.slice(1, f.quota.length + 1)) - 2
  for (let index = 0; index < items.length; index += columns) {
    const row = items.slice(index, index + columns)
    const widths = row.length === columns ? full : row.map((_, n) =>
      Math.floor((n + 1) * (width + 1) / row.length) - Math.floor(n * (width + 1) / row.length) - 1)
    const cards = row.map((x, n) => x ? tile(x, widths[n]!, track) : account(widths[n]!))
    rowsNeeded += Math.max(...cards.map(c => c.height))
    rows.push(
      <Box key={`row-${index}`} gap={1}>
        {cards.map(c => c.node)}
      </Box>,
    )
  }
  const wideEnough = width >= 51
  const canExpand = wideEnough && room >= rowsNeeded
  const folded = f.empty || view === 'line' || (!view && site.beneath) || !canExpand
  if (folded) {
    const { quotas, takeover, backup } = foldedReadings(content, f)
    const buttons = controls(i, f, act, true, false)
    const compact = controls(i, f, act, true, false, true).filter(a => a.key !== 'view-cards' || canExpand)
    const who = (name: string) => <Text key="who" bold color={C.fg}>{name}</Text>
    const answering = (name: string) => <Text key="model" color={f.route ? C.aqua : C.dim}>{name}</Text>
    const row = (key: string, gap: number, children: RenderChildren[], wrap = true) => (
      <Box key={key} width={width} columnGap={gap} flexWrap={wrap ? 'wrap' : undefined} alignItems="center">{children}</Box>
    )
    const balance = (x: Tile, track: number, dated: boolean) => (
      <Box key={x.key} gap={1}>
        {dim(x.label)}
        {track ? pieces(els, x.parts, track) : null}
        {figure(x.value, x.tone)}
        {x.status || dated && x.caption ? dim(x.status || x.caption) : null}
      </Box>
    )
    const title = modelTitle(f.model)
    const current = f.change?.current ?? f.account
    const brief = f.change?.brief ?? current
    const fullName = { name: f.account, next: takeover }
    const names = [
      fullName,
      { name: brief, next: takeover },
      { name: brief, next: backup },
      { name: current, next: takeover },
      { name: current, next: backup },
    ]
    const span = ({ name, next }: typeof fullName, keys: Act[], gap: number) =>
      cells(name) + gap + (next ? cells(next) + gap : 0) + keys.reduce((sum, a) => sum + cells(a.label) + gap, 0)
    const fit = (keys: Act[], reserved = 0) =>
      names.find(n => span(n, keys, 1) + cells(title) + reserved <= width)
    const small = compact.map(a => a.key === 'unroute' ? { ...a, label: t('Back') } : a)
    const reading = (x: Tile) => [x.label, x.value, x.status].filter(Boolean).join(' ')
    const minimum = (x: Tile) => cells(reading(x))
    const abbreviate = (x: Tile) => ({
      ...x,
      label: x.label.replace(t('5-hour'), t('5h')).replace(t('Weekly'), t('7d')).replace(t('30-day'), t('30d')),
      status: x.status === t('Weekly quota used up') ? t('Week exhausted') : x.status,
    })
    const condensed = (x: Tile) => ({
      ...x,
      value: x.value.replace(phrases(f.locale)('left', '').trim(), t('left')),
      status: x.status === t('Week exhausted') ? t('7d used up')
        : x.status === t('5-hour quota used up') ? t('5h used up')
        : x.status === t('stale') ? t('old') : x.status === t('incomplete') ? t('partial')
        : x.status === t('confirming') ? t('pending') : x.status,
    })
    if (room <= 1 || f.empty) {
      const applicable = quotas.filter(x => x.key !== 'fable' || isFable(f.model))
      const lead = quotas.find(x => x.limiting) ?? applicable.reduce((a, b) =>
        (a.parts[0]?.fill ?? 2) <= (b.parts[0]?.fill ?? 2) ? a : b)
      const budget = (x: Tile) => f.empty ? 0 : minimum(x) + 1
      let meter = fit(compact, budget(lead)) ? lead : abbreviate(lead)
      const keys = fit(compact, budget(meter)) ? compact : small
      const essential = { name: current, next: undefined }
      if (!fit(keys, budget(meter))) {
        const shorter = condensed(meter)
        if (fit(keys, budget(shorter)) || span(essential, keys, 1) + cells(title) + budget(meter) > width) meter = shorter
      }
      const { name, next } = fit(keys, budget(meter)) ?? essential
      const line = row('short', 1, [
        who(name), answering(title), f.empty ? null : balance(meter, 0, false),
        next ? dim(next) : null, ...keys.map(link),
      ])
      return <Box flexDirection="column">{notices}{line}{below}</Box>
    }

    const abbreviated = quotas.map(abbreviate)
    const meterWidth = (windows: Tile[], gap: number) =>
      windows.reduce((sum, x) => sum + minimum(x) + gap, -gap)
    const spare = width - meterWidth(abbreviated, 1) - 2
    const moveControls = span(fullName, compact, 1) + cells(title) > width && sizeOf(compact) <= spare
    const inline = moveControls ? [] : fit(compact) ? compact : small
    const lower = moveControls ? compact : []
    while (!fit(inline) && inline.length && sizeOf([inline[inline.length - 1]!, ...lower]) <= spare) {
      lower.unshift(inline.pop()!)
    }
    const roomForMeters = width - (lower.length ? sizeOf(lower) + 2 : 0)
    const tight = meterWidth(quotas, 3) > roomForMeters
    const gutter = tight ? 1 : 3
    const detailed = tight ? abbreviated : quotas
    const metersFit = meterWidth(detailed, gutter) <= roomForMeters
    const gapFor = (n: typeof fullName) => span(n, inline, 3) + cells(title) <= width ? 3 : 1
    const fitsRows = (n: typeof fullName, meters: Tile[]) => {
      const labels = [n.name, title, ...(n.next ? [n.next] : []), ...inline.map(a => a.label)]
      const balanceRows = metersFit ? 1 : flowRows(meters.map(reading), roomForMeters, gutter)
      return flowRows(labels, width, gapFor(n)) + balanceRows <= room
    }
    const wrapDetails = !wideEnough && fitsRows(fullName, detailed)
    const windows = metersFit || wrapDetails ? detailed : abbreviated.map(condensed)
    const fallback = { name: current, next: backup }
    const chosen = wrapDetails ? fullName : fit(inline) ?? (
      wideEnough || fitsRows(fallback, windows) ? fallback : { name: current, next: undefined }
    )
    const gap = gapFor(chosen)
    const keys = !lower.length && canExpand && span(chosen, buttons, gap) + cells(modelLine(f, true)) <= width
      ? buttons : inline
    const roomForModel = width - span(chosen, keys, gap)
    const model = [modelLine(f), modelLine(f, true)].find(s => cells(s) <= roomForModel) ?? title
    const plan = f.note && cells(f.note + ' ' + model) <= roomForModel
    const identity = row('session', gap, [
      plan ? <Box key="plan" gap={1}>{who(chosen.name)}{dim(f.note)}</Box> : who(chosen.name),
      answering(model), chosen.next ? dim(chosen.next) : null, ...keys.map(link),
    ])

    // Dates appear together or stay in the cards. Never spend a cell on a bar
    // unless every window has the same length. Status text outranks the bars.
    const count = quotas.length
    const free = roomForMeters - meterWidth(windows, gutter)
    const dates = quotas.reduce((n, x) => n + 1 + cells(x.caption), 0)
    const dated = free >= dates + count * 5 && quotas.every(x => x.caption && !x.status)
    const length = Math.floor((free - (dated ? dates : 0)) / count) - 1
    const track = length >= 4 ? Math.min(length, 10) : 0
    // A row that fits exactly in terminal cells can wrap on subpixel font rounding.
    const meters = windows.map(x => balance(x, track, dated))
    const readings = lower.length
      ? row('balances', 2, [<Box gap={gutter}>{meters}</Box>, actions(lower)])
      : row('balances', gutter, meters, free < 0)
    return <Box flexDirection="column">{notices}{identity}{readings}{below}</Box>
  }

  return <Box flexDirection="column">{notices}<Box key="tiles" flexDirection="column" gap={room >= rowsNeeded + rows.length - 1 ? 1 : 0}>{rows}</Box>{below}</Box>
}
