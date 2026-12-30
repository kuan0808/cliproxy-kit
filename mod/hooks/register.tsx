// quota-band: the cards above the Claude Code prompt. Session, context and cache come from
// Claude Code itself; accounts, quota and routing come from the proxy's quota-pilot snapshot.
// What the band shows is decided once (view.ts) and drawn per surface: in character cells in a
// terminal (terminal.tsx), as cards in the desktop app (desktop.tsx).
import { atom, read, update } from 'claude-code'
import { offerFailure } from './offer'
import { TITLE_FIELD, windowsTranscript } from './windowsTranscript'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { BandError, CacheInfo, Live, ModelInfo, Move, Pending, SessionAbout, SessionInfo, Snap, UiState } from '../types'
import { desktopBand, lengthBar } from './desktop'
import { translate, type Translate } from './copy'
import { clientLocale, sendingText } from './extra'
import {
  C,
  DESK,
  HANDOFF_PROMPT,
  bandErrorText,
  cacheTtlMs,
  isAnthropicHost,
  lacksFiveHour,
  movedKey,
  parseModels,
  readBand,
  repoOf,
  routeFor,
  sessionAccount,
  settingsOf,
  settlePending,
  stepAfter,
  stepClock,
  type Settings,
} from './logic'
import { accountsPart, quotaPane } from './pane'
import { cellBar, terminalBand } from './terminal'
import { bandFacts, settingsRows, type BandInput, type Do, type Handoff, type SettingRow } from './view'
import { awaitsFirstRequest, W } from './wording'

const PANE = 'quota'

const EMPTY_SESSION: SessionInfo = {
  id: '', model: '', effort: '', cwd: '',
  contextTokens: null, contextWindow: 0, rateLimits: [], proxied: false, home: '',
}
const EMPTY_ABOUT: SessionAbout = { id: '', transcript: '', eventTitle: '', fileTitle: '', fileTitleAt: 0, request: '', start: '', root: '', repo: '' }
const EMPTY_CACHE: CacheInfo = { lastAt: 0, prompt: 0, read: 0, creation: 0, input: 0, ttlMs: 0, lastAnswer: '', model: '', route: '' }
const EMPTY_UI: UiState = {
  switchStep: '', confirm: '', move: null, held: '', coldDismissed: '', handoffDismissedAt: 0, afterHandoff: null,
  pending: [], notice: '', noticeIsError: false, busy: false,
  viewOverride: '', viewPhase: '', viewTurn: 0, turns: 0, dismissedSwitch: [], noticeLife: null,
}

const snapA = atom({ plugin: 'quota-band', key: 'snap' } as const, null)
const bandErrorA = atom({ plugin: 'quota-band', key: 'bandError' } as const, null)
const nowA = atom({ plugin: 'quota-band', key: 'now' } as const, 0)
const sessA = atom({ plugin: 'quota-band', key: 'session' } as const, EMPTY_SESSION)
const aboutA = atom({ plugin: 'quota-band', key: 'about' } as const, EMPTY_ABOUT)
const cacheA = atom({ plugin: 'quota-band', key: 'cache' } as const, EMPTY_CACHE)
const uiA = atom({ plugin: 'quota-band', key: 'ui' } as const, EMPTY_UI)
const modelsA = atom({ plugin: 'quota-band', key: 'models' } as const, [] as ModelInfo[])
const liveA = atom({ plugin: 'quota-band', key: 'live' } as const, { step: null, skew: 0 } as Live)

// What a step's stream reads at once, without awaiting the atoms: the last snapshot, the session,
// and the band's live step.
const seen: { snap: Snap | null; sess: SessionInfo; live: Live } = { snap: null, sess: EMPTY_SESSION, live: { step: null, skew: 0 } }

type $T = EngineInterface

const updateLive = ($: $T, change: (live: Live) => Live) => {
  seen.live = change(seen.live)
  return update($, liveA, () => seen.live)
}

/** The failure of the session's account the band last read of, while the plugin retries it. */
const knownFailure = (): string | undefined => seen.snap?.sessions[seen.sess.id]?.retry?.first_failure_at

/** The plugin's settings (its `userConfig`), as the module last loaded with them. */
let settings: Settings = settingsOf({})

/** Patch the band's UI state; typed so literal fields keep their union types. */
const setUi = ($: $T, patch: Partial<UiState>) => update($, uiA, (u: UiState): UiState => ({ ...u, ...patch }))

const kitPath = (home: string, rest: string) => `${home}/.cache/cliproxy-kit/${rest}`

/**
 * What the band reads to decide what it shows: as of its last refresh for a drawing, or as of now
 * (`fresh`) for a decision that cannot wait for one.
 */
async function bandInput($: $T, working: boolean, fresh = false): Promise<BandInput> {
  const [snap, bandError, polled, sess, cache, ui, models, live] = await Promise.all([
    read($, snapA), read($, bandErrorA), read($, nowA), read($, sessA), read($, cacheA), read($, uiA), read($, modelsA), read($, liveA),
  ])
  const now = fresh ? await $.clock.now() : polled || Date.now()
  return { snap, bandError, now, sess, cache, ui, models, settings, working, live }
}

// ---- data refresh ----

/** How long a read of the proxy, and a step's wait for the band's read after it, may take. */
const READ_DEADLINE_MS = 3_000

/**
 * What `call` answers, or `late()` once the deadline passed first: `$.http.fetch` takes no time
 * limit, so a timer is raced against it. A call that lost goes on unheard.
 */
function inTime<T>($: $T, call: Promise<T>, late: () => T): Promise<T> {
  let timer: Timer | undefined
  const gaveUp = new Promise<void>(resolve => {
    timer = $.clock.after(READ_DEADLINE_MS, resolve)
  })
  return Promise.race([call, gaveUp.then(late)]).finally(() => timer?.cancel())
}

const MAX_FETCHES = 3
const fetchesInFlight = new Map<string, number>()

/**
 * A read of the proxy that rejects as a network error once it outlasts the deadline. A command it
 * carries whose request, still open when the read gave up, ends without a snapshot goes with the
 * next read, as one whose read ends so in time does (refreshOnce).
 */
async function fetchInTime($: $T, url: string, headers: Record<string, string>, command?: Command) {
  const active = fetchesInFlight.get(url) ?? 0
  if (active >= MAX_FETCHES) throw new Error(W.readGaveUp(READ_DEADLINE_MS))
  fetchesInFlight.set(url, active + 1)
  let call = $.http.fetch(url, { headers }).finally(() => {
    const left = fetchesInFlight.get(url)! - 1
    if (left) fetchesInFlight.set(url, left)
    else fetchesInFlight.delete(url)
  })
  let gaveUp = false
  if (command) {
    commandInFlight = command
    call = call
      .then(
        r => {
          if (gaveUp && commandInFlight === command) {
            const { snap, error } = readBand(r.status, r.text)
            if (lostAccess(error) || snap && !snap.sessions[command.session]) return forgetOwner($).then(() => r)
            if (!snap) putBack(command)
          }
          return r
        },
        err => {
          if (gaveUp && commandInFlight === command) putBack(command)
          throw err
        }
      )
      .finally(() => {
        if (commandInFlight !== command) return
        commandInFlight = undefined
        if (outbox.length) void refresh($, false)
      })
  }
  return inTime($, call, () => {
    gaveUp = true
    throw new Error(W.readGaveUp(READ_DEADLINE_MS))
  })
}

/**
 * Keep the original id so a later snapshot can settle the pending command even if the
 * acknowledgement comes from the first attempt.
 */
function putBack(command: Command) {
  if (!command.episode) outbox.unshift(command)
}

// One refresh runs at a time, so a slow one never writes over the result of a newer one, and at
// most one waits behind it, standing for every request made meanwhile (a full one if any was):
// a slow network read never builds a queue.
let running: Promise<Snap | null> | null = null
let waiting: Promise<Snap | null> | null = null
let waitingFull = false
// Commands for a proxy read over the network, each sent with the next read of /band (see
// sendCommand): plugin resources are read-only routes.
type Command = { command_id: string; session: string; episode?: string }
const outbox: Command[] = []
let commandInFlight: Command | undefined
let proxy: { url: string; token: string } | undefined
let ownership = 0

function lostAccess(error: BandError | null) {
  return error && (error.kind === 'body' || error.kind === 'status' && [401, 403, 404].includes(error.status))
}

function invalidateCommands() {
  seen.snap = null
  outbox.length = 0
  commandInFlight = undefined
}

/**
 * Drop what the proxy said of this session, once: with no snapshot, command or queued move held there
 * is nothing to drop, and a proxy that keeps refusing changes nothing here. A handoff works on this
 * conversation alone, so one running goes on, without its queued move. A proxy that only restarted
 * (`restarted`) still knows the session: what the reader dismissed, the view they chose, the handoff's
 * question and the cache reading are not the old run's, and stay.
 */
async function forgetOwner($: $T, restarted = false) {
  answeredBy = ''
  const [held, before] = await Promise.all([read($, snapA), read($, uiA)])
  if (!held && !commandInFlight && !outbox.length && !before.pending.length && !before.afterHandoff) return
  ownership++
  invalidateCommands()
  const t = translate((await read($, sessA)).clientLocale)
  await update($, snapA, () => null)
  if (!restarted) await update($, cacheA, c => ({ ...EMPTY_CACHE, ttlMs: c.ttlMs, route: null }))
  await update($, uiA, (u: UiState): UiState => {
    const kept: UiState = restarted
      ? { ...u, pending: [], afterHandoff: null, switchStep: '', move: null, confirm: u.confirm === 'handoff' ? u.confirm : '' }
      : { ...EMPTY_UI, turns: u.turns, busy: u.busy, held: u.held }
    if (u.notice && u.notice === u.handoffNotice) {
      const notice = u.afterHandoff ? notApplied(u.notice, u.afterHandoff, t) : u.notice
      return { ...kept, notice, handoffNotice: notice, noticeIsError: u.noticeIsError || !!u.afterHandoff }
    }
    if (restarted && !u.pending.length && !u.afterHandoff) return kept
    const unconfirmed = u.pending.length > 0 || !!u.afterHandoff || u.notice.endsWith(t('Unconfirmed. Check again.'))
    return {
      ...kept,
      notice: unconfirmed ? t('Unconfirmed. Check again.') : '', noticeIsError: unconfirmed,
    }
  })
}

// The base URL whose /band has answered with a snapshot: quota-pilot is there. Only it is told
// what the session is about (refreshOnce).
let answeredBy = ''

function refresh($: $T, full: boolean): Promise<Snap | null> {
  if (!running) {
    running = refreshOnce($, full).catch(() => null).finally(() => { running = null })
    return running
  }
  waitingFull ||= full
  waiting ??= running.then(() => {
    const wanted = waitingFull
    waiting = null
    waitingFull = false
    return refresh($, wanted)
  })
  return waiting
}

/** The locale Claude Code runs in, as the environment names it. */
async function langOf($: $T): Promise<string> {
  const [all, messages, lang] = await Promise.all([$.env.get('LC_ALL'), $.env.get('LC_MESSAGES'), $.env.get('LANG')])
  return all || messages || lang || ''
}

/** The user's folder. Windows names it in USERPROFILE and with backslashes; "/" works there too. */
async function homeOf($: $T): Promise<string> {
  const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
  return /^[A-Za-z]:\\/.test(home) ? home.replaceAll('\\', '/') : home
}

async function refreshOnce($: $T, full: boolean): Promise<Snap | null> {
  const gen = generation
  const [home, base, ttl, authToken, apiKey, lang] = await Promise.all([
    homeOf($),
    $.env.get('ANTHROPIC_BASE_URL'),
    $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL'),
    $.env.get('ANTHROPIC_AUTH_TOKEN'),
    $.env.get('ANTHROPIC_API_KEY'),
    langOf($),
  ])
  const [id, model, usage, cwd] = await Promise.all([$.session.id(), $.session.model(), $.session.usage(), $.session.cwd()])
  // The desktop app points its sessions at Anthropic's own API, signed in to the app's account:
  // no proxy there, so the band shows that account's own limits.
  const proxied = Boolean(base) && !isAnthropicHost(base)
  const now = await $.clock.now()
  const prev = await read($, sessA)
  if (generation !== gen) return null
  const next: SessionInfo = {
    ...prev,
    clientLocale: clientLocale(lang),
    zhTW: /^zh[-_](TW|Hant)\b/i.test(lang),
    id, model, cwd, proxied, home,
    contextTokens: usage.context.tokens ?? null,
    contextWindow: usage.context.window,
    rateLimits: usage.rateLimits.map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt })),
  }
  seen.sess = next
  if (JSON.stringify(next) !== JSON.stringify(prev)) await update($, sessA, () => next)
  const ttlMs = cacheTtlMs(ttl, Boolean(authToken || apiKey))
  if ((await read($, cacheA)).ttlMs !== ttlMs) await update($, cacheA, c => ({ ...c, ttlMs }))

  // Everything comes from the proxy, over the network, with the key Claude Code sends it (none for
  // a proxy without api-keys): the same wherever the proxy runs (beside it, in a container, on a
  // server).
  const token = authToken || apiKey || ''
  const url = proxied && base ? base.replace(/\/+$/, '') : ''
  if (proxy && (proxy.url !== url || proxy.token !== token)) {
    await forgetOwner($)
    await update($, bandErrorA, () => null)
    await update($, modelsA, () => [])
  }
  if (generation !== gen) return null
  const current = currentConversation()
  proxy = { url, token }
  let snap: Snap | null = null
  if (url) {
    const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {}
    if (full) {
      try {
        const r = await fetchInTime($, `${url}/v1/models`, auth)
        const list = r.ok ? parseModels(r.text) : null
        if (list) await update($, modelsA, () => list)
      } catch {
        // Keep any previous model list, and let the read of /band go on.
      }
    }
    // What only this device knows of the session goes in headers, kept out of the proxy's request
    // log, with a command waiting to be sent (see sendCommand). The session and its model always
    // go, as the snapshot is built from them; its title, folder and repository only to a base URL
    // that has answered with a snapshot, so a gateway that is not quota-pilot never gets them, and
    // the transcript is not read for a title before then.
    const told = answeredBy === url
    const about = await learnAbout($, id, now, told)
    if (!current()) return null
    const headers: Record<string, string> = { ...auth }
    const said: [string, string][] = [['X-Band-Session', id], ['X-Band-Model', model]]
    if (told) {
      said.push(
        ['X-Band-Title', about.eventTitle || about.fileTitle || about.request],
        ['X-Band-Cwd', about.start],
        ['X-Band-Root', about.root],
        ['X-Band-Repo', about.repo],
      )
    }
    for (const [name, value] of said) if (value) headers[name] = encodeURIComponent(value)
    const bandUrl = `${url}/v0/resource/plugins/quota-pilot/band`
    let command: Command | undefined
    if (!commandInFlight && (fetchesInFlight.get(bandUrl) ?? 0) < MAX_FETCHES && outbox.length) {
      // A command goes only while its pending entry waits: one that met no answer in its time is
      // not sent later.
      const waiting = new Set((await read($, uiA)).pending.map(p => p.id))
      if (!current()) return null
      while (outbox.length) {
        const next = outbox.shift()!
        if (next.session !== id || !waiting.has(next.command_id)) continue
        command = next
        break
      }
    }
    if (command) headers['X-Band-Command'] = encodeURIComponent(JSON.stringify(command))
    let error: BandError | null = null
    try {
      const r = await fetchInTime($, bandUrl, headers, command)
      ;({ snap, error } = readBand(r.status, r.text))
    } catch {
      error = { kind: 'network' }
    }
    // A command whose read ended without a snapshot goes with the next read. One whose read gave up
    // while its request is still open may yet arrive: it goes back only if that request ends so
    // (fetchInTime).
    const [previous, failedBefore] = await Promise.all([read($, snapA), read($, bandErrorA)])
    if (!current()) return null
    if (error && (previous || failedBefore?.hadData)) error.hadData = true
    const restarted = Boolean(snap && previous && previous.boot_id !== snap.boot_id)
    const disowned = lostAccess(error) || snap && previous?.sessions[id] && !snap.sessions[id]
    const lost = disowned || restarted
    if (lost) await forgetOwner($, !disowned)
    if (gen !== generation) return null
    if (command && !snap && !lost && !commandInFlight) putBack(command)
    if (snap) {
      answeredBy = url
      seen.snap = snap
    }
    // A read that fails keeps the last snapshot beside the reason.
    const old = lost ? null : previous
    if (snap && (snap.sequence !== old?.sequence || snap.boot_id !== old?.boot_id || snap.generated_at !== old?.generated_at || !!snap.sessions[id] !== !!old?.sessions[id])) {
      await update($, snapA, () => snap)
      // How far the band's clock is ahead of the proxy's, which stamps the snapshot as it builds it:
      // the plugin's times are compared on the band's clock shifted by it, to within the read's latency.
      const skew = now - Date.parse(snap.generated_at)
      if (Number.isFinite(skew)) await updateLive($, l => (l.skew === skew ? l : { ...l, skew }))
    }
    if (JSON.stringify(error) !== JSON.stringify(failedBefore)) await update($, bandErrorA, () => error)
    // Every read, changed or not: a command can also expire, or its proxy be gone.
    await settle($, snap ?? old)
    // After this read: a command goes with the next one, which waits for this one to end.
    if (snap && gen === generation) void moveAfterHandoff($, id, snap, now)
  } else if (await read($, bandErrorA)) {
    await update($, bandErrorA, () => null)
  }
  const refreshed = await $.clock.now()
  await update($, nowA, () => refreshed)
  return snap
}

/**
 * What the band on another device tells the proxy of this session: the folder it started in and
 * its repository, learned once (a `/cd` later does not move the session's past), and, while no
 * hook event has said a title, the title its transcript names and its first request, read at
 * most once a minute and only when `titled`. Only these fields are written, onto what is there
 * now, so a hook event that came meanwhile stays; an answer about a session that is no longer this
 * one is dropped.
 */
async function learnAbout($: $T, id: string, now: number, titled: boolean): Promise<SessionAbout> {
  const seen = await read($, aboutA)
  const known = seen.id === id ? { ...EMPTY_ABOUT, ...seen } : { ...EMPTY_ABOUT, id }
  const learned: Partial<SessionAbout> = {}
  if (!known.start) {
    const repo = await $.session.repo().catch(() => null)
    learned.start = await $.session.root()
    learned.root = repo?.root ?? ''
    learned.repo = repoOf(repo?.remote)
  }
  if (titled && known.transcript && !known.eventTitle && now - known.fileTitleAt >= TITLE_EVERY_MS) {
    const read = await readTranscript($, known.transcript, !known.request)
    learned.fileTitle = read.title
    learned.fileTitleAt = now
    if (read.request) learned.request = read.request
  }
  if (Object.keys(learned).length === 0) return known
  await update($, aboutA, cur => {
    if (cur.id && cur.id !== id) return cur
    return { ...EMPTY_ABOUT, ...(cur.id === id ? cur : { id }), ...learned }
  })
  // Facts go out with the id they are about: when another session took over meanwhile, what was
  // learned is still this one's, but nothing the new session's events said.
  const after = await read($, aboutA)
  return after.id === id ? { ...EMPTY_ABOUT, ...after } : { ...known, ...learned }
}

/** What a hook event says of a session: its transcript, and its title when it has one. */
async function heardAbout($: $T, id: string | undefined, transcript: string | undefined, title: string | undefined) {
  if (!id) return
  await update($, aboutA, cur => {
    const base = cur.id === id ? { ...EMPTY_ABOUT, ...cur } : { ...EMPTY_ABOUT, id }
    return { ...base, transcript: transcript || base.transcript, eventTitle: title?.trim() || base.eventTitle }
  })
}

// A title changes rarely: the transcript is read for it at most once a minute.
const TITLE_EVERY_MS = 60_000

// The titles in a transcript's last 8 MiB, then, when $3 asks, the user records in its first
// 64 MiB, passing over one of 4 MiB or more as the proxy's own reader does.
const TRANSCRIPT_READ = [
  'tail -c 8388608 "$1" | grep -oE "$2"',
  '[ "$3" = head ] || exit 0',
  `head -c 67108864 "$1" | grep -F '"type":"user"' | awk 'length($0) < 4194304' | head -c 4194304`,
].join('\n')

/**
 * A session's title as its transcript names it, read the way the proxy reads its own machine's:
 * the user's rename, else Claude Code's latest title; and, when asked, its first request. "" for
 * what is not there yet.
 */
async function readTranscript($: $T, path: string, request: boolean): Promise<{ title: string, request: string }> {
  try {
    let found: string
    if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(path)) {
      try {
        found = await transcriptParts($, path, request)
      } catch {
        const system = await $.env.get('SYSTEMROOT') || await $.env.get('SystemRoot')
        if (!system) return { title: '', request: '' }
        found = (await $.process.run(windowsTranscript(system, path, request))).stdout
      }
    } else {
      found = (await $.process.run(['sh', '-c', TRANSCRIPT_READ, 'sh', path, TITLE_FIELD, request ? 'head' : ''])).stdout
    }
    let custom = ''
    let ai = ''
    const records: string[] = []
    for (const line of found.split('\n')) {
      if (line.startsWith('{')) {
        records.push(line)
        continue
      }
      const m = /^"(customTitle|aiTitle)":("(?:[^"\\]|\\.)*")$/.exec(line.trim())
      if (!m) continue
      const value = String(JSON.parse(m[2] ?? '""'))
      if (m[1] === 'customTitle') custom = value
      else ai = value
    }
    return { title: custom || ai, request: request ? firstRequest(records) : '' }
  } catch {
    return { title: '', request: '' }
  }
}

/**
 * What TRANSCRIPT_READ prints, on Windows, read as parts of the file, at most
 * 4 MiB each: the titles in the last 8 MiB and, when asked, the user records of the first 64 MiB, up
 * to the part that holds the first request. Older versions use Windows PowerShell.
 */
async function transcriptParts($: $T, path: string, request: boolean): Promise<string> {
  const { size } = await $.fs.stat(path)
  const part = 4_194_304
  const bytesAt = async (offset: number, length: number) =>
    Uint8Array.fromBase64((await $.fs.read(path, { as: 'bytes', offset, length })).base64)
  const text = new TextDecoder()

  const tail = new Uint8Array(Math.min(size, 2 * part))
  for (let at = 0; at < tail.length; at += part) {
    tail.set(await bytesAt(size - tail.length + at, Math.min(part, tail.length - at)), at)
  }

  let records: string[] = []
  const end = request ? Math.min(size, 16 * part) : 0
  let isInLong = false // within a record of 4 MiB or more, which is passed over
  for (let offset = 0; offset < end;) {
    const bytes = await bytesAt(offset, Math.min(part, end - offset))
    if (bytes.length === 0) break
    // The next part starts where the last whole record of this one ends.
    const from = isInLong ? bytes.indexOf(10) + 1 : 0
    const to = offset + bytes.length >= end ? bytes.length : bytes.lastIndexOf(10) + 1
    records = text.decode(bytes.subarray(from, to)).split('\n').filter(line => line.includes('"type":"user"'))
    if (firstRequest(records)) break
    isInLong = to === 0
    offset += to || bytes.length
  }
  return [...text.decode(tail).match(new RegExp(TITLE_FIELD, 'g')) ?? [], ...records].join('\n')
}

/**
 * A session's first request, which names it on the proxy's Mac while Claude Code has given it no
 * title (`userPrompt` in the plugin's usage.go, the same rule): the opening line of the first text
 * a user record holds that Claude Code did not add, so no "Caveat:" note and no tagged block but
 * a <task>.
 */
function firstRequest(records: readonly string[]): string {
  for (const record of records) {
    let content: unknown
    try {
      const parsed: unknown = JSON.parse(record)
      if (!parsed || typeof parsed !== 'object' || (parsed as { type?: unknown }).type !== 'user') continue
      content = (parsed as { message?: { content?: unknown } }).message?.content
    } catch {
      continue // cut short by the read's limit
    }
    const texts = typeof content === 'string' ? [content]
      : Array.isArray(content) ? content.flatMap(p => p?.type === 'text' && typeof p.text === 'string' ? [p.text as string] : []) : []
    for (let text of texts) {
      text = text.trim()
      if (text.startsWith('Caveat:')) continue
      const tag = /^<([a-z_ -]+)>/.exec(text)
      if (tag) {
        if (tag[1] !== 'task') continue
        text = text.slice(tag[0].length).replaceAll('</task>', '')
      }
      const line = titleLine(text)
      if (line) return line
    }
  }
  return ''
}

/** One line of a title as the plugin's `cleanTitle` makes it: no invisible characters, at most 90. */
function titleLine(text: string): string {
  const line = (text.trim().split('\n')[0] ?? '').replace(/\p{Cf}/gu, '').split(/\s+/).filter(Boolean).join(' ')
  const chars = [...line]
  return chars.length > 90 ? `${chars.slice(0, 89).join('')}…` : line
}

/**
 * Settle pending commands by the snapshot just read (see `settlePending`). Once none is left, a
 * route or a way back the reader chose names the account it landed on, so a later move to another
 * is told again.
 */
async function settle($: $T, snap: Snap | null): Promise<void> {
  const now = await $.clock.now()
  const ui = await read($, uiA)
  if (ui.pending.length) {
    let life = 0
    await update($, uiA, (u: UiState): UiState => {
      const { left, notice } = settlePending(u.pending, snap, now)
      if (!notice) return left.length === u.pending.length ? u : { ...u, pending: left }
      life = notice.lifeMs ?? 0
      return {
        ...u, pending: left, notice: notice.text, noticeIsError: notice.isError,
        noticeLife: life ? { text: notice.text, short: notice.short ?? '', until: now + life } : null,
      }
    })
    if (life) redrawAt($, now + life)
    return
  }
  const landed = snap?.sessions[(await read($, sessA)).id]?.auth_id
  if (!landed || !ui.coldDismissed.endsWith(':*')) return
  await update($, uiA, (u: UiState): UiState => (u.coldDismissed.endsWith(':*') ? { ...u, coldDismissed: `${u.coldDismissed.slice(0, -1)}${landed}` } : u))
}

/** Draws the band again at `at`, on the band's clock: a row that goes or changes by itself then. */
function redrawAt($: $T, at: number): void {
  void $.clock.now().then(now =>
    $.clock.after(Math.max(0, at - now), async () => {
      const t = await $.clock.now()
      await update($, nowA, () => t)
    }))
}

/** The account a move takes the session to, as its cold spell's key names it: `*` when the proxy picks it. */
const moveTarget = (move: Move) => (move.action === 'switch' ? move.fields.auth_id ?? '*' : '*')

function currentConversation() {
  const owner = ownership
  const gen = generation
  return () => owner === ownership && gen === generation
}

async function sendCommand($: $T, move: Move): Promise<void> {
  const current = currentConversation()
  const [sess, snap, bandError, cache] = await Promise.all([read($, sessA), read($, snapA), read($, bandErrorA), read($, cacheA)])
  if (!current()) return
  if (!snap || bandError) {
    await say($, bandError ? bandErrorText(bandError, translate(sess.clientLocale)) : translate(sess.clientLocale)('Enable Quota Pilot'), true, { confirm: '', move: null })
    return
  }
  if (!snap.sessions[sess.id]) return
  const offer = move.offer
  if (offer) {
    const row = snap.sessions[sess.id]
    if (offer.session !== sess.id || offer.boot !== snap.boot_id || row?.generation !== offer.generation ||
      row.fallback?.episode !== move.fields.episode || row.fallback?.status !== 'pending') {
      await say($, offerFailure(offer.locale, 'expired'), true)
      return
    }
  }
  const extra = move.extra
  if (extra) {
    const row = snap.sessions[sess.id]
    if (!row || working || mainTurn || extra.session !== sess.id || extra.boot !== snap.boot_id ||
      extra.generation !== row.generation) return
    if (move.action === 'cancel_preference') {
      const choice = row.extra_choice
      if (choice?.status !== 'pending' || choice.command_id !== move.fields.choice_id ||
        choice.account !== move.fields.auth_id || choice.model !== move.fields.model) return
    } else if ((row.extra_offer?.model ?? row.model) !== move.fields.model ||
      row.extra_choice?.status === 'pending' || row.extra_offer?.reason_code !== 'conditional' ||
      !Array.isArray(row.extra_offer.targets) || !row.extra_offer.targets.includes(move.fields.auth_id!)) return
  }
  // The reader chose this move, with what it costs in front of them: its cold turn is not told again.
  const chosen = movedKey(cache, moveTarget(move))
  const id = crypto.randomUUID()
  const at = await $.clock.now()
  if (!current()) return
  const doc = {
    command_id: id, session: sess.id, boot_id: snap.boot_id,
    created_at: new Date(at).toISOString(), action: move.action, ...move.fields, generation: extra?.generation ?? offer?.generation,
  }
  const pending: Pending = { locale: sess.clientLocale, session: offer || extra ? undefined : sess.id, id, text: move.text, boot: snap.boot_id, at, offer, ...(extra ? { extra: extra.locale, receipt: { session: extra.session, action: move.action, fields: move.fields, generation: extra.generation } } : {}) }
  await update($, uiA, (u: UiState): UiState => !current() ? u : ({
    ...u, confirm: '', switchStep: '', move: null, coldDismissed: extra || move.action === 'keep' ? u.coldDismissed : chosen,
    notice: sendingText(pending), noticeIsError: false, pending: [...u.pending, pending],
  }))
  if (!current()) return
  outbox.push(doc)
  await refresh($, false)
}

let moving = false

/**
 * The move a handoff left for its new session (`to`), sent for that session once the proxy has
 * seen it (it refuses a command for one it has not); dropped after ten minutes. The new session's
 * first turn, the note, is small to resend.
 */
async function moveAfterHandoff($: $T, id: string, snap: Snap, now: number): Promise<void> {
  if (moving) return
  moving = true
  try {
    const current = currentConversation()
    const after = (await read($, uiA)).afterHandoff
    if (!after || !current()) return
    if (now - after.at > 10 * 60_000) {
      await setUi($, { afterHandoff: null })
      return
    }
    if (after.to !== id || !snap.sessions[id]) return
    await setUi($, { afterHandoff: null })
    if (current()) await sendCommand($, after)
  } finally {
    moving = false
  }
}

async function say($: $T, notice: string, isError: boolean, more: Partial<UiState> = {}): Promise<void> {
  await setUi($, { ...more, notice, noticeIsError: isError })
}

/** How a handoff ended. */
const setNotice = ($: $T, notice: string, isError: boolean) => say($, notice, isError, { busy: false, confirm: '', handoffNotice: notice })

/** A handoff's words, and that the move it was to make did not go with it. */
const notApplied = (notice: string, move: Move, t: Translate) => `${notice} · ${move.text} · ${t('Not applied')}`

// One handoff at a time, its model call included: taken before anything is awaited, so a second
// press meanwhile does nothing.
let acting = false

async function exclusive(run: () => Promise<void>): Promise<boolean> {
  if (acting) return false
  acting = true
  try {
    await run()
  } finally {
    acting = false
  }
  return true
}

// What tells one conversation's events from another's: `generation` counts the conversations of
// this process (a /clear or a resume starts another), `mainTurn` is the reader's turn while it
// runs, and `working` whether Claude works, as the band was last drawn (a reload mid-turn hears
// no start). While the band's own model call runs (`forking`), a step outside the reader's turn
// is that call's.
let generation = 0
let mainTurn = ''
let working = false
let forking = false
// The turn a /clear or a resume left running: its end, heard later, is not the new conversation's.
let leftTurn = ''
// Whether another plugin drew a row above the prompt, as the band's arrangement last listed them.
let othersDraw = false
const ownStep = (e: { agentId?: string; turnId: string }) =>
  Boolean(e.agentId) || e.turnId === leftTurn || (forking && (!mainTurn || e.turnId !== mainTurn))

/**
 * How handoff notes are written: the reader's own prompt when `<Claude Code's folder>/quota-band/
 * handoff-prompt.md` holds one, read at each handoff so an edit needs no reload; else the built-in
 * one. Either way the note's context (the latest reply, the message given to /handoff) follows it.
 */
async function handoffPrompt($: $T, home: string): Promise<{ text: string; own: boolean }> {
  const folder = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${home}/.claude`
  const own = await $.fs.read(`${folder}/quota-band/handoff-prompt.md`).then(t => String(t).trim(), () => '')
  return own ? { text: own, own: true } : { text: HANDOFF_PROMPT, own: false }
}

/** A plugin's message names no file with `@`: one that does is sent from the prompt box instead. */
const mentionsFile = (text: string) => /(^|\s)@\S/.test(text)

/**
 * Hand off to a new session: Claude writes a note over this conversation (from its cache), the
 * note is saved and read back, the conversation clears, and the new one starts from the note,
 * sent at once, with the message given to /handoff after it. A move waits for the new session.
 */
async function handoffNow($: $T, given: Handoff = {}): Promise<void> {
  const ran = await exclusive(() => runHandoff($, given))
  // Pressed again while one runs, its row says so already once it is under way.
  if (!ran && !(await read($, uiA)).busy) await say($, translate((await read($, sessA)).clientLocale)('Busy. Retry the handoff.'), true)
}

async function runHandoff($: $T, then: Handoff): Promise<void> {
  const owner = ownership
  const gen = generation
  // Whether the new session has the message given, or the prompt box holds it with the note.
  let delivered = false
  const locale = (await read($, sessA)).clientLocale
  const local = locale && locale !== 'en'
  const t = translate(locale)
  let saved = ''
  try {
    const [sess, cache, before] = await Promise.all([read($, sessA), read($, cacheA), read($, uiA)])
    const prompt = await handoffPrompt($, sess.home)
    const writing = local ? t('Writing summary…') : W.writingNote(prompt.own)
    // The message for the new session is kept in the band's state, so a reload can give it back.
    await setUi($, { busy: true, confirm: '', move: null, held: then.held ?? '', notice: writing, handoffNotice: writing, noticeIsError: false })
    const tail = cache.lastAnswer ? `\n\nYour latest reply, which may be missing from this request, was:\n${cache.lastAnswer.slice(0, 6000)}` : ''
    const next = then.held ? `\n\nThe new session gets this message from the user right after the note:\n${then.held}` : ''
    forking = true
    const r = await $.model.fork({ prompt: prompt.text + tail + next }).finally(() => { forking = false })
    if (!r.isAnswered || !r.text.trim()) {
      await setNotice($, t('No summary. Conversation kept.'), true)
      return
    }
    // The session's short id and the local time: short enough to read in a notice.
    const at = new Date(await $.clock.now())
    const two = (n: number) => String(n).padStart(2, '0')
    const stamp = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`
    const path = kitPath(sess.home, `handoff/${sess.id.slice(0, 8)}-${stamp}.md`)
    const shown = sess.home && path.startsWith(sess.home) ? `~${path.slice(sess.home.length)}` : path
    await $.fs.write(path, r.text)
    if ((await $.fs.read(path)) !== r.text) {
      await setNotice($, local ? t('Conversation kept') : W.noteNotSaved, true)
      return
    }
    saved = shown
    // The conversation must be the one the note is about, as it was: not another (a /clear or a
    // resume meanwhile), and not one that went on while the note was written.
    const [id, after] = await Promise.all([$.session.id(), read($, uiA)])
    if (gen !== generation || id !== sess.id || after.turns !== before.turns || mainTurn) {
      await setNotice($, local ? `${t('Summary saved')} · ${shown} · ${t('Conversation kept')}` : W.noteKept(shown, 'changed'), true)
      return
    }
    // The /clear runs once the session is idle, and ends one conversation: two ended meanwhile
    // means another came first (a resume), and the note is not that one's. The band cannot hold
    // its own /clear back (a plugin's command passes none of its own hooks), so the checks above
    // come right before it.
    await $.command.run({ command: 'clear' })
    const fresh = await $.session.id()
    if (fresh === sess.id || generation > gen + 1) {
      await setNotice($, local ? `${t('Summary saved')} · ${shown} · ${t('Conversation kept')}` : W.noteKept(shown, fresh === sess.id ? 'not cleared' : 'another first'), true)
      return
    }
    // From here on the note is the only copy of the context: every message names where it is.
    // Its move is the proxy's to make: queued only while that is still the one it was chosen on.
    const move = then.move && { ...then.move, to: fresh, at: await $.clock.now() }
    if (move && owner === ownership) await setUi($, { afterHandoff: move })
    const ended = (notice: string, isError: boolean) => move && owner !== ownership
      ? setNotice($, notApplied(notice, move, t), true)
      : setNotice($, notice, isError)
    const text = `${t('Continue from this handoff note (saved at {0}):', path)}\n\n${r.text.trim()}${then.held ? `\n\n---\n\n${then.held}` : ''}`
    const sent = !mentionsFile(then.held ?? '') && await $.prompt.submit({ text, asUser: true }).then(s => !s.drop, () => false)
    if (sent) {
      delivered = true
      await ended(local ? `${t('New conversation')} · ${shown}` : W.handedOff(shown), false)
      return
    }
    const fill = await $.prompt.fill({ text }).catch(() => ({ isFilled: false }))
    delivered = fill.isFilled
    await ended(local ? `${t(fill.isFilled ? 'Press Enter to start' : 'Summary saved')} · ${shown}` : W.newSession(shown, fill.isFilled), !fill.isFilled)
  } catch (err) {
    await setNotice($, saved ? `${t('Summary saved')} · ${saved}` : t('Conversation kept'), true)
  } finally {
    await giveBack($, delivered ? undefined : then.held)
  }
}

/** A handoff's message back into the prompt: after what the reader typed there since, if anything. */
async function giveBack($: $T, held: string | undefined): Promise<void> {
  await setUi($, { held: '' })
  if (!held) return
  const box = await $.prompt.read().catch(() => null)
  const draft = box?.text.trim() ? box.text : ''
  await $.prompt.fill(draft ? { text: `\n\n${held}`, mode: 'append' } : { text: held }).catch(() => undefined)
}

// ---- hooks ----

/** What the band's controls do. */
function actsOf($: $T): Do {
  const current = currentConversation()
  return {
    ui: patch => current() && setUi($, patch),
    send: move => current() && sendCommand($, move),
    handoff: then => current() && handoffNow($, then),
    quota: () => current() && $.ui.open({ id: PANE, title: translate(seen.sess.clientLocale)('Accounts and quota') }),
    settings: () => current() && $.ui.open({ id: PANE, title: translate(seen.sess.clientLocale)('quota-band settings') }),
  }
}

const CONFIRMS: readonly UiState['confirm'][] = ['handoff', 'switch', 'move']

export const register: Register = (on, options) => {
  settings = settingsOf(options)

  on('session.start', async ($, e, next) => {
    seen.live = await read($, liveA)
    const t = translate(clientLocale(await langOf($)))
    const reloaded = t('Handoff interrupted. Conversation kept.')
    // A reload stops timers and actions. Return a held message after an interrupted handoff.
    const before = await read($, uiA)
    await update($, cacheA, c => ({ ...EMPTY_CACHE, ...c }))
    await update($, uiA, (u: UiState): UiState => ({
      ...EMPTY_UI, ...u, busy: false, ...(u.busy ? { notice: reloaded } : {}),
      held: u.busy ? u.held : '',
      confirm: CONFIRMS.includes(u.confirm) ? u.confirm : '',
    }))
    const notice = before.busy ? reloaded : before.notice
    if (before.noticeLife?.text === notice && before.noticeLife.until > await $.clock.now()) {
      redrawAt($, before.noticeLife.until)
    }
    if (before.busy && before.held) await giveBack($, before.held)
    await $.command.register({ name: 'quota', description: t('Show proxy accounts, 5-hour and weekly quota windows, and fallback routes') })
    await $.command.register({ name: 'handoff', description: t('Hand off to a new session: a note on this one is saved, it clears, and the new one starts from the note') })
    await refresh($, true)
    $.clock.every(10_000, () => {
      void refresh($, false)
    })
    // While its own step waits with no answer, the band redraws every 2 s, so the hang watch and a
    // running retry count.
    $.clock.every(2_000, async () => {
      const live = await read($, liveA)
      if (live.step && live.step.contentAt === 0) {
        const now = await $.clock.now()
        await update($, nowA, () => now)
      }
    })
    return next(e)
  })

  // What Claude Code's hook events say of a session, for the band on another device to pass on:
  // a session reloaded mid-way hears no start, so its prompts say it too. A resumed conversation
  // also says how big it is and when it last had a reply, which its cache dates from.
  // These events wait for their hooks: what the band learns from them never holds them up.
  on('classic.SessionStart', async ($, e, next) => {
    await heardAbout($, e.session_id, e.transcript_path, e.session_title).catch(() => undefined)
    if ((e.source === 'resume' || e.source === 'fork') && e.context_tokens) {
      const now = await $.clock.now()
      const tokens = e.context_tokens
      const ago = (e.seconds_since_last_response ?? 0) * 1000
      await update($, cacheA, c => ({ ...c, prompt: tokens, lastAt: now - ago, model: e.model ?? c.model, route: null }))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.UserPromptSubmit', async ($, e, next) => {
    await heardAbout($, e.session_id, e.transcript_path, e.session_title).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'quota' }, async $ => {
    await refresh($, true)
    const t = translate(seen.sess.clientLocale)
    await $.ui.open({ id: PANE, title: t('Accounts and quota') })
    return { text: t('Quota pane opened.') }
  })

  // `/handoff`, and what follows it is the message the new session gets after the note.
  on('command.run', { command: 'handoff' }, async ($, e) => {
    void handoffNow($, { held: e.args.trim() || undefined })
    return { text: translate(seen.sess.clientLocale)('Writing the handoff note…') }
  })

  // A turn of the reader's, which a prompt starts; the band's own model calls start no turn. A
  // subagent's turn is not the reader's: the main loop's alone is followed.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) mainTurn = e.turnId
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const gen = generation
    // A cache entry lives from its request's start, the time spent answering included. The clock
    // is asked before the step and answers after it: a streaming hook passes the step on first.
    const contentClock = stepClock()
    const asked = contentClock.count(() => $.clock.now())
    // The reader's own step (not a subagent's, nor the band's model call): its content chunks say
    // whether it is answering (text, thinking, a tool call or its input; never the engine's own
    // items, such as its retry marker).
    const watched = !ownStep(e) && (!mainTurn || e.turnId === mainTurn)
    const mine = (l: Live) => l.step?.turnId === e.turnId && l.step.index === e.index
    if (watched) {
      const startedAt = await asked
      await updateLive($, l => ({ ...l, step: { turnId: e.turnId, index: e.index, startedAt, contentAt: 0 } }))
    }
    const inner = next(e)
    let r: Awaited<ReturnType<typeof inner.next>>['value'] | undefined
    let done = false
    let quiet: Timer | null = null
    let unsaid = false
    try {
      for (;;) {
        const item = await inner.next()
        if (item.done) {
          r = item.value
          done = true
          break
        }
        const chunk = item.value
        const content = watched && chunk.kind !== 'engine' && chunk.kind !== 'stop'
        // The step's content as it comes, in the module at once and in the atom at most once a
        // second: a retry row goes once the step answered after its failure.
        if (content && mine(seen.live)) {
          const failure = knownFailure()
          const step = stepAfter(seen.live.step, chunk, contentClock.now())!
          unsaid ||= failure !== undefined && step.answeredAfter !== failure
          seen.live = { ...seen.live, step: { ...step, ...(failure ? { answeredAfter: failure } : {}) } }
        }
        if (content && !quiet) {
          const at = await contentClock.count(() => $.clock.now())
          quiet = $.clock.after(1000, () => {
            quiet = null
            if (!unsaid) return
            unsaid = false
            void updateLive($, l => l)
          })
          unsaid = false
          await updateLive($, l => (mine(l) ? { ...l, step: stepAfter(l.step, chunk, at) } : l))
        }
        yield chunk
      }
    } finally {
      quiet?.cancel()
      if (!done) await inner.return?.(undefined as never)
      if (watched) await updateLive($, l => (mine(l) ? { ...l, step: null } : l))
    }
    const started = await asked
    // A step of another conversation (one a /clear or a resume left) is not this one's.
    if (gen === generation && !ownStep(e) && r?.usage) {
      const u = r.usage
      // A read that gives up leaves the route not known, as a failed one does.
      const snap = await inTime($, refresh($, false), () => null)
      const sess = await read($, sessA)
      // Only a reply that read or wrote the cache says it is warm; one that did neither, as one under
      // the provider's smallest cached prompt, leaves it unknown.
      const cached = u.cache_read_input_tokens + u.cache_creation_input_tokens > 0
      // Checked again as it is written: a /clear or resume while the reads above ran leaves it.
      await update($, cacheA, c => (gen !== generation ? c : {
        ...c,
        lastAt: cached ? started : 0,
        prompt: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens,
        read: u.cache_read_input_tokens,
        creation: u.cache_creation_input_tokens,
        input: u.input_tokens,
        model: e.model || c.model,
        route: sess.proxied && !snap?.sessions[sess.id]
          ? null
          : routeFor(snap?.sessions[sess.id], e.model || c.model)?.model ?? '',
      }))
      if (e.effort !== undefined) await update($, sessA, s => (gen !== generation ? s : { ...s, effort: String(e.effort) }))
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    if (!ownStep(e)) {
      await updateLive($, l => (l.step?.turnId === e.turnId ? { ...l, step: null } : l))
      await update($, cacheA, c => ({ ...c, lastAnswer: e.answer }))
      await update($, uiA, (u: UiState): UiState => ({ ...u, turns: u.turns + 1 }))
      // The end of the reader's turn, or of one the band did not hear start (it reloaded).
      if (!mainTurn || e.turnId === mainTurn) mainTurn = ''
    }
    const result = await next(e)
    void refresh($, false)
    // quota-pilot writes its snapshot about a second after the response; pick it up then.
    $.clock.after(1500, () => {
      void refresh($, false)
    })
    return result
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      generation++
      invalidateCommands()
      leftTurn = mainTurn
      mainTurn = ''
      await updateLive($, l => ({ ...l, step: null }))
      await update($, snapA, () => null)
      await update($, bandErrorA, () => null)
      await update($, cacheA, c => ({ ...EMPTY_CACHE, ttlMs: c.ttlMs }))
      // A handoff running goes on, through its own /clear or to say why it stopped.
      await update($, uiA, (u: UiState): UiState => u.busy
        ? { ...EMPTY_UI, busy: true, held: u.held, notice: u.handoffNotice ?? '', handoffNotice: u.handoffNotice }
        : EMPTY_UI)
    }
    const result = await next(e)
    void refresh($, true)
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    // Up to Claude Code 2.1.322 the band is one link of a chain: what the hooks beneath draw
    // (another mod's band, such as pasted image thumbnails) goes under it, by the prompt, and the
    // engine's own drawing comes back as `{ type: 'engine' }`. From 2.1.323 each plugin draws a
    // row of its own and `next(e)` is always the engine's: `othersDraw` says whether another
    // plugin has one. No row can shrink another's `maxRows`, so while another is drawn the band
    // keeps to its one line, as while Claude works; `more` opens the cards.
    const below = await next(e)
    const beneath = below.type !== 'engine' || othersDraw
    working = e.props.isWorking
    const act = actsOf($)
    const input = await bandInput($, working)
    const f = bandFacts(input, act)
    const els = $.ui.resolve(e)
    const site = { bodyColumns: e.props.bodyColumns, maxRows: e.props.maxRows, working, beneath }
    if (e.surface === 'desktop' && 'Svg' in els) return desktopBand(els, input, f, act, site, below)
    return terminalBand(els, input, f, act, site, below)
  })

  // The band's arrangement, once every plugin's row has settled (Claude Code 2.1.323 and later;
  // never raised before): whether another plugin drew a row, and a redraw when that changed. The
  // rows go on as they came.
  on('ui.render', { component: 'AbovePromptList' }, ($, e, next) => {
    const others = e.props.rows.some(r => r.plugin !== 'quota-band')
    if (others !== othersDraw) {
      othersDraw = others
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  // The pane: the proxy's accounts, or why there are none, then what the plugin and the band are
  // set to, the band's own settings always.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const P = e.surface === 'desktop' ? DESK : C
    const { Text } = els
    const [snap, bandError, now0, sess] = await Promise.all([read($, snapA), read($, bandErrorA), read($, nowA), read($, sessA)])
    const now = now0 || Date.now()
    const bar = e.surface === 'desktop' && 'Svg' in els ? lengthBar(els) : cellBar(els)
    const t = translate(sess.clientLocale)
    const band = settingsRows(settings, sess.clientLocale)
    if (!sess.proxied || !snap) {
      const why = !sess.proxied
        ? <Text key="why" color={P.dim}>{[t('direct login'), lacksFiveHour(sess.rateLimits) ? t('No 5-hour limit') : ''].filter(Boolean).join(' · ')}</Text>
        : bandError
          ? <Text key="why" color={awaitsFirstRequest(bandError) ? P.dim : P.orange}>{bandErrorText(bandError, t)}</Text>
          : <Text key="why" color={P.dim}>{t('Waiting for a fresh reading')}</Text>
      return quotaPane(els, P, [why], band, e.props.bodyColumns, bar)
    }
    const accounts = accountsPart(els, P, snap, sessionAccount(snap, sess.id), now, e.props.bodyColumns, bar, sess.clientLocale, !!bandError)
    const items: SettingRow[] = [...accounts.items, ...band]
    return quotaPane(els, P, accounts.rows, items, e.props.bodyColumns, bar)
  })
}
