// What the band shows, whichever surface draws it: the terminal's cells and the desktop app's
// cards read the same facts and the same rows above them, with the same actions behind them.
import { cells, translate, duration, windowName, type Translate } from './copy'
import { clockTime, leftFigure, modelTitle, phrases, usedFigure } from './phrases'
import { recoveryAt, resetCaption } from './glance'
import { offerRow, offerWords } from './offer'
import type { BandError, CacheInfo, Live, ModelInfo, Move, SessionInfo, Snap, SnapCred, SnapWindow, UiState } from '../types'
import { reminderWords } from './reminder'
import { extraRow, identifyClient, sendingText } from './extra'
import { awaitsFirstRequest, localizedCause, fmtWait, W, type Words } from './wording'
import {
  answeredSince,
  bandErrorText,
  cacheState,
  cannotTake,
  choiceText,
  coldConfirmed,
  coldTurn,
  countedIn,
  fmtDuration,
  fmtTokens,
  fmtUsd,
  inUse,
  currentModel,
  latestModels,
  likelyAccount,
  missingText,
  moveWaits,
  otherAccounts,
  pickAlert,
  pooled,
  planLabel,
  providerOfModel,
  providerTitle,
  restingNow,
  rewriteBrief,
  rewriteText,
  routeFor,
  sameModel,
  savedRouteFor,
  sessionAccount,
  standingText,
  switchTargets,
  turnCost,
  untilIso,
  weeklyFor,
  windowOf,
  hitRate,
  isFable,
  lacksFiveHour,
  type CacheState,
  type ColdTurn,
  type SessionAccount,
  type Settings,
} from './logic'

/** `countedIn`: minutes until a reset in place counts, while `remaining` is the figure before it. */
/** `reset` is the time until the limit resets, '' for none known; `resetUnknown` then says one may have passed. */
export type Meter = { blocker?: SnapWindow; resetAt?: string; age?: string; incomplete?: boolean; confirming?: boolean; remaining: number; reset: string; resetUnknown?: boolean; stale: boolean; label: string; countedIn?: number }

/**
 * A quota window the band shows: its reading, or in `missing` why it has none. `label` names its
 * tile until a reading names it, `short` its meter on one line.
 */
export type Quota = { limiting?: boolean; key: 'five' | 'week' | 'fable' | 'limit'; short: string; label: string; meter?: Meter; missing: string }

/**
 * A control: pressed, it runs `run`; one without `run` is a note in its place, drawn dim. A
 * `name` label (an account, a model) is drawn as written, never recased.
 */
export type Act = {
  key: string
  label: string
  run?: () => unknown
  main?: boolean
  name?: true
  /** The label in two parts, the first on the button and the second on lines of its own, for a row
   * too narrow for the whole: a button's label never wraps. */
  parts?: [string, string]
}

/** The parts an act is drawn in where its label takes more than `room` cells; null for one button. */
export const foldedAct = (a: Act, room: number) => (a.run && a.parts && cells(a.label) > room ? a.parts : null)

/**
 * A row above the band: a question (`ask`), what came of an action (`notice`) or an alert. The
 * terminal draws `title: detail` on one line; the desktop app sets the title apart.
 */
export type Row = {
  key: 'ask' | 'notice' | 'alert' | 'extra'
  tone: 'ask' | 'warn' | 'info'
  title: string
  detail: string
  /** The detail is an aside: drawn dim behind the title, and left out of a row too narrow for it. */
  aside?: boolean
  /** Keep all disclosure text and controls on narrow surfaces. */
  wrap?: boolean
  /** The detail in fewer words, for a row too narrow for it. */
  brief?: string
  /** The whole row in fewer words, drawn in place of title and detail when it does not fit. */
  short?: string
  acts: Act[]
  /** Something runs meanwhile: the row has no way to close it. */
  busy?: boolean
  /** Closes the row; the desktop app draws it as its close control. */
  close?: Act
}

/** What a handoff carries on with: a message for the new session after the note, and a move for it. */
export type Handoff = { held?: string; move?: Move }

/** What the band's controls do, from the module that holds its state; each settles when done. */
export type Do = {
  ui: (patch: Partial<UiState>) => unknown
  send: (move: Move) => unknown
  handoff: (then: Handoff) => unknown
  quota: () => unknown
  /** The band's settings, for a session with no proxy accounts to list. */
  settings: () => unknown
}

export type BandInput = {
  snap: Snap | null
  bandError: BandError | null
  now: number
  sess: SessionInfo
  cache: CacheInfo
  ui: UiState
  models: ModelInfo[]
  settings: Settings
  working: boolean
  /** The band's own main step, and its clock against the proxy's. */
  live: Live
}

export type Facts = {
  t: Translate
  locale: SessionInfo['clientLocale']
  empty: boolean
  /** Through the proxy; else signed in to Claude directly (the desktop app), with no accounts to show or switch. */
  proxied: boolean
  acct: SessionAccount | null
  /** The account: this session's, the one a new session gets, or claude.ai on a direct login; and a note. */
  account: string
  note: string
  /** The route's model, '' when the session is not routed. */
  route: string
  /** The model the next turn runs, as the proxy names it; and as the band shows it ("opus-5-5 1M"). */
  model: string
  modelName: string
  effort: string
  isCodex: boolean
  /**
   * Shared by both surfaces so quota visibility cannot diverge. A replacement Fable tile must
   * survive model changes; other model limits still share the weekly tile.
   */
  quota: Quota[]
  ctx: { used: number; window: number; left: number } | null
  cache: {
    state: CacheState
    leftMs: number
    frac: number
    /** Codex's cache reads as the share of the last prompt it served. */
    rate: number | null
    cold: ColdTurn | null
    cost: { cold: number; warm: number } | null
    tokens: number
  }
  /** `limited`: an account is left out, which the caption then says. */
  pool: { left: number | null; parts: (number | null)[]; stale: boolean; caption: string; limited: boolean } | null
  /** `quota` lists the proxy's accounts; a direct login, with none to list, opens the band's settings in its place. */
  controls: { switch?: Act; unroute?: Act; quota?: Act }
  extra?: Row | null
  /** The warm prompt meets the confirmation threshold for a move. */
  confirmCold: boolean
  /** The rows above the band: the one thing to know first, and under it what the reader has under way. */
  top: Row | null
  under: Row | null
}

/** Bound ordinary note history; the current fallback's dismissal is kept separately. */
const DISMISSED_KEPT = 8

/** A cold turn over less than this is not worth a word. */
const COLD_NOTICE_FLOOR = 20_000

/**
 * What the next turn finds of the cache: the session's account, the model that serves it, why it
 * starts cold (null when it does not) and what that costs.
 */
export function nextTurn(i: BandInput): { acct: SessionAccount | null; model: string; isCodex: boolean; cold: ColdTurn | null; cost: { cold: number; warm: number } | null } {
  const { snap, sess, cache, now } = i
  const acct = sess.proxied ? sessionAccount(snap, sess.id) : null
  // A routed session runs the route's model; otherwise the model is Claude Code's own, which
  // /model changes before any reply.
  const route = routeFor(acct?.session, sess.model)
  const seen = acct?.session.requested_model || (acct?.provider === 'claude' ? acct.session.model : '')
  const model = route ? route.model : currentModel(sess.model, seen || cache.model || acct?.session.model || '')
  const isCodex = acct?.provider === 'codex'
  // Codex's cache keeps no time the band knows: only a move makes its next turn cold. The model
  // compared is the one Claude Code asks for; a route's is told by the move.
  const cold = coldTurn(isCodex ? { ...cache, ttlMs: 0 } : cache, acct, sess.model, now)
  return { acct, model, isCodex, cold, cost: turnCost(model, cache.prompt, cache.ttlMs) }
}

export { usedFigure, usedPercent } from './phrases'

/** An account's rest and when it is tried again; '' when it does not rest. */
const restText = (c: SnapCred, now: number, locale: SessionInfo['clientLocale']): string => {
  const t = translate(locale)
  return restingNow(c, now) ? `${t('resting')} · ${t('back in {0}', duration(fmtDuration(Date.parse(c.rest!.until) - now), locale))}` : ''
}

/**
 * When a limit resets. A time that has passed, or a stale reading without one, leaves the next reset
 * unknown; a fresh reading without one has none pending, which is a window nothing has started.
 */
const resetOf = (iso: string | undefined, stale: boolean, now: number) => {
  const reset = untilIso(iso, now)
  return { reset, resetAt: iso, resetUnknown: !reset && (stale || Boolean(iso)) }
}

export function meterOf(w: SnapWindow, cred: SnapCred, now: number, locale: SessionInfo['clientLocale'], failed: boolean): Meter {
  const t = translate(locale)
  const elapsed = now - Date.parse(w.observed_at)
  // A family allowance can outlast the account limits. Like the ledger, show the later
  // restriction and never promise a time when either blocking window has no reset.
  const family = w.kind.startsWith('7d_') || w.kind.includes('@')
  const deadline = (limit: SnapWindow) => limit.reset_at ? Date.parse(limit.reset_at) : Infinity
  const blocker = !failed && family && w.remaining > 0 ? cred.windows
    .filter(x => (x.kind === '5h' || x.kind === '7d') && x.remaining === 0 && !x.stale &&
      !x.confirming && (!x.coverage || x.coverage === 'measured') && deadline(x) > now)
    .sort((a, b) => deadline(b) - deadline(a))[0] : undefined
  const limiting = w.kind === cred.limiting_window
  const stale = failed || w.stale || w.coverage === 'stale' || limiting && !!cred.stale_coverage
  return {
    blocker,
    age: !Number.isFinite(elapsed) ? t('unknown') : elapsed < 60_000 ? t('just now') : t('{0} ago', duration(fmtDuration(elapsed), locale)),
    remaining: w.remaining * 100, ...resetOf(w.reset_at, stale, now), stale,
    incomplete: limiting && cred.incomplete,
    label: windowName(w.kind, locale), countedIn: countedIn(w, now), confirming: !!w.confirming || w.coverage === 'confirming',
  }
}

export function meterCaption(m: Meter, locale: SessionInfo['clientLocale']) {
  const t = translate(locale)
  const reset = m.reset ? t('resets in {0}', duration(m.reset, locale)) : t(m.resetUnknown ? 'reset unknown' : 'no reset pending')
  const pending = m.countedIn ? t('counted in {0} min', m.countedIn) : m.confirming ? t('confirming') : ''
  return [m.stale ? t('stale') : '', m.incomplete ? t('incomplete') : '', m.age, pending, reset].filter(Boolean).join(' · ')
}

export function bandFacts(i: BandInput, act: Do): Facts {
  const { snap, bandError, now, sess, cache, ui, models, settings } = i
  const t = translate(sess.clientLocale)
  const { acct, model, isCodex, cold, cost } = nextTurn(i)
  const route = routeFor(acct?.session, sess.model)
  const saved = savedRouteFor(acct?.session, sess.model)
  const ctxWindow = route && snap?.context_lengths[route.model] ? snap.context_lengths[route.model]! : sess.contextWindow
  const ctx = sess.contextTokens != null && ctxWindow > 0
    ? { used: sess.contextTokens, window: ctxWindow, left: Math.max(0, 100 - (sess.contextTokens / ctxWindow) * 100) }
    : null
  const longContext = !route && /\[1m\]$/.test(sess.model) ? ' 1M' : ''

  let five: Meter | undefined
  let week: Meter | undefined
  let account = ''
  let note = ''
  const likely = sess.proxied && !acct?.session.auth_id ? likelyAccount(snap, acct?.provider ?? providerOfModel(sess.model)) : null
  if (acct?.cred) {
    account = acct.cred.label
    // The plan only: a move is told once, by a row above the band. While the account is left out,
    // that and until when; while it rests, when it is tried again.
    note = (!inUse(acct.cred) && standingText(acct.view, acct.cred, now, sess.clientLocale)) || restText(acct.cred, now, sess.clientLocale) || planLabel(acct.provider, acct.cred.plan)
  } else if (likely) {
    account = `${t('expected')} ${likely.cred.label}`
    note = planLabel(likely.provider, likely.cred.plan)
  } else if (!sess.proxied) {
    account = 'claude.ai'
    note = t('direct login')
    const r5 = sess.rateLimits.find(r => r.kind === 'five_hour')
    const r7 = sess.rateLimits.find(r => r.kind === 'seven_day')
    five = r5 && { remaining: 100 - r5.percentUsed, ...resetOf(r5.resetsAt, false, now), stale: false, label: '5-hour' }
    week = r7 && { remaining: 100 - r7.percentUsed, ...resetOf(r7.resetsAt, false, now), stale: false, label: 'Weekly' }
  } else {
    account = t(!acct ? 'No linked reply yet' : acct.session.auth_id ? 'Removed account' : 'No account yet')
  }
  const shownCred = acct?.cred ?? likely?.cred
  const served = acct?.session.served_auth_id
  const previousModel = acct?.session.served_model
  if (served && (served !== acct?.session.auth_id || previousModel && previousModel !== model)) {
    const last = Object.values(snap!.providers).flatMap(p => p.credentials).find(c => c.id === served)
    const previous = [last?.label ?? t('Removed account'), previousModel && previousModel !== model ? modelTitle(previousModel) : ''].filter(Boolean).join(' ')
    account = [`${t('Last')} ${previous}`, acct?.cred ? `${t('Next')} ${account}` : account].join(' · ')
  }
  const meter = (w?: SnapWindow) => w && shownCred ? meterOf(w, shownCred, now, sess.clientLocale, !!bandError) : undefined
  if (shownCred) five = meter(windowOf(shownCred, '5h'))
  // On a direct login Claude Code reports the account's limits after a reply: once it has, one it
  // does not name is one the plan does not have.
  const reported = !sess.proxied && sess.rateLimits.length > 0
  // A limit the plan does not have gets no tile; the quota pane says so.
  const noFive = !five && (sess.proxied ? Boolean(shownCred?.absent?.includes('5h')) : lacksFiveHour(sess.rateLimits))
  const fable = sess.proxied && noFive && (acct?.provider ?? likely?.provider) === 'claude'
  if (shownCred) week = meter(fable && isFable(model) ? windowOf(shownCred, '7d') : weeklyFor(shownCred, model))
  const quota: Quota[] = []
  if (!noFive) quota.push({ key: 'five', short: '5h', label: '5-hour', meter: five, missing: t(missingText(shownCred, '5h')) })
  quota.push({ key: 'week', short: '7d', label: 'Weekly', meter: week, missing: t(reported ? 'no such limit' : missingText(shownCred, '7d')) })
  if (fable) {
    quota.push({
      key: 'fable', short: 'fable', label: 'Weekly Fable', meter: meter(windowOf(shownCred, '7d_fable')),
      missing: t(shownCred?.absent?.includes('7d_fable') ? 'no separate limit' : missingText(shownCred, '7d_fable')),
    })
  }
  const limiting = windowOf(shownCred, shownCred?.limiting_window ?? '')
  const primary = meter(limiting)
  if (limiting && primary && !quota.some(q => q.meter?.label === primary.label)) {
    quota.unshift({ key: 'limit', short: primary.label, label: primary.label, meter: primary, missing: '' })
  }
  for (const q of quota) {
    if (primary && q.meter?.label === primary.label) q.limiting = true
    if (q.key !== 'limit') q.label = windowName(q.key === 'five' ? '5h' : q.key === 'week' ? '7d' : '7d_fable', sess.clientLocale)
    if (q.key !== 'fable' && sess.clientLocale && sess.clientLocale !== 'en') q.short = q.label
    if (q.meter && !sess.proxied) q.meter.label = q.label
  }
  const poolView = sess.proxied ? acct?.view ?? snap?.providers[providerOfModel(sess.model)] : undefined
  const all = poolView && poolView.credentials.length ? pooled(poolView) : null
  if (all && bandError) all.stale = true
  // How many are in use, while one is left out. A reading that is missing says why there is no mean.
  const chosen = all && poolView && all.parts.every(p => p !== null) ? choiceText(poolView, sess.clientLocale) : ''

  const cs = cold ? { state: 'cold' as const, leftMs: 0, frac: 0 } : cacheState(cache, now)

  // The provider the session asks for, which `back` returns a routed session to.
  const original = acct?.session.requested_model ? providerOfModel(acct.session.requested_model) : acct?.provider ?? ''
  // Providers this proxy has accounts and models for: the switch menu offers the others, and while
  // routed the route's own too, for another of its models. None while a policy turns routes to
  // another provider off; a plugin that does not say so keeps the menu.
  const switchProviders = acct && snap && snap.config.transfer !== 'off'
    ? Object.keys(snap.providers).filter(p => (route ? p !== original : p !== acct.provider) && latestModels(models, p).length)
    : []
  // Commands reach the proxy as the snapshot does: not while it gives none.
  const canSend = !bandError
  const identify = canSend && identifyClient(sess, acct)
  const hasOther = acct && otherAccounts(acct.view, acct.session.auth_id).length > 0
  const canSwitch = Boolean(acct && canSend && (hasOther || switchProviders.length || saved))

  // A move ends what is cached: from the reader's size (confirmColdAbove; 0 any), the band says
  // what it costs first.
  const asks = cache.prompt >= settings.confirmAbove && !cold && cs.state !== 'unknown'
  const pick = (move: Move) => {
    // A manual provider change needs disclosure even with a cold or short conversation.
    if (asks || (move.action === 'route' && move.fields.provider === 'codex')) act.ui({ confirm: 'move', move, switchStep: '' })
    else act.send(move)
  }
  // Back from a model's fallback goes to that model; from another provider, to the session's own.
  const backName = saved?.from ? modelTitle(saved.from) : providerTitle(original)
  const unroute: Move = { action: 'unroute', fields: {}, text: t('Back to {0}', backName) }

  const life = ui.noticeLife?.text === ui.notice ? ui.noticeLife : null
  // A command still on its way has nothing to dismiss: its outcome follows.
  const onItsWay = ui.pending.some(p => sendingText(p) === ui.notice)
  const notice: Row | null = ui.notice && !(life && now >= life.until)
    ? {
      key: 'notice', tone: ui.noticeIsError ? 'warn' : 'info', title: ui.notice, detail: '', short: life?.short || undefined, acts: [], busy: ui.busy && !ui.handoffNotice,
      close: ui.busy || onItsWay ? undefined : { key: 'dismiss', label: t('ok'), run: () => act.ui({ notice: '' }) },
    }
    : null
  const facts: Facts = {
    t, locale: sess.clientLocale, empty: sess.proxied && !shownCred,
    proxied: sess.proxied,
    acct,
    account,
    note,
    route: route?.model ?? '',
    model,
    modelName: `${model.replace(/^claude-/, '')}${longContext}`,
    effort: sess.effort,
    isCodex,
    quota,
    ctx,
    cache: { ...cs, rate: hitRate(cache), cold, cost, tokens: cache.prompt },
    pool: all ? {
      ...all, limited: chosen !== '',
      caption: [...(chosen ? [chosen] : [t('Weekly'), `${all.parts.filter(x => x !== null).length}/${all.parts.length}`]), all.stale ? t('stale') : ''].filter(Boolean).join(' · '),
    } : null,
    controls: {
      switch: canSwitch
        ? { key: 'switch', label: hasOther ? t('switch account') : t('change model'),
          run: () => act.ui({ confirm: 'switch', switchStep: '' }) }
        : identify ? { key: 'identify', label: identify.label, run: () => act.ui({ confirm: 'identify' }) } : undefined,
      unroute: saved && canSend ? { key: 'unroute', label: phrases(sess.clientLocale)('back', modelTitle(saved.from || acct?.session.requested_model || original)), run: () => pick(unroute) } : undefined,
      quota: sess.proxied && (shownCred || poolView?.credentials.length) ? { key: 'quota', label: t('quota'), run: act.quota } : { key: 'settings', label: t('settings'), run: act.settings },
    },
    extra: null,
    confirmCold: asks,
    top: null,
    under: null,
  }
  const [top = null, under = null] = rowsAbove(i, facts, act, notice, { pick, unroute, switchProviders, original })
  // A policy refresh can close a question before the user presses Cancel.
  // Only a visible question may suppress other actions.
  const asking = top?.key === 'ask' || under?.key === 'ask'
  return { ...facts, top, under, extra: extraRow(i, act, acct, model, asking) }
}

type Menu = { pick: (move: Move) => void; unroute: Move; switchProviders: string[]; original: string }

/**
 * The rows above the band, at most two, the more important first. A warning keeps the first while it
 * is true. What the reader has under way goes under it, so a control always shows what it did: the
 * question they opened, else the action running or on its way, else one that failed, else a handoff
 * that ended: its words name the saved note. Another action that worked is told only where no
 * warning is.
 */
function rowsAbove(i: BandInput, f: Facts, act: Do, notice: Row | null, menu: Menu): (Row | null)[] {
  const { ui, bandError } = i
  const { acct, t } = f
  const question = questionRow(i, f, act, menu)
  const offer = !bandError && acct ? offerRow(i, act, acct.session, f.model) : null
  const asks = offer?.tone === 'ask'
  // Without a way to close it, a notice is of an action that has not ended.
  const failed = notice?.close && ui.noticeIsError ? notice : null
  const progress = notice && !notice.close ? notice
    // A choice of provider that failed is told in the question's place and words.
    : failed && asks ? { ...failed, close: { ...failed.close!, label: offerWords(i.sess).ok }, wrap: true } : failed
  const live = liveRows(i, acct)
  const answering = ui.pending.some(p => p.offer && sendingText(p) === ui.notice)
  const first = bandError ? { key: 'alert', tone: awaitsFirstRequest(bandError) ? 'info' : 'warn', title: bandErrorText(bandError, t), detail: '', acts: [] } satisfies Row
    : live ? liveRow(live)
    : asks && !question && !failed && !answering ? offer
    : warningRow(i, f, act, offer)
  const handedOff = notice && ui.notice === ui.handoffNotice ? notice : null
  if (first) return [first, question ?? progress ?? handedOff]
  if (question) return [question, progress]
  return [progress ?? (asks ? null : offer) ?? notice ?? noteRow(i, f, act, menu)]
}

const handoffAct = (t: Translate, act: Do): Act => ({ key: 'alert-handoff', label: t('hand off'), main: true, run: () => act.ui({ confirm: 'handoff' }) })

/** What a cold turn rewrites and what that costs, in the languages W has no words for. */
const rewriteEstimate = ({ t, locale }: Facts, tokens: number, cost: Facts['cache']['cost']) => [
  t('rewrites {0}', t('{0} tokens', fmtTokens(tokens, locale))),
  cost ? `${t('API prices')} ≈${fmtUsd(cost.cold, locale)} (${t('{0} warm', fmtUsd(cost.warm, locale))})` : '',
].filter(Boolean).join(' · ')

/** The question the reader opened. Without data from the proxy, only the handoff's: it needs none. */
function questionRow(i: BandInput, f: Facts, act: Do, menu: Menu): Row | null {
  const { ui, now, cache, bandError } = i
  const { acct, t } = f
  const local = f.locale && f.locale !== 'en'
  const cancel = (patch: Partial<UiState> = {}): Act => ({ key: 'no', label: t('cancel'), run: () => act.ui({ confirm: '', switchStep: '', move: null, ...patch }) })
  const ask = (title: string, detail: string, acts: Act[], close = cancel(), brief?: string): Row => ({
    key: 'ask', tone: 'ask', title, detail, brief,
    ...(ui.confirm === 'handoff' || ui.confirm === 'move' ? { acts: [close, ...acts] } : { acts, close }),
  })

  if (ui.confirm === 'handoff') {
    const q = { title: t('Create a summary for a new conversation?'), detail: t('After saving the summary, Claude clears this conversation and starts a new one.') }
    return ask(q.title, q.detail, [{ key: 'yes-handoff', label: t('hand off'), main: true, run: () => act.handoff({}) }])
  }
  if (bandError) return null
  if (ui.confirm === 'move' && ui.move && acct) {
    const move = ui.move
    if (move.action === 'route' && i.snap?.config.transfer === 'off') return null
    const target = move.action === 'route' ? move.fields.model ?? f.model
      : move.action === 'unroute' ? acct.session.route?.from || acct.session.requested_model || f.model : f.model
    const cost = turnCost(target, cache.prompt, cache.ttlMs)
    if (move.action === 'route' && move.fields.provider === 'codex') {
      const say = phrases(f.locale)
      const name = move.fields.model ?? ''
      const back = say('back', modelTitle(acct.session.route?.from || acct.session.requested_model || f.model))
      const handoff = { key: 'handoff-move', label: t('hand off first'), run: () => act.handoff({ move }) }
      return { key: 'ask', tone: 'ask', title: say('moveAsk', name), detail: [say('askRisk', back), f.confirmCold && rewriteEstimate(f, cache.prompt, cost)].filter(Boolean).join(' '), wrap: true,
        acts: [cancel(), { key: 'yes-move', label: say('useIt', name), run: () => act.send(move) }, ...(f.confirmCold ? [handoff] : [])] }
    }
    const q = local
      ? { title: move.text + (f.locale === 'ru' ? '?' : '？'), detail: `${t('Cache may be rebuilt')} · ${rewriteEstimate(f, cache.prompt, cost)}`, brief: undefined }
      : W.moveAsk(move.text, rewriteText(cache.prompt, cost), rewriteBrief(cache.prompt, cost))
    return ask(q.title, q.detail,
      [
        { key: 'yes-move', label: move.action === 'switch' ? t('switch account') : move.action === 'route' ? t('change model') : t('go back'), main: true, run: () => act.send(move) },
        { key: 'handoff-move', label: t('hand off first'), run: () => act.handoff({ move }) },
      ],
      cancel(),
      q.brief)
  }
  const client = identifyClient(i.sess, acct)
  if (ui.confirm === 'identify' && client)
    return { ...ask(client.label, client.reference, []), wrap: true }
  if (ui.confirm === 'switch' && acct && (!ui.switchStep || menu.switchProviders.includes(ui.switchStep))) {
    // Two steps: accounts of this provider and the providers to route to, then that provider's models.
    if (ui.switchStep) {
      const provider = ui.switchStep
      return ask(t('{0} model', providerTitle(provider)), '', [
        ...latestModels(i.models, provider).map((m): Act => f.route === m
          ? { key: `model-${m}`, label: `${m} (${t('now')})`, name: true }
          : { key: `model-${m}`, label: m, name: true, main: true, run: () => menu.pick({ action: 'route', fields: { provider, model: m }, text: t('Switch to {0}', m) }) }),
        { key: 'back', label: t('‹ back'), run: () => act.ui({ switchStep: '' }) },
      ])
    }
    const route = savedRouteFor(acct.session, i.sess.model)
    const target = (x: SnapCred): Pick<Act, 'label' | 'parts'> => {
      const say = phrases(f.locale)
      const windows = [windowOf(x, '5h'), weeklyFor(x, f.model), windowOf(x, x.limiting_window ?? '')]
      const gauges = windows.flatMap((w, n) => {
        if (!w || windows.indexOf(w) !== n) return []
        const m = meterOf(w, x, now, f.locale, false)
        const tail = resetCaption(m, now, f)
        return [[m.label, say('left', leftFigure(m.remaining)), tail].filter(Boolean).join(' ')]
      })
      const reading = [planLabel(acct.provider, x.plan), restText(x, now, f.locale),
        ...(gauges.length ? gauges : [t('No reading yet')])].filter(Boolean).join(' · ')
      const label = say('choose', x.label)
      return { label: label + ' · ' + reading, parts: [label, reading] }
    }
    const inactive = (x: SnapCred) => {
      const time = recoveryAt(x, f.model, now)
      const state = time ? t('{0} back {1}', x.label, clockTime(time, now, f.locale))
        : !inUse(x) || x.disabled ? cannotTake(x, f.model, now, f.locale) : x.label + ' · ' + t('unavailable')
      return [state, planLabel(acct.provider, x.plan)].filter(Boolean).join(' · ')
    }
    const ready = new Set(switchTargets(acct.view, acct.session.auth_id, acct.session.blocked).map(x => x.id))
    return ask(menu.switchProviders.length ? t('Switch account or change model') : t('switch account'), '', [
      ...(client ? [{ key: 'identify', label: client.label, run: () => act.ui({ confirm: 'identify' }) }] : []),
      ...otherAccounts(acct.view, acct.session.auth_id).sort((a, b) => Number(ready.has(b.id)) - Number(ready.has(a.id))).map((x): Act => ready.has(x.id)
        ? { key: `to-${x.id}`, ...target(x), name: true, main: true, run: () => menu.pick({ action: 'switch', fields: { auth_id: x.id }, text: t('Switch to {0}', x.label) }) }
        : { key: `not-${x.id}`, label: inactive(x), name: true }),
      ...(route ? [{ key: 'unroute', label: f.controls.unroute?.label ?? t('Back to {0}', providerTitle(menu.original)), main: true, run: () => menu.pick(menu.unroute) }] : []),
      ...menu.switchProviders.map((p): Act => ({ key: `prov-${p}`, label: `${providerTitle(p)} ›`, main: true, run: () => act.ui({ switchStep: p }) })),
    ])
  }
  return null
}

/** The warning that holds now, the most urgent first. */
function warningRow(i: BandInput, f: Facts, act: Do, offer: Row | null): Row | null {
  const { ui, snap, now, working } = i
  const { acct, cache: c, t } = f
  // Its button goes while its question is open or a handoff runs: the row below says so.
  const handoff = working || ui.busy || ui.confirm === 'handoff' ? [] : [handoffAct(t, act)]
  if (offer?.tone === 'warn') return offer
  const alert = pickAlert(snap, acct, now, ui.dismissedSwitch, i.sess.model, i.sess.clientLocale)
  if (alert && alert.action !== 'dismiss') {
    const acts = alert.action === 'handoff' ? handoff : []
    const unverified = alert.stop && acct?.session.owner_unverified
    const detail = [alert.detail, unverified ? offerWords(i.sess).unverified : ''].filter(Boolean).join(' · ')
    return { key: 'alert', tone: alert.level, title: alert.text, detail, aside: Boolean(alert.detail) || undefined, short: alert.short, acts, wrap: unverified || undefined }
  }
  const reminder = acct?.session.reminder
  const dismissed = ui.dismissedReminders ?? []
  if (reminder && !dismissed.includes(reminder.episode)) {
    const words = reminderWords(reminder, i.sess, now - i.live.skew)
    if (words) return {
      key: 'alert', tone: 'warn', title: words.title, detail: words.detail, short: words.short, acts: [],
      close: {
        key: 'reminder-ok', label: words.ok,
        run: () => act.ui({ dismissedReminders: [...dismissed, reminder.episode].slice(-DISMISSED_KEPT) }),
      },
    }
  }
  const cold = c.cold
  // The running turn pays for the spell it started in: meanwhile only a move that waits for the next.
  if (cold && (!working || moveWaits(cold, acct, i.live)) && cold.tokens >= COLD_NOTICE_FLOOR && !coldConfirmed(cold, ui.coldDismissed)) {
    const cause = cold.reason === 'expired'
      ? t('Expired {0} ago', duration(fmtDuration(Math.max(1, now - i.cache.lastAt - i.cache.ttlMs)), f.locale))
      : cold.reason === 'model' ? t('Model changed') : t('Account changed')
    return {
      key: 'alert', tone: 'warn', title: cause, detail: [t('Next turn rebuilds the cache'), rewriteEstimate(f, cold.tokens, c.cost)].join(' · '),
      acts: handoff, close: { key: 'cold-ok', label: t('ok'), run: () => act.ui({ coldDismissed: cold.key }) },
    }
  }
  // The last of them, with nothing to dismiss it: the others pass, this one holds until it is put right.
  if (i.sess.proxied && snap?.accounts_unread) {
    const title = t('Your choice of accounts could not be read. Every account is used.')
    return { key: 'alert', tone: 'warn', title, detail: '', short: title.split(/[，。.]\s*/).filter(Boolean).join(' · '), acts: [] }
  }
  return null
}

/** What the reader may want to know: a move or a fallback that was made, or a context filling up. */
function noteRow(i: BandInput, f: Facts, act: Do, menu: Menu): Row | null {
  const { ui, snap, now, settings, working } = i
  const { acct, t } = f
  const alert = pickAlert(snap, acct, now, ui.dismissedSwitch, i.sess.model, i.sess.clientLocale)
  if (alert) {
    // Back to the account a move left, by today's switch and its question about a cold turn.
    const back = alert.back && acct
      ? switchTargets(acct.view, acct.session.auth_id, acct.session.blocked).find(c => c.id === alert.back) : undefined
    const acts: Act[] = back
      ? [{ key: 'switch-back', label: t('switch back'), run: () => menu.pick({ action: 'switch', fields: { auth_id: back.id }, text: t('Switch to {0}', back.label) }) }]
      : []
    const route = acct?.session.route
    const fallback = route?.auto && route.from ? `fallback:${route.from}:${route.model}` : ''
    const dismissed = [...ui.dismissedSwitch, alert.key ?? '']
    const kept = dismissed.filter(key => !key.startsWith('fallback:')).slice(-DISMISSED_KEPT)
    const saved = dismissed.find(key => key.startsWith('fallback:') && (route
      ? key === fallback
      : !sameModel(acct?.session.requested_model || acct?.session.model || '', key.split(':')[1]!)))
    if (saved) kept.unshift(saved)
    return { key: 'alert', tone: alert.level, title: alert.text, detail: '', short: alert.short, acts, close: { key: 'alert-ok', label: t('ok'), run: () => act.ui({ dismissedSwitch: kept }) } }
  }
  const used = f.ctx ? Math.round(100 - f.ctx.left) : 0
  if (settings.handoffAt > 0 && used >= settings.handoffAt && !working && (!ui.handoffDismissedAt || used >= ui.handoffDismissedAt + 10)) {
    return {
      key: 'alert', tone: 'info', title: [t('Context'), usedFigure(100 - used, t)].join(' '), detail: t('Create a summary for a new conversation?'),
      acts: [handoffAct(t, act)], close: { key: 'handoff-ok', label: t('ok'), run: () => act.ui({ handoffDismissedAt: used }) },
    }
  }
  return null
}

/**
 * The live rows, from the band's own main step and the plugin's retry of its account: while a retry
 * runs, shown only while the step has had no content since the first failure; else, a step with no
 * content in its first 30 seconds (the hang watch). Times the plugin gives are on its clock,
 * compared on the band's shifted by the skew of the last read.
 */
function liveRows(i: Pick<BandInput, 'live' | 'now' | 'sess'>, acct: SessionAccount | null): Words | null {
  const locale = i.sess.clientLocale
  const t = translate(locale)
  const local = locale && locale !== 'en'
  const step = i.live.step
  if (!step || !acct) return null
  const s = acct.session
  const onBand = (iso: string) => Date.parse(iso) + i.live.skew
  const label = (id: string | undefined) => acct.view.credentials.find(c => c.id === id)?.label
  const next = label(s.takeover)
  const r = s.retry
  if (r) {
    if (answeredSince(step, r.first_failure_at, i.live.skew)) return null
    const from = label(r.account) ?? t('Account')
    const noQuota = !switchTargets(acct.view, r.account, s.blocked).length
    if (local && r.try_started_at) {
      const elapsed = duration(fmtWait(i.now - onBand(r.try_started_at)), locale)
      return { text: [from, localizedCause(r.cause, locale), t('Retrying'), elapsed, next ? `${t('Likely next')} ${next}` : noQuota ? t('No account ready') : ''].filter(Boolean).join(' · ') }
    }
    if (r.try_started_at) return W.running(from, r.cause, i.now - onBand(r.try_started_at), next, noQuota)
  }
  if (step.contentAt === 0 && i.now - step.startedAt >= HANG_WATCH_MS) return local ? { text: `${t('No answer')} · ${duration(fmtWait(i.now - step.startedAt), locale)}` } : W.hangWatch(i.now - step.startedAt, Boolean(next))
  return null
}

/** A live row: a warning, which goes when it stops being true. */
const liveRow = (w: Words): Row => ({ key: 'alert', tone: 'warn', title: w.text, detail: '', short: w.short, acts: [] })

/** How long the band's main step goes with no content before it says so. */
const HANG_WATCH_MS = 30_000

/** A row of the band's settings in the pane: what it is, and where it stands. */
export type SettingRow = { label: string; value: string; act?: Act }

/** The band's settings as the pane lists them: the handoff suggestion, and when a switch asks first. */
export function settingsRows(settings: Settings, locale: SessionInfo['clientLocale']): SettingRow[] {
  const t = translate(locale)
  return [
    { label: t('Handoff suggested'), value: settings.handoffAt > 0 ? t('from {0}% of the context', settings.handoffAt) : t('off') },
    { label: t('A switch asks first'), value: settings.confirmAbove > 0 ? t('from {0} tokens, while the cache is warm', fmtTokens(settings.confirmAbove, locale)) : t('at any size, while the cache is warm') },
  ]
}
