// The terminal drawing shares the same data across width changes. Each track represents one
// complete window, or an equal part of the weekly total. A positive fraction always leaves ink.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'
import { cells, wrapped } from './copy'
import { controls, tiles, type Part, type Tile, type Tone } from './glance'
import { C } from './logic'
import type { Act, BandInput, Do, Facts, Row } from './view'

type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>
export type BandSite = { bodyColumns: number; maxRows: number; working: boolean; beneath: boolean }

export function cellBar(els: Els) {
  const { Text } = els
  return (fraction: number, width: number, color: string, rule = false) => {
    if (rule) return <Text color={C.track}>{'─'.repeat(width)}</Text>
    const eighths = fraction > 0 ? Math.max(1, Math.round(Math.min(1, fraction) * width * 8)) : 0
    const fill = '█'.repeat(Math.floor(eighths / 8)) + ' ▏▎▍▌▋▊▉'[eighths % 8]!.trim()
    return <Text><Text color={color}>{fill}</Text><Text color={C.track}>{'━'.repeat(Math.max(0, width - fill.length))}</Text></Text>
  }
}

function pieces(els: Els, parts: Part[], width: number) {
  const { Box, Text } = els
  const bar = cellBar(els)
  const count = Math.max(1, Math.min(parts.length, Math.floor((width + 1) / 2)))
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

export function terminalBand(els: Els, i: BandInput, f: Facts, act: Do, site: BandSite, below: RenderElement): RenderElement {
  const { Box, Text, Button } = els
  const { t } = f
  const width = Math.max(20, site.bodyColumns - 1)
  const dim = (s: string) => <Text color={C.dim}>{s}</Text>
  const figure = (s: string, tone: Tone) => (
    <Text bold color={tone === 'green' ? C.fg : C[tone]} backgroundColor={tone === 'yellow' ? C.row : undefined}>{s}</Text>
  )
  const link = (a: Act) => a.run
    ? <Button key={a.key} label={a.label} plain onPress={a.run} />
    : <Text key={a.key} color={C.dim}>{a.label}</Text>
  const actions = (list: Act[]) => <Box columnGap={1} flexWrap="wrap" justifyContent="space-between">{list.map(link)}</Box>
  const line = (s: string, room: number, ink = C.dim) => wrapped(s, room).map((x, n) => <Text key={String(n)} color={ink}>{x}</Text>)

  function notice(row: Row) {
    const buttons = [...row.acts, ...(row.close ? [row.close] : [])]
    const mark = row.tone === 'warn' ? '! ' : row.tone === 'ask' ? '? ' : '· '
    const markTone = row.tone === 'warn' ? i.snap?.stop?.qualified ? C.red : C.yellow : C.aqua
    const menu = row.key === 'ask' && i.ui.confirm === 'switch'
    const ask = row.tone === 'ask' || row.key === 'extra'
    const room = width - 4
    const text = [row.title, row.detail].filter(Boolean).join(' · ')
    const inline = !ask && !row.busy && cells(text) + sizeOf(buttons) + buttons.length + 3 <= room
    const message = inline ? text : row.title
    const press = (a: Act) => a.run
      ? <Button key={a.key} label={a.label} variant={a.main ? 'primary' : undefined} onPress={a.run} />
      : <Text key={a.key} color={C.fg}>{a.label}</Text>
    return (
      <Box key={row.key} width={width} paddingX={1} backgroundColor={C.row} flexDirection="column">
        <Box justifyContent="space-between" gap={1}>
          <Box flexDirection="column">
            {wrapped(message, room).map((text, n) => (
              <Text key={String(n)} color={C.fg}>{n ? '  ' : <Text bold color={markTone}>{mark}</Text>}{text}</Text>
            ))}
          </Box>
          {inline ? <Box gap={2}>{buttons.map(link)}</Box> : null}
        </Box>
        {!inline && row.detail ? <Box paddingLeft={2} flexDirection="column">{line(row.detail, room, C.fg)}</Box> : null}
        {row.busy ? dim(t('working…')) : null}
        {!inline && buttons.length ? (
          <Box paddingLeft={2} flexDirection={menu ? 'column' : 'row'} columnGap={2} flexWrap="wrap" alignItems="flex-start">
            {buttons.map(a => a.parts && a.run
              ? <Box key={a.key} columnGap={2} flexWrap="wrap">{press({ ...a, label: a.parts[0] })}<Text color={C.fg}>{a.parts[1]}</Text></Box>
              : ask ? press(a) : link(a))}
          </Box>
        ) : null}
      </Box>
    )
  }
  const notices = [f.top, f.under, f.extra].filter((r): r is Row => !!r).map(notice)
  const content = tiles(i, f)
  const one = width >= (f.locale === 'ru' ? 26 : f.locale === 'en' ? 22 : 19) * (content.length + 1)
  const room = site.maxRows - notices.length
  const view = i.ui.viewTurn === i.ui.turns ? i.ui.viewOverride : ''
  const columns = one ? content.length + 1 : content.length === 6 && width >= 68 ? 4 : 3
  const rowsNeeded = 3 * Math.ceil((content.length + 1) / columns)
  const folded = f.empty || view === 'line' || (!view && site.beneath) || room < rowsNeeded || width < 51
  const buttons = controls(i, f, act, folded, false)
  if (folded) {
    const pool = content.find(x => x.key === 'all')
    const quotas = content.filter(x => !['ctx', 'cache', 'all'].includes(x.key))
    const context = content.find(x => x.key === 'ctx')!
    const cache = content.find(x => x.key === 'cache')!
    const read = (x: Tile) => <Box key={x.key} gap={1}>{dim(x.label)}{figure(x.value, x.tone)}</Box>
    const compact = controls(i, f, act, true, false, true)
    const canExpand = width >= 51 && room >= rowsNeeded
    const keys = compact.filter(a => a.key !== 'view-cards' || canExpand)
    const identity = <Text key="who" bold color={C.fg}>{f.account}</Text>
    const model = <Text key="model" color={f.route ? C.aqua : C.dim}>{context.compact}</Text>
    const primary = <Box key="actions" gap={1} flexWrap="wrap">{keys.map(link)}</Box>
    const group = (key: string, kids: RenderChildren[]) => (
      <Box key={key} width={width} columnGap={2} flexWrap="wrap" justifyContent="space-between">{kids}</Box>
    )
    const lines: RenderChildren[] = []
    if (room <= 1 && !f.empty) {
      // A host with a single row has no space to expand. Keep the limiting window
      // and reserve the last cells for the actions and the next account.
      const lead = quotas.find(x => x.key === 'limit') ?? quotas.reduce((a, b) => (a.parts[0]?.fill ?? 2) <= (b.parts[0]?.fill ?? 2) ? a : b)
      let left = width - cells(f.account) - cells(lead.label + ' ' + lead.value) - sizeOf(keys) - 4
      const tail: RenderChildren[] = []
      if (pool && pool.parts.length) {
        const count = Math.max(7, 2 * pool.parts.length - 1)
        if (left >= count + 3) {
          const named = left >= count + 3 + cells(pool.caption)
          tail.push(<Box key="all" gap={1}>{pieces(els, pool.parts, count)}{named ? dim(pool.caption) : null}</Box>)
          left -= count + 3 + (named ? cells(pool.caption) : 0)
        }
      }
      for (const x of quotas) {
        const need = cells(x.label + x.value) + 3
        if (x !== lead && left >= need) { tail.unshift(read(x)); left -= need }
      }
      lines.push(group('short', [identity, read(lead), ...tail, primary]))
    } else {
      lines.push(group('balance', [identity, ...(!f.empty ? quotas.map(read) : []), primary]))
      if (!f.empty) {
        const tail: RenderChildren[] = [model]
        const size = pool ? Math.max(7, Math.min(19, pool.parts.length * 3 - 1)) : 0
        const poolWidth = pool ? cells(pool.short! + pool.caption) + size + 4 : 0
        const details = cells(context.label + context.value + cache.label + cache.value) + 6
        const spare = width - cells(context.compact!) - poolWidth
        if (spare >= details) tail.push(read(context), read(cache))
        const showSum = pool && spare - (spare >= details ? details : 0) >= cells(pool.value) + 1
        if (pool) tail.push(
          <Box key="all" gap={1} flexWrap="wrap">
            {dim(pool.short!)}{showSum ? figure(pool.value, pool.tone) : null}
            {pieces(els, pool.parts, size)}{dim(pool.caption)}
          </Box>,
        )
        lines.push(group('status', tail))
      }
    }
    return <Box flexDirection="column">{notices}{lines}{below}</Box>
  }

  function account(w: number) {
    const inner = w - 2
    const controlsHere = sizeOf(buttons) > inner ? controls(i, f, act, false, false, true) : buttons
    const back = controlsHere.filter(a => a.key === 'unroute')
    const rest = controlsHere.filter(a => a.key !== 'unroute')
    return (
      <Box key="account" width={w} paddingX={1} flexDirection="column" backgroundColor={C.tile}>
        <Box justifyContent="space-between" gap={1} flexWrap="wrap">
          {dim(t('Account'))}<Text bold color={C.fg}>{f.account}</Text>
        </Box>
        <Box columnGap={1} justifyContent="space-between" flexWrap="wrap">{dim(f.note || ' ')}{back.map(link)}</Box>
        {actions(rest)}
      </Box>
    )
  }

  function tile(x: Tile, w: number, track: number) {
    const inner = w - 2
    const compact = x.value.replace(' / ', '/')
    const label = x.short && cells(x.label + ' ' + compact) > inner ? x.short : x.label
    const value = cells(label + ' ' + x.value) > inner ? x.key === 'cache' ? compact.replace(/ (?=\d)/, '') : compact : x.value
    const shorter = x.compact ?? x.caption
    const caption = cells(x.caption) <= inner ? x.caption : x.key === 'ctx' && cells(shorter) > inner
      ? shorter.replace(' · ', ' ') : shorter
    // Break a long date at a space before splitting a two-character word such as 重設.
    const lines = cells(caption) <= inner ? [caption] : caption.split(' · ').flatMap(part => {
      const last = part.lastIndexOf(' ')
      if (cells(part) > inner && last > 0 && cells(part.slice(0, last)) <= inner && cells(part.slice(last + 1)) <= inner)
        return [part.slice(0, last), part.slice(last + 1)]
      return wrapped(part, inner)
    })
    return (
      <Box key={x.key} width={w} paddingX={1} flexDirection="column" backgroundColor={C.tile}>
        <Box justifyContent="space-between" columnGap={1} flexWrap="wrap">
          {dim(label)}{figure(value, x.tone)}
        </Box>
        {x.parts.length ? pieces(els, x.parts, x.key === 'all' ? inner : track) : dim(' ')}
        {lines.map((part, n) => <Text key={String(n)} color={C.dim}>{part || ' '}</Text>)}
      </Box>
    )
  }

  const items = [null, ...content]
  const rows: RenderChildren[] = []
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
      full[0] = Math.min(19, Math.max(17, width - 39))
      full[1] = width - 22 - full[0]
      full[2] = 20
    }
  }
  if (one && columns === 6 && floor < 20) {
    full.splice(0, 6, 19, 17, 17, 20, width - 98, 20)
  }
  const track = Math.min(...full) - 2
  for (let index = 0; index < items.length; index += columns) {
    const row = items.slice(index, index + columns)
    const widths = row.length === columns ? full : row.map((_, n) =>
      Math.floor((n + 1) * (width + 1) / row.length) - Math.floor(n * (width + 1) / row.length) - 1)
    rows.push(
      <Box key={`row-${index}`} gap={1}>
        {row.map((x, n) => x ? tile(x, widths[n]!, track) : account(widths[n]!))}
      </Box>,
    )
  }
  return <Box flexDirection="column">{notices}<Box flexDirection="column" gap={room >= rowsNeeded + rows.length - 1 ? 1 : 0}>{rows}</Box>{below}</Box>
}
