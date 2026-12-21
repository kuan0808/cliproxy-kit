import type { SessionInfo, SnapSession } from '../types'
import { translate, duration } from './copy'
import { sameModel } from './logic'

/** The server already compared every account. Only format its limiting
 * window here, even when the band has no tile for that window. */
export function reminderWords(r: NonNullable<SnapSession['reminder']>, sess: SessionInfo, now: number) {
  const observed = Date.parse(r.observed_at)
  if (!r.episode || !r.model || !sess.model || !sameModel(sess.model, r.model) ||
    !(observed <= now && now < Date.parse(r.valid_until) && now < Date.parse(r.reset_at)) ||
    !(r.remaining > 0 && r.remaining <= 1)) return null
  const parts = /^(\d+)([dhms])(?:@(opus|sonnet|fable))?$/.exec(r.window)
  if (!parts) return null
  const [, n, unit, family] = parts
  const minutes = Math.floor((now - observed) / 60_000)
  const percent = Math.floor(r.remaining * 100 + 1e-10)
  const left = percent < 1 ? '<1%' : percent + '%'
  const name = family ? ' ' + family[0]!.toUpperCase() + family.slice(1) : ''
  const locale = sess.clientLocale ?? (sess.zhTW ? 'zh-TW' : 'en')
  const t = translate(locale)
  const window = duration(n + unit!, locale) + name
  const ago = locale === 'zh-TW' ? `${minutes} 分鐘` : locale === 'zh-CN' ? `${minutes} 分钟` : duration(`${minutes}m`, locale)
  const age = minutes ? t('{0} ago', ago) : t('just now')
  const title = t('Low quota')
  const short = `${locale === 'en' ? 'Low' : title} · ${window} ${left} · ${age}`
  return { title, detail: `${window} · ${t('{0} left', left)} · ${age}`, short, ok: t('ok') }
}
