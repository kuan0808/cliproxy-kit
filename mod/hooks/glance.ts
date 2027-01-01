// A tile has the same reading and meaning on the terminal, in a desktop ring and when folded.
import type { SnapCred } from '../types'
import { duration } from './copy'
import {
  fmtDuration, fmtTokens, fmtUsd, inUse, otherAccounts, providerOfModel,
  restingNow, windowOf,
} from './logic'
import { leftFigure, modelTitle, phrases, resetTime, usedFigure } from './phrases'
import type { Act, BandInput, Do, Facts, Meter, Row } from './view'

export type Tone = 'green' | 'yellow' | 'red' | 'dim' | 'fg'
export type Part = { fill: number | null; tone: Tone }
export type Tile = {
  key: string
  limiting?: boolean
  label: string
  short?: string
  value: string
  shortValue?: string
  tone: Tone
  parts: Part[]
  caption: string
  compact?: string
  status?: string
  takeoverLabel?: string
}

/** Remaining quota follows levelOf in ui/src/features/quota/constants.ts on every account. */
export function quotaTone(left: number, uncertain = false): Tone {
  return uncertain || left <= 0 ? 'dim' : left < 30 ? 'red' : left < 70 ? 'yellow' : 'green'
}

export function readingAge(ms: number, { t, locale }: Pick<Facts, 't' | 'locale'>) {
  if (!Number.isFinite(ms)) return t('unknown')
  return ms < 60_000 ? t('just now') : t('{0} ago', duration(fmtDuration(ms), locale))
}

export function resetCaption(m: Meter, now: number, f: Pick<Facts, 't' | 'locale'>) {
  const { t, locale } = f
  const age = m.ageMs !== undefined && (m.stale || m.incomplete) ? readingAge(m.ageMs, f) : ''
  const at = Date.parse(m.resetAt ?? '')
  const pending = m.countedIn ? t('counted in {0} min', m.countedIn) : m.confirming ? t('confirming') : ''
  const reset = at > now ? phrases(locale)('resets', resetTime(at, now, locale))
    : m.resetUnknown ? t('reset unknown') : ''
  const shared = Date.parse(m.blocker?.reset_at ?? '')
  const blocked = !m.blocker ? '' : [t(m.blocker.kind === '5h' ? '5-hour quota used up' : 'Weekly quota used up'), shared > now
    ? phrases(locale)('resets', resetTime(shared, now, locale)) : t('reset unknown')].join(' · ')
  const own = !blocked ? reset : reset && shared !== at ? m.label + ' ' + reset : ''
  return [
    blocked, m.stale ? [t('stale'), age].filter(Boolean).join(' ') : '',
    m.incomplete ? [t('incomplete'), !m.stale && age].filter(Boolean).join(' ') : '', pending, own,
  ].filter(Boolean).join(' · ')
}

/** An account recovering is not a routing decision. Require a time for every spent applicable limit. */
export function recoveryAt(c: SnapCred, model: string, now: number) {
  if (c.disabled || !inUse(c) || c.incomplete || c.stale_coverage) return 0
  const family = model.match(/opus|sonnet|fable/i)?.[0]?.toLowerCase()
  const stops = c.windows.filter(w => w.remaining <= 0 && (
    w.kind === '5h' || w.kind === '7d' || w.kind === c.limiting_window ||
    !!family && (w.kind === '7d_' + family || w.kind === '7d@' + family)
  ))
  if (stops.some(w => w.stale || w.confirming || (w.coverage && w.coverage !== 'measured') || !(Date.parse(w.reset_at ?? '') > now))) return 0
  const reset = Math.max(Date.parse(c.back_at ?? '') || 0, ...stops.map(w => Date.parse(w.reset_at!)))
  if (c.unavailable && !reset) return 0
  const time = Math.max(reset, Date.parse(c.rest?.until ?? '') || 0)
  return time > now ? time : 0
}

/** Count points of independent weekly limits. Neither an average nor a claim of interchangeable tokens. */
function poolTile(i: BandInput, f: Facts): Tile {
  const { t, locale, acct, pool } = f
  const s = acct?.session
  const provider = acct?.provider ?? providerOfModel(i.sess.model)
  const view = acct?.view ?? i.snap?.providers[provider]
  const first = i.snap?.expected?.[provider]
  const current = s?.auth_id || first || ''
  const seats = view ? otherAccounts(view, '').filter(c => !c.disabled && inUse(c)) : []
  const weekly = seats.filter(c => !c.absent?.includes('7d'))
  const parts: Part[] = (pool?.parts ?? []).map((left, n) => ({
    fill: left === null ? null : left / 100,
    tone: quotaTone(left ?? 0, pool?.stale || weekly[n]?.unavailable ||
      !!weekly[n] && s?.blocked?.includes(weekly[n].id)),
  }))
  const known = parts.length > 0 && parts.every(p => p.fill !== null)
  const sum = (pool?.parts ?? []).reduce<number>((n, left) => n + (left ?? 0), 0)
  const total = sum > 0 && sum < 1 ? '<1%' : Math.round(sum) + '%'
  // Without a figure the reason stands below the dash, as on the Weekly tile.
  const reason = known ? '' : !seats.length ? t('No accounts in use')
    : !weekly.length ? t('no such limit')
    : weekly.some(c => windowOf(c, '7d')) ? '' : t('No reading yet')
  const value = known ? phrases(locale)('left', total + ' / ' + parts.length * 100 + '%')
    : reason ? '—' : t('incomplete')
  const others = view ? otherAccounts(view, current).filter(c => !c.disabled && inUse(c)) : []
  const id = s?.switch_imminent ? s.next_auth_id : s?.takeover
  const next = view?.credentials.find(c => c.id === id)
  const back = others.map(c => ({ c, at: recoveryAt(c, f.model, i.now) }))
    .filter(x => x.at).sort((a, b) => a.at - b.at)[0]
  const announced = next && [f.top, f.under].some(row =>
    row?.next === next.label && (!row.short || row.short.includes(next.label)))
  const more = !seats.length ? '' : pool?.choice ? [pool.choice, pool.stale && t('stale')].filter(Boolean).join(' · ')
    : i.bandError ? t('stale')
    : next ? t('{0} can take over', next.label)
    : pool?.stale ? t('stale')
    : !others.length ? t('Single account')
    : back && others.every(c => c.unavailable || c.tier >= 3 || restingNow(c, i.now) || s?.blocked?.includes(c.id))
      ? t('{0} back {1}', back.c.label, resetTime(back.at, i.now, locale))
      : t('No confirmed successor')
  return {
    key: 'all', label: t('Weekly total'), short: t('Week total'), value, parts,
    shortValue: known || reason ? undefined : t('partial'),
    caption: [reason, more].filter(Boolean).join(' · '), compact: reason && more ? reason : undefined,
    takeoverLabel: next && !announced && !i.bandError ? next.label : undefined,
    tone: known && !pool?.stale ? 'fg' : 'dim',
  }
}

// In a compact view only show a successor named by the current session. A recovery
// time and the segmented total belong to the open cards.
export function foldedReadings(data: Tile[], f: Facts) {
  const quotas = data.slice(0, f.quota.length)
  const label = data.find(x => x.key === 'all')?.takeoverLabel
  return { quotas, takeover: label && f.t('{0} can take over', label), backup: label && f.t('Backup: {0}', label) }
}

export function modelLine(f: Facts, short = false) {
  const name = modelTitle(f.model)
  const long = !short && f.modelName.endsWith(' 1M') ? ' 1M' : ''
  return [name + long, f.effort].filter(Boolean).join(' · ')
}

export const cacheMinutes = (leftMs: number) => Math.max(1, Math.round(leftMs / 60_000))

export function tiles(i: BandInput, f: Facts): Tile[] {
  const { locale, t, ctx, cache: c } = f
  const say = phrases(locale)
  const account = f.acct?.cred
  const muted = !!account && (account.disabled || !inUse(account) || account.unavailable ||
    f.acct?.session.blocked?.includes(account.id))
  const result = f.quota.map((q): Tile => {
    const m = q.meter
    const tone = m ? quotaTone(m.remaining, muted || m.stale || m.incomplete || m.confirming || !!m.blocker) : 'dim'
    return {
      key: q.key, limiting: q.limiting, label: m?.label ?? q.label, value: m ? say('left', leftFigure(m.remaining)) : '—',
      tone, parts: [{ fill: m ? m.remaining / 100 : null, tone }],
      caption: m ? resetCaption(m, i.now, f) : q.missing,
      status: m?.blocker ? t(m.blocker.kind === '5h' ? '5-hour quota used up' : 'Weekly quota used up')
        : m?.stale ? t('stale') : m?.incomplete ? t('incomplete') : m?.confirming ? t('confirming') : undefined,
    }
  })
  const contextTone: Tone = !ctx ? 'dim' : ctx.left <= 0 ? 'red' : ctx.left < 30 ? 'yellow' : 'green'
  result.push({
    key: 'ctx', label: t('Context'), value: ctx ? usedFigure(ctx.left, t) : '—',
    tone: contextTone, parts: [{ fill: ctx ? 1 - ctx.left / 100 : null, tone: contextTone }],
    caption: modelLine(f), compact: modelLine(f, true),
  })
  const hit = f.isCodex && !c.cold
  const cold = c.state === 'cold'
  const tone: Tone = hit ? c.rate == null ? 'dim' : 'fg'
    : cold ? 'red' : c.state === 'expiring' ? 'yellow' : c.state === 'warm' ? 'green' : 'dim'
  const ttl = duration(fmtDuration(cacheMinutes(c.leftMs) * 60_000), locale)
  const zh = locale?.startsWith('zh')
  const rewrites = cold && c.cost ? t('rewrites {0}', fmtTokens(c.tokens, locale)) : ''
  result.push({
    key: 'cache', label: t(hit ? 'Cache hit' : 'Cache'),
    value: hit ? c.rate == null ? t('waiting') : Math.round(c.rate * 100) + '%'
      : cold ? rewrites || t('cold') : t(c.state === 'unknown' ? 'waiting' : c.state),
    tone, parts: [{ fill: hit ? c.rate : c.state === 'unknown' ? null : c.frac, tone }],
    shortValue: rewrites ? zh ? rewrites.replace(/ (?=\d)/, '') : t('cold') : undefined,
    compact: !hit && cold && c.cost ? zh ? t('API estimate {0}', fmtUsd(c.cost.cold, locale)).replace(' $', '$')
      : `API ≈${fmtUsd(c.cost.cold, locale)}` : undefined,
    caption: hit ? t('last request') : cold
      ? c.cost ? t('API estimate {0}', fmtUsd(c.cost.cold, locale)) : t('{0} tokens', fmtTokens(c.tokens, locale))
      : c.state === 'unknown' ? t('after the first reply') : t('expires in {0}', ttl),
  })
  if (f.proxied && f.pool) result.push(poolTile(i, f))
  return result
}

export function controls(i: BandInput, f: Facts, act: Do, folded: boolean, desktop: boolean, short = false): Act[] {
  const { ui } = i
  const { t, locale } = f
  const say = phrases(locale)
  const toggle: Act = {
    key: folded ? 'view-cards' : 'view-line',
    label: t(desktop ? folded ? 'expand' : 'collapse' : folded ? 'more' : 'less'),
    run: () => act.ui({ viewOverride: folded ? 'cards' : 'line', viewTurn: ui.turns }),
  }
  const { unroute, switch: swap, quota } = f.controls
  const actions: Act[] = []
  const asking = f.top?.key === 'ask' || f.under?.key === 'ask'
  if (unroute && !asking) actions.push(unroute)
  if (swap && !asking) {
    const label = swap.label === t('change model') ? short ? t('Model') : swap.label
      : short ? t('Switch') : say('switch')
    actions.push(swap.key === 'switch' ? { ...swap, label } : swap)
  }
  if (quota) actions.push(quota.key === 'quota' ? { ...quota, label: short ? t('quota') : say('quota') } : quota)
  if (!f.empty) actions.push(toggle)
  return actions
}

export function firstControl(f: Facts) {
  const rows = [f.top, f.under].filter((r): r is Row => !!r)
  const question = rows.find(r => r.tone === 'ask')
  if (question) return question.acts.find(a => a.run && (a.key === 'keep' || a.key === 'no'))?.key
    ?? question.acts.find(a => a.run && a.key.startsWith('to-'))?.key ?? question.close?.key ?? question.acts.find(a => a.run)?.key
  return f.controls.switch?.key ?? f.controls.quota?.key
}
