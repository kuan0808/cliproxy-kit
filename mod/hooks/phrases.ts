// The band's words, in one table: what the band, its messages, its list of accounts and the quota
// pane say. One measure (what is left), one word per state (see the word list in docs/architecture.md).
import type { Locale } from './copy'

const en = {
  accounts: '{0} accounts', takeover: '{0} next', account: 'Account {0}', choose: 'Use {0}', left: '{0} left', fiveQuota: '5-hour quota', weekQuota: 'Weekly quota',
  five: '5-hour', week: 'Weekly', fable: 'Fable', days: '{0}-day', context: 'Context',
  resets: 'resets {0}',
  inMinutes: 'in {0} min', tomorrow: 'tomorrow {0}',
  switch: 'Switch', quota: 'Quota', close: 'Close', ok: 'OK', cancel: 'Cancel',
  // Under the account's name: what changed, or what comes next.
  nextIs: '{0} can take over', nextNone: 'no other account ready',
  goesTo: 'next message: {0}',
  cameUsedUp: 'switched: {0} ran out', cameFailed: 'switched: {0} failed', cameOff: 'switched: {0} is off', cameGone: 'switched: {0} is gone',
  cameSignedOut: '{0} needs sign-in', cameModel: 'switched: not on {0}', cameIdle: 'switched from {0}', came: 'switched from {0}',
  oldData: 'read {0} ago',
  back: 'Back to {0}', fresh: 'Start with summary',
  // Used up.
  usedUpUntil: '{0} is used up until {1}.', usedUp: '{0} is used up.', resend: 'Resend any interrupted message after choosing.',
  askRisk: 'With Codex, OpenAI gets future messages, full history, tool data and side requests, with a possible cache rebuild, until you switch back with “{0}”.',
  useIt: 'Use {0}', keep: 'Keep {0}',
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
  thisSession: 'This session', startsHere: 'New sessions start here', cacheUntil: 'Cache expires in {0} min at {1}', cacheGone: 'Cache expired. Your next message re-reads the whole conversation.',
  whenUsedUp: 'When {0} is used up', asks: 'asks before using {0}', takes: 'goes on with {0}', nothing: 'waits',
}
export type Phrase = keyof typeof en

const zhTW: Record<Phrase, string> = {
  accounts: '{0} 帳號', takeover: '{0} 接手', account: '帳號 {0}', choose: '換到 {0}', left: '剩 {0}', fiveQuota: '5 小時額度', weekQuota: '每週額度',
  five: '5 小時', week: '每週', fable: 'Fable', days: '{0} 天', context: '上下文空間',
  resets: '{0} 重設',
  inMinutes: '{0} 分鐘後', tomorrow: '明天 {0}',
  switch: '換帳號', quota: '看額度', close: '關閉', ok: '知道了', cancel: '取消',
  nextIs: '用完後可換 {0}', nextNone: '沒有別的帳號可接',
  goesTo: '下一則訊息換 {0}',
  cameUsedUp: '{0} 用完，換成這個', cameFailed: '{0} 出錯，換成這個', cameOff: '{0} 先不用，換成這個', cameGone: '{0} 已移除，換成這個',
  cameSignedOut: '{0} 已登出，換成這個', cameModel: '{0} 跑不了這個模型', cameIdle: '閒置時從 {0} 換來', came: '從 {0} 換來',
  oldData: '{0}前的資料',
  back: '換回 {0}', fresh: '帶摘要開新對話',
  usedUpUntil: '{0} 額度用完，{1} 恢復。', usedUp: '{0} 額度用完。', resend: '如果訊息中斷，選好後請重送。',
  askRisk: '改用 Codex 後，OpenAI 會收到後續訊息、完整對話、工具資料和背景請求，快取可能要重建，按「{0}」可切回。',
  useIt: '改用 {0}', keep: '沿用 {0}',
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
  thisSession: '這段對話', startsHere: '新對話優先', cacheUntil: '快取還剩 {0} 分鐘，{1} 到期', cacheGone: '快取已過期，下一則訊息會重讀整段對話',
  whenUsedUp: '{0} 用完時', asks: '先問你要不要改用 {0}', takes: '改用 {0}', nothing: '等它恢復',
}

const zhCN: Record<Phrase, string> = {
  ...en, accounts: '{0} 账号', takeover: '{0} 接手', account: '账号 {0}', choose: '换到 {0}', left: '剩 {0}', fiveQuota: '5 小时额度', weekQuota: '每周额度', five: '5 小时', week: '每周', days: '{0} 天', context: '上下文空间',
  resets: '{0} 重置', inMinutes: '{0} 分钟后', tomorrow: '明天 {0}',
  switch: '换账号', quota: '看额度', close: '关闭', cancel: '取消', ok: '知道了',
  nextIs: '用完后可换 {0}', goesTo: '下一条消息换 {0}', back: '换回 {0}', fresh: '带摘要开新对话',
  usedUpUntil: '{0} 额度用完，{1} 恢复。', usedUp: '{0} 额度用完。', resend: '如果消息中断，选好后请重发。',
  keep: '沿用 {0}', useIt: '改用 {0}', moveAsk: '换到 {0}？', moveDo: '切换',
  askRisk: '改用 Codex 后，OpenAI 会收到后续消息、完整对话、工具数据和后台请求，缓存可能需要重建，按“{0}”可切回。',
  cacheUntil: '缓存还剩 {0} 分钟，{1} 到期', cacheGone: '缓存已过期，下一条消息会重读整段对话',
}
const ru: Record<Phrase, string> = {
  ...en, accounts: 'Аккаунты {0}', takeover: 'Далее {0}', account: 'Аккаунт {0}', choose: 'На {0}', left: 'осталось {0}', fiveQuota: '5 ч', weekQuota: 'Неделя', five: '5 ч', week: 'Неделя', days: '{0} дн.', context: 'Контекст',
  resets: 'сброс {0}', inMinutes: 'через {0} мин', tomorrow: 'завтра {0}',
  switch: 'Сменить', quota: 'Квота', close: 'Закрыть', cancel: 'Отмена', ok: 'ОК',
  nextIs: '{0} может заменить', goesTo: 'Далее {0}', back: 'Вернуть {0}', fresh: 'Чат с резюме',
  usedUpUntil: 'Квота {0} исчерпана до {1}.', usedUp: 'Квота {0} исчерпана.', resend: 'После выбора повторите прерванный запрос.',
  keep: 'Оставить {0}', useIt: 'Выбрать {0}', moveAsk: 'Перейти на {0}?', moveDo: 'Перейти',
  askRisk: 'При выборе Codex OpenAI получит следующие сообщения, всю историю, данные инструментов и фоновые запросы, кэш может обновиться, для отмены нажмите «{0}».',
  cacheUntil: 'Кэш действует ещё {0} мин, до {1}', cacheGone: 'Кэш устарел. Следующий запрос перечитает диалог.',
}
const TABLES: Record<Locale, Record<Phrase, string>> = { en, 'zh-TW': zhTW, 'zh-CN': zhCN, ru }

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
