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
  if (sess.zhTW) {
    const window = n + ' ' + { d: '天', h: '小時', m: '分', s: '秒' }[unit!] + name
    const age = minutes ? minutes + ' 分鐘前' : '剛剛'
    return { title: '額度偏低', detail: `${window} · 剩餘 ${left} · ${age}`, short: `額度偏低 · ${window} ${left} · ${age}`, ok: '知道了' }
  }
  const window = n + unit! + name
  const age = minutes ? minutes + 'm ago' : 'just now'
  return { title: 'Low quota', detail: `${window} · ${left} left · ${age}`, short: `Low · ${window} ${left} · ${age}`, ok: 'ok' }
}
