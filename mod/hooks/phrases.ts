// The band's words, in one table: what the band, its messages, its list of accounts and the quota
// pane say. One measure (what is left), one word per state (see the word list in docs/architecture.md).
import type { Locale, Translate } from './copy'

const en = {
  choose: 'Use {0}',
  left: '{0} left',
  resets: 'resets {0}',
  today: 'today {0}',
  tomorrow: 'tomorrow {0}',
  switch: 'Switch',
  quota: 'Quota',
  back: 'Back to {0}',
  usedUpUntil: '{0} is used up until {1}.',
  usedUp: '{0} is used up.',
  resend: 'Resend any interrupted message after choosing.',
  askRisk: 'With Codex, OpenAI gets future messages, full history, tool data and side requests, with a possible cache rebuild, until you switch back with “{0}”.',
  useIt: 'Use {0}',
  keep: 'Keep {0}',
  moveAsk: 'Switch to {0}?',
  thisSession: 'This session',
  startsHere: 'New sessions start here',
  cacheUntil: 'Cache expires in {0} min at {1}',
}
export type Phrase = keyof typeof en

const zhTW: Record<Phrase, string> = {
  choose: '換到 {0}',
  left: '剩 {0}',
  resets: '{0} 重設',
  today: '今天 {0}',
  tomorrow: '明天 {0}',
  switch: '換帳號',
  quota: '看額度',
  back: '換回 {0}',
  usedUpUntil: '{0} 額度用完，{1} 恢復。',
  usedUp: '{0} 額度用完。',
  resend: '如果訊息中斷，選好後請重送。',
  askRisk: '改用 Codex 後，OpenAI 會收到後續訊息、完整對話、工具資料和背景請求，快取可能要重建，按「{0}」可切回。',
  useIt: '改用 {0}',
  keep: '沿用 {0}',
  moveAsk: '換到 {0}？',
  thisSession: '這段對話',
  startsHere: '新對話優先',
  cacheUntil: '快取還剩 {0} 分鐘，{1} 到期',
}

const zhCN: Record<Phrase, string> = {
  ...en,
  startsHere: '新对话优先', thisSession: '这段对话',
  choose: '换到 {0}',
  left: '剩 {0}',
  resets: '{0} 重置',
  today: '今天 {0}',
  tomorrow: '明天 {0}',
  switch: '换账号',
  quota: '看额度',
  back: '换回 {0}',
  usedUpUntil: '{0} 额度用完，{1} 恢复。',
  usedUp: '{0} 额度用完。',
  resend: '如果消息中断，选好后请重发。',
  keep: '沿用 {0}',
  useIt: '改用 {0}',
  moveAsk: '换到 {0}？',
  askRisk: '改用 Codex 后，OpenAI 会收到后续消息、完整对话、工具数据和后台请求，缓存可能需要重建，按“{0}”可切回。',
  cacheUntil: '缓存还剩 {0} 分钟，{1} 到期',
}
const ru: Record<Phrase, string> = {
  ...en,
  startsHere: 'Приоритет для новых диалогов', thisSession: 'Этот диалог',
  choose: 'На {0}',
  left: 'осталось {0}',
  resets: 'сброс {0}',
  today: 'сегодня в {0}',
  tomorrow: 'завтра {0}',
  switch: 'Сменить',
  quota: 'Квота',
  back: 'Вернуть {0}',
  usedUpUntil: 'Квота {0} исчерпана до {1}.',
  usedUp: 'Квота {0} исчерпана.',
  resend: 'После выбора повторите прерванный запрос.',
  keep: 'Оставить {0}',
  useIt: 'Выбрать {0}',
  moveAsk: 'Перейти на {0}?',
  askRisk: 'При выборе Codex OpenAI получит следующие сообщения, всю историю, данные инструментов и фоновые запросы, кэш может обновиться, для отмены нажмите «{0}».',
  cacheUntil: 'Кэш действует ещё {0} мин, до {1}',
}
const TABLES: Record<Locale, Record<Phrase, string>> = { en, 'zh-TW': zhTW, 'zh-CN': zhCN, ru }

export type Say = (key: Phrase, ...values: (string | number)[]) => string
export const phrases = (locale: Locale = 'en'): Say => {
  const table = TABLES[locale] ?? en
  return (key, ...values) => table[key].replace(/\{(\d+)\}/g, (_, n) => String(values[Number(n)]))
}

const MIN = 60_000
const DAY = 24 * 60 * MIN

/** The hour of a moment, with its day when it is not today: "14:20", "Sun 20:00", "Jan 8, 16:00". */
export function clockTime(at: number, now: number, locale: Locale = 'en'): string {
  // Up to the whole minute: never a minute before the deadline.
  const d = new Date(Math.ceil(at / MIN) * MIN)
  const today = new Date(now)
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((midnight(d) - midnight(today)) / DAY)
  const hour = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  if (days <= 0) return hour
  if (days === 1) return phrases(locale)('tomorrow', hour)
  if (days <= 6) return `${d.toLocaleDateString(locale, { weekday: 'short' })} ${hour}`
  if (locale.startsWith('zh')) return `${d.getMonth() + 1}/${d.getDate()} ${hour}`
  return `${d.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}${locale === 'en' ? ',' : ''} ${hour}`
}

// Quota resets follow the Ledger. Retry, recovery and cache clocks keep their own wording.
export function resetTime(at: number, now: number, locale: Locale = 'en') {
  const date = new Date(Math.round(at / MIN) * MIN)
  const hour = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  if (date.toDateString() === new Date(now).toDateString()) return phrases(locale)('today', hour)
  const day = date.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' })
  const weekday = locale.startsWith('zh') ? ' ' + date.toLocaleDateString(locale, { weekday: 'short' }) : ''
  return day + weekday + ' ' + hour
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** "Opus 5.5" for `claude-opus-5-5`; any other model by its id. */
export function modelTitle(model: string): string {
  const id = model.replace(/\[[^\]]*\]$/, '')
  const m = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-\d{8})?$/i.exec(id)
  return m ? `${cap(m[1]!.toLowerCase())}${m[2] ? ` ${m[2]}${m[3] ? `.${m[3]}` : ''}` : ''}` : id
}

/** Show a positive fraction below one percent as "<1%". */
export const leftFigure = (left: number) => (left > 0 && left < 1 ? '<1%' : `${Math.max(0, Math.min(100, Math.floor(left + 1e-7)))}%`)

export const usedPercent = (left: number) => Math.round(100 - left + 1e-7)

export function usedFigure(left: number, t: Translate) {
  const pct = `${usedPercent(left)}%`
  return t('used') === '已用' ? `已用 ${pct}` : `${pct} ${t('used')}`
}
