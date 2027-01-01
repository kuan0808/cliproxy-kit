import { routeFor, type SessionAccount } from './logic'
import type { Act, BandInput, Do, Row } from './view'
import type { Pending, SessionInfo } from '../types'
import { translate } from './copy'
import { W } from './wording'

type Locale = 'en' | 'zh-TW' | 'zh-CN' | 'ru'
const copy = new Map<string, string[]>([
  ['model_changed', ['Send a turn on this model first', '請先用這個模型送出一輪', '请先用这个模型发送一轮', 'Сначала отправьте запрос этой модели']],
  ['extra_other_provider', ['This session is now routed to another provider', '這段對話目前改走其他供應商', '这段对话目前改走其他供应商', 'Этот диалог теперь идёт через другого провайдера']],
  ['extra_model_variant', ['This variant is unsupported', '此模型版本不支援單次指定', '此模型版本不支持单次指定', 'Этот вариант модели не поддерживается']],
  ['extra_model_uncovered', ['Another model in this turn lacks permission', '這一輪有其他模型尚未授權', '这一轮有其他模型尚未授权', 'Нет разрешения для другой модели этого запроса']],
  ['extra_main_uncovered', ['Allow this model in Settings', '請先在設定中允許這個模型', '请先在设置中允许这个模型', 'Разрешите модель в настройках']],
  ['extra_scope_inactive', ['This client lacks permission', '這個用戶端尚未獲得授權', '这个客户端尚未获得授权', 'У клиента нет разрешения']],
  ['extra_pick_unjoined', ["Couldn't verify the last request", '無法確認上一輪請求', '无法确认上一轮请求', 'Не удалось проверить последний запрос']],
  ['extra_request_unverified', ['Standard mode required', '請確認這一輪使用標準模式', '请确认这一轮使用标准模式', 'Нужен стандартный режим']],
  ['included_service', ['Included quota available', '尚有方案額度', '套餐仍有额度', 'Доступна квота тарифа']],
  ['included_unknown', ['Refresh included quota', '請更新方案額度', '请更新套餐额度', 'Обновите данные о квоте тарифа']],
  ['extra_unavailable', ['No eligible account', '沒有可指定的帳號', '没有可指定的账号', 'Нет подходящего аккаунта']],
  ['ambiguous', ['Shared session. Use a new one.', '多個用戶端共用這段對話，請另開對話', '多个客户端共用这段对话，请新建对话', 'Общий диалог. Начните новый.']],
  ['expired', ['Preference expired', '單次指定已過期', '单次指定已过期', 'Срок выбора истёк']],
  ['claimed', ['Used for one selection', '已用於這一次選擇', '已用于这一次选择', 'Учтено при одном выборе']],
  ['not_offered', ['Account unavailable this turn', '這一輪無法選用此帳號', '这一轮无法选用此账号', 'Аккаунт недоступен для этого запроса']],
  ['account_unavailable', ['Choose another account', '請選擇其他帳號', '请选择其他账号', 'Выберите другой аккаунт']],
  ['stale_generation', ['Session changed. Check again.', '對話已變更，請重新確認', '对话已更改，请重新确认', 'Диалог изменился. Проверьте ещё раз.']],
  ['unconfirmed', ['Unconfirmed. Check status.', '尚未確認，請查看狀態', '尚未确认，请查看状态', 'Нет подтверждения. Проверьте статус.']],
  ['not_applied', ['Not applied', '未套用', '未应用', 'Не применено']],
  ['invalid_command', ['Not applied: the model changed. Check again.', '未套用：模型已變更，請重新確認', '未应用：模型已更改，请重新确认', 'Не применено: модель изменилась. Проверьте ещё раз.']],
  ['unknown_account', ['Not applied: account not found', '未套用：找不到這個帳號', '未应用：找不到这个账号', 'Не применено: аккаунт не найден']],
  ['command_id_reused', ['Not applied: command already used', '未套用：這個指令編號已用過', '未应用：这个命令编号已用过', 'Не применено: команда уже использована']],
  ['unsupported_action', ['Not applied: unsupported command', '未套用：不支援這個指令', '未应用：不支持这个命令', 'Не применено: команда не поддерживается']],
  ['not_owned', ['Not applied: this client does not own the session. Send one successful turn with it first.', '未套用：這段對話不屬於這個用戶端。請先用它成功完成一輪對話。', '未应用：这段对话不属于这个客户端。请先用它成功完成一轮对话。', 'Не применено: диалог не принадлежит этому клиенту. Сначала получите в нём один успешный ответ.']],
  ['superseded', ['Replaced', '已改選', '已改选', 'Выбор заменён']],
  ['cancelled', ['Cancelled', '已取消', '已取消', 'Отменено']],
  ['skipped', ['Skipped', '已略過', '已跳过', 'Пропущено']],
  ['warning', ['One turn · Claude may charge', '只限下一輪，可能產生額外費用', '仅限下一轮，可能产生额外费用', 'Один запрос · Claude может списать средства']],
  ['prefer', ['Prefer', '優先使用', '优先使用', 'Предпочесть']],
  ['cancel', ['Cancel preference', '取消單次指定', '取消单次指定', 'Отменить выбор']],
  ['identify', ['Identify this client', '辨識這個用戶端', '识别这个客户端', 'Определить клиент']],
  ['retry_held', ['Retry in progress', '正在重試', '正在重试', 'Повтор запроса']],
  ['sending', ['Sending…', '傳送中…', '发送中…', 'Отправка…']],
])

export function clientLocale(value: string): Locale {
  if (/^zh[-_](TW|Hant)/i.test(value)) return 'zh-TW'
  if (/^zh/i.test(value)) return 'zh-CN'
  return /^ru/i.test(value) ? 'ru' : 'en'
}

function words(locale: Locale, code: string) {
  const index = ['en', 'zh-TW', 'zh-CN', 'ru'].indexOf(locale)
  return (copy.get(code) ?? copy.get('unconfirmed')!)[index]!
}

export function identifyClient(sess: SessionInfo, acct: SessionAccount | null) {
  const offer = acct?.session.extra_offer
  if (acct?.provider !== 'claude' || offer?.reason_code === 'ambiguous' ||
    typeof offer?.selector !== 'string' || !/^sel-[a-f0-9]{24}$/.test(offer.selector)) return null
  return { label: words(sess.clientLocale ?? 'en', 'identify'), reference: offer.selector }
}

// What a receipt the proxy rejected says: the reason in words, never unconfirmed.
const rejected = new Set(['stale_generation', 'account_unavailable', 'ambiguous', 'invalid_command', 'unknown_account',
  'extra_other_provider', 'command_id_reused', 'unsupported_action', 'not_owned', 'extra_pick_unjoined',
  'extra_request_unverified', 'extra_model_variant', 'extra_scope_inactive', 'extra_model_uncovered',
  'extra_main_uncovered', 'included_service', 'included_unknown', 'extra_unavailable'])

export function extraNotices(p: Pending) {
  const locale = p.extra ?? 'en'
  const unknown = words(locale, 'unconfirmed')
  return {
    sending: words(locale, 'sending'), refused: unknown, restarted: unknown, unanswered: unknown,
    rejected: (reason: string | undefined) => words(locale, reason && rejected.has(reason) ? reason : 'not_applied'),
  }
}

export const sendingText = (p: Pending) => (p.extra ? extraNotices(p).sending : W.sending(p.text))

function pending(locale: Locale, label: string, minutes: number) {
  switch (locale) {
    case 'zh-TW': return `等待下一輪 · ${label} · ${minutes}\u00a0分鐘後到期`
    case 'zh-CN': return `等待下一轮 · ${label} · ${minutes}\u00a0分钟后到期`
    case 'ru': {
      const unit = minutes === 1 ? 'минуту' : minutes < 5 ? 'минуты' : 'минут'
      return `Ожидает запроса · ${label} · истекает через ${minutes}\u00a0${unit}`
    }
    default: return `Pending · ${label} · expires in ${minutes} minute${minutes === 1 ? '' : 's'}`
  }
}

export function extraRow(i: BandInput, act: Do, acct: SessionAccount | null, model: string, asking = !!i.ui.confirm): Row | null {
  const { sess, snap, ui, live, now } = i
  const offer = acct?.session.extra_offer
  if (!acct || !snap || i.bandError) return null
  const { extra_choice: choice, generation } = acct.session
  const locale = sess.clientLocale ?? 'en'
  const text = (key: string) => words(locale, key)
  const row = (title: string, acts: Act[] = [], detail = ''): Row => ({
    key: 'extra', tone: 'info', title, acts, detail,
  })
  const canSend = !i.working && !ui.busy && !asking && !ui.pending.length &&
    generation !== undefined && Number.isSafeInteger(generation) && generation >= 0 && snap.boot_id
  const extra = { session: sess.id, boot: snap.boot_id, generation: generation!, locale }
  if (choice?.status === 'pending') {
    const target = snap.providers.claude?.credentials.find(c => c.id === (choice.account ?? offer?.chosen))
    const minutes = Math.ceil((Date.parse(choice.expires_at ?? '') - (now - live.skew)) / 60_000)
    if (minutes <= 0) return row(text('expired'))
    if (!Number.isFinite(minutes) || minutes > 10) return row(text('unconfirmed'))
    const acts: Act[] = []
    if (canSend && choice.command_id && choice.account && choice.model) {
      const fields = { choice_id: choice.command_id, auth_id: choice.account, model: choice.model }
      acts.push({ key: 'cancel-preference', label: text('cancel'),
        run: () => act.send({ action: 'cancel_preference', fields, extra, text: text('cancel') }) })
    }
    return row(pending(locale, target?.label ?? text('account_unavailable'), minutes), acts, choice.model)
  }
  if (choice && choice.status !== 'closed') return row(text('unconfirmed'))
  // Let the terminal retain history without leaving old results on the band.
  const stale = choice && Date.parse(choice.expires_at ?? '') + 600_000 <= now - live.skew
  if (choice && !stale && choice.command_id !== ui.dismissedChoice) {
    const code = choice.reason_code ?? ''
    const title = ['expired', 'claimed', 'cancelled', 'superseded'].includes(code)
      ? text(code) : text('skipped') + ' · ' + text(code)
    return { ...row(title), close: { key: 'dismiss-choice', label: translate(locale)('ok'),
      run: () => act.ui({ dismissedChoice: choice.command_id }) } }
  }
  if (acct.provider !== 'claude' || !offer?.reason_code) return null
  if (offer.reason_code === 'ambiguous') return row(text('ambiguous'))
  if (!identifyClient(sess, acct)) return row(text('unconfirmed'))
  if (/\[1m\]$/i.test(sess.model)) return row(text('extra_model_variant'))
  const route = routeFor(acct.session, sess.model)
  const last = route ? acct.session.model : acct.session.requested_model || acct.session.model
  if (model !== last) return row(text('model_changed'))
  if (offer.reason_code !== 'conditional') return row(text(offer.reason_code))
  if (!canSend) return null
  const literal = offer.model ?? model
  if (!Array.isArray(offer.targets) || literal !== (route?.auto ? acct.session.requested_model : model))
    return row(text('unconfirmed'))
  const acts: Act[] = []
  for (const c of acct.view.credentials) {
    if (!c.id || !offer.targets.includes(c.id)) continue
    acts.push({
      key: 'extra-' + c.id, main: true, label: text('prefer') + ' ' + c.label,
      run: () => act.send({
        action: 'extra_usage', fields: { auth_id: c.id, model: literal }, text: text('prefer'), extra,
      }),
    })
  }
  return acts.length ? row(text('warning'), acts, literal) : row(text('extra_unavailable'))
}
