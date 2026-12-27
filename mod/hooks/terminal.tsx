// The band in a terminal: character cells, so every width is counted.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'

import { C, barFill, fmtDuration, sev, spanOf, tiling } from './logic'
import { cells, clausesOf, duration, linesOf } from './copy'
import { compactBand } from './compact'
import type { BarOf } from './pane'
import { cacheCaption, foldedAct, meterCaption, usedPercent, type Act, type BandInput, type Do, type Facts, type Meter, type Row } from './view'

/** What both surfaces' tables have: all the terminal draws with. */
type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>

export type BandSite = { bodyColumns: number; maxRows: number; working: boolean; beneath: boolean }

export function terminalBand(els: Els, i: BandInput, f: Facts, act: Do, site: BandSite, below: RenderElement): RenderElement {
  const { Box, Text, Button } = els
  const { ui } = i
  const { t } = f
  // One column of air before the engine's own [-] at the top right.
  const rowWidth = Math.max(20, site.bodyColumns - 1)
  // One line while Claude works and cards while it waits, unless the reader chose otherwise
  // for this stretch; cards only where the terminal has room for them.
  const phase = site.working ? 'working' : 'idle'
  // A tile per quota window shown; a direct login has no proxy accounts, so no Accounts tile.
  const tilingIf = (working: boolean) => tiling(rowWidth, site.maxRows, working, f.quota.length, f.proxied)
  const roomy = tilingIf(false)
  const chosen = ui.viewPhase === phase && ui.viewTurn === ui.turns ? ui.viewOverride : ''
  const tiled = chosen === 'line' ? null : chosen === 'cards' ? roomy : tilingIf(site.working || site.beneath)
  const setView = (view: 'cards' | 'line') => act.ui({ viewOverride: view, viewPhase: phase, viewTurn: ui.turns })

  const dim = (t: string) => <Text color={C.dim}>{t}</Text>
  const bar = cellBar(els)
  // Every meter reads as used, as Claude's own /usage and the usage view do: a fresh session's
  // context and a new week start empty and fill. The colour still warns as what is left runs low.
  const pctText = (remaining: number, stale = false, mark = true) => (
    <Text bold color={stale ? C.dim : sev(remaining)}>{`${usedPercent(remaining)}%${mark && stale ? '~' : ''}`}</Text>
  )
  const usedFrac = (remaining: number) => (100 - remaining) / 100
  const usedBar = (remaining: number, cells: number, color: string) => bar(usedFrac(remaining), cells, color)
  // Controls read as words, not boxes: dim at rest, bright under the pointer or the focus.
  // No hotkey letters: they only work once the band has the keyboard (ctrl+x tab), so a letter
  // beside a control reads as a shortcut that does nothing. Main actions are bright.
  const link = (a: Act, main = a.main) => a.run
    ? <Button key={a.key} label={a.label} plain dimColor={!main} onPress={a.run} />
    : <Text key={a.key} color={C.dim}>{a.label}</Text>

  // -- the rows above the band: a question, a notice or an alert --
  const width = tiled ? spanOf(tiled.rows[0]!) : rowWidth
  const top: RenderChildren[] = []
  if (f.top) top.push(rowOf(els, f.top, width, t('working…')))
  if (f.under) top.push(rowOf(els, f.under, width, t('working…')))
  if (f.extra) top.push(rowOf(els, f.extra, width, t('working…')))

  const c = f.cache
  const cacheColor = f.isCodex ? sev((c.rate ?? 0) * 100) : c.state === 'expiring' ? C.yellow : c.state === 'cold' ? C.red : C.green
  const cacheFrac = f.isCodex ? c.rate ?? 0 : c.frac
  const ctxLeft = f.ctx?.left ?? null

  // -- one or two rows: while Claude works, or when the terminal is too narrow for tiles --
  if (f.empty || !tiled && f.compact) {
    const more = !f.empty && roomy ? { key: 'view-cards', label: t('more'), run: () => setView('cards') } : undefined
    return <Box flexDirection="column">{top}{compactBand(els, f, width, false, more)}{below}</Box>
  }

  if (!tiled) {
    // The width of a meter's figure, which shows what is used.
    const pctWidth = (remaining: number) => `${usedPercent(remaining)}%`.length
    const hit = c.rate == null ? '' : `${t('hit')} ${Math.round(c.rate * 100)}%`
    const cacheValue = f.isCodex ? (hit || '—') : c.state === 'unknown' ? '—' : c.state === 'cold' ? t('cold') : duration(fmtDuration(c.leftMs), f.locale)
    const cacheTone = f.isCodex ? (c.rate == null ? C.dim : sev(c.rate * 100)) : c.state === 'unknown' ? C.dim : cacheColor
    const effort = f.effort ? ` · ${f.effort}` : ''
    // `drop` orders what goes first when even the plainest row is too wide: higher goes first.
    type Slot = { width: number; node: RenderChildren; drop: number; model?: true }
    // label, a five-cell bar filled to `fill` (unless plain), the value, and an optional dim tail.
    // A quota meter fills with what is used; the cache's with what its tile's bar shows.
    const mini = (key: string, drop: number, label: string, fill: number, color: string, value: RenderChildren, valueWidth: number, bars: boolean, tail = ''): Slot => ({
      drop,
      width: cells(label) + 1 + (bars ? 6 : 0) + valueWidth + (tail ? cells(tail) + 1 : 0),
      node: <Box key={`meter-${key}`} gap={1}>{dim(label)}{bars ? bar(fill, 5, color) : null}{value}{tail ? dim(tail) : null}</Box>,
    })
    // Who and what: the account, then the model with its effort (or the route).
    const identity = (withEffort: boolean, divider: boolean): Slot[] => {
      const model = f.route ? `→ ${f.route}` : f.modelName
      const tail = f.route || !withEffort ? '' : effort
      return [
        { drop: 0, width: cells(f.account), node: <Text bold>{f.account}</Text> },
        {
          drop: 4,
          model: true,
          // A divider after the model is counted here and drawn only when something follows it.
          width: cells(model) + cells(tail) + (divider ? 4 : 0),
          node: <Text><Text color={f.route ? C.aqua : C.fg}>{model}</Text><Text color={C.dim}>{tail}</Text></Text>,
        },
      ]
    }
    // Of the week and Fable's own week, the one with more left goes first when both do not fit.
    const [weekly, fable] = (['week', 'fable'] as const).map(key => f.quota.find(q => q.key === key)?.meter)
    const looser = weekly && fable ? (fable.remaining < weekly.remaining ? 'week' : 'fable') : ''
    // The meters at a detail level: 0 everything, 1 without the pool and cache hit, 2 without
    // reset times, 4 without bars.
    const meters = (level: number): Slot[] => {
      const bars = level < 4
      const row: Slot[] = []
      if (ctxLeft != null) row.push(mini('ctx', 1, t('ctx'), usedFrac(ctxLeft), sev(ctxLeft), pctText(ctxLeft), pctWidth(ctxLeft), bars))
      for (const q of f.quota) {
        const m = q.meter
        if (!m) continue
        row.push(mini(q.key, q.key === 'five' ? 2 : q.key === looser ? 3.5 : 3, q.short, usedFrac(m.remaining), m.stale ? C.dim : sev(m.remaining), pctText(m.remaining, m.stale),
          pctWidth(m.remaining) + (m.stale ? 1 : 0), bars, level < 2 ? duration(m.reset, f.locale) : ''))
      }
      row.push(mini('cache', 5, t('cache'), cacheFrac, cacheTone, <Text bold color={cacheTone}>{cacheValue}</Text>, cells(cacheValue), bars,
        level < 1 && !f.isCodex && hit ? `· ${hit}` : ''))
      const pool = f.pool
      if (level < 1 && pool && pool.left !== null && pool.parts.length > 1) {
        row.push({ drop: 6, width: cells(t('all')) + 1 + pctWidth(pool.left) + (pool.stale ? 1 : 0), node: <Box key="meter-all" gap={1}>{dim(t('all'))}{pctText(pool.left, pool.stale)}</Box> })
      }
      return row
    }
    // The way into the switch menu, and the cards where the terminal has room for them: kept to
    // the last when space runs out.
    const controls: Slot[] = []
    if (f.controls.switch) controls.push({ drop: -1, width: cells(f.controls.switch.label), node: link(f.controls.switch, false) })
    if (roomy) controls.push({ drop: -1, width: cells(t('more')), node: link({ key: 'view-cards', label: t('more'), run: () => setView('cards') }, false) })
    // Keep room for a reading even when the action has a long translation.
    const budget = rowWidth - (rowWidth < 52 ? 0 : 4)
    const span = (row: Slot[]) => row.reduce((sum, s) => sum + s.width, 0) + (rowWidth < 52 ? 1 : 3) * (row.length - 1)
    // The richest level that fits (level 3 also drops the effort), then items by `drop`.
    const fit = (build: (level: number) => Slot[]) => {
      let level = 0
      let row = build(level)
      while (span(row) > budget && level < 4) row = build(++level)
      while (span(row) > budget && row.length > 1) {
        const worst = row.reduce((a, b) => (b.drop > a.drop ? b : a))
        row = row.filter(s => s !== worst)
      }
      return row
    }
    const withControls = (row: Slot[]) => [...row, ...controls]
    const full = withControls([...identity(true, true), ...meters(0)])
    // Everything on one row when it fits; else, given the height and nothing drawn beneath, who
    // and what on one row and the meters with full detail on a second; else one row that sheds
    // detail, leaving the rest of the band to what lies beneath.
    const lines: Slot[][] = span(full) <= budget
      ? [full]
      : !site.beneath && site.maxRows >= top.length + 2
        ? [fit(level => withControls(identity(level < 1, false))), fit(meters)]
        : [fit(level => withControls([...identity(level < 3, true), ...meters(level)]))]
    return (
      <Box flexDirection="column">
        {top}
        {lines.map((row, n) => (
          <Box key={`line-${n}`} paddingX={rowWidth < 52 ? 0 : 2} gap={rowWidth < 52 ? 1 : 3} width={rowWidth}>
            {row.map((s, k) => (s.model && lines.length === 1 && k < row.length - 1 ? <Box key="model" gap={3}>{s.node}{dim('│')}</Box> : s.node))}
          </Box>
        ))}
        {below}
      </Box>
    )
  }

  // -- tiles: this session, then its quota, context, cache and the account pool --
  const tws = tiled.rows.flat()
  const tiles: RenderChildren[] = []
  // A tile: label and value, a meter as wide as the tile's inside, a caption.
  const tile = (key: string, label: string, value: RenderChildren, meter: (cells: number) => RenderChildren, caption: RenderChildren) => {
    const w = tws[tiles.length]!
    return (
      <Box key={key} width={w} paddingX={2} flexDirection="column" backgroundColor={C.tile}>
        <Box justifyContent="space-between" gap={1}>
          <Text color={C.dim}>{label}</Text>
          <Box flexShrink={0}>{value}</Box>
        </Box>
        {meter(w - 4)}
        {caption}
      </Box>
    )
  }
  // A figure reads "64% used" where every quota tile has room for it beside its label ("Weekly
  // Fable" in a tile at its narrowest has not), else "64%" on every tile alike.
  const spelled = f.quota.every((q, k) => !q.meter
    || cells(q.meter.label) + 1 + cells(`${usedPercent(q.meter.remaining)}% ${t('used')}`) <= tws[1 + k]! - 4)
  const figure = (remaining: number, stale = false) => {
    const pct = pctText(remaining, stale, false)
    if (!spelled) return pct
    return t('used') === '已用' ? <Box gap={1}>{dim('已用')}{pct}</Box> : <Box gap={1}>{pct}{dim(t('used'))}</Box>
  }
  const used = (m: Meter | undefined) => m ? figure(m.remaining, m.stale) : dim('—')
  const meterBar = (m: Meter | undefined) => (cells: number) => m ? usedBar(m.remaining, cells, m.stale ? C.dim : sev(m.remaining)) : bar(0, cells, C.track)
  // What the next tile says, broken only between its parts where it is too narrow for one line.
  const folded = (text: string) => linesOf(text.split(' · '), tws[tiles.length]! - 4).flatMap(line => clausesOf(line, tws[tiles.length]! - 4))
  const caption = (text: string) => folded(text).map((line, n) => <Text key={`caption-${n}`} color={text.includes(t('stale')) ? C.fg : C.dim}>{line}</Text>)
  // A routed session's route goes with `back` beside it: the controls row has no room for both
  // `back` and `switch`, and `switch` stays, for another account or model.
  tiles.push(
    <Box key="account" width={tws[0]} paddingX={2} flexDirection="column" backgroundColor={C.tile}>
      <Box justifyContent="space-between">
        {cells(f.account) + cells(t('Account')) < tws[0]! - 4 ? dim(t('Account')) : null}
        <Box flexDirection="column">{folded(f.account).map((line, n) => <Text key={`account-${n}`} bold color={C.fg}>{line}</Text>)}</Box>
      </Box>
      {f.route
        ? (
          <Box justifyContent="space-between" gap={1}>
            <Text color={C.aqua}>{`→ ${f.route}`}</Text>
            {f.controls.unroute ? link(f.controls.unroute, false) : null}
          </Box>
        )
        : clausesOf(f.note, tws[0]! - 4).map((line, n) => <Text key={`note-${n}`} color={C.dim}>{line}</Text>)}
      <Box columnGap={2} flexWrap="wrap">
        {f.controls.switch ? link(f.controls.switch, false) : null}
        {f.controls.quota ? link(f.controls.quota, false) : null}
        {link({ key: 'view-line', label: t('less'), run: () => setView('line') }, false)}
      </Box>
    </Box>,
  )
  for (const q of f.quota) {
    if (q.key === 'fable' && !q.meter) {
      tiles.push(
        <Box key={q.key} width={tws[tiles.length]} paddingX={2} flexDirection="column" backgroundColor={C.tile}>
          {caption(q.label)}
          {caption(q.missing)}
          {caption(' ')}
        </Box>,
      )
    } else {
      tiles.push(tile(q.key, q.meter?.label ?? q.label, used(q.meter), meterBar(q.meter), caption(q.meter ? meterCaption(q.meter, f.locale) : q.missing)))
    }
  }
  tiles.push(tile('ctx', t('Context'), ctxLeft != null ? figure(ctxLeft) : dim('—'),
    cells => ctxLeft != null ? usedBar(ctxLeft, cells, sev(ctxLeft)) : bar(0, cells, C.track),
    <Text><Text color={C.dim}>{f.modelName}</Text><Text color={C.dim}>{f.effort ? ` · ${f.effort}` : ''}</Text></Text>))
  const cacheWord = f.isCodex
    ? c.rate == null ? dim(t('waiting')) : <Text bold color={sev(c.rate * 100)}>{`${t('hit')} ${Math.round(c.rate * 100)}%`}</Text>
    : c.state === 'warm' ? <Text bold color={C.green}>{t('warm')}</Text>
    : c.state === 'expiring' ? <Text bold color={C.yellow}>{t('expiring')}</Text>
    : c.state === 'cold' ? <Text bold color={C.red}>{t('cold')}</Text>
    : dim(t('waiting'))
  tiles.push(tile('cache', t('Cache'), cacheWord, cells => bar(cacheFrac, cells, cacheColor), caption(cacheCaption(f))))
  if (tiled.pool) {
    const pool = f.pool
    if (pool && pool.parts.length) {
      const parts = pool.parts
      tiles.push(tile('all', pool?.left != null ? t('Weekly mean') : t('Accounts'), pool.left === null ? dim('—') : figure(pool.left, pool.stale),
        cells => {
          const each = Math.floor((cells - (parts.length - 1)) / parts.length)
          if (each < 1) return dim(pool.caption)
          return <Box gap={1}>{parts.map((p, n) => <Box key={`p-${n}`}>{p === null ? bar(0, each, C.track) : usedBar(p, each, sev(p))}</Box>)}</Box>
        },
        caption(pool.caption)))
    } else {
      tiles.push(tile('all', pool?.left != null ? t('Weekly mean') : t('Accounts'), dim('—'), cells => bar(0, cells, C.track), caption(pool?.limited ? pool.caption : t('No reading yet'))))
    }
  }

  return (
    <Box flexDirection="column">
      {top}
      {tiled.rows.length > 1 ? (
        <Box key="tiles" flexDirection="column">
          {[tiles.slice(0, tiled.rows[0]!.length), tiles.slice(tiled.rows[0]!.length)].map((row, n) => <Box key={`row-${n}`} gap={1}>{row}</Box>)}
        </Box>
      ) : (
        <Box key="tiles" gap={1}>{tiles}</Box>
      )}
      {below}
    </Box>
  )
}

/** A row above the band, as wide as what is under it: its mark, its words, its controls. */
function rowOf(els: Els, row: Row, width: number, working: string): RenderElement {
  const { Box, Text, Button } = els
  const mark = row.tone === 'ask' ? '? ' : row.tone === 'warn' ? '! ' : row.key === 'notice' ? '· ' : '↪ '
  const markColor = row.tone === 'ask' ? C.accent : row.tone === 'warn' ? C.orange : C.aqua
  const link = (a: Act) => a.run
    ? <Button key={a.key} label={a.label} plain dimColor={!a.main} onPress={a.run} />
    : <Text key={a.key} color={C.dim}>{a.label}</Text>
  const acts = [...row.acts, ...(row.close ? [row.close] : [])]
  if (row.wrap || row.key === 'extra' || row.key === 'ask') {
    return (
      <Box key={row.key} backgroundColor={C.row} paddingX={2} width={width} flexDirection="column">
        <Text color={C.fg}><Text bold color={markColor}>{mark}</Text>{row.title}{row.detail ? ' ' : ''}</Text>
        {row.detail || acts.length ? <Box columnGap={2} flexWrap="wrap" justifyContent="space-between">
          {row.detail ? <Text color={C.dim}>{row.detail}</Text> : null}
          {acts.map(a => {
            const parts = foldedAct(a, width - 4)
            return parts ? (
              <Box key={`${a.key}-row`} width={width - 4} flexDirection="column" alignItems="flex-start">
                {link({ ...a, label: parts[0] })}
                <Text color={C.dim}>{parts[1]}</Text>
              </Box>
            ) : link(a)
          })}
        </Box> : null}
      </Box>
    )
  }
  // The detail in fewer words, else the whole row's short form, when the row, its controls
  // included, would not fit on one line.
  // A question's title ends in `?`, which needs no colon after it.
  const words = (detail: string) => (detail ? `${row.title}${row.aside ? '  ' : row.title.endsWith('?') ? ' ' : ': '}${detail}` : row.title)
  const controls = row.busy ? cells(working) : acts.reduce((n, a) => n + cells(a.label) + 2, 0)
  const room = width - 4 - cells(mark) - 2 - controls
  const fits = (text: string) => cells(text) <= room
  const text = fits(words(row.detail)) ? words(row.detail)
    : row.short ? row.short
    : row.brief ? words(row.brief) : words(row.detail)
  // Too long for one line, it breaks between its parts. Its controls keep their width beside it, or
  // go under it where they leave no room for its longest word: Chinese would break inside one.
  const beside = Math.max(...text.split(' ').map(cells)) <= room
  const aside = row.aside && row.detail && text === words(row.detail) ? `  ${row.detail}` : ''
  const lines = linesOf((aside ? row.title : text).split(' · '), beside ? room : width - 4 - cells(mark))
  return (
    <Box key={row.key} backgroundColor={C.row} paddingX={2} columnGap={1} flexDirection={beside ? 'row' : 'column'} justifyContent="space-between" width={width}>
      <Box flexDirection="column">
        {lines.map((line, n) => <Text key={`words-${n}`} color={C.fg}>{n ? null : <Text bold color={markColor}>{mark}</Text>}{line}{aside ? <Text color={C.dim}>{aside}</Text> : null}</Text>)}
      </Box>
      {row.busy
        ? <Box flexShrink={0}><Text color={C.dim}>{working}</Text></Box>
        : acts.length ? <Box flexShrink={0} gap={2}>{acts.map(link)}</Box> : beside ? <Text> </Text> : null}
    </Box>
  )
}

/** A terminal meter: a run of filled cells, then the track's. */
export function cellBar(els: Els): BarOf {
  const { Box, Text } = els
  return (fill, cells, color, rule) => {
    if (rule) return <Text color={C.track}>{'─'.repeat(cells)}</Text>
    const n = barFill(fill, cells)
    return (
      <Box>
        <Text color={color}>{'━'.repeat(n)}</Text>
        <Text color={C.track}>{'━'.repeat(Math.max(0, cells - n))}</Text>
      </Box>
    )
  }
}
