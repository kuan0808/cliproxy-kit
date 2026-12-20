// Every row the band shows above its cards, in words: the one wording table (spec, "Band and
// page states"). The rows' text, short form and kind come from here and nowhere else
// (tests/wording-cases.ts holds what each says).
import type { BandError, SnapCause, SnapStop, SnapSwitch } from '../types'

const MIN = 60_000
const DAY = 24 * 60 * MIN

/** A row's words: in full, and as a whole in fewer, for a band too narrow for them. */
export type Words = { text: string; short?: string }

/** "3h 20m", "1d 3h", "52m", "now". */
export function fmtDuration(ms: number): string {
  if (ms <= 0) return 'now'
  if (ms <= 30_000) return '<1m'
  const total = Math.round(ms / MIN)
  const d = Math.floor(total / (DAY / MIN))
  const h = Math.floor((total % (DAY / MIN)) / 60)
  const m = total % 60
  if (d > 0) return `${d}d ${h}h`
  if (h >= 10 || (h > 0 && m === 0)) return `${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${Math.max(1, m)}m`
}

/** "45s", "2m 15s", "2m", "1h 5m": a wait as long as the seconds matter. */
export function fmtWait(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s / 60}m`
  const m = Math.round(s / 60)
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`
}

const times = (n: number | undefined) => (n && n > 1 ? (n === 2 ? ' twice' : ` ${n} times`) : '')

/**
 * Why a session left `from`, worded from its switch record and never from the account's state
 * now: `why` for the row, `short` for a narrow one.
 */
export function moveWhy(sw: SnapSwitch, from: string, now: number): { why: string; short: string } {
  const c = sw.cause ?? {}
  const said = (why: string, short = why.split('; ')[0]!) => ({ why, short })
  if (sw.kind === 'rest') {
    // The failures that rested it, while their kind agrees, and when it is tried again.
    const left = Date.parse(c.until ?? '') - now
    const what = c.kind ? failedWhy(c, from) : `${from} ${left > 0 ? 'resting' : 'rested'} after ${c.count ?? 2} failures`
    return left > 0 ? { why: c.kind ? `${what}; resting, back in ${fmtDuration(left)}` : what, short: `${from} resting` } : said(what)
  }
  switch (sw.kind) {
    case undefined:
    case '':
      return said('reason not recorded')
    case 'user':
      return said('switched by you')
    case 'quota':
      return said(`${from} quota used up`)
    case 'idle':
      return said('moved while idle')
    case 'gone':
      return said(c.reason === 'disabled' ? `${from} is disabled` : `${from} was removed`)
    case 'sign-in':
      return said(`${from} refused sign-in`)
    case 'model':
      return said(`${from} cannot serve ${(c.model ?? 'this model').replace(/^claude-/, '')}`)
    case 'left-out':
      if (c.kind === 'sign-in' || c.kind === 'model') return moveWhy({ ...sw, kind: c.kind }, from, now)
      return said(c.kind ? failedWhy(c, from) : `${from} not offered`)
  }
  return said(failedWhy(c, from) + retryTail(c), c.kind === 'hang' ? `${from} hung` : undefined)
}

/** How the last retry failed, when that says more than its count: "; the retry got no answer". */
function retryTail(c: NonNullable<SnapSwitch['cause']>): string {
  const r = c.last_retry
  if (!r || (r.kind === c.kind && r.kind !== 'request')) return ''
  if (r.kind === 'request') return r.answered ? '; the retry was cancelled' : '; the retry got no answer'
  return `; ${failedWhy({ ...r, count: 1 }, 'the retry')}`
}

/** What a failure, or a run of failures of one kind, did: "d••• service busy twice". */
function failedWhy(c: NonNullable<SnapSwitch['cause']>, from: string): string {
  const n = times(c.count)
  switch (c.kind) {
    case 'hang':
      return n ? `${from} hung${n}` : `${from} hung for ${fmtWait(c.wait_ms ?? 0)}`
    case 'connection':
      return `${from} lost its connection${n}`
    case 'timeout':
      return `${from} timed out${n}`
    case 'overloaded':
      return `${from} service busy${n}`
    case 'server':
      return `${from} service error${n}`
    case 'rate':
      return `${from} was rate-limited${n}`
  }
  return `${from} failed${n}`
}

/** What a failure did, as a live row says it: "service busy", "hung for 2m 15s". */
export function failurePhrase(c: SnapCause): string {
  switch (c.kind) {
    case 'hang':
      return `hung for ${fmtWait(c.wait_ms ?? 0)}`
    case 'connection':
      return 'lost its connection'
    case 'timeout':
      return 'timed out'
    case 'rate':
      return 'was rate-limited'
  }
  return c.kind === 'overloaded' ? 'service busy' : c.kind === 'server' ? 'service error' : 'failed'
}

const shortFailure = (c: SnapCause) => (c.kind === 'hang' ? 'hung' : failurePhrase(c))

/** The tail of a live row: who takes over if the retry fails, or that nobody can. */
const nextTail = (next: string | undefined, noQuota: boolean) => (next ? ` · may try ${next} next` : noQuota ? ' · no other account ready' : '')

/** What happened before a retry that worked: "service busy", "a lost connection", "a 2m 15s hang". */
function before(c: SnapCause): string {
  switch (c.kind) {
    case 'hang':
      return `a ${fmtWait(c.wait_ms ?? 0)} hang`
    case 'connection':
      return 'a lost connection'
    case 'timeout':
      return 'a timeout'
    case 'rate':
      return 'a rate limit'
  }
  return c.kind === 'overloaded' ? 'a busy service' : 'a failure'
}

// This read is advice. It cannot prove a request stopped before dispatch.
const preflight = {
  'en': {
    rate_limited: 'Rate limited. {retry}',
    cooling: 'Proxy cooldown. {retry}',
    used_up: 'Quota used up. {retry}',
    retry_unknown: 'Quota used up. Reset time unknown. Check again later.',
    no_offer: 'No account offer available. Check again later.',
    disabled: 'Accounts disabled. Check account settings.',
    unserved: 'Model unavailable. Choose another model.',
    all_resting: 'All accounts resting. {retry} Starting now may still use a resting account.',
    retry: 'Earliest retry {time}.',
    check: 'Check again before starting.',
    short: 'All resting · may still start',
  },
  'zh-TW': {
    rate_limited: '請求頻率受限。{retry}',
    cooling: 'Proxy 冷卻中。{retry}',
    used_up: '額度已用完。{retry}',
    retry_unknown: '額度已用完。重置時間未知，請稍後再確認。',
    no_offer: '目前沒有可選的帳號，請稍後再確認。',
    disabled: '帳號已停用，請檢查帳號設定。',
    unserved: '沒有帳號提供這個模型，請選其他模型。',
    all_resting: '所有帳號都暫停中。{retry}現在開始仍可能用到暫停中的帳號。',
    retry: '最早可在 {time} 重試。',
    check: '開始前請再確認。',
    short: '全部暫停中，仍可能開始',
  },
  'zh-CN': {
    rate_limited: '请求频率受限。{retry}',
    cooling: '代理冷却中。{retry}',
    used_up: '额度已用完。{retry}',
    retry_unknown: '额度已用完。重置时间未知，请稍后再确认。',
    no_offer: '当前没有可选账号，请稍后再确认。',
    disabled: '账号已禁用，请检查账号设置。',
    unserved: '没有账号提供此模型，请选择其他模型。',
    all_resting: '所有账号均已暂停。{retry}现在开始仍可能使用暂停中的账号。',
    retry: '最早可在 {time} 重试。',
    check: '开始前请再次确认。',
    short: '全部暂停中，仍可能开始',
  },
  'ru': {
    rate_limited: 'Ограничена частота запросов. {retry}',
    cooling: 'Ограничение прокси. {retry}',
    used_up: 'Квота исчерпана. {retry}',
    retry_unknown: 'Квота исчерпана. Время сброса неизвестно. Проверьте позже.',
    no_offer: 'Нет предложенных аккаунтов. Проверьте позже.',
    disabled: 'Аккаунты отключены. Проверьте настройки.',
    unserved: 'Модель недоступна. Выберите другую.',
    all_resting: 'Все аккаунты на паузе. {retry} Запрос может попасть на аккаунт на паузе.',
    retry: 'Повторите не раньше {time}.',
    check: 'Проверьте ещё раз перед началом.',
    short: 'Все на паузе · возможен запуск',
  },
}

function bandLocale(locale: string) {
  const lang = locale.toLowerCase().replace('_', '-')
  return /^zh-(tw|hant)/.test(lang) ? 'zh-TW' : lang.startsWith('zh') ? 'zh-CN' : lang.startsWith('ru') ? 'ru' : 'en'
}

const recovery = {
  'zh-TW': {
    rest: '暫停中', until: '暫停至', retry: '重試中', kept: '重試成功', cache: '保留快取',
    next: '接下來可能使用', none: '目前沒有其他可用帳號', watch: '尚未回應', moved: '已切換',
    off: '已關閉自動切回', idle: '閒置 {hours} 小時後，原模型可用時切回', used: '額度已用完',
    signin: '請檢查用戶端登入狀態', plugin: '請啟用 Quota Pilot', wait: '等待更新讀數', error: '連線失敗，請重試',
    causes: { hang: '沒有回應', connection: '連線中斷', timeout: '逾時', rate: '請求頻率受限',
      overloaded: '服務忙碌', server: '服務錯誤', 'sign-in': '登入遭拒', failed: '失敗' },
  },
  'zh-CN': {
    rest: '已暂停', until: '暂停至', retry: '正在重试', kept: '重试成功', cache: '保留缓存',
    next: '接下来可能使用', none: '暂无其他可用账号', watch: '尚未响应', moved: '已切换',
    off: '已关闭自动切回', idle: '空闲 {hours} 小时后，原模型可用时切回', used: '额度已用完',
    signin: '请检查客户端登录状态', plugin: '请启用 Quota Pilot', wait: '等待更新读数', error: '连接失败，请重试',
    causes: { hang: '没有响应', connection: '连接中断', timeout: '超时', rate: '请求频率受限',
      overloaded: '服务繁忙', server: '服务错误', 'sign-in': '登录被拒绝', failed: '失败' },
  },
  ru: {
    rest: 'На паузе', until: 'Пауза до', retry: 'Повторная попытка', kept: 'Повтор удался', cache: 'Кеш сохранён',
    next: 'Возможен переход на', none: 'Других доступных аккаунтов нет', watch: 'Нет ответа', moved: 'Переход',
    off: 'Автовозврат выключен', idle: 'Возврат при доступности после {hours} ч простоя', used: 'Квота исчерпана',
    signin: 'Проверьте вход в клиент', plugin: 'Включите Quota Pilot', wait: 'Ожидание новых данных', error: 'Сбой соединения. Повторите попытку',
    causes: { hang: 'Нет ответа', connection: 'Связь прервана', timeout: 'Время ожидания истекло', rate: 'Ограничена частота запросов',
      overloaded: 'Сервис занят', server: 'Ошибка сервиса', 'sign-in': 'Вход отклонён', failed: 'Сбой' },
  },
}

export function recoveryWords(locale = 'en') {
  const key = bandLocale(locale)
  if (key === 'en') return null
  const w = recovery[key]
  const causes: Record<string, string> = w.causes
  return {
    ...w,
    waitTime: (ms: number) => key === 'ru'
      ? fmtWait(ms).replace('h', ' ч').replace('m', ' мин').replace('s', ' с')
      : fmtWait(ms).replace('h', '時').replace('m', '分').replace('s', '秒').replace('時', key === 'zh-CN' ? '时' : '時'),
    cause: (c?: SnapCause) => {
      const n = c?.count ?? 0
      const what = causes[c?.kind ?? ''] ?? w.causes.failed
      return n > 1 ? `${what} ×${n}` : what
    },
    resting: (until: string, now: number) => {
      const time = localDeadline(Date.parse(until), now, key)
      return time ? `${w.until} ${time}` : w.rest
    },
  }
}

function localDeadline(at: number, now: number, key: string) {
  const d = new Date(at)
  const day = d.toDateString() === new Date(now).toDateString()
  return at > now ? d.toLocaleTimeString(key, {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    ...(!day && { month: 'short', day: 'numeric' }),
  }) : ''
}

export function stopWords(stop: SnapStop, now: number, locale = 'en'): Words | null {
  const key = bandLocale(locale)
  const words = preflight[key]
  const time = localDeadline(Date.parse(stop.retry_at ?? ''), now, key)
  const retry = time ? words.retry.replace('{time}', time) : words.check
  switch (stop.code) {
    case 'all_resting':
      return { text: words.all_resting.replace('{retry}', retry), short: words.short }
    case 'rate_limited':
    case 'cooling':
    case 'used_up':
    case 'retry_unknown':
    case 'no_offer':
    case 'disabled':
    case 'unserved':
      return { text: words[stop.code as keyof typeof words].replace('{retry}', retry) }
    default:
      return null
  }
}

export function bandErrorText(error: BandError, locale = 'en'): string {
  const w = recoveryWords(locale)
  if (error.kind === 'status' && error.status === 401) return w?.signin ?? 'Check client sign-in'
  if (error.kind === 'status' && error.status === 404) return w?.plugin ?? 'Enable Quota Pilot'
  if (error.kind === 'body') return w?.wait ?? 'Waiting for a fresh reading'
  return w?.error ?? 'Connection failed · Retry'
}

export const W = {
  // Questions.
  handoffAsk: {
    title: 'Hand off to a new session?',
    detail: 'Claude writes a summary (goal, done, not done, changes, watch out, next step) and saves it; this conversation clears and a new one starts from the summary.',
  },
  moveAsk: (what: string, rewrite: string, brief: string) => ({ title: `${what}?`, detail: `The next turn then starts cold: it ${rewrite}.`, brief: `then starts cold: ${brief}` }),
  switchMenu: 'Switch this session to:',
  modelMenu: (provider: string) => `${provider} model`,
  // Notes of the band's own.
  coldTurn: (why: string, rewrite: string, brief: string) => ({ title: 'Next turn starts cold', detail: `${why}; it ${rewrite}`, brief: `${why}; ${brief}` }),
  context: (used: number) => ({ title: `Context ${used}% used`, detail: 'hand off to a new session that starts from a summary?' }),
  // The proxy's alerts.
  exhausted: (model: string, fallback: string): Words => ({ text: `${model} is used up on every account · fallback: ${fallback}` }),
  /** An account read as used up: the session moves once it refuses, or at the next turn. */
  limited: (reason: string, label: string, next: string | null, used: string, when: string): Words => ({
    text: `${reason} on ${label} · ${next ? `moves to ${next} (${used}) ${when}` : 'no other account ready'}`,
  }),
  /** A move certain at the next turn: the account rests, or its retry got no answer. */
  movesNext: (label: string, reason: string, next: string, used: string, locale?: string): Words => {
    const w = recoveryWords(locale)
    if (w) return { text: `${label} ${reason.startsWith('resting') ? w.rest : w.watch} · ${w.next} ${next}` }
    return {
      text: `${label} ${reason} · moves to ${next} (${used}) on the next turn`,
      short: reason.startsWith('resting') ? `${label} resting · moves to ${next} next turn` : `${label} ${reason} · moves next turn`,
    }
  },
  /** A retry of the bound account running: how long so far. */
  running: (from: string, cause: SnapCause, forMs: number, next: string | undefined, noQuota: boolean, locale?: string): Words => {
    const w = recoveryWords(locale)
    if (w) {
      const short = `${from} · ${w.retry} ${w.waitTime(forMs)}`
      const tail = next ? `${w.next} ${next}` : noQuota ? w.none : ''
      return { text: [w.cause(cause), short, tail].filter(Boolean).join(' · '), short }
    }
    return {
      text: `${from} ${failurePhrase(cause)} · retrying it, ${fmtWait(forMs)} so far${nextTail(next, noQuota)}`,
      short: `${from} ${shortFailure(cause)} · retrying it, ${fmtWait(forMs)} so far`,
    }
  },
  /** The band's own step has had no answer: it names no account, and promises no retry. */
  hangWatch: (forMs: number, takeover: boolean): Words => (takeover
    ? { text: `no answer for ${fmtWait(forMs)} · if it fails, a retry or another account takes over`, short: `no answer for ${fmtWait(forMs)}` }
    : { text: `no answer for ${fmtWait(forMs)}` }),
  /** A model used up on every account: what the session runs in its place, and until when. */
  fallback: (from: string, model: string, hours?: number, locale?: string): Words => {
    const w = recoveryWords(locale)
    if (w) {
      const back = hours === undefined ? '' : hours === 0 ? w.off : w.idle.replace('{hours}', String(hours))
      const short = `${from} ${w.used} · ${model}`
      return { text: back ? `${short} · ${back}` : short, short }
    }
    const back = hours === undefined ? '' : hours === 0 ? ' · Automatic return off'
      : ` · Return when ready after ${hours} h idle`
    return { text: `${from} used up · on ${model}${back}`, short: `${from} used up · on ${model}` }
  },
  /** A C3 stop reason the next request meets (see stopWords). */
  stop: stopWords,
  // Notes.
  /** A move, and why. */
  moved: (from: string, to: string, why: { why: string; short: string }): Words => ({ text: `Switched ${from} → ${to} · ${why.why}`, short: `Switched ${from} → ${to} · ${why.short}` }),
  // What came of an action: a move the band sent (named by `switchTo`, `routeTo` or `backTo`), a
  // handoff.
  switchTo: (to: string) => `Switch to ${to}`,
  routeTo: (model: string) => `Route to ${model}`,
  backTo: (provider: string) => `Back to ${provider}`,
  sending: (what: string) => `${what}…`,
  done: (what: string) => `${what}: done`,
  refused: (what: string, reason = 'rejected') => `${what}: ${reason}`,
  restarted: (what: string) => `${what}: the proxy restarted before confirming it`,
  unanswered: (what: string) => `${what}: no answer from the proxy; is it running?`,
  /** A read of the proxy that gave up: why there is no quota data. */
  readGaveUp: (ms: number) => `no answer within ${Math.round(ms / 1000)}s`,
  pluginDown: 'The proxy plugin is not running',
  handoffBusy: 'The band was busy: try the handoff again in a moment',
  writingNote: (own: boolean) => `Writing the handoff note${own ? ' with your prompt' : ''}…`,
  noNote: (why: string) => `Handoff stopped: no note (${why}); the conversation is kept`,
  noteNotSaved: 'Handoff stopped: the note could not be saved; the conversation is kept',
  noteKept: (at: string, why: 'changed' | 'not cleared' | 'another first') =>
    `Note saved at ${at}; ${why === 'changed' ? 'the conversation changed or went on while it was written, so it was not cleared' : why === 'not cleared' ? 'the conversation was not cleared' : 'another conversation came first, so the note was not sent'}`,
  handedOff: (at: string) => `Handed off: the new session starts from ${at}`,
  newSession: (at: string, filled: boolean) => (filled ? 'New session ready: the note is in the prompt; press Enter to start' : `New session started. Note saved at ${at}`),
  handoffFailed: (err: string, saved: string) => `Handoff failed: ${err}${saved ? `; the note is at ${saved}` : ''}`,
  handoffReloaded: 'The band reloaded during a handoff; the conversation is kept',
  /** A retry that worked: the session stayed, with its cache when the request read it. */
  kept: (from: string, cause: SnapCause, afterMs: number, cacheRead: number, locale?: string): Words => {
    const w = recoveryWords(locale)
    if (w) {
      const short = `${from} · ${w.kept}`
      return { text: [from, w.cause(cause), w.kept, cacheRead > 0 && w.cache].filter(Boolean).join(' · '), short }
    }
    const later = cause.status && afterMs >= 1000 ? ` ${Math.round(afterMs / 1000)}s later` : ''
    return { text: `Stayed on ${from} after ${before(cause)} · Retry succeeded${later}${cacheRead > 0 ? '; cache kept' : ''}`, short: `Stayed on ${from} · Retry succeeded` }
  },
}
