// The band's rows above its cards, in words (spec, "Band and page states"): the English text and
// short form of the live, move, retry and fallback rows, which tests/wording-cases.ts checks. The
// other languages come from the shared catalog in copy.ts.
import { translate, duration, type Locale, type Translate } from './copy'
import type { BandError, SnapCause, SnapCred, SnapStop, SnapSwitch } from '../types'

const MIN = 60_000
const DAY = 24 * 60 * MIN

/**
 * A row's words: in full, and as a whole in fewer, for a band too narrow for them. `detail` is said
 * behind the full words alone, so a narrow band leaves it out first.
 */
export type Words = { text: string; short?: string; detail?: string }

export function localizedCause(cause: SnapCause, locale: Locale) {
  const t = translate(locale)
  switch (cause.kind) {
    case 'connection': return t('Connection failed')
    case 'timeout': return t('Timed out')
    case 'rate': return t('Rate limited')
    case 'overloaded': return t('Service busy')
    case 'hang': return [t('No answer'), cause.wait_ms ? duration(fmtWait(cause.wait_ms), locale) : ''].filter(Boolean).join(' · ')
    case 'server': return t('Service error')
    default: return t('Request failed')
  }
}

function localizedMove(sw: SnapSwitch, from: string, now: number, locale: Locale): { why: string; short: string } {
  const t = translate(locale)
  const c = sw.cause ?? {}
  const said = (why: string, short = why) => ({ why, short })
  const joined = (text: string) => text.replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '')
  const accountLeft = (why: string) => joined(`${from} ${why.charAt(0).toLowerCase()}${why.slice(1)}`)
  const refusal = c.kind === 'sign-in' || c.kind === 'model' ? c.kind : 'failed'
  switch (sw.kind === 'left-out' && c.kind ? refusal : sw.kind) {
    case undefined:
    case '': return said(t('reason not recorded'))
    case 'left-out': return said(joined(t('the proxy did not offer {0}', from)))
    case 'user': return said(t('Switched by you'))
    case 'idle': return said(t('Moved while idle'))
    case 'quota': return said(accountLeft(t('Quota used up')))
    case 'model': return said(accountLeft(c.model ? `${c.model.replace(/^claude-/, '')} ${t('unavailable')}` : t('this model unavailable')))
    case 'sign-in': return said(accountLeft(t('Sign-in refused')))
    case 'choice': return said(joined(t('{0} not used for now', from)))
    case 'gone': return said(accountLeft(t(c.reason === 'disabled' ? 'disabled' : 'removed')))
  }
  const left = sw.kind === 'rest' ? Date.parse(c.until ?? '') - now : 0
  const repeated = c.count && c.count > 1
  const failed = accountLeft(localizedCause(repeated ? { ...c, wait_ms: 0 } : c, locale) + (repeated ? ` × ${c.count}` : ''))
  return left > 0
    ? said(`${failed} · ${t('back in {0}', duration(fmtDuration(left), locale))}`, accountLeft(t('resting')))
    : said(failed, c.kind === 'hang' ? accountLeft(t('No answer')) : failed)
}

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
export function moveWhy(sw: SnapSwitch, from: string, now: number, locale: Locale = 'en'): { why: string; short: string } {
  if (locale !== 'en') return localizedMove(sw, from, now, locale)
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
    case 'choice':
      return said(`${from} not used for now`)
    case 'gone':
      return said(c.reason === 'disabled' ? `${from} is disabled` : `${from} was removed`)
    case 'sign-in':
      return said(`${from} refused sign-in`)
    case 'model':
      return said(`${from} cannot serve ${(c.model ?? 'this model').replace(/^claude-/, '')}`)
    case 'left-out': {
      if (!c.kind) return said(`the proxy did not offer ${from}`)
      const what = c.kind === 'sign-in' || c.kind === 'model' ? moveWhy({ ...sw, kind: c.kind }, from, now).why : failedWhy(c, from)
      return said(what)
    }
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

/** What a failure, or a run of failures of one kind, did: "d••• was busy twice". */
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
      return `${from} was busy${n}`
    case 'server':
      return `${from} had a server error${n}`
    case 'rate':
      return `${from} was rate-limited${n}`
  }
  return `${from} failed${n}`
}

/** What a failure did, as a live row says it: "was busy", "hung for 2m 15s". */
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
  return c.kind === 'overloaded' ? 'was busy' : c.kind === 'server' ? 'had a server error' : 'failed'
}

const shortFailure = (c: SnapCause) => (c.kind === 'hang' ? 'hung' : failurePhrase(c))

/** The tail of a live row: who takes over if the retry fails, or that nobody can. */
const nextTail = (next: string | undefined, noQuota: boolean) => (next ? ` · may try ${next} next` : noQuota ? ' · no other account ready' : '')

/** What happened before a retry that worked: "a busy service", "a lost connection", "a 2m 15s hang". */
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
  return c.kind === 'overloaded' ? 'a busy service' : c.kind === 'server' ? 'a server error' : 'a failure'
}

// Advice only, unless the stop is qualified. A read cannot prove the outcome of a later request.
const causes = {
  resting: 'resting', cooling: 'Proxy cooldown', rate_limited: 'Rate limited',
  used_up: 'Quota used up', reset_unknown: 'Reset time unknown',
} as const

/** A time to come on the local clock: "14:20", or "Dec 22, 14:20" on another day; '' for one that has passed. */
export function localDeadline(at: number, now: number, locale: Locale) {
  // Up to the whole minute, as every such time is said: never a minute before the deadline.
  const d = new Date(Math.ceil(at / 60_000) * 60_000)
  const day = d.toDateString() === new Date(now).toDateString()
  return at > now ? d.toLocaleTimeString(locale, {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    ...(!day && { month: 'short', day: 'numeric' }),
  }) : ''
}

/** The causes a mixed stop counts: "Rate limited × 2". */
const countedCauses = (counts: NonNullable<SnapStop['counts']>, t: Translate) => (Object.keys(causes) as (keyof typeof causes)[])
  .filter(k => counts[k]).map(k => `${t(causes[k])} × ${counts[k]}`)

/**
 * A stop before anything is sent: the account, the cause and the time, each while it is known, and
 * where to change it. None of today's advice, which speaks of a request that may still start.
 */
function stoppedWords(stop: SnapStop, now: number, locale: Locale, accounts: readonly SnapCred[]): Words {
  const t = translate(locale)
  const time = localDeadline(Date.parse(stop.retry_at ?? ''), now, locale)
  const label = accounts.find(c => c.id === stop.account)?.label ?? ''
  const retry = time && t('Earliest retry {0}', time)
  const cause = (): string[] => {
    switch (stop.code) {
      case 'rate_limited':
      case 'cooling':
      case 'used_up': return [t(causes[stop.code as keyof typeof causes])]
      case 'retry_unknown': return [t('Quota used up'), t('Reset time unknown')]
      case 'disabled': return [t('Check account settings')]
      case 'unserved': return [t('Model unavailable · choose another')]
      case 'signed_out': return [t('Signed out'), t('Sign in again on the proxy')]
      case 'no_offer': return [t('No account ready')]
      case 'all_resting': return [t('No account ready'), t('resting')]
      case 'mixed': return [t('No account ready'), ...countedCauses(stop.counts ?? {}, t)]
    }
    return []
  }
  const parts = stop.code === 'accounts_off'
    ? [t('All accounts are off'), label && time ? t('{0} back {1}', label, time) : retry]
    : cause().length ? [label, ...cause(), retry] : []
  const said = parts.filter(Boolean).join(' · ')
  const text = said ? t('Stopped: {0}', said) : t('Stopped')
  return { text, short: text, detail: t('Change it in Quota Pilot, Settings') }
}

/**
 * A C3 stop reason, as the band and quota-session say it, with the earliest retry while it is
 * known and ahead. `accounts` are its provider's, to name one. Null for a code the band does not
 * know, unless the stop is qualified.
 */
export function stopWords(stop: SnapStop, now: number, locale: Locale = 'en', accounts: readonly SnapCred[] = []): Words | null {
  if (stop.qualified === true) return stoppedWords(stop, now, locale, accounts)
  const t = translate(locale)
  const time = localDeadline(Date.parse(stop.retry_at ?? ''), now, locale)
  const retry = time ? t('Earliest retry {0}', time) : t('Check again before starting')
  const advice = (label: string) => ({ text: `${label} · ${retry}` })
  switch (stop.code) {
    case 'all_resting': return advice(t('All resting · may still start'))
    case 'mixed': {
      const counts = stop.counts ?? {}
      return advice([counts.resting ? t('None ready · may still start') : t('No account ready'), ...countedCauses(counts, t)].join(' · '))
    }
    case 'rate_limited':
    case 'cooling':
    case 'used_up': return advice(t(causes[stop.code as keyof typeof causes]))
    case 'retry_unknown': return advice(`${t('Quota used up')} · ${t('Reset time unknown')}`)
    case 'no_offer': return advice(t('No account ready'))
    case 'disabled': return { text: t('Check account settings') }
    case 'unserved': return { text: t('Model unavailable · choose another') }
  }
  return null
}

/** A refused key with no earlier data: the proxy answers one that has served no request yet the same way. */
export const awaitsFirstRequest = (error: BandError) =>
  error.kind === 'status' && (error.status === 401 || error.status === 403) && !error.hadData

/** Why the band has no quota data from the proxy. */
export function bandErrorText(error: BandError, t: Translate = translate()): string {
  if (error.kind === 'body') return t('Waiting for a fresh reading')
  if (error.kind === 'status') {
    if (error.status === 401 || error.status === 403) return t('Send a message, or check sign-in')
    if (error.status === 404) return t('Enable Quota Pilot')
  }
  return t('Connection failed · Retry')
}

export const W = {
  moveAsk: (what: string, rewrite: string, brief: string) => ({ title: `${what}?`, detail: `The next turn then starts cold: it ${rewrite}.`, brief: `then starts cold: ${brief}` }),
  // Notes of the band's own.
  coldTurn: (why: string, rewrite: string, brief: string) => ({ title: 'Next turn starts cold', detail: `${why}; it ${rewrite}`, brief: `${why}; ${brief}` }),
  context: (used: number) => ({ title: `Context ${used}% used`, detail: 'hand off to a new session that starts from a summary?' }),
  // The proxy's alerts.
  /** A retry of the bound account running: how long so far. */
  running: (from: string, cause: SnapCause, forMs: number, next: string | undefined, noQuota: boolean): Words => ({
    text: `${from} ${failurePhrase(cause)} · retrying it, ${fmtWait(forMs)} so far${nextTail(next, noQuota)}`,
    short: `${from} ${shortFailure(cause)} · retrying it, ${fmtWait(forMs)} so far`,
  }),
  /** The band's own step has had no answer: it names no account, and promises no retry. */
  hangWatch: (forMs: number, takeover: boolean): Words => (takeover
    ? { text: `no answer for ${fmtWait(forMs)} · if it fails, a retry or another account takes over`, short: `no answer for ${fmtWait(forMs)}` }
    : { text: `no answer for ${fmtWait(forMs)}` }),
  /** A model used up on every account: what the session runs in its place, and until when. */
  fallback: (from: string, model: string, hours?: number): Words => {
    const back = hours === undefined ? '' : hours === 0 ? ' · Automatic return off'
      : ` · Return when ready after ${hours} h idle`
    return { text: `${from} used up · on ${model}${back}`, short: `${from} used up · on ${model}` }
  },
  /** A stop reason the next request meets. */
  stop: stopWords,
  // Notes.
  /** A move, and why. */
  moved: (from: string, to: string, why: { why: string; short: string }): Words => ({ text: `Switched ${from} → ${to} · ${why.why}`, short: `Switched ${from} → ${to} · ${why.short}` }),
  // What came of an action: a move the band sent (named by `switchTo` or `backTo`), a
  // handoff.
  sending: (what: string) => `${what}…`,
  done: (what: string) => `${what}: done`,
  refused: (what: string) => `${what} · Not applied`,
  restarted: (what: string) => `${what}: the proxy restarted before confirming it`,
  unanswered: (what: string) => `${what} · Unconfirmed. Check again.`,
  /** A read of the proxy that gave up: why there is no quota data. */
  readGaveUp: (ms: number) => `no answer within ${Math.round(ms / 1000)}s`,
  writingNote: (own: boolean) => `Writing the handoff note${own ? ' with your prompt' : ''}…`,
  noteNotSaved: 'Handoff stopped: the note could not be saved; the conversation is kept',
  noteKept: (at: string, why: 'changed' | 'not cleared' | 'another first') =>
    `Note saved at ${at}; ${why === 'changed' ? 'the conversation changed or went on while it was written, so it was not cleared' : why === 'not cleared' ? 'the conversation was not cleared' : 'another conversation came first, so the note was not sent'}`,
  handedOff: (at: string) => `Handed off: the new session starts from ${at}`,
  newSession: (at: string, filled: boolean) => (filled ? `New session ready: press Enter to start from the note saved at ${at}` : `New session started. Note saved at ${at}`),
  /** A retry that worked: the session stayed, with its cache when the request read it. */
  kept: (from: string, cause: SnapCause, afterMs: number, cacheRead: number): Words => {
    const later = cause.status && afterMs >= 1000 ? ` ${Math.round(afterMs / 1000)}s later` : ''
    return { text: `Stayed on ${from} after ${before(cause)} · Retry succeeded${later}${cacheRead > 0 ? '; cache kept' : ''}`, short: `Stayed on ${from} · Retry succeeded` }
  },
}
