import { routeFor, type SessionAccount } from './logic'
import type { Act, BandInput, Do, Row } from './view'
import type { Pending } from '../types'
import { W } from './wording'

const reasons = new Map<string, [string, string]>([
  ['claude_only', ['Extra usage applies only to Claude accounts', '額外用量只適用於 Claude 帳號']],
  ['model_changed', ['Send a turn on this model first', '先用這個模型送出一輪對話']],
  ['extra_model_variant', ['This model variant cannot use the extra usage preference', '這個模型變體不適用額外用量偏好']],
  ['extra_model_uncovered', ['This request also uses a model with no rule, so the extra usage preference does not apply', '這個請求還會用到未授權的模型，不適用額外用量偏好']],
  ['extra_main_uncovered', ['No manual rule covers this model', '沒有手動規則涵蓋這個模型']],
  ['extra_scope_inactive', ['No active manual rule for this caller', '這個呼叫端沒有生效的手動規則']],
  ['extra_pick_unjoined', ['Could not match the last pick to a request', '無法比對上次挑選帳號時的請求']],
  ['extra_request_unverified', ['Could not verify a standard main turn', '無法確認這是標準模式的主要請求']],
  ['included_service', ['An account can still use included quota', '還有帳號能用方案內額度']],
  ['included_unknown', ['Included quota is unknown or out of date', '方案內額度不明或讀數已過期']],
  ['extra_unavailable', ['No eligible account with verified extra usage left', '沒有符合規則且確認還有額外用量的帳號']],
  ['ambiguous', ['No selector · multiple callers used this session', '多個呼叫端用過這個工作階段，不顯示選擇器']],
  ['expired', ['Extra usage preference expired', '額外用量偏好已過期']],
  ['claimed', ['Preference used for one pick', '已用這次偏好挑選一次帳號']],
  ['not_offered', ['The proxy did not offer the chosen account', 'proxy 沒有提供選定的帳號']],
  ['account_unavailable', ['The chosen account was unavailable', '選定的帳號無法使用']],
  ['stale_generation', ['The session changed after the choice', '選擇後工作階段已變更']],
])

const PREFERENCE = 'Extra usage preference'

/** What the band says of a sent choice, in the locale of the row it was chosen on. */
export function extraNotices(p: Pending) {
  if (p.extra === 'zh-TW') {
    return {
      sending: '正在送出額外用量偏好…',
      refused: '額外用量偏好未獲確認',
      restarted: '額外用量偏好未獲確認：proxy 在確認前重新啟動了',
      unanswered: '額外用量偏好未獲確認：proxy 沒有回應，請確認它是否正在執行',
    }
  }
  return {
    sending: W.sending(PREFERENCE),
    refused: PREFERENCE + ' not confirmed',
    restarted: W.restarted(PREFERENCE),
    unanswered: W.unanswered(PREFERENCE),
  }
}

/** How the band tells a command on its way. */
export const sendingText = (p: Pending) => (p.extra ? extraNotices(p).sending : W.sending(p.text))

/** Only the plugin verifies the caller, the last pick and the readings. A
 * label names an opaque target for the reader and never selects one. */
export function extraRow(i: BandInput, act: Do, acct: SessionAccount | null, model: string): Row | null {
  const { sess, snap, ui, live, now } = i
  const offer = acct?.session.extra_offer
  if (!acct || !offer || !snap || i.bandError) return null
  const { extra_choice: choice, generation } = acct.session
  const zh = sess.zhTW
  const words = (code?: string) => reasons.get(code ?? '')?.[zh ? 1 : 0]
  const selector = offer.reason_code !== 'ambiguous' && typeof offer.selector === 'string' &&
    /^sel-[a-f0-9]{24}$/.test(offer.selector) ? offer.selector : ''
  const row = (title: string, acts: Act[] = []): Row => ({
    key: 'extra', tone: 'info', title, acts,
    detail: selector ? (zh ? '選擇器 ' : 'Selector ') + selector : '',
  })
  const unavailable = zh ? '無法使用額外用量偏好' : 'Extra usage preference unavailable'
  if (!selector) return row(offer.reason_code === 'ambiguous' ? words('ambiguous')! :
    zh ? '無法確認這個工作階段的選擇器' : 'No verified selector for this session')

  if (choice?.status === 'pending') {
    const target = acct.view.credentials.find(c => c.id === offer.chosen)
    const minutes = Math.ceil((Date.parse(choice.expires_at ?? '') - (now - live.skew)) / 60_000)
    if (minutes <= 0) return row(words('expired')!)
    if (!Number.isFinite(minutes) || minutes > 10) {
      return row(zh ? '額外用量偏好到期時間不明' : 'Extra usage preference · deadline unknown')
    }
    if (!target) return row(unavailable)
    return row(zh
      ? `只限下一輪 · 標準模式下，若 proxy 提供 ${target.label} 且授權仍有效，就優先使用。將在 ${minutes} 分鐘後到期。`
      : `Next turn only · ${target.label} if standard mode, offered and still allowed. Expires in ${minutes} minute${minutes === 1 ? '' : 's'}.`)
  }
  if (choice && choice.status !== 'closed') return row(unavailable)
  const closed = choice && (words(choice.reason_code) ?? (zh ? '額外用量偏好已結束' : 'Extra usage preference closed'))
  if (acct.provider !== 'claude') return row(words('claude_only')!)
  if (/\[1m\]$/i.test(sess.model)) return row(words('extra_model_variant')!)
  const last = routeFor(acct.session, sess.model) ? acct.session.model : acct.session.requested_model || acct.session.model
  if (model !== last) return row(words('model_changed')!)
  if (offer.reason_code !== 'conditional' || model !== acct.session.model) {
    return row(words(offer.reason_code) ?? closed ?? unavailable)
  }
  if (i.working || ui.busy || ui.confirm || ui.pending.length) {
    return row(zh ? '可在兩輪之間選擇額外用量偏好' : 'Choose extra usage between turns')
  }
  if (!Array.isArray(offer.targets) || generation === undefined || !Number.isSafeInteger(generation) ||
    generation < 0 || !snap.boot_id) return row(unavailable)
  const acts: Act[] = []
  for (const c of acct.view.credentials) {
    if (!c.id || !offer.targets.includes(c.id)) continue
    acts.push({
      key: 'extra-' + c.id, main: true, label: (zh ? '優先使用 ' : 'Prefer ') + c.label,
      run: () => act.send({
        action: 'extra_usage', fields: { auth_id: c.id, model },
        text: PREFERENCE,
        extra: { session: sess.id, boot: snap.boot_id, generation, locale: zh ? 'zh-TW' : 'en' },
      }),
    })
  }
  if (!acts.length) return row(unavailable)
  const warning = zh ? '只限下一輪 · Claude 可能會收取額外用量費用' : 'Next turn only · Claude may charge for extra usage'
  return row(closed ? `${closed} · ${warning}` : warning, acts)
}
