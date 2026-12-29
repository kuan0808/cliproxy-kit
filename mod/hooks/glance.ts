// What the band shows, whichever surface draws it: whose quota this session runs on, how much of it
// is left and, in the place of those figures, the one thing that matters more right now.
import type { SnapCred, SnapWindow } from '../types'
import { answeredSince, coldConfirmed, inUse, isFable, latestModels, moveWaits, otherAccounts, planLabel, providerOfModel, providerTitle, sameModel, switchTargets, windowOf } from './logic'
import { fmtWait } from './wording'
import { duration, type Locale } from './copy'
import { clockTime, phrases, when, type Phrase, type Say } from './phrases'
import type { Act, BandInput, Do, Facts } from './view'

/** ok: go on. near: nearly gone, or something is in the way. stop: nothing goes on by itself. none: not known yet. */
export type Level = 'ok' | 'near' | 'stop' | 'none'

/** One quota (or the conversation's room): what is left of it, and when it is full again. */
export type Gauge = { key: string; name: string; left: number; until: string; level: 'ok' | 'near' | 'gone'; room?: boolean }

/** What takes the place of the figures: a sentence, what follows from it, and what can be done. */
export type Message = { level: Level | 'ask'; title: string; detail?: string; acts: Act[]; busy?: boolean }

/** A row of the list of accounts: pressed, the session moves there. */
export type Choice = { key: string; name: string; plan: string; gauges: Gauge[]; state: string; run?: () => unknown }

export type Glance = {
  say: Say
  locale: Locale
  level: Level
  /** The account's name; '' while none is known. */
  who: string
  /** Under it: what changed or what comes next, else the model. */
  note: { text: string; short?: string; tone: 'plain' | 'near' | 'swap' }
  /** The note is only the model Claude Code itself was told to run. */
  usual: boolean
  gauges: Gauge[]
  message: Message | null
  list: { title: string; choices: Choice[]; models: { provider: string; acts: Act[] }[] } | null
  controls: Act[]
  /** What the moment offers beside the controls: back to the model asked for, or a fresh conversation. */
  offer: Act | null
}

const MIN = 60_000
/** Below this much left, a quota is nearly gone. */
export const NEAR = 30

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** "Opus 5.5" for `claude-opus-5-5`; any other model by its id. */
export function modelTitle(model: string): string {
  const id = model.replace(/\[[^\]]*\]$/, '')
  const m = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-\d{8})?$/i.exec(id)
  return m ? `${cap(m[1]!.toLowerCase())}${m[2] ? ` ${m[2]}${m[3] ? `.${m[3]}` : ''}` : ''}` : id
}

/** An account's plan as its maker writes it: "Pro", "Max 5x". */
export const planTitle = (provider: string, plan?: string) => cap(planLabel(provider, plan))

/** What stays when room runs short: the quotas, and the conversation's gauge only once it warns. */
export const kept = (gauges: Gauge[]): Gauge[] => gauges.filter(x => !x.room || x.level === 'near')

/** Show a positive fraction below one percent as "<1%". */
export const leftFigure = (left: number) => (left > 0 && left < 1 ? '<1%' : `${Math.max(0, Math.min(100, Math.floor(left + 1e-7)))}%`)

function nameOf(kind: string, say: Say): string {
  const [span = kind, ...rest] = kind.split('#')[0]!.split(/[_@]/)
  if (rest.length) return rest.map(cap).join(' ')
  const days = /^(\d+)d$/.exec(span)
  return span === '5h' ? say('five') : span === '7d' ? say('week') : days ? say('days', days[1]!) : span
}

const gaugeOf = (kind: string, left: number, resetAt: string | undefined, now: number, locale: Locale): Gauge => {
  const at = Date.parse(resetAt ?? '')
  return {
    key: kind, name: nameOf(kind, phrases(locale)), left, until: at > now ? when(at, now, locale) : '',
    level: left <= 0 ? 'gone' : left < NEAR ? 'near' : 'ok',
  }
}

/** The quotas of an account that can stop `model`: the 5-hour, the week, a week of the model's own, and any other that is the tightest. */
function windowsFor(c: SnapCred, model: string): SnapWindow[] {
  const own = /opus/i.test(model) ? '7d_opus' : /sonnet/i.test(model) ? '7d_sonnet' : isFable(model) ? '7d_fable' : ''
  const plain = ['5h', '7d']
  const kinds = [...plain, ...(own ? [own] : [])]
  const tight = c.limiting_window && !c.limiting_window.includes('_') && !c.limiting_window.includes('@') && !kinds.includes(c.limiting_window) ? [c.limiting_window] : []
  return [...tight, ...kinds].map(k => windowOf(c, k)).filter((w): w is SnapWindow => Boolean(w))
}

/** Every quota of an account, the 5-hour and the week first, for a list with room for all of them. */
export function gaugesOf(c: SnapCred, now: number, locale: Locale): Gauge[] {
  const rank = (kind: string) => (kind === '5h' ? 0 : kind === '7d' ? 1 : 2)
  return [...c.windows].sort((a, b) => rank(a.kind) - rank(b.kind)).map(w => gaugeOf(w.kind, w.remaining * 100, w.reset_at, now, locale))
}

/** When an account that cannot work now can again; 0 for not known. */
export function backAt(c: SnapCred, model: string, now: number): number {
  const spent = windowsFor(c, model).filter(w => w.remaining <= 0).map(w => Date.parse(w.reset_at ?? '') || 0)
  const at = Math.max(Date.parse(c.back_at ?? '') || 0, Date.parse(c.rest?.until ?? '') || 0, Date.parse(c.use_until ?? '') || 0, ...spent)
  return at > now ? at : 0
}

/** The one word for an account that cannot take the session, and when it is back. */
export function stateOf(c: SnapCred, model: string, now: number, locale: Locale): string {
  const say = phrases(locale)
  const at = backAt(c, model, now)
  const back = (withTime: Phrase, without: Phrase) => (at ? say(withTime, clockTime(at, now, locale)) : say(without))
  if (c.use === 'new') return say('stNew')
  if (c.disabled || !inUse(c)) return back('offBack', 'stOff')
  if (c.rest && Date.parse(c.rest.until) > now) return back('pausedBack', 'stPaused')
  return back('usedUpBack', 'stUsedUp')
}

export function glance(i: BandInput, f: Facts, act: Do): Glance {
  const { snap, now, sess, ui, settings, working, bandError } = i
  const locale: Locale = sess.clientLocale ?? 'en'
  const say = phrases(locale)
  const { acct } = f
  const session = acct?.session
  const expected = snap?.expected?.[acct?.provider ?? providerOfModel(sess.model)]
  const view = acct?.view ?? snap?.providers[providerOfModel(sess.model)]
  const cred = acct?.cred ?? view?.credentials.find(c => c.id === expected)
  const model = f.model || sess.model
  const plain = cred ? windowsFor(cred, model) : []

  // -- the figures --
  const gauges: Gauge[] = cred
    ? plain.map(w => gaugeOf(w.kind, w.remaining * 100, w.reset_at, now, locale))
    : sess.proxied ? [] : sess.rateLimits.flatMap(r => {
      const kind = r.kind === 'five_hour' ? '5h' : r.kind === 'seven_day' ? '7d' : ''
      return kind ? [gaugeOf(kind, 100 - r.percentUsed, r.resetsAt, now, locale)] : []
    })
  // A window on its own can read as time left. Name the unit on the band,
  // including accounts that have only a weekly limit.
  for (const gauge of gauges) {
    if (gauge.key === '5h' || gauge.key === '7d') gauge.name = say(gauge.key === '5h' ? 'fiveQuota' : 'weekQuota')
  }
  const near = gauges.filter(g => g.level === 'near')
  // Before the first reply the conversation is empty, which keeps the gauge's place from the start.
  if (f.ctx || gauges.length) {
    const free = f.ctx?.left ?? 100
    const full = settings.handoffAt > 0 && 100 - free >= settings.handoffAt
    gauges.push({ key: 'context', name: say('context'), left: free, until: '', level: full ? 'near' : 'ok', room: true })
  }

  // -- the message in their place --
  const cancel: Act = { key: 'no', label: say('cancel'), run: () => act.ui({ confirm: '', switchStep: '', move: null }) }
  const message = messageOf(i, f, act, say, locale, cred, cancel)

  // -- the list --
  const list = ui.confirm === 'switch' && acct && !bandError ? listOf(i, f, act, say, locale) : null

  // -- under the name --
  const label = (id: string | undefined) => view?.credentials.find(c => c.id === id)?.label
  let note: Glance['note'] = { text: modelTitle(model), tone: 'plain' }
  let usual = true
  const put = (text: string, tone: Glance['note']['tone'] = 'plain') => { note = { text, tone }; usual = false }
  const sw = session?.last_switch
  const read = Math.max(0, ...(cred?.windows ?? []).map(w => Date.parse(w.observed_at) || 0))
  if (f.route) put(f.route, 'swap')
  else if (session?.switch_imminent && label(session.next_auth_id)) put(say('goesTo', label(session.next_auth_id)!))
  // The proxy ranks takeover candidates. A manual switch target or an earlier reset
  // alone says nothing about which account or provider would answer.
  else if (near.length && session?.takeover && label(session.takeover)) {
    const next = label(session.takeover)!
    put(say('nextIs', next))
    note.short = say('takeover', next)
  } else if (sw && sw.kind !== 'user' && now - Date.parse(sw.at) < 15 * MIN) {
    put(say(CAME[sw.kind ?? ''] ?? 'cameFailed', label(sw.from) ?? sw.from))
  } else if (read && now - read > 15 * MIN) put(say('oldData', duration(fmtWait(Math.floor((now - read) / MIN) * MIN), locale)))

  // -- the controls --
  const closing = Boolean(list)
  // A question stands alone: its answers are the only controls.
  const asked = Boolean(message?.acts.length)
  const controls: Act[] = asked ? [] : closing ? [{ key: 'no', label: say('close'), run: cancel.run }] : [
    f.controls.switch?.key === 'switch' ? { key: 'switch', label: say('switch'), run: f.controls.switch.run } : null,
    f.controls.quota ? { key: 'quota', label: say('quota'), run: act.quota } : null,
  ].filter((a): a is Act & { run: () => unknown } => Boolean(a))
  const from = session?.route?.from || session?.requested_model || ''
  const full = gauges.some(g => g.room && g.level === 'near')
  const offer: Act | null = closing || message ? null
    : f.controls.unroute ? { key: 'unroute', label: say('back', modelTitle(from) || providerTitle('claude')), run: f.controls.unroute.run }
    : full && !working && !ui.busy ? { key: 'fresh', label: say('fresh'), run: () => act.ui({ confirm: 'handoff' }) } : null

  const who = cred?.label ?? (sess.proxied ? '' : 'claude.ai')
  const level: Level = message && message.level !== 'ask' && message.level !== 'ok' ? message.level
    : message?.level === 'ask' && session?.fallback?.status === 'pending' && !ui.confirm ? 'stop'
    : near.length || full ? 'near' : who ? 'ok' : 'none'
  return { say, locale, level, who, note, usual, gauges, message: list ? null : message, list, controls, offer }
}

/** The control the keyboard lands on when the band changes: the likeliest answer, never one that clears the conversation. */
export function firstControl(g: Glance): string {
  if (g.list) return g.list.choices.find(c => c.run)?.key ?? g.list.models.flatMap(m => m.acts).find(a => a.run)?.key ?? 'no'
  const acts = g.message?.acts ?? []
  if (acts.some(a => a.key === 'keep')) return 'keep'
  if (acts.some(a => a.key === 'yes-handoff' || a.key === 'yes-move')) return 'no'
  return acts.find(a => a.main)?.key ?? acts.at(-1)?.key ?? g.controls[0]?.key ?? ''
}

/** Why the session came to its account, by the kind of its move. */
const CAME: Record<string, Phrase> = {
  quota: 'cameUsedUp', idle: 'cameIdle', choice: 'cameOff', gone: 'cameGone', 'sign-in': 'cameSignedOut', model: 'cameModel', '': 'came',
}

const FAILURE: Record<string, Phrase> = { connection: 'lost', timeout: 'slow', hang: 'slow', overloaded: 'busy', rate: 'refused' }

/** The one thing to know or decide now, the most urgent first; null while the figures say it all. */
function messageOf(i: BandInput, f: Facts, act: Do, say: Say, locale: Locale, cred: SnapCred | undefined, cancel: Act): Message | null {
  const { snap, now, sess, ui, live, working, bandError, cache } = i
  const { acct } = f
  const session = acct?.session
  const wait = (ms: number) => duration(fmtWait(ms), locale)
  const label = (id: string | undefined) => acct?.view.credentials.find(c => c.id === id)?.label
  const fresh: Act = { key: 'fresh', label: say('fresh'), run: () => act.ui({ confirm: 'handoff' }) }

  const original = modelTitle(session?.route?.from || session?.requested_model || f.model)
  const disclosure = say('askRisk', say('back', original))

  // What the reader opened.
  if (ui.confirm === 'handoff') return { level: 'ask', title: say('freshAsk'), detail: say('freshHow'), acts: [{ key: 'yes-handoff', label: say('freshDo'), main: true, run: () => act.handoff({}) }, cancel] }
  if (ui.confirm === 'move' && ui.move && acct && !bandError) {
    const move = ui.move
    const to = move.action === 'switch' ? label(move.fields.auth_id) ?? '' : modelTitle(move.fields.model ?? session?.route?.from ?? session?.requested_model ?? '')
    if (move.action === 'route' && move.fields.provider === 'codex') {
      const handoff: Act = { key: 'handoff-move', label: say('fresh'), run: () => act.handoff({ move }) }
      return { level: 'ask', title: say('moveAsk', to), detail: disclosure, acts: [
        cancel, { key: 'yes-move', label: say('useIt', to), run: () => act.send(move) },
        ...(f.confirmCold ? [handoff] : []),
      ] }
    }
    return { level: 'ask', title: say('moveAsk', to), detail: say('moveCost'), acts: [
      { key: 'yes-move', label: say('moveDo'), main: true, run: () => act.send(move) },
      { key: 'handoff-move', label: say('fresh'), run: () => act.handoff({ move }) }, cancel] }
  }
  // What it did.
  if (ui.notice && (ui.busy || ui.pending.length)) return { level: 'ok', title: ui.notice, acts: [], busy: true }
  if (ui.notice && ui.noticeIsError) return { level: 'near', title: ui.notice, acts: [{ key: 'dismiss', label: say('ok'), run: () => act.ui({ notice: '' }) }] }

  if (bandError) {
    const status = bandError.kind === 'status' ? bandError.status : 0
    if (status === 404) return { level: 'stop', title: say('missing'), detail: say('missingDo'), acts: [] }
    if (status === 401 || status === 403) return bandError.hadData
      ? { level: 'stop', title: say('keyRefused'), detail: say('keyDo'), acts: [] } : { level: 'none', title: say('unread'), acts: [] }
    return bandError.kind === 'body' ? { level: 'none', title: say('reading'), acts: [] } : { level: 'stop', title: say('offline'), detail: say('offlineDo'), acts: [] }
  }

  // The running step has a problem.
  const step = live.step
  if (step && acct && session) {
    const r = session.retry
    const next = label(session.takeover)
    if (r?.try_started_at && !answeredSince(step, r.first_failure_at, live.skew)) {
      const free = switchTargets(acct.view, r.account, session.blocked).length
      return { level: 'near', title: say('retrying', label(r.account) ?? '', say(FAILURE[r.cause.kind ?? ''] ?? 'failed'), wait(now - Date.parse(r.try_started_at) - live.skew)),
        detail: next ? say('thenNext', next) : free ? undefined : say('thenNone'), acts: [] }
    }
    if (!r && step.contentAt === 0 && now - step.startedAt >= 30_000) return { level: 'near', title: say('silent', wait(now - step.startedAt)), detail: say('silentThen'), acts: [] }
  }

  // Nothing left to run on.
  const stop = snap?.stop && sameModel(snap.stop.model, f.model) ? snap.stop : undefined
  const at = Date.parse(stop?.retry_at ?? '')
  const time = at > now ? clockTime(at, now, locale) : ''
  const name = modelTitle(f.model)
  const q = session?.fallback
  if (q?.status === 'pending' && f.offerActs) {
    const [use, keep] = f.offerActs
    const stopped = time ? say('usedUpUntil', name, time) : say('usedUp', name)
    return {
      level: 'ask',
      title: [stopped, say('resend')].join(locale.startsWith('zh') ? '' : ' '),
      detail: disclosure,
      acts: [
        { ...keep!, label: say('keep', name), main: true },
        { ...use!, label: say('useIt', q.model), main: false },
      ],
    }
  }
  if (stop) {
    const view = snap!.providers[stop.provider ?? '']
    const who = view?.credentials.find(c => c.id === stop.account)?.label ?? ''
    const until = (withTime: Phrase, without: Phrase) => (time ? say(withTime, time) : say(without))
    const off = view?.credentials.filter(c => !inUse(c) && !c.disabled).length ?? 0
    const chosen = stop.qualified && off > 0
    switch (stop.code) {
      case 'used_up': case 'retry_unknown': return chosen
        ? { level: 'stop', title: until('chosenUsedUpUntil', 'chosenUsedUp'), detail: say('othersOff', off), acts: [] }
        : { level: 'stop', title: time ? say('usedUpUntil', name, time) : say('usedUp', name), detail: say('sendThen'), acts: [] }
      case 'all_resting': case 'cooling': return { level: 'stop', title: until('paused', 'noneReady'), detail: say('sendThen'), acts: [] }
      case 'rate_limited': return { level: 'stop', title: until('limited', 'noneReady'), detail: say('sendThen'), acts: [] }
      case 'signed_out': return { level: 'stop', title: say('signedOut', who || providerTitle(stop.provider ?? '')), detail: say('signIn'), acts: [] }
      case 'accounts_off': return { level: 'stop', title: say('allOff'), detail: say('turnOn'), acts: [] }
      case 'unserved': return { level: 'stop', title: say('noModel', name), detail: say('pickModel'), acts: [] }
      default: return { level: 'stop', title: until('noneReadyUntil', 'noneReady'), detail: say('sendThen'), acts: [] }
    }
  }

  // The next message costs more than it looks.
  const cold = f.cache.cold
  if (cold && (!working || moveWaits(cold, acct, live)) && cold.tokens >= 20_000 && !coldConfirmed(cold, ui.coldDismissed)) {
    const title = cold.reason === 'expired' ? say('coldIdle', cache.ttlMs >= 60 * MIN ? say('hour') : say('minutes', Math.round(cache.ttlMs / MIN)))
      : say(cold.reason === 'model' ? 'coldModel' : 'coldMoved')
    return { level: 'ok', title, acts: working || ui.busy ? [] : [fresh, { key: 'cold-ok', label: say('ok'), run: () => act.ui({ coldDismissed: cold.key }) }] }
  }
  if (!cred && sess.proxied) return { level: 'none', title: say('unread'), acts: [] }
  return null
}

/** The accounts and models this session can move to, with what stops the others. */
function listOf(i: BandInput, f: Facts, act: Do, say: Say, locale: Locale): Glance['list'] {
  const { now, models } = i
  const acct = f.acct!
  const ready = new Set(switchTargets(acct.view, acct.session.auth_id, acct.session.blocked).map(c => c.id))
  const choices = otherAccounts(acct.view, acct.session.auth_id).filter(c => !c.disabled).map((c): Choice => {
    const can = ready.has(c.id)
    return {
      key: `to-${c.id}`, name: c.label, plan: planTitle(acct.provider, c.plan),
      gauges: can ? windowsFor(c, f.model).map(w => gaugeOf(w.kind, w.remaining * 100, w.reset_at, now, locale)) : [],
      state: can ? (c.windows.length ? '' : say('noReading')) : stateOf(c, f.model, now, locale),
      run: can ? () => f.pick({ action: 'switch', fields: { auth_id: c.id }, text: say('moveAsk', c.label).replace(/[?？]$/, '') }) : undefined,
    }
  }).sort((a, b) => Number(Boolean(b.run)) - Number(Boolean(a.run)))
  const others = f.providers.map(provider => ({
    provider: providerTitle(provider),
    acts: latestModels(models, provider).map((m): Act => f.route === m
      ? { key: `model-${m}`, label: `${m} (${say('runningNow')})` }
      : { key: `model-${m}`, label: m, run: () => f.pick({ action: 'route', fields: { provider, model: m }, text: say('moveAsk', m).replace(/[?？]$/, '') }) }),
  }))
  if (f.controls.unroute) {
    const from = acct.session.route?.from || acct.session.requested_model || ''
    others.unshift({ provider: providerTitle(providerOfModel(from)), acts: [{ key: 'unroute', label: modelTitle(from), run: f.controls.unroute.run }] })
  }
  return { title: choices.length ? say('accounts', providerTitle(acct.provider)) : say('listAsk'), choices, models: others }
}
