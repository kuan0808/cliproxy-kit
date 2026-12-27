// The band in the desktop app. Its text is set in a proportional font and its widths are CSS
// lengths: cards share the width and wrap, meters are rings and bars of real length, colors are
// the app's theme names (light or dark alike), and controls are its native buttons. Characters are
// counted only to tell what surely fits: as terminal cells they take no less than they do here.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'

import { DESK, fmtDuration, fmtTokens } from './logic'
import { cells, clausesOf, duration, linesOf } from './copy'
import { compactBand } from './compact'
import type { BarOf } from './pane'
import { cacheCaption, foldedAct, usedFigure, usedPercent, meterCaption, type Act, type BandInput, type Do, type Facts, type Meter, type Row } from './view'

type Els = Pick<Elements['desktop'], 'Box' | 'Text' | 'Button' | 'Svg'>

/**
 * Ring and sign colors. An SVG is drawn as an image, which sees none of the theme's colors, so
 * these read on light and dark alike; `ink` is a neutral gray, for tracks and signs.
 */
const RING = { green: '#30a46c', yellow: '#e2a336', orange: '#ef7a33', red: '#e5484d', brand: '#d97757', ink: '#8b8b8b' }

const ringTone = (remaining: number) => remaining < 10 ? RING.red : remaining < 25 ? RING.orange : remaining < 50 ? RING.yellow : RING.green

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
  const gap = parts.length > 1 ? stroke * 1.6 : 0
  const seg = round / parts.length - gap
  const arcs = parts.map((p, k) => {
    const turn = -90 + (360 * k) / parts.length + (gap / 2 / round) * 360
    const at = `transform="rotate(${n2(turn)} ${mid} ${mid})"`
    const track = `<circle cx="${mid}" cy="${mid}" r="${n2(r)}" fill="none" stroke="${RING.ink}" stroke-opacity="0.3" stroke-width="${stroke}" stroke-dasharray="${n2(seg)} ${n2(round)}" ${at}/>`
    const len = seg * Math.max(0, Math.min(1, p.fill))
    const fill = len > 0
      ? `<circle cx="${mid}" cy="${mid}" r="${n2(r)}" fill="none" stroke="${p.color}" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${n2(Math.max(len, 0.01))} ${n2(round)}" ${at}/>`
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
    ? `<path d="M8 2.2 14.2 13H1.8z" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.5v3" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.2" r=".85" fill="${color}"/>`
    : tone === 'ask'
      ? `<circle cx="8" cy="8" r="6.3" fill="none" stroke="${color}" stroke-width="1.5"/><path d="M6.2 6.3a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.6-.8 1.1v.4" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.4" r=".85" fill="${color}"/>`
      : `<circle cx="8" cy="8" r="6.3" fill="none" stroke="${color}" stroke-width="1.5"/><path d="M8 7.3v3.6" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="5.2" r=".85" fill="${color}"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">${body}</svg>`
}

export type DeskSite = { bodyColumns: number; working: boolean; beneath: boolean }

export function desktopBand(els: Els, i: BandInput, f: Facts, act: Do, site: DeskSite, below: RenderElement): RenderElement {
  const { Box, Text, Button, Svg } = els
  const { ui } = i
  const { t } = f
  // Cards while Claude waits and one strip while it works, unless the reader chose otherwise for
  // this stretch, as in the terminal.
  const phase = site.working ? 'working' : 'idle'
  const chosen = ui.viewPhase === phase && ui.viewTurn === ui.turns ? ui.viewOverride : ''
  const strip = chosen === 'line' || (!chosen && (site.working || site.beneath || site.bodyColumns < 54))
  const setView = (view: 'cards' | 'line') => act.ui({ viewOverride: view, viewPhase: phase, viewTurn: ui.turns })

  const button = (a: Act, main = a.main) => a.run
    ? <Button key={a.key} label={labelOf(a)} variant={main ? 'primary' : undefined} onPress={a.run} />
    : <Text key={a.key} color={MUTED}>{a.label}</Text>
  // Folding to one line and back, as the band's own control: worded for the desktop.
  const collapse: Act = { key: 'view-line', label: t('collapse'), run: () => setView('line') }
  const expand: Act = { key: 'view-cards', label: t('expand'), run: () => setView('cards') }
  // What lies beneath goes outside the band's own column: the engine's slot, drawn by the app even
  // when the engine has nothing to show, would otherwise take the column's gap and set the band off
  // centre. Another mod's drawing keeps a gap above it.
  const frame = (key: string, children: RenderChildren[]) => (
    <Box flexDirection="column">
      <Box key={key} flexDirection="column" gap={1}>{children}</Box>
      {site.beneath ? <Box key="beneath" marginTop={1}>{below}</Box> : below}
    </Box>
  )
  const c = f.cache
  const cold = c.state === 'cold'
  // What a meter reads as: used, with the colour of what is left.
  const usedPct = (m: Meter) => `${usedPercent(m.remaining)}%${m.stale ? '~' : ''}`
  const cacheWord = f.isCodex
    ? c.rate == null ? cap(t('waiting')) : `${cap(t('hit'))} ${Math.round(c.rate * 100)}%`
    : c.state === 'unknown' ? cap(t('waiting')) : cap(t(c.state))
  const cacheText = f.isCodex
    ? c.rate == null ? DESK.dim : DESK.fg
    : c.state === 'warm' ? DESK.green : c.state === 'expiring' ? DESK.yellow : cold ? DESK.red : DESK.dim
  const cacheRing = f.isCodex
    ? { fill: c.rate ?? 0, color: ringTone((c.rate ?? 0) * 100) }
    : { fill: c.frac, color: c.state === 'expiring' ? RING.yellow : RING.green }

  // -- the rows above the band --
  const top = [f.top, f.under, f.extra].flatMap(row => row ? [rowCard(els, row, site.bodyColumns, t('working…'))] : [])

  if (f.empty || strip && f.compact) {
    return frame('band', [...top, compactBand(els, f, site.bodyColumns, true, f.empty ? undefined : expand)])
  }

  if (strip) {
    // One line: who and what, a small ring per meter, the way into the cards.
    const mini = (key: string, label: string, ringSvg: string, value: string, tone: string, tail = '', alt = label) => (
      <Box key={`meter-${key}`} gap={1} alignItems="center">
        <Svg source={ringSvg} alt={`${alt}: ${value}`} width={15} height={15} />
        <Text color={MUTED}>{label}</Text>
        <Text bold color={tone}>{value}</Text>
        {tail ? <Text color={MUTED}>{tail}</Text> : null}
      </Box>
    )
    // Reset times only where the line has room for them.
    const roomy = site.bodyColumns >= 140
    const meters: RenderChildren[] = []
    if (f.ctx) meters.push(mini('ctx', t('ctx'), ring(15, [{ fill: 1 - f.ctx.left / 100, color: ringTone(f.ctx.left) }]), `${Math.round(100 - f.ctx.left)}%`, DESK.fg, '', `${t('Context')} ${t('used')}`))
    for (const { key, short, meter: m } of f.quota) {
      if (m) meters.push(mini(key, short, ring(15, [{ fill: 1 - m.remaining / 100, color: m.stale ? RING.ink : ringTone(m.remaining) }]), usedPct(m), DESK.fg, roomy ? duration(m.reset, f.locale) : '', `${m.label} ${t('quota')} ${t('used')}`))
    }
    meters.push(mini('cache', t('cache'), ring(15, [cacheRing]),
      f.isCodex ? cacheWord : c.state === 'unknown' ? '—' : cold ? t('cold') : duration(fmtDuration(c.leftMs), f.locale), cacheText, '', t('Cache')))
    return frame('band', [
        ...top,
        <Box key="strip" alignItems="center" justifyContent="space-between" columnGap={2} paddingX={1}>
          <Box key="meters" alignItems="center" columnGap={roomy ? 3 : 2} flexWrap="wrap" flexShrink={1} minWidth={0}>
            <Box key="who" gap={1} alignItems="center">
              <Svg source={avatar(18, f.account)} alt={`${t('Account')} ${f.account}`} width={18} height={18} />
              <Text bold>{f.account}</Text>
              <Text color={f.route ? DESK.aqua : MUTED}>{f.route ? `→ ${f.route}` : `${f.modelName}${f.effort ? ` · ${f.effort}` : ''}`}</Text>
            </Box>
            {meters}
          </Box>
          <Box key="controls" columnGap={1} alignItems="center" flexShrink={0}>
            {f.controls.switch ? button(f.controls.switch, false) : null}
            {button(expand, false)}
          </Box>
        </Box>,
    ])
  }

  // -- cards: who and the controls, then a ring per meter --
  // Six in a row, else rows of three or two, so the cards of every row line up; each shares its
  // row evenly.
  const MIN = 26
  const count = f.quota.length + (f.proxied ? 4 : 3)
  const per = [count, 3, 2, 1].find(n => site.bodyColumns >= n * MIN + n - 1 && (n !== 3 || count % 3 === 0 || count % 2 === 1)) ?? 1
  const odd = count % per !== 0
  // Beside a mark a card has its share of the row, less about 10 columns: the mark, the gap after
  // it, the border and the padding. Words too long for that break only between their parts:
  // Chinese would wrap inside a word.
  const roomOf = (across: number) => Math.floor((site.bodyColumns - across + 1) / across) - 10
  const folded = (text: string, across = per) => linesOf(text.split(' · '), roomOf(across)).flatMap(line => clausesOf(line, roomOf(across)))
  const accountAcross = odd && per !== 3 ? 1 : per
  const card = (key: string, children: RenderChildren[]) => (
    <Box key={key} borderStyle="round" flexGrow={1} width={0} minWidth={0} alignItems="center" gap={2}>
      {children}
    </Box>
  )
  const gauge = (key: string, label: string, ringSvg: string, alt: string, value: RenderChildren, caption: string) => card(key, [
    <Svg key="ring" source={ringSvg} alt={alt} width={40} height={40} />,
    <Box key="words" flexDirection="column" flexGrow={1} minWidth={0}>
      <Text color={MUTED}>{label}</Text>
      {value}
      {folded(caption).map((line, n) => <Text key={`caption-${n}`}>{line}</Text>)}
    </Box>,
  ])
  const usedText = (m: Meter | undefined) => m
    ? <Text bold>{usedFigure(m.remaining, t)}</Text>
    : <Text bold color={MUTED}>—</Text>
  const meterRing = (m: Meter | undefined) => ring(40, [{ fill: m ? 1 - m.remaining / 100 : 0, color: m?.stale ? RING.ink : ringTone(m?.remaining ?? 100) }])

  const model = f.route ? `→ ${f.route}` : [f.modelName, f.effort].filter(Boolean).join(' · ')
  // Read as the gauges are: a mark as large as their rings, centred beside three lines, the account,
  // its plan (or how it signs in) and the model, all of which show whole. The session's controls go
  // on a row along the card's foot, folding the band at its end; what is above the row takes the
  // rest of the card, centred, as when the card stands tall beside two rows of gauges.
  const session = [f.controls.unroute, f.controls.switch, f.controls.quota].filter((a): a is Act => Boolean(a))
  const accountCard = () => (
    <Box key="account" borderStyle="round" flexGrow={1} width={0} minWidth={0} flexDirection="column" gap={1}>
      <Box key="who" flexGrow={1} gap={2} alignItems="center">
        <Svg source={avatar(40, f.acct?.cred?.label ?? f.account)} alt={`${t('Account')} ${f.account}`} width={40} height={40} />
        <Box flexDirection="column" minWidth={0} flexGrow={1}>
          {folded(f.account, accountAcross).map((line, n) => <Text key={`account-${n}`} bold>{line}</Text>)}
          {clausesOf(f.note || ' ', roomOf(accountAcross)).map((line, n) => <Text key={`note-${n}`} color={MUTED}>{line}</Text>)}
          <Text color={f.route ? DESK.aqua : MUTED}>{model}</Text>
        </Box>
      </Box>
      <Box key="controls" columnGap={1} rowGap={1} flexWrap="wrap" alignItems="center" justifyContent="space-between">
        <Box key="session" columnGap={1} rowGap={1} flexWrap="wrap" alignItems="center">{session.map(a => button(a, false))}</Box>
        {button(collapse, false)}
      </Box>
    </Box>
  )
  const gauges: RenderChildren[] = []
  for (const { key, label, meter: m, missing } of f.quota) {
    const name = m?.label ?? label
    if (key === 'fable' && !m) {
      gauges.push(card(key, [
        <Box flexDirection="column" minWidth={0}>
          <Text color={MUTED}>{name}</Text>
          <Text color={MUTED}>{missing}</Text>
        </Box>,
      ]))
    } else {
      gauges.push(gauge(key, name, meterRing(m), `${name} · ${m ? `${usedPct(m)} ${t('used')}` : t('No reading yet')}`, usedText(m), m ? meterCaption(m, f.locale) : missing))
    }
  }
  const ctx = f.ctx
  gauges.push(gauge('ctx', t('Context'),
    ring(40, [{ fill: ctx ? 1 - ctx.left / 100 : 0, color: ringTone(ctx?.left ?? 100) }]),
    `${t('Context')} · ${ctx ? `${Math.round(100 - ctx.left)}% ${t('used')}` : t('No reading yet')}`,
    ctx
      ? <Text bold>{usedFigure(ctx.left, t)}</Text>
      : <Text bold color={MUTED}>—</Text>,
    ctx ? `${fmtTokens(ctx.used, f.locale)}${f.locale && f.locale !== 'en' ? ' / ' : ' of '}${fmtTokens(ctx.window, f.locale)}` : t('after the first reply')))
  gauges.push(gauge('cache', t('Cache'), ring(40, [cacheRing]), `${t('Cache')} · ${cacheWord}`,
    <Text bold color={cacheText}>{cacheWord}</Text>,
    cacheCaption(f)))
  // The proxy's accounts, which a direct login has none of.
  const pool = f.pool
  if (f.proxied) gauges.push(gauge('all', pool?.left != null ? t('Weekly mean') : t('Accounts'),
    ring(40, pool && pool.parts.length ? pool.parts.map(p => ({ fill: p === null ? 0 : 1 - p / 100, color: p === null ? RING.ink : ringTone(p) })) : [{ fill: 0, color: RING.green }]),
    `${t('Accounts')} · ${pool?.left == null ? pool?.limited ? pool.caption : t('No reading yet') : `${usedPercent(pool.left)}% ${t('used')}`}`,
    pool?.left != null
      ? <Text bold>{usedFigure(pool.left, t)}</Text>
      : <Text bold color={MUTED}>—</Text>,
    pool?.caption ?? t('No reading yet')))

  // Every card sits in a slot of one width, so the columns of every row line up: all in one row
  // where they fit, else rows of three or two. With a card too many for full rows (a direct login
  // has five), the account card takes the odd space: tall beside two rows of gauges, or a row of
  // its own above them. No slot is left empty.
  const slot = (key: string, card: RenderChildren, grow = 1) => <Box key={key} flexGrow={grow} width={0} minWidth={0}>{card}</Box>
  const rows = (cards: RenderChildren[], size: number) => {
    const out: RenderChildren[] = []
    for (let k = 0; k < cards.length; k += size) {
      out.push(<Box key={`row-${k}`} gap={1}>{cards.slice(k, k + size).map((c, j) => slot(`slot-${k + j}`, c))}</Box>)
    }
    return out
  }
  const grid = !odd
    ? rows([accountCard(), ...gauges], per)
    : per === 3
      ? [
        <Box key="bento" gap={1}>
          {slot('slot-account', accountCard())}
          <Box key="gauges" flexGrow={2} width={0} minWidth={0} flexDirection="column" gap={1}>{rows(gauges, 2)}</Box>
        </Box>,
      ]
      : [<Box key="row-account" gap={1}>{slot('slot-account', accountCard())}</Box>, ...rows(gauges, per)]
  return frame('band', [...top, <Box key="cards" flexDirection="column" gap={1}>{grid}</Box>])
}

/**
 * A row above the band as a card: its sign, its words, its controls, a close control for alerts.
 * A row with a short form draws it when the whole row would not fit `columns` on one line.
 */
function rowCard(els: Els, row: Row, columns: number, working: string): RenderElement {
  const { Box, Text, Button, Svg } = els
  const border = row.tone === 'warn' ? DESK.orange : row.tone === 'ask' ? DESK.aqua : undefined
  // The sign, the border and the padding take about 6 columns; a button its label and 5.
  const controls = row.busy ? cells(working) + 2
    : [...row.acts, ...(row.close ? [row.close] : [])].reduce((n, a) => n + cells(a.label) + 5, 0)
  const full = row.detail ? `${row.title} ${row.detail}` : row.title
  if (row.wrap || row.key === 'extra' || row.key === 'ask') {
    const stack = columns < 80 || controls > columns / 2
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
          <Box gap={1} flexWrap="wrap" justifyContent="flex-end">
            {[...row.acts, ...(row.close ? [row.close] : [])].map(a => {
              if (!a.run) return <Text key={a.key} color={MUTED}>{a.label}</Text>
              // The card's border and padding and the button's own take about 10 columns.
              const parts = foldedAct(a, columns - 10)
              if (!parts) return <Button key={a.key} label={labelOf(a)} onPress={a.run} />
              return (
                <Box key={`${a.key}-row`} width="100%" flexDirection="column" alignItems="flex-start">
                  <Button key={a.key} label={parts[0]} onPress={a.run} />
                  <Box paddingX={1}><Text color={MUTED}>{parts[1]}</Text></Box>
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
    const pct = usedPercent((1 - Math.max(0, Math.min(1, fill))) * 100)
    return (
      <Box width={cells} height={0.4} backgroundColor={DESK.track} borderStyle="round" borderColor={DESK.track} padding={0} overflow="hidden">
        {pct > 0 ? <Box width={`${pct}%`} height="100%" backgroundColor={color} /> : null}
      </Box>
    )
  }
}
