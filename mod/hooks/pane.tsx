// Both surfaces draw the quota pane from the band snapshot, each meter in its own way. Without
// accounts to list (a direct login, no quota data) the band's own settings still show.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'

import type { Snap } from '../types'
import { translate, duration, cells, type Locale } from './copy'
import { countedIn, fmtDuration, missingText, planLabel, restingNow, sevIn, untilIso, type Palette, type SessionAccount } from './logic'
import { windowName, type SettingRow } from './view'

/** What both surfaces' tables have, which is all the pane draws with. */
type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>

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
  for (const [i, { label, value, act }] of items.entries()) {
    rows.push(
      <Box key={`set-${i}`} width={cols}>
        <Box width={keyWidth} flexShrink={0}><Text color={P.dim}>{label}</Text></Box>
        <Text>{value}</Text>
        {act?.run ? <Box paddingLeft={2} flexShrink={0}><Button key={act.key} label={act.label} plain onPress={act.run} /></Box> : null}
      </Box>,
    )
  }
  return <Box flexDirection="column">{rows}</Box>
}

export function accountsPart(els: Els, P: Palette, snap: Snap, acct: SessionAccount | null, now: number, bodyColumns: number, bar: BarOf, locale: Locale = 'en'): { rows: RenderChildren[]; items: SettingRow[] } {
  const { Box, Text } = els
  const cols = Math.max(36, bodyColumns - 1)
  // label, percent, bar, time to reset: the bar takes what is left, up to 24 cells, and leaves
  // "counted in N min" whole while a reset in place waits.
  const t = translate(locale)
  const LABEL = 14
  const PCT = 5
  const waits = Object.values(snap.providers).some(v => v.credentials.some(c => c.windows.some(w => countedIn(w, now))))
  const RESET = waits ? cells(t('counted in {0} min', 5)) : 8
  const barCells = Math.max(6, Math.min(24, cols - LABEL - PCT - RESET - 2))
  const title = (provider: string) => provider.charAt(0).toUpperCase() + provider.slice(1)
  // A replacement order's key in words: any model of a provider, the models a prefix starts, or one model.
  const sourceName = (from: string) => {
    const at = from.indexOf(':')
    const pattern = from.slice(at + 1)
    if (pattern === '*') return t('Any {0} model', title(from.slice(0, at)))
    return pattern.endsWith('*') ? t('{0} models', pattern.slice(0, -1)) : pattern
  }
  const rows: RenderChildren[] = []
  for (const [provider, view] of Object.entries(snap.providers)) {
    const health = view.health === 'healthy' ? [t('ready'), P.green] : view.health === 'exhausted' ? [t('used up'), P.red] : [t('unknown'), P.dim]
    rows.push(
      <Box key={`h-${provider}`} marginTop={rows.length ? 1 : 0} width={cols} justifyContent="space-between">
        <Text bold color={P.fg}>{title(provider)}</Text>
        <Text color={health[1]}>{health[0]}</Text>
      </Box>,
    )
    // Every kind any account of the provider reports, or says it has not, so the accounts line up
    // row by row.
    const kinds = [...new Set(view.credentials.flatMap(c => [...c.windows.map(w => w.kind), ...(c.absent ?? [])]))]
      .sort((a, b) => (a === '5h' ? -1 : b === '5h' ? 1 : a === '7d' ? -1 : b === '7d' ? 1 : a.localeCompare(b)))
    for (const c of view.credentials) {
      const mine = acct?.session.auth_id === c.id
      const blocked = c.tier === 3
      // A resting account, in the form of a limited one: why, and when it is tried again.
      const rest = restingNow(c, now) ? t('back in {0}', duration(fmtDuration(Date.parse(c.rest!.until) - now), locale)) : ''
      const same = c.same_as ? view.credentials.find(x => x.id === c.same_as)?.label : undefined
      rows.push(
        <Box key={`c-${c.id}`} marginTop={1} width={cols} justifyContent="space-between">
          <Text bold color={mine ? P.accent : P.fg}>{c.label}</Text>
          {mine ? <Text color={P.accent}>{t('this session')}</Text> : null}
        </Box>,
        <Text key={`s-${c.id}`} color={blocked || rest ? P.orange : P.dim}>
          {[planLabel(provider, c.plan), same ? t('same account as {0}', same) : '', blocked ? t(c.disabled ? 'disabled' : 'unavailable') : rest, !blocked && !rest && c.sessions ? `${t('Conversations')} · ${c.sessions}` : ''].filter(Boolean).join(' · ') || ' '}
        </Text>,
      )
      for (const kind of kinds) {
        const w = c.windows.find(x => x.kind === kind)
        const left = w ? Math.round(w.remaining * 100) : 0
        const tone = !w || w.stale ? P.dim : sevIn(P, left)
        const label = windowName(kind, t)
        const counted = countedIn(w, now)
        rows.push(
          <Box key={`w-${c.id}-${kind}`} width={cols} alignItems="center">
            <Box width={LABEL} flexShrink={0}><Text color={P.dim}>{label}</Text></Box>
            <Box width={PCT} flexShrink={0} justifyContent="flex-end"><Text bold color={tone}>{w ? `${100 - left}%${w.stale ? '~' : ''}` : '—'}</Text></Box>
            <Box width={barCells + 2} paddingX={1} flexShrink={0}>{bar(w ? 1 - w.remaining : 0, barCells, tone)}</Box>
            <Text color={P.dim}>{!w ? t(missingText(c, kind)) : counted ? t('counted in {0} min', counted) : [w.stale ? t('stale') : '', duration(untilIso(w.reset_at, now), locale)].filter(Boolean).join(' · ')}</Text>
          </Box>,
        )
      }
    }
  }
  // What the plugin is set to, in words.
  const fallbacks = Object.entries(snap.config.fallback_map)
  // When the newest quota reading was taken, not when the snapshot was: a meter's own reading
  // grown old shows "~".
  const lastRead = Math.max(0, ...Object.values(snap.providers).flatMap(v => v.credentials.flatMap(c => c.windows.map(w => Date.parse(w.observed_at) || 0))))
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
      return [i === 0 ? `${sourceName(from)} ${t('used up')}` : '', `${i + 1}. ${model} (${title(provider)})${how}`]
    })),
    [t('New sessions avoid'), t('accounts that have used over {0}% of their 5-hour quota', 100 - snap.config.min_five_hour_left_percent)],
    [t('Quota last read'), lastRead ? (now - lastRead < 30_000 ? t('just now') : t('{0} ago', duration(fmtDuration(now - lastRead), locale))) : t('not yet')],
  ]
  return { rows, items: items.map(([label, value]) => ({ label, value })) }
}
