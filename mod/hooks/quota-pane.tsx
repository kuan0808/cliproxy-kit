// Session-only readings, then each independent window and the policy that applies to it.
import type { Elements, RenderChildren, RenderElement } from 'claude-code'
import { duration, wrapped } from './copy'
import { cacheMinutes, modelLine, resetCaption } from './glance'
import { bandErrorText, fmtDuration, fmtTokens, fmtUsd, type Palette } from './logic'
import { leftFigure, phrases, resetTime, usedFigure } from './phrases'
import { accountsPart, quotaPane as pane, type BarOf } from './pane'
import { settingsRows, type BandInput, type Facts } from './view'

type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>

export function quotaPane(els: Els, P: Palette, i: BandInput, f: Facts, bodyColumns: number, meter: BarOf): RenderElement {
  const { Box, Text } = els
  const { snap, now } = i
  const { t, locale, cache, ctx } = f
  const say = phrases(locale)
  const cols = Math.max(36, bodyColumns - 1)
  const rows: RenderChildren[] = []
  const add = (key: string, text: string) => rows.push(
    <Box key={key} width={cols} flexDirection="column">
      {wrapped(text, cols).map((line, n) => <Text key={String(n)} color={P.dim}>{line}</Text>)}
    </Box>,
  )
  rows.push(<Text key="session" bold>{[say('thisSession'), f.account, modelLine(f)].join(' · ')}</Text>)
  if (ctx) add('ctx', [t('Context'), usedFigure(ctx.left, t), fmtTokens(ctx.used, locale) + ' / ' + fmtTokens(ctx.window, locale)].join(' · '))
  if (!f.isCodex && cache.state !== 'unknown' && cache.state !== 'cold') {
    add('ttl', say('cacheUntil', cacheMinutes(cache.leftMs), resetTime(now + cache.leftMs, now, locale)))
  }
  if (cache.rate != null) add('hit', [t('last request'), t('Cache hit'), Math.round(cache.rate * 100) + '%'].join(' · '))
  if (cache.cold) add('rewrite', [
    t('rewrites {0}', t('{0} tokens', fmtTokens(cache.tokens, locale))),
    ...(cache.cost ? [t('API estimate {0}', fmtUsd(cache.cost.cold, locale)), t('{0} warm', fmtUsd(cache.cost.warm, locale))] : []),
  ].join(' · '))
  const settings = settingsRows(i.settings, locale)
  if (!snap || !f.proxied) {
    if (i.bandError) add('error', bandErrorText(i.bandError, t))
    else if (f.proxied) add('waiting', t('Waiting for a fresh reading'))
    if (!f.proxied) {
      add('direct', t('direct login'))
      if (!f.quota.some(q => q.key === 'five')) add('absent', t('No 5-hour limit'))
      for (const q of f.quota) if (q.meter) {
        add(q.key, [q.label, t('{0} left', leftFigure(q.meter.remaining)), resetCaption(q.meter, now, f)].join(' · '))
      }
    }
    return pane(els, P, rows, settings, bodyColumns, meter)
  }
  const accounts = accountsPart(els, P, snap, f.acct, now, bodyColumns, meter, locale, !!i.bandError)
  const at = Math.max(0, ...Object.values(snap.providers).flatMap(p => p.credentials.flatMap(c => c.windows.map(w => Date.parse(w.observed_at) || 0))))
  if (at) add('age', [t('Quota last read'), now - at < 60_000 ? t('just now') : t('{0} ago', duration(fmtDuration(now - at), locale))].join(' · '))
  rows.push(<Text key="gap"> </Text>, ...accounts.rows)
  return pane(els, P, rows, [...accounts.items, ...settings], bodyColumns, meter)
}
