import type { Move, SessionInfo, SnapSession } from '../types'
import type { BandInput, Do, Row } from './view'

type Locale = 'en' | 'zh-TW'

const words = {
  en: {
    ask: 'Quota used up. Switch to Codex?',
    risk: 'Future turns send the full history and tool data to Codex, including side requests. The cache may rebuild. Press “back” to end it.',
    use: 'Use', keep: 'Keep current model', back: 'back', ok: 'OK',
    accepted: 'Future turns go to Codex', refused: 'Kept current model', expired: 'Choice expired',
    ended: 'Route ended', suspended: 'Route paused', off: 'Provider changes are off. Press “back” to end this route.',
    restarted: 'Restarted. Check the current choice.', changed: 'Choice changed. Check again.',
    model: 'Model changed.', rule: 'Replacement order changed.',
    mode: 'Asking is off. Check Settings.', owner: 'Can’t verify this conversation.',
    unverified: 'Can’t verify this conversation, so no switch to Codex is offered.',
    quota: 'Quota changed. Check again.', target: 'Model unavailable. Check again.',
    fit: 'Conversation may not fit. Shorten it first.', unknown: 'Unconfirmed. Check the route.',
    returned: 'Quota came back.', quotaNote: 'Quota changed.', targetNote: 'Codex model unavailable.', changedNote: 'Choice changed.',
  },
  'zh-TW': {
    ask: '額度已用完。要改用 Codex 嗎？',
    risk: '之後每一輪都會將完整對話紀錄和工具資料送到 Codex，包含其他請求。快取可能要重建。按「換回原模型」即可結束。',
    use: '使用', keep: '沿用目前模型', back: '換回原模型', ok: '知道了',
    accepted: '之後的請求將送到 Codex', refused: '已沿用目前模型', expired: '選項已過期',
    ended: '已結束替代模型', suspended: '已暫停跨供應商請求', off: '已關閉跨供應商切換。按「換回原模型」即可結束。',
    restarted: '服務已重新啟動，請重新確認。', changed: '選項已變更，請重新確認。',
    model: '模型已變更。', rule: '替代順序已變更。',
    mode: '已關閉詢問，請檢查設定。', owner: '無法驗證這段對話。',
    unverified: '無法驗證這段對話，因此不提供改用 Codex。',
    quota: '額度已變更，請重新確認。', target: '模型無法使用，請重新確認。',
    fit: '對話可能超過上限，請先縮短。', unknown: '未確認，請查看目前模型。',
    returned: '額度已恢復。', quotaNote: '額度已變更。', targetNote: 'Codex 模型無法使用。', changedNote: '選項已變更。',
  },
}

const offerLocale = (s: SessionInfo): Locale => (s.zhTW ? 'zh-TW' : 'en')
export const offerWords = (s: SessionInfo) => words[offerLocale(s)]

export function offerFailure(locale: Locale, reason?: string): string {
  const w = words[locale]
  switch (reason) {
    case 'restarted': return w.restarted
    case 'transfer_off': case 'transfer_manual': return w.mode
    case 'ambiguous': case 'unattributed': case 'not_verified': case 'not_owned': case 'no_caller_scope': case 'no_session': return w.owner
    case 'model_changed': return w.model
    case 'rule_changed': return w.rule
    case 'target_unfit': case 'context_unknown': return w.fit
    case 'target_unserved': case 'target_unchecked': case 'target_unread': case 'target_used_up': return w.target
    case 'source_unserved': case 'source_available': case 'source_unread': case 'source_unchecked': return w.quota
    case 'expired': return w.expired
    case 'unknown': return w.unknown
    default: return w.changed
  }
}

/** Why the proxy ended a route or expired a choice by itself: a cause, never an invitation to press again. */
function outcomeText(locale: Locale, reason: string): string {
  const w = words[locale]
  switch (reason) {
    case 'source_available': return w.returned
    case 'source_unserved': case 'source_unread': case 'source_unchecked': return w.quotaNote
    case 'target_unserved': case 'target_unchecked': case 'target_unread': case 'target_used_up': return w.targetNote
    case 'transfer_off': case 'transfer_manual': case 'model_changed': case 'rule_changed': case 'target_unfit': case 'context_unknown':
    case 'ambiguous': case 'unattributed': case 'not_verified': case 'not_owned': case 'no_caller_scope': case 'no_session':
      return offerFailure(locale, reason)
    default: return w.changedNote
  }
}

export function offerRow(i: BandInput, act: Do, session: SnapSession, model: string): Row | null {
  const { sess, snap, ui } = i
  const q = session.fallback
  const w = offerWords(sess)
  const base: Omit<Row, 'title'> = { key: 'alert', tone: 'info', acts: [], detail: '', wrap: true }
  if (!q || !q.episode || !q.source || !q.model || q.provider !== 'codex' || !snap) return null
  const { episode, source, provider } = q
  const locale = offerLocale(sess)
  const key = episode + ':' + q.status
  if (ui.dismissedSwitch.includes(key)) return null
  const close = { key: 'alert-ok', label: w.ok, run: () => act.ui({ dismissedSwitch: [...ui.dismissedSwitch.slice(-7), key] }) }
  if (q.status === 'suspended') return { ...base, tone: 'warn', title: w.suspended + ' · Codex ' + q.model, detail: w.off }
  if (q.status === 'accepted') {
    if (session.route_note) return null
    return { ...base, title: w.accepted + ' · ' + q.model, close }
  }
  if (q.status === 'ended' || q.status === 'expired' || q.status === 'refused') {
    const detail = q.reason && q.reason !== 'user' && q.reason !== 'replaced' && q.reason !== 'expired' ? outcomeText(locale, q.reason) : ''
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
