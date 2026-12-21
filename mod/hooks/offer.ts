import type { Move, SessionInfo, SnapSession } from '../types'
import type { BandInput, Do, Row } from './view'

type Locale = 'en' | 'zh-TW' | 'zh-CN' | 'ru'

export function offerLocale(lang: string): Locale {
  if (/^zh[-_](TW|Hant|HK)/i.test(lang)) return 'zh-TW'
  if (/^zh/i.test(lang)) return 'zh-CN'
  return /^ru/i.test(lang) ? 'ru' : 'en'
}

const words = {
  en: {
    ask: 'Quota used up. Switch to Codex?',
    risk: 'Future turns send the full history and tool data to Codex, including side requests. The cache may rebuild. Back ends the change.',
    use: 'Use', keep: 'Keep current model', back: 'Back', ok: 'OK',
    accepted: 'Future turns go to Codex', refused: 'Kept current model', expired: 'Choice expired',
    ended: 'Route ended', suspended: 'Route paused', off: 'Provider changes are off. Use Back to end this route.',
    unsupported: 'This client can’t move the conversation.',
    alternative: 'Start a new conversation in Codex without sharing this history.',
    restarted: 'Restarted. Check the current choice.', changed: 'Choice changed. Check again.',
    mode: 'Asking is off. Check Settings.', owner: 'Can’t verify this conversation.',
    quota: 'Quota changed. Check again.', target: 'Model unavailable. Check again.',
    fit: 'Conversation may not fit. Shorten it first.', unknown: 'Unconfirmed. Check the route.',
  },
  'zh-TW': {
    ask: '額度已用完。要改用 Codex 嗎？',
    risk: '之後每一輪都會將完整對話紀錄和工具資料送到 Codex，包含其他請求。快取可能要重建。按「換回原模型」即可結束。',
    use: '使用', keep: '沿用目前模型', back: '換回原模型', ok: '知道了',
    accepted: '之後的請求將送到 Codex', refused: '已沿用目前模型', expired: '選項已過期',
    ended: '已結束替代模型', suspended: '已暫停跨供應商請求', off: '已關閉跨供應商切換。按「換回原模型」即可結束。',
    unsupported: '這個用戶端無法轉移對話。', alternative: '請在 Codex 另開對話，不帶入這段對話紀錄。',
    restarted: '服務已重新啟動，請重新確認。', changed: '選項已變更，請重新確認。',
    mode: '已關閉詢問，請檢查設定。', owner: '無法驗證這段對話。',
    quota: '額度已變更，請重新確認。', target: '模型無法使用，請重新確認。',
    fit: '對話可能超過上限，請先縮短。', unknown: '未確認，請查看目前模型。',
  },
  'zh-CN': {
    ask: '额度已用完。要改用 Codex 吗？',
    risk: '之后每一轮都会将完整对话记录和工具数据发送到 Codex，包括其他请求。缓存可能需要重建。点击“换回原模型”即可结束。',
    use: '使用', keep: '保留当前模型', back: '换回原模型', ok: '知道了',
    accepted: '之后的请求将发送到 Codex', refused: '已保留当前模型', expired: '选项已过期',
    ended: '已结束替代模型', suspended: '已暂停跨提供商请求', off: '已关闭跨提供商切换。点击“换回原模型”即可结束。',
    unsupported: '此客户端无法转移对话。', alternative: '请在 Codex 新建对话，不带入这段对话记录。',
    restarted: '服务已重启，请重新确认。', changed: '选项已更改，请重新确认。',
    mode: '已关闭询问，请检查设置。', owner: '无法验证此对话。',
    quota: '额度已变化，请重新确认。', target: '模型不可用，请重新确认。',
    fit: '对话可能超出上限，请先缩短。', unknown: '未确认，请查看当前模型。',
  },
  ru: {
    ask: 'Квота закончилась. Перейти на Codex?',
    risk: 'Все будущие запросы, включая фоновые, передадут Codex всю историю и данные инструментов. Кеш может обновиться. Кнопка «Назад» отменит переход.',
    use: 'Выбрать', keep: 'Оставить текущую модель', back: 'Назад', ok: 'Понятно',
    accepted: 'Следующие запросы получит Codex', refused: 'Текущая модель сохранена', expired: 'Предложение истекло',
    ended: 'Маршрут завершён', suspended: 'Маршрут приостановлен', off: 'Смена поставщика отключена. Нажмите «Назад», чтобы завершить маршрут.',
    unsupported: 'Клиент не поддерживает перенос беседы.', alternative: 'Начните новую беседу в Codex без передачи этой истории.',
    restarted: 'Сервис перезапущен. Проверьте выбор.', changed: 'Выбор изменился. Проверьте ещё раз.',
    mode: 'Предложения отключены. Проверьте настройки.', owner: 'Не удалось подтвердить владельца беседы.',
    quota: 'Квота изменилась. Проверьте ещё раз.', target: 'Модель недоступна. Проверьте ещё раз.',
    fit: 'Беседа может не поместиться. Сократите её.', unknown: 'Нет подтверждения. Проверьте маршрут.',
  },
}

export const offerWords = (s: SessionInfo) => words[s.locale ?? (s.zhTW ? 'zh-TW' : 'en')]

export function offerFailure(locale: Locale, reason?: string): string {
  const w = words[locale]
  switch (reason) {
    case 'restarted': return w.restarted
    case 'transfer_off': case 'transfer_manual': return w.mode
    case 'ambiguous': case 'unattributed': case 'not_verified': case 'not_owned': return w.owner
    case 'target_unfit': case 'context_unknown': return w.fit
    case 'target_unserved': case 'target_unchecked': case 'target_unread': case 'target_used_up': return w.target
    case 'source_unserved': case 'source_available': case 'source_unread': case 'source_unchecked': return w.quota
    case 'expired': return w.expired
    case 'unknown': return w.unknown
    default: return w.changed
  }
}

export function offerRow(i: BandInput, act: Do, session: SnapSession, model: string): Row | null {
  const { sess, snap, ui } = i
  const q = session.fallback
  const w = offerWords(sess)
  const base: Omit<Row, 'title'> = { key: 'alert', tone: 'info', acts: [], detail: '', wrap: true }
  if (session.transfer_unavailable) {
    return { ...base, title: w.unsupported, detail: w.alternative }
  }
  if (!q || !q.episode || !q.source || !q.model || q.provider !== 'codex' || !snap) return null
  const { episode, source, provider } = q
  const locale = sess.locale ?? (sess.zhTW ? 'zh-TW' : 'en')
  const key = episode + ':' + q.status
  if (ui.dismissedSwitch.includes(key)) return null
  const close = { key: 'alert-ok', label: w.ok, run: () => act.ui({ dismissedSwitch: [...ui.dismissedSwitch.slice(-7), key] }) }
  if (q.status === 'suspended') return { ...base, tone: 'warn', title: w.suspended + ' · Codex ' + q.model, detail: w.off }
  if (q.status === 'accepted') {
    if (session.route_note) return null
    return { ...base, title: w.accepted + ' · ' + q.model, close }
  }
  if (q.status === 'ended' || q.status === 'expired' || q.status === 'refused') {
    const detail = q.reason && q.reason !== 'user' && q.reason !== 'expired' ? offerFailure(locale, q.reason) : ''
    return { ...base, title: w[q.status] + ' · ' + (q.status === 'refused' ? source : q.model), detail, close }
  }
  const generation = session.generation
  if (q.status !== 'pending' || session.route || snap.config.transfer !== 'suggest' ||
    generation == null || source !== model || !sess.model) return null
  const choice = (action: 'use' | 'keep', label: string) => {
    const move: Move = {
      action, text: label, fields: { episode, source, provider, model: q.model },
      offer: { locale, session: sess.id, boot: snap.boot_id, generation },
    }
    return { key: action === 'use' ? 'route' : 'keep', label, main: true, run: () => act.send(move) }
  }
  return {
    ...base, tone: 'ask', title: w.ask, detail: w.risk,
    acts: [choice('use', w.use + ' ' + q.model), choice('keep', w.keep)],
  }
}
