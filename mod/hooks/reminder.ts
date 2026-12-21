import type { SessionInfo, SnapSession } from '../types'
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
  const lang = sess.locale || ''
  const chinese = /^zh[-_]/i.test(lang)
  const russian = /^ru\b|^ru_/i.test(lang)
  const units: Record<string, string> = chinese
    ? { d: '天', h: sess.zhTW ? '小時' : '小时', m: '分', s: '秒' }
    : { d: 'дн.', h: 'ч', m: 'мин', s: 'с' }
  const window = (chinese || russian ? n + ' ' + units[unit!] : n! + unit) + name
  if (sess.zhTW) return { title: '額度偏低', short: `${window} · 剩餘 ${left} · ${minutes ? minutes + ' 分鐘前' : '剛剛'}`, ok: '知道了' }
  if (chinese) return { title: '额度偏低', short: `${window} · 剩余 ${left} · ${minutes ? minutes + ' 分钟前' : '刚刚'}`, ok: '知道了' }
  if (russian) return { title: 'Мало квоты', short: `${window} · осталось ${left} · ${minutes ? minutes + ' мин назад' : 'сейчас'}`, ok: 'ОК' }
  return { title: 'Low quota', short: `${window} · ${left} left · ${minutes ? minutes + 'm ago' : 'just now'}`, ok: 'OK' }
}
