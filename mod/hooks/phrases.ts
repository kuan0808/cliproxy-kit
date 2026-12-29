// The band's words, in one table: what the band, its messages, its list of accounts and the quota
// pane say. One measure (what is left), one word per state (see the word list in docs/architecture.md).
import type { Locale } from './copy'

const en = {
  left: '{0} left',
  five: '5-hour', week: 'Weekly', fable: 'Fable', days: '{0}-day', context: 'Context',
  resets: 'resets {0}',
  inMinutes: 'in {0} min', tomorrow: 'tomorrow {0}',
  switch: 'Switch', quota: 'Quota', close: 'Close', ok: 'OK', cancel: 'Cancel',
  // Under the account's name: what changed, or what comes next.
  nextIs: 'if gone: {0}', nextOf: 'if gone: {0} more', nextWait: 'if gone: back {0}', nextNone: 'no other account ready',
  goesTo: 'next message: {0}',
  cameUsedUp: 'switched: {0} ran out', cameFailed: 'switched: {0} failed', cameOff: 'switched: {0} is off', cameGone: 'switched: {0} is gone',
  cameSignedOut: '{0} needs sign-in', cameModel: 'switched: not on {0}', cameIdle: 'switched from {0}', came: 'switched from {0}',
  oldData: 'read {0} ago',
  back: 'Back to {0}', fresh: 'Start fresh with a summary',
  // Used up.
  usedUpUntil: '{0} is used up until {1}.', usedUp: '{0} is used up.', askInstead: 'Go on with {0}?',
  askRisk: 'The whole conversation, tool output included, goes to OpenAI. You can go back anytime.',
  useIt: 'Use {0}', waitUntil: 'Wait until {0}', wait: 'Wait',
  sendThen: 'Send your message again then.',
  chosenUsedUpUntil: 'The account you use is used up until {0}.', chosenUsedUp: 'The account you use is used up.',
  othersOff: '{0} more are switched off. Turn one on in Quota Pilot, Settings.',
  paused: 'Every account is paused until {0}.', limited: 'Claude limits requests right now, until {0}.',
  signedOut: '{0} is signed out.', signIn: 'Sign in again in the proxy’s panel.',
  noModel: 'No account can run {0}.', pickModel: 'Pick another model with /model.',
  noneReady: 'No account is ready.', noneReadyUntil: 'No account is ready until {0}.', allOff: 'Every account is switched off.', turnOn: 'Turn one on in Quota Pilot, Settings.',
  // Trouble in a running turn.
  retrying: '{0} {1}. Trying again for {2}.', lost: 'lost its connection', busy: 'was busy', slow: 'got no answer', refused: 'was limited', failed: 'failed',
  thenNext: 'If that fails, {0} takes over.', thenNone: 'No other account is ready if that fails.',
  silent: 'No answer for {0}.', silentThen: 'If it fails, it is tried again by itself.',
  // The next message costs more.
  coldIdle: 'Idle for over {0}: your next message re-reads the whole conversation and uses more quota.',
  coldModel: 'After a model change, your next message re-reads the whole conversation and uses more quota.',
  coldMoved: 'On another account, your next message re-reads the whole conversation and uses more quota.',
  hour: 'an hour', minutes: '{0} minutes',
  moveAsk: 'Switch to {0}?', moveCost: 'Your next message re-reads the whole conversation and uses more quota.', moveDo: 'Switch',
  freshAsk: 'Start fresh with a summary?', freshHow: 'Claude writes a summary, clears this conversation and starts again from it.', freshDo: 'Start fresh',
  // Nothing to show.
  missing: 'Quota Pilot is not running on your proxy.', missingDo: 'Turn it on in the CLIProxyAPI panel, under Plugins.',
  unread: 'Quota appears here after your first message.', keyRefused: 'The proxy refused your key.', keyDo: 'Check ANTHROPIC_AUTH_TOKEN.',
  offline: 'Can’t reach your proxy.', offlineDo: 'Quota comes back by itself once it answers.', reading: 'Waiting for the first reading.',
  // The list.
  listAsk: 'Move this session to', usedUpBack: 'Used up, back {0}', offBack: 'Off, back {0}', pausedBack: 'Paused, back {0}', stUsedUp: 'Used up', stOff: 'Off', stPaused: 'Paused', stSignedOut: 'Sign in again', stNew: 'New, not in use yet', noReading: 'not read yet',
  runningNow: 'running now',
  // The pane.
  thisSession: 'This session', startsHere: 'New sessions first', cacheUntil: 'Cached until {0}. A message after that re-reads the whole conversation.', cacheGone: 'Cache expired. Your next message re-reads the whole conversation.',
  whenUsedUp: 'When {0} is used up', asks: 'asks, then {0}', takes: 'goes on with {0}', nothing: 'waits',
}
export type Phrase = keyof typeof en

const zhTW: Record<Phrase, string> = {
  left: '剩 {0}',
  five: '5 小時', week: '每週', fable: 'Fable', days: '{0} 天', context: '上下文',
  resets: '{0} 重設',
  inMinutes: '{0} 分鐘後', tomorrow: '明天 {0}',
  switch: '換帳號', quota: '看額度', close: '關閉', ok: '知道了', cancel: '取消',
  nextIs: '用完後換 {0}', nextOf: '用完後還有 {0} 個可接', nextWait: '用完後等到 {0}', nextNone: '沒有別的帳號可接',
  goesTo: '下一則訊息換 {0}',
  cameUsedUp: '{0} 用完，換成這個', cameFailed: '{0} 出錯，換成這個', cameOff: '{0} 先不用，換成這個', cameGone: '{0} 已移除，換成這個',
  cameSignedOut: '{0} 已登出，換成這個', cameModel: '{0} 跑不了這個模型', cameIdle: '閒置時從 {0} 換來', came: '從 {0} 換來',
  oldData: '{0}前的資料',
  back: '換回 {0}', fresh: '帶摘要開新對話',
  usedUpUntil: '{0} 額度用完，{1} 恢復。', usedUp: '{0} 額度用完。', askInstead: '先改用 {0} 嗎？',
  askRisk: '整段對話和工具讀到的內容都會送給 OpenAI，隨時能換回來。',
  useIt: '改用 {0}', waitUntil: '等到 {0}', wait: '先等',
  sendThen: '到時再送出一次訊息就好。',
  chosenUsedUpUntil: '你選的帳號用完了，{0} 恢復。', chosenUsedUp: '你選的帳號用完了。',
  othersOff: '另外 {0} 個帳號你設成先不用。要用就到 Quota Pilot 的「設定」打開。',
  paused: '帳號全部暫停，{0} 恢復。', limited: 'Claude 正在限制請求，{0} 恢復。',
  signedOut: '{0} 需要重新登入。', signIn: '到 proxy 的面板重新登入。',
  noModel: '沒有帳號能跑 {0}。', pickModel: '用 /model 換一個模型。',
  noneReady: '沒有可用的帳號。', noneReadyUntil: '沒有可用的帳號，{0} 恢復。', allOff: '帳號全部設成先不用。', turnOn: '到 Quota Pilot 的「設定」打開一個。',
  retrying: '{0} {1}，正在重試，{2}了。', lost: '連線中斷', busy: '服務忙碌', slow: '沒有回應', refused: '被限制請求', failed: '出錯',
  thenNext: '再失敗就換 {0}。', thenNone: '再失敗的話，沒有別的帳號可接。',
  silent: '{0}沒有回應了。', silentThen: '失敗的話會自動重試。',
  coldIdle: '閒置超過{0}，下一則訊息會重讀整段對話，多用一些額度。',
  coldModel: '換了模型，下一則訊息會重讀整段對話，多用一些額度。',
  coldMoved: '換了帳號，下一則訊息會重讀整段對話，多用一些額度。',
  hour: ' 1 小時', minutes: ' {0} 分鐘',
  moveAsk: '換到 {0}？', moveCost: '下一則訊息會重讀整段對話，多用一些額度。', moveDo: '換過去',
  freshAsk: '帶著摘要開新對話？', freshHow: 'Claude 會寫摘要、清掉這段對話，再從摘要開始。', freshDo: '開新對話',
  missing: '你的 proxy 沒有開啟 Quota Pilot。', missingDo: '到 CLIProxyAPI 面板的「外掛」啟用。',
  unread: '送出第一則訊息後，這裡會顯示額度。', keyRefused: 'proxy 不接受你的金鑰。', keyDo: '檢查 ANTHROPIC_AUTH_TOKEN。',
  offline: '連不上你的 proxy。', offlineDo: '連上後額度會自動回來。', reading: '正在等第一次讀數。',
  listAsk: '把這段對話換到', usedUpBack: '用完，{0} 恢復', offBack: '先不用，{0} 恢復', pausedBack: '暫停，{0} 恢復', stUsedUp: '用完', stOff: '先不用', stPaused: '暫停', stSignedOut: '需要重新登入', stNew: '新帳號，還沒使用', noReading: '還沒有讀數',
  runningNow: '目前使用',
  thisSession: '這段對話', startsHere: '新對話優先', cacheUntil: '快取到 {0}，之後的訊息會重讀整段對話', cacheGone: '快取已過期，下一則訊息會重讀整段對話',
  whenUsedUp: '{0} 用完時', asks: '先問你，再改用 {0}', takes: '改用 {0}', nothing: '等它恢復',
}

const TABLES: Partial<Record<Locale, Record<Phrase, string>>> = { en, 'zh-TW': zhTW }

export type Say = (key: Phrase, ...values: (string | number)[]) => string
export const phrases = (locale: Locale = 'en'): Say => {
  const table = TABLES[locale] ?? en
  return (key, ...values) => table[key].replace(/\{(\d+)\}/g, (_, n) => String(values[Number(n)])).replace(/(?<=分鐘後) (?=重設)/, '')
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

/** When something comes, as a glance reads it: the minutes within the hour, else the clock. */
export const when = (at: number, now: number, locale: Locale = 'en') =>
  at - now < 60 * MIN ? phrases(locale)('inMinutes', Math.max(1, Math.ceil((at - now) / MIN))) : clockTime(at, now, locale)
