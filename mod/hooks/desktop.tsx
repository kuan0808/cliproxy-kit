// The band in the desktop app. Its text is set in a proportional font and its widths are CSS
// lengths: cards share the width and wrap, meters are rings and bars of real length, colors are
// the app's theme names (light or dark alike), and controls are its native buttons. Characters are
// counted only to tell what surely fits: as terminal cells they take no less than they do here.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'

import { DESK, fmtTokens } from './logic'
import { cells, linesOf } from './copy'
import { modelTitle } from './phrases'
import { controls, foldedReadings, modelLine, tiles, type Tile } from './glance'
import type { BarOf } from './pane'
import { foldedAct, type Act, type BandInput, type Do, type Facts, type Row } from './view'

type Els = Pick<Elements['desktop'], 'Box' | 'Text' | 'Button' | 'Svg'>

/**
 * Ring and sign colors. An SVG is drawn as an image, which sees none of the theme's colors, so
 * these read on light and dark alike; `ink` is a neutral gray, for tracks and signs.
 */
const RING = { green: '#279465', yellow: '#ba741f', orange: '#bf6c25', red: '#d74a40', brand: '#b15a3d', ink: '#8b8b8b', fg: '#85847e', dim: '#97958d' }

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
/** Labels and captions: the theme's muted text, a step below the secondary text of `dimColor`. */
const MUTED = 'subtle'
const n2 = (x: number) => Number(x.toFixed(2))
/** A control's label as a desktop button reads: a word capitalized, a name as written. */
const labelOf = (a: Act) => (a.name ? a.label : cap(a.label))

/** A ring gauge: arcs of a circle `size` px across, one per part, each drawn to its own fill (0 to 1). */
function ring(size: number, parts: { fill: number; color: string }[]): string {
  const stroke = size >= 30 ? 4 : 2.5
  const r = (size - stroke) / 2
  const mid = size / 2
  const round = 2 * Math.PI * r
  // Between the arcs of several parts, a gap as wide as the stroke.
  const gap = parts.length > 1 ? Math.min(stroke * 1.6, round / parts.length / 4) : 0
  const seg = round / parts.length - gap
  const arcs = parts.map((p, k) => {
    const turn = -90 + (360 * k) / parts.length + (gap / 2 / round) * 360
    const at = `transform="rotate(${n2(turn)} ${mid} ${mid})"`
    const track = `<circle cx="${mid}" cy="${mid}" r="${n2(r)}" fill="none" stroke="${RING.ink}" stroke-opacity="0.3" stroke-width="${stroke}" stroke-dasharray="${n2(seg)} ${n2(round)}" ${at}/>`
    const len = seg * Math.max(0, Math.min(1, p.fill))
    const fill = len > 0
      ? `<circle cx="${mid}" cy="${mid}" r="${n2(r)}" fill="none" stroke="${p.color}" stroke-width="${stroke}" stroke-linecap="butt" stroke-dasharray="${n2(Math.max(len, 0.01))} ${n2(round)}" ${at}/>`
      : ''
    return track + fill
  }).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${arcs}</svg>`
}

/** The account's mark: its first letter on the brand color. */
function avatar(size: number, label: string): string {
  // As the label writes it: d••• is not D•••.
  const letter = ([...label.replace(/[^\p{L}\p{N}]/gu, '')][0] ?? '?').replace(/[<&>"]/g, '')
  const mid = size / 2
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><circle cx="${mid}" cy="${mid}" r="${mid}" fill="${RING.brand}"/><text x="${mid}" y="${n2(mid + size * 0.18)}" text-anchor="middle" font-size="${n2(size * 0.52)}" font-weight="600" fill="#fff">${letter}</text></svg>`
}

/** The row's sign: a triangle for a warning, a question mark for a question, an i for the rest. */
function sign(tone: Row['tone']): string {
  const color = tone === 'warn' ? RING.orange : RING.ink
  const body = tone === 'warn'
    ? `<path d="M8 2.2 14.2 13H1.8z" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.5v3" stroke="${color}" stroke-width="1.5" stroke-linecap="butt"/><circle cx="8" cy="11.2" r=".85" fill="${color}"/>`
    : tone === 'ask'
      ? `<circle cx="8" cy="8" r="6.3" fill="none" stroke="${color}" stroke-width="1.5"/><path d="M6.2 6.3a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.6-.8 1.1v.4" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="butt"/><circle cx="8" cy="11.4" r=".85" fill="${color}"/>`
      : `<circle cx="8" cy="8" r="6.3" fill="none" stroke="${color}" stroke-width="1.5"/><path d="M8 7.3v3.6" stroke="${color}" stroke-width="1.5" stroke-linecap="butt"/><circle cx="8" cy="5.2" r=".85" fill="${color}"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">${body}</svg>`
}

export type DeskSite = { bodyColumns: number; beneath: boolean }

export function desktopBand(els: Els, i: BandInput, f: Facts, act: Do, site: DeskSite, below: RenderElement): RenderElement {
  const { Box, Text, Button, Svg } = els
  const { t, ctx } = f
  const cols = site.bodyColumns
  const mode = i.ui.viewOverride
  const folded = f.empty || mode === 'line' || (!mode && (site.beneath || cols < 54))
  const notices = [f.top, f.under, f.extra].filter((r): r is Row => !!r)
    .map(r => rowCard(els, r, cols, t('working…')))
  const data = tiles(i, f)
  const { quotas, takeover } = foldedReadings(data, f)
  const short = folded && !!takeover && cols < 70
  const actions = controls(i, f, act, folded, true, short)
  const buttons = (
    <Box key="controls" columnGap={0.5} rowGap={0.5} flexWrap="wrap" alignItems="center">
      {actions.map(a => <Button key={a.key} label={labelOf(a)} onPress={a.run!} />)}
    </Box>
  )
  const detail = (s: string) => <Text size="footnote" color={MUTED}>{s}</Text>
  const gauge = (x: Tile, size: number) => {
    const parts = x.parts.map(p => ({ fill: p.fill ?? 0, color: RING[p.tone] }))
    if (!parts.length) parts.push({ fill: 0, color: RING.dim })
    return <Svg key="ring" source={ring(size, parts)} alt="" width={size} height={size} />
  }
  const value = (x: Tile) => <Text weight="semibold" tabular color={x.tone === 'dim' ? DESK.dim : DESK.fg}>{x.value}</Text>
  const card = (key: string, children: RenderChildren[]) => (
    <Box key={key} borderStyle="round" paddingX={1.5} paddingY={1} flexDirection="column" flexGrow={1} width={0} minWidth={0} justifyContent="center">
      {children}
    </Box>
  )
  const who = (
    <Box key="identity" alignItems="center" columnGap={1} minWidth={0}>
      <Svg source={avatar(folded ? 20 : 38, f.accountLabel)} alt={t('Account')} width={folded ? 20 : 38} height={folded ? 20 : 38} />
      <Box flexDirection={folded ? 'row' : 'column'} alignItems={folded ? 'center' : 'flex-start'} columnGap={1} minWidth={0} flexShrink={1}>
        <Text weight="semibold">{f.account}</Text>
        {f.note && (!folded || cols >= 70) ? detail(f.note) : null}
        {!folded ? <Text color={f.route ? DESK.aqua : DESK.fg}>{modelLine(f)}</Text> : null}
      </Box>
    </Box>
  )
  const content: RenderChildren[] = []
  if (folded) {
    const dated = cols >= 42 * quotas.length && !quotas.some(x => x.status)
    content.push(
      <Box key="session" columnGap={2} rowGap={0.5} alignItems="center" flexWrap="wrap">
        {who}
        <Text color={f.route ? DESK.aqua : DESK.dim}>{short ? modelTitle(f.model) : modelLine(f, cols < 70)}</Text>
        {takeover ? detail(takeover) : null}
        {buttons}
      </Box>,
    )
    if (!f.empty) content.push(
      <Box key="balances" columnGap={2} rowGap={0.5} alignItems="center" flexWrap="wrap">
        {quotas.map(x => (
          <Box key={x.key} gap={0.75} alignItems="center" flexWrap="wrap">
            {gauge(x, 18)}{detail(x.label)}{value(x)}
            {x.status || dated && x.caption ? detail(x.status || x.caption) : null}
          </Box>
        ))}
      </Box>,
    )
  } else {
    const cards = [card('account', [
      <Box key="session" flexDirection="column" gap={0.75}>{who}{buttons}</Box>,
    ])]
    for (const x of data) {
      const caption = x.key === 'ctx' && ctx
        ? fmtTokens(ctx.used, f.locale) + ' / ' + fmtTokens(ctx.window, f.locale)
        : x.key === 'ctx' ? t('after the first reply') : x.caption
      cards.push(card(x.key, [
        <Box key="reading" gap={1.5} alignItems="center">
          {gauge(x, 38)}
          <Box flexDirection="column" minWidth={0} flexShrink={1} gap={0.25}>
            {detail(x.label)}
            {value(x)}
            {caption ? detail(caption) : null}
          </Box>
        </Box>,
      ]))
    }
    const per = cols >= cards.length * 31 ? cards.length : cols >= 87 ? 3 : cols >= 56 ? 2 : 1
    const first = cards.length % per || per
    for (let k = 0; k < cards.length;) {
      const count = k === 0 ? first : per
      content.push(<Box key={`cards-${k}`} gap={1}>{cards.slice(k, k + count)}</Box>)
      k += count
    }
  }
  return (
    <Box flexDirection="column">
      <Box key="band" flexDirection="column" gap={1}>{notices}{content}</Box>
      {site.beneath ? <Box key="beneath" marginTop={1}>{below}</Box> : below}
    </Box>
  )
}

function rowCard(els: Els, row: Row, columns: number, working: string): RenderElement {
  const { Box, Text, Button, Svg } = els
  const border = row.tone === 'warn' ? DESK.orange : row.tone === 'ask' ? DESK.aqua : undefined
  // The sign, the border and the padding take about 6 columns; a button its label and 5.
  const controls = row.busy ? cells(working) + 2
    : [...row.acts, ...(row.close ? [row.close] : [])].reduce((n, a) => n + cells(a.label) + 5, 0)
  const full = row.detail ? `${row.title} ${row.detail}` : row.title
  if (row.wrap || row.key === 'extra' || row.key === 'ask') {
    const menu = row.acts.some(a => a.parts || /^(not-|prov-|model-)/.test(a.key))
    const stack = menu || row.wrap || columns < 80 || controls > columns / 2
    return (
      <Box key={row.key} borderStyle="round" borderColor={border} gap={1} flexDirection={stack ? 'column' : 'row'} alignItems={stack ? 'stretch' : 'center'}>
        <Box gap={1} alignItems="center" flexGrow={1} flexShrink={1} minWidth={0}>
          <Svg source={sign(row.tone)} alt="" width={16} height={16} />
          <Box flexDirection="column" minWidth={0} flexShrink={1}>
            <Text bold>{row.key === 'ask' ? cap(row.title) : row.title}</Text>
            {row.detail ? <Text color={MUTED}>{row.detail}</Text> : null}
          </Box>
        </Box>
        {row.acts.length || row.close ? (
          <Box gap={1} flexDirection={menu ? 'column' : 'row'} flexWrap="wrap" alignItems="flex-start">
            {[...row.acts, ...(row.close ? [row.close] : [])].map(a => {
              if (!a.run) return <Text key={a.key} color={MUTED}>{a.label}</Text>
              // The card's border and padding and the button's own take about 10 columns.
              const parts = menu ? a.parts : foldedAct(a, columns - 10)
              if (!parts) return <Button key={a.key} label={labelOf(a)} variant={a.main ? 'primary' : undefined} onPress={a.run} />
              return (
                <Box key={`${a.key}-row`} width="100%" flexWrap="wrap" alignItems="center" gap={1}>
                  <Button key={a.key} label={parts[0]} variant="primary" onPress={a.run} />
                  <Box minWidth={0} flexShrink={1}><Text color={MUTED}>{parts[1]}</Text></Box>
                </Box>
              )
            })}
          </Box>
        ) : null}
      </Box>
    )
  }
  const short = row.short && 6 + cells(full) + controls > columns ? row.short : ''
  return (
    <Box key={row.key} borderStyle="round" borderColor={border} gap={2} alignItems="center" justifyContent="space-between">
      <Box key="words" gap={1} alignItems="center" flexGrow={1} flexShrink={1} minWidth={0}>
        <Svg source={sign(row.tone)} alt={''} width={16} height={16} />
        {short
          ? (
            <Box flexDirection="column" minWidth={0}>
              {linesOf(short.split(' · '), columns - 6 - controls).map((line, n) => <Text key={`short-${n}`} bold>{line}</Text>)}
            </Box>
          )
          : (
            <Text>
              <Text bold>{row.title}</Text>
              {row.detail ? <Text color={MUTED}>{` ${row.detail}`}</Text> : null}
            </Text>
          )}
      </Box>
      <Box key="acts" gap={1} alignItems="center" flexShrink={row.acts.length > 3 ? 1 : 0} flexWrap="wrap" justifyContent="flex-end">
        {row.busy ? <Text color={MUTED}>{cap(working)}</Text> : null}
        {row.busy ? null : row.acts.map(a => a.run
          ? <Button key={a.key} label={labelOf(a)} variant={a.main ? 'primary' : undefined} onPress={a.run} />
          : <Text key={a.key} color={MUTED}>{a.label}</Text>)}
        {row.busy || !row.close ? null
          : <Button key={row.close.key} label={cap(row.close.label)} role="dismiss" onPress={row.close.run!} />}
      </Box>
    </Box>
  )
}

/** A desktop meter: a rounded track of real length with its fill, or a hairline for a divider. */
export function lengthBar(els: Els): BarOf {
  const { Box } = els
  return (fill, cells, color, rule) => {
    if (rule) return <Box width="100%" height={0.06} backgroundColor={DESK.track} />
    // The host accepts only whole percentages. Keep a visible tip for any positive reading.
    const pct = fill > 0 ? Math.max(1, Math.round(Math.min(1, fill) * 100)) : 0
    return (
      <Box width={cells} height={0.4} backgroundColor={DESK.track} borderStyle="round" borderColor={DESK.track} padding={0} overflow="hidden">
        {pct > 0 ? <Box width={`${pct}%`} height="100%" backgroundColor={color} /> : null}
      </Box>
    )
  }
}
