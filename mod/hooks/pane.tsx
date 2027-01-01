// Both surfaces draw the quota pane from the band snapshot, each meter in its own way. Without
// accounts to list (a direct login, no quota data) the band's own settings still show.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'

import type { Snap } from '../types'
import { translate, duration, cells, linesOf, wrapped, windowName, type Locale } from './copy'
import { choiceText, fmtDuration, fmtPercent, inUse, missingText, planLabel, restingNow, standingText, type Palette, type SessionAccount } from './logic'
import { quotaTone, readingAge, resetCaption } from './glance'
import { leftFigure, phrases } from './phrases'
import { meterOf, type SettingRow } from './view'

/** What both surfaces' tables have, which is all the pane draws with. */
type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>

/** The narrowest value column beside the settings' names; with less, a value goes under its name. */
const VALUE = 24

/** A meter as the surface draws it: `fill` of it (0 to 1) in `color`, `cells` wide; `rule` draws a divider instead. */
export type BarOf = (fill: number, cells: number, color: string, rule?: boolean) => RenderChildren

/**
 * The pane: what heads it (every account, or why there are none), then what the plugin and the
 * band are set to, as a two-column list whose rows may carry a control.
 */
export function quotaPane(els: Els, P: Palette, head: RenderChildren[], items: SettingRow[], bodyColumns: number, bar: BarOf): RenderElement {
  const { Box, Text, Button } = els
  const cols = Math.max(36, bodyColumns - 1)
  const rows = [...head]
  const keyWidth = Math.max(...items.map(r => cells(r.label))) + 2
  rows.push(<Box key="rule" width={cols}>{bar(0, cols, P.track, true)}</Box>)
  const stacked = cols - keyWidth < VALUE
  for (const [i, { label, value, act }] of items.entries()) {
    const button = act?.run ? <Box paddingLeft={2} flexShrink={0}><Button key={act.key} label={act.label} plain onPress={act.run} /></Box> : null
    rows.push(stacked ? (
      <Box key={`set-${i}`} width={cols} flexDirection="column">
        {label ? <Text color={P.dim}>{label}</Text> : null}
        {linesOf(value.split(' · '), cols - 2).map((line, n) => <Box key={`value-${n}`} paddingLeft={2}><Text>{line}</Text></Box>)}
        {button}
      </Box>
    ) : (
      <Box key={`set-${i}`} width={cols}>
        <Box width={keyWidth} flexShrink={0}><Text color={P.dim}>{label}</Text></Box>
        <Text>{value}</Text>
        {button}
      </Box>
    ))
  }
  return <Box flexDirection="column">{rows}</Box>
}

export function accountsPart(els: Els, P: Palette, snap: Snap, acct: SessionAccount | null, now: number, bodyColumns: number, bar: BarOf, locale: Locale = 'en', failed = false): { rows: RenderChildren[]; items: SettingRow[] } {
  const { Box, Text } = els
  const cols = Math.max(36, bodyColumns - 1)
  const t = translate(locale)
  const providers = Object.entries(snap.providers).map(([provider, view]) => {
    // Every kind any account of the provider reports, or says it has not, so the accounts line up
    // row by row.
    const kinds = [...new Set(view.credentials.flatMap(c => [...c.windows.map(w => w.kind), ...(c.absent ?? [])]))]
      .sort((a, b) => (a === '5h' ? -1 : b === '5h' ? 1 : a === '7d' ? -1 : b === '7d' ? 1 : a.localeCompare(b)))
    const accounts = view.credentials.map(c => {
      let oldestMs: number | undefined
      const meters = kinds.map(kind => {
        const w = c.windows.find(x => x.kind === kind)
        const label = windowName(kind, locale)
        if (!w) return { kind, w, m: undefined, label, caption: t(missingText(c, kind)) }
        const { ageMs, ...m } = meterOf(w, c, now, locale, failed)
        oldestMs = Math.max(oldestMs ?? 0, ageMs)
        return { kind, w, m, label, caption: resetCaption(m, now, { locale, t }) }
      })
      return { c, meters, age: oldestMs === undefined ? '' : readingAge(oldestMs, { t, locale }) }
    })
    return { provider, view, accounts }
  })
  // Label, percent, bar, caption. Every bar is as wide as the longest caption that fits beside one
  // leaves it. A longer caption goes under its meter, and all of those start in one column: the
  // bar's where every one fits there, else the left edge.
  const PCT = cells(t('{0} left', '100%')) + 1
  const MIN_BAR = 6
  const all = providers.flatMap(p => p.accounts.flatMap(a => a.meters))
  const LABEL = Math.min(cols - PCT - 2 - MIN_BAR, Math.max(8, ...all.map(m => cells(m.label) + 1)))
  const room = cols - LABEL - PCT - 2
  const beside = all.map(m => cells(m.caption)).filter(width => width <= room - MIN_BAR)
  const barCells = Math.min(24, room - Math.max(0, ...beside))
  const below = all.map(m => cells(m.caption)).filter(width => width > room - barCells)
  const barColumn = LABEL + PCT + 1
  const indent = Math.max(0, ...below) <= cols - barColumn ? barColumn : 0
  const title = (provider: string) => provider.charAt(0).toUpperCase() + provider.slice(1)
  // What starts a replacement order, in words: any model of a provider used up, any the prefix
  // starts, or one model.
  const usedUp = (from: string) => {
    const at = from.indexOf(':')
    const pattern = from.slice(at + 1)
    if (pattern === '*') return t('Any {0} model used up', title(from.slice(0, at)))
    return pattern.endsWith('*') ? t('{0} models used up', pattern.slice(0, -1)) : t('{0} used up', pattern)
  }
  const rows: RenderChildren[] = []
  for (const { provider, view, accounts } of providers) {
    const health = failed ? [t('stale'), P.orange] : view.health === 'healthy' ? [t('ready'), P.green] : view.health === 'exhausted' ? [t('used up'), P.red] : [t('unknown'), P.dim]
    // How many are in use, while one is left out: beside the health, or under the name without the room.
    const chosen = choiceText(view, locale)
    const beside = cells(title(provider)) + cells(chosen) + cells(health[0]!) + 4 <= cols
    rows.push(
      <Box key={`h-${provider}`} marginTop={rows.length ? 1 : 0} width={cols} justifyContent="space-between">
        <Text bold color={P.fg}>{title(provider)}</Text>
        {chosen && beside
          ? <Box gap={2}><Text color={P.dim}>{chosen}</Text><Text color={health[1]}>{health[0]}</Text></Box>
          : <Text color={health[1]}>{health[0]}</Text>}
      </Box>,
    )
    if (chosen && !beside) rows.push(<Box key={`n-${provider}`} width={cols}><Text color={P.dim}>{chosen}</Text></Box>)
    for (const { c, meters, age } of accounts) {
      const mine = acct?.session.auth_id === c.id
      const first = snap.expected?.[provider] === c.id && view.credentials.length > 1
      const blocked = c.disabled || c.unavailable || acct?.session.blocked?.includes(c.id)
      // A resting account, in the form of a limited one: why, and when it is tried again.
      const rest = restingNow(c, now) ? t('back in {0}', duration(fmtDuration(Date.parse(c.rest!.until) - now), locale)) : ''
      const same = c.same_as ? view.credentials.find(x => x.id === c.same_as)?.label : undefined
      // Left out by the reader's own choice, which is no fault: no quota or rest changes it, so neither is said.
      const out = !c.disabled && !inUse(c)
      const status = [
        c.disabled ? '' : standingText(view, c, now, locale), planLabel(provider, c.plan), c.incomplete ? t('incomplete') : '', same ? t('same account as {0}', same) : '',
        ...(out ? [] : [blocked ? t(c.disabled ? 'disabled' : 'unavailable') : rest, c.sessions ? `${t('Sessions')} · ${c.sessions}` : '']),
      ].filter(Boolean)
      rows.push(
        <Box key={`c-${c.id}`} marginTop={1} width={cols} columnGap={1} flexWrap="wrap" justifyContent="space-between">
          <Box columnGap={1}>
            <Text bold color={P.fg}>{c.label}</Text>
            {age ? <Text key={`age-${c.id}`} color={P.dim}>{age}</Text> : null}
          </Box>
          {mine || first ? <Text color={first ? P.green : P.fg}>{[mine && t('this session'), first && phrases(locale)('startsHere')].filter(Boolean).join(' · ')}</Text> : null}
        </Box>,
        <Box key={`s-${c.id}`} flexDirection="column">
          {linesOf(status.length ? status : [' '], cols).map((line, n) => <Text key={`status-${n}`} color={P.dim}>{line}</Text>)}
        </Box>,
      )
      for (const { kind, w, m, label, caption } of meters) {
        const tone = m ? P[quotaTone(m.remaining, m.stale || m.incomplete || m.confirming || !!m.blocker || out || blocked)] : P.dim
        const meter = [
          <Box key="label" width={LABEL} flexShrink={0} flexDirection="column">
            {wrapped(label, LABEL - 1).map((part, n) => <Text key={String(n)} color={P.dim}>{part}</Text>)}
          </Box>,
          <Box key="left" width={PCT} flexShrink={0} justifyContent="flex-end"><Text bold color={tone === P.dim ? P.dim : P.fg}>{m ? t('{0} left', leftFigure(m.remaining)) : '—'}</Text></Box>,
          <Box key="bar" width={barCells + 2} paddingX={1} flexShrink={0}>{bar(w?.remaining ?? 0, barCells, tone)}</Box>,
        ]
        if (cells(caption) <= room - barCells) {
          rows.push(<Box key={`w-${c.id}-${kind}`} width={cols} alignItems="center">{meter}<Text color={P.dim}>{caption}</Text></Box>)
          continue
        }
        rows.push(
          <Box key={`w-${c.id}-${kind}`} width={cols} flexDirection="column">
            <Box key="meter" alignItems="center">{meter}</Box>
            {linesOf(caption.split(' · '), cols - indent).map((line, n) => <Box key={`caption-${n}`} paddingLeft={indent}><Text color={P.dim}>{line}</Text></Box>)}
          </Box>,
        )
      }
    }
  }
  // What the plugin is set to, in words.
  const fallbacks = Object.entries(snap.config.fallback_map)
  const items: [string, string][] = [
    ...fallbacks.flatMap(([from, steps]) => steps.map(({ provider, model, stop, offer, after }, i): [string, string] => {
      const reason: Record<string, string> = {
        unserved: t('no account serves it'),
        unchecked: t('not checked'),
        context_unknown: t('unknown context limit'),
        target_unread: t('quota unknown'),
        transfer_manual: t('manual switch only'),
        transfer_off: t('provider switching off'),
      }
      const how = after ? ` · ${t('stops after step {0}', after)}` : offer === 'offered' ? ` · ${t('your choice in the band')}` : offer === 'used_up' ? ` · ${t('used up')}` : stop ? ` · ${reason[stop] ?? t('unavailable')}` : ''
      return [i === 0 ? usedUp(from) : '', `${i + 1}. ${model} (${title(provider)})${how}`]
    })),
    [t('New sessions avoid'), t('less than {0}% left over 5 hours', fmtPercent(snap.config.min_five_hour_left_percent, locale))],
  ]
  return { rows, items: items.map(([label, value]) => ({ label, value })) }
}
