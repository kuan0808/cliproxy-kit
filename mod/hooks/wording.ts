// Every row the band shows above its cards, in words: the one wording table (spec, "Band and
// page states"). The rows' text, short form and kind come from here and nowhere else, apart from
// the localized extra usage and low-quota rows (extra.ts, reminder.ts); tests/wording-cases.ts
// holds what each says.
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
      return said(`${from} ${c.reason || 'quota used up'}`)
    case 'idle':
      return said(c.reason ? `${from} ${c.reason}; moved while idle` : 'moved while idle')
    case 'gone':
      return said(c.reason === 'disabled' ? `${from} is disabled` : `${from} was removed`)
    case 'sign-in':
      return said(`${from} refused sign-in`)
    case 'model':
      return said(`${from} cannot serve ${(c.model ?? 'this model').replace(/^claude-/, '')}`)
    case 'left-out': {
      if (!c.kind) return said(`the proxy did not offer ${from}`)
      const what = c.kind === 'sign-in' || c.kind === 'model' ? moveWhy({ ...sw, kind: c.kind }, from, now).why : failedWhy(c, from)
      return said(`${what}; the proxy left it out`)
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

// This read is advice. It cannot prove a request stopped before dispatch.
const preflight = {
  rate_limited: 'Rate limited. {retry}',
  cooling: 'Proxy cooldown. {retry}',
  used_up: 'Quota used up. {retry}',
  retry_unknown: 'Quota used up. Reset time unknown. Check again later.',
  no_offer: 'No account offer available. Check again later.',
  disabled: 'Accounts disabled. Check account settings.',
  unserved: 'Model unavailable. Choose another model.',
  all_resting: 'All accounts resting. {retry} Starting now may still use a resting account.',
  mixed: 'No account free now: {causes}. {retry}',
}

/** Each cause a mixed stop counts, in the order it names them. */
const mixedCauses: [keyof NonNullable<SnapStop['counts']>, string][] = [
  ['resting', 'resting'],
  ['cooling', 'on proxy cooldown'],
  ['rate_limited', 'rate limited'],
  ['used_up', 'used up'],
  ['reset_unknown', 'reset unknown'],
]

/** When a stop's retry comes on the local clock: "14:20", or "Dec 22, 14:20" on another day. */
function localDeadline(at: number, now: number) {
  // Up to the whole minute, as every retry time is said: never a minute before the deadline.
  const d = new Date(Math.ceil(at / 60_000) * 60_000)
  const day = d.toDateString() === new Date(now).toDateString()
  return at > now ? d.toLocaleTimeString('en', {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    ...(!day && { month: 'short', day: 'numeric' }),
  }) : ''
}

/**
 * A C3 stop reason, as the band and quota-session say it, with the earliest retry while it is
 * known and ahead. Null for a code the band does not know.
 */
export function stopWords(stop: SnapStop, now: number): Words | null {
  const time = localDeadline(Date.parse(stop.retry_at ?? ''), now)
  const retry = time ? `Earliest retry ${time}.` : 'Check again before starting.'
  switch (stop.code) {
    case 'all_resting':
      return { text: preflight.all_resting.replace('{retry}', retry), short: 'All resting · may still start' }
    case 'mixed': {
      const counts = stop.counts ?? {}
      const causes = mixedCauses.filter(([key]) => (counts[key] ?? 0) > 0)
      const text = preflight.mixed
        .replace('{causes}', causes.map(([key, what]) => `${counts[key]} ${what}`).join(', '))
        .replace('{retry}', retry)
      return counts.resting
        ? { text: `${text} Starting now may still use a resting account.`, short: 'None ready · may still start' }
        : { text }
    }
    case 'rate_limited':
    case 'cooling':
    case 'used_up':
    case 'retry_unknown':
    case 'no_offer':
    case 'disabled':
    case 'unserved':
      return { text: preflight[stop.code as keyof typeof preflight].replace('{retry}', retry) }
  }
  return null
}

/** Why the band has no quota data from the proxy. */
export function bandErrorText(error: BandError): string {
  if (error.kind === 'network') return `Cannot reach the proxy · ${error.message}`
  if (error.kind === 'body') return 'Band and plugin versions differ · Update both to the same release'
  if (error.status === 401) return "Quota data arrives after this client key's first accepted request"
  if (error.status === 404) return 'Proxy has no Quota Pilot band route (HTTP 404) · Install or enable the plugin'
  return `Proxy answered HTTP ${error.status} for quota data`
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
  movesNext: (label: string, reason: string, next: string, used: string): Words => ({
    text: `${label} ${reason} · moves to ${next} (${used}) on the next turn`,
    short: reason.startsWith('resting') ? `${label} resting · moves to ${next} next turn` : `${label} ${reason} · moves next turn`,
  }),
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
  kept: (from: string, cause: SnapCause, afterMs: number, cacheRead: number): Words => {
    const later = cause.status && afterMs >= 1000 ? ` ${Math.round(afterMs / 1000)}s later` : ''
    return { text: `Stayed on ${from} after ${before(cause)} · Retry succeeded${later}${cacheRead > 0 ? '; cache kept' : ''}`, short: `Stayed on ${from} · Retry succeeded` }
  },
}
