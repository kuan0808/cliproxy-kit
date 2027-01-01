import type { SessionInfo } from '../types'

export type Locale = NonNullable<SessionInfo['clientLocale']>

// English key, Traditional Chinese, Simplified Chinese, Russian. Both renderers use this table.
const labels = {
  'Week total': ['週合計', '周合计', 'За неделю'],
  'Weekly total': ['每週合計', '每周合计', 'Всего за неделю'],
  'Single account': ['只有一個帳號', '只有一个账号', 'Один аккаунт'],
  'No confirmed successor': ['尚未確認接手帳號', '尚未确认接手账号', 'Замена неизвестна'],
  '{0} can take over': ['{0} 可接手', '{0} 可接手', 'Замена: {0}'],
  'Switch': ['切換', '切换', 'Сменить'],
  'API estimate {0}': ['API 估價 {0}', 'API 估价 {0}', 'API ≈{0}'],
  'Cache hit': ['快取命中率', '缓存命中率', 'Из кэша'],
  'Expired {0} ago': ['快取在 {0}前到期', '缓存在 {0}前到期', 'Кэш истёк {0} назад'],
  'Account changed': ['已換帳號', '已换账号', 'Аккаунт изменён'],
  'Model changed': ['已換模型', '已换模型', 'Модель изменена'],
  'Next turn rebuilds the cache': ['下一輪會重建快取', '下一轮会重建缓存', 'Следующий запрос обновит кэш'],
  'Quota last read': ['最近更新額度', '上次更新额度', 'Последние данные'],
  'less than {0}% left over 5 hours': ['5 小時額度剩不到 {0}% 的帳號', '5 小时额度剩不到 {0}% 的账号', 'за 5 ч осталось менее {0}%'],
  'Last': ['上一輪', '上一轮', 'Последний'],
  'Next': ['下一輪', '下一轮', 'Следующий'],
  'Likely next': ['下一輪可能使用', '下一轮可能使用', 'Вероятно далее'],
  'No linked reply yet': ['尚無已連結的回覆', '尚无已关联的回复', 'Связанных ответов пока нет'],
  'No account yet': ['尚無帳號', '尚无账号', 'Аккаунта пока нет'],
  'incomplete': ['讀數不完整', '读数不完整', 'неполные данные'],
  'confirming': ['確認中', '确认中', 'подтверждается'],
  'stale': ['資料過時', '数据过时', 'устарело'],
  'Removed account': ['帳號已移除', '账号已移除', 'Аккаунт удалён'],
  'No replacement available': ['沒有可用的替代模型', '没有可用的替代模型', 'Нет доступной замены'],
  'Route paused': ['已暫停改用其他模型', '已暂停改用其他模型', 'Маршрут приостановлен'],
  'Connection failed': ['連線失敗', '连接失败', 'Нет соединения'],
  'Low quota': ['額度偏低', '额度偏低', 'Мало квоты'],
  'Send a message, or check sign-in': ['先傳一則訊息，或檢查登入', '先发一条消息，或检查登录', 'Отправьте сообщение или проверьте вход'],
  'No reading yet': ['尚無讀數', '暂无读数', 'Нет данных'],
  'switch account': ['切換帳號', '切换账号', 'сменить аккаунт'],
  'Model': ['模型', '模型', 'Модель'],
  'change model': ['變更模型', '更换模型', 'сменить модель'],
  'quota': ['額度', '额度', 'квота'],
  'settings': ['設定', '设置', 'настройки'],
  'collapse': ['收合', '收起', 'свернуть'],
  'expand': ['展開', '展开', 'развернуть'],
  'more': ['更多', '更多', 'ещё'],
  'less': ['收合', '收起', 'свернуть'],
  'Context': ['上下文', '上下文', 'Контекст'],
  'Cache': ['快取', '缓存', 'Кэш'],
  'Account': ['帳號', '账号', 'Аккаунт'],
  'Accounts': ['帳號', '账号', 'Аккаунты'],
  'Weekly mean': ['每週平均', '每周平均', 'Среднее за неделю'],
  'Weekly': ['每週', '每周', 'Неделя'],
  '5h': ['5h', '5h', '5 ч'],
  '7d': ['7天', '7天', '7 д'],
  '30d': ['30天', '30天', '30 д'],
  'Week exhausted': ['每週額度已用完', '每周额度已用完', 'Квота исчерпана'],
  '5-hour': ['5 小時', '5 小时', '5 часов'],
  '30-day': ['30 天', '30 天', '30 дней'],
  'Secondary': ['次要時段', '次要时段', 'Второй лимит'],
  'waiting': ['等待中', '等待中', 'ожидание'],
  'warm': ['有效', '有效', 'активен'],
  'cold': ['需重建', '需重建', 'холодный'],
  'expiring': ['即將失效', '即将失效', 'истекает'],
  'hit': ['命中率', '命中率', 'попадания'],
  'used': ['已用', '已用', 'исп.'],
  'resets in {0}': ['{0}後重設', '{0}后重置', 'сброс через {0}'],
  'reset unknown': ['重設時間未知', '重置时间未知', 'срок сброса неизвестен'],
  'no reset pending': ['沒有預定重設時間', '暂无重置时间', 'нет срока сброса'],
  'counted in {0} min': ['{0}\u00a0分鐘內確認', '{0}\u00a0分钟内确认', 'проверка через {0}\u00a0мин'],
  'last request': ['上次請求', '上次请求', 'последний запрос'],
  'after the first reply': ['首輪回覆後', '首轮回复后', 'после ответа'],
  'expires in {0}': ['{0}後失效', '{0}后失效', 'истекает через {0}'],
  'rewrites {0}': ['重建 {0}', '重建 {0}', 'перезапись {0}'],
  'no such limit': ['沒有此限制', '无此限制', 'нет лимита'],
  'no separate limit': ['沒有獨立限制', '无单独限制', 'нет отдельного лимита'],
  'not reported yet': ['尚未回報', '尚未报告', 'нет данных'],
  'direct login': ['直接登入', '直接登录', 'прямой вход'],
  'expected': ['預估', '预计', 'прогноз'],
  'cancel': ['取消', '取消', 'отмена'],
  'ok': ['知道了', '知道了', 'ОК'],
  'hand off': ['交接', '交接', 'передать'],
  'hand off first': ['先交接', '先交接', 'сначала передать'],
  'switch back': ['切回原帳號', '切回原账号', 'вернуться'],
  'go back': ['換回原模型', '换回原模型', 'вернуть модель'],
  '‹ back': ['‹ 返回', '‹ 返回', '‹ назад'],
  'Switch account or change model': ['切換帳號或變更模型', '切换账号或更换模型', 'Сменить аккаунт или модель'],
  'Switch to {0}': ['切換至 {0}', '切换到 {0}', 'Перейти на {0}'],
  'Back to {0}': ['換回 {0}', '换回 {0}', 'Вернуться к {0}'],
  '{0} model': ['{0} 模型', '{0} 模型', 'Модель {0}'],
  'now': ['目前', '当前', 'сейчас'],
  'working…': ['處理中…', '处理中…', 'обработка…'],
  'Create a summary for a new conversation?': ['為新對話建立摘要嗎？', '为新对话创建摘要吗？', 'Создать резюме для нового диалога?'],
  'After saving the summary, Claude clears this conversation and starts a new one.': ['Claude 儲存摘要後會清除目前對話，並開啟新對話。', 'Claude 保存摘要后会清除当前对话并开启新对话。', 'После сохранения резюме Claude очистит этот диалог и начнёт новый.'],
  'Cache may be rebuilt': ['可能重建快取', '可能重建缓存', 'Возможно обновление кэша'],
  'Next turn starts cold': ['下一輪須重建快取', '下一轮需重建缓存', 'Новый кэш со следующего запроса'],
  'Connection failed · Retry': ['連線失敗，請重試', '连接失败，请重试', 'Нет соединения · повторите'],
  'Enable Quota Pilot': ['請啟用 Quota Pilot', '请启用 Quota Pilot', 'Включите Quota Pilot'],
  'Waiting for a fresh reading': ['等待更新讀數', '等待读数更新', 'Ожидание свежих данных'],
  'All resting · may still start': ['全部暫停，仍可能啟動', '全部暂停，仍可能启动', 'Все на паузе · запуск возможен'],
  'None ready · may still start': ['暫無可用帳號，仍可能啟動', '暂无可用账号，仍可能启动', 'Нет готовых · запуск возможен'],
  'Earliest retry {0}': ['最早可於 {0} 重試', '最早可于 {0} 重试', 'Повтор не раньше {0}'],
  'Check again before starting': ['開始前請重新確認', '开始前请重新确认', 'Проверьте перед запуском'],
  'Rate limited': ['請求頻率受限', '请求频率受限', 'Ограничена частота'],
  'Proxy cooldown': ['Proxy 冷卻中', '代理冷却中', 'Ограничение прокси'],
  '5-hour quota used up': ['5 小時額度已用完', '5 小时额度已用完', 'Квота на 5 ч исчерпана'],
  'Weekly quota used up': ['每週額度已用完', '每周额度已用完', 'Недельная квота исчерпана'],
  'Quota used up': ['額度已用完', '额度已用完', 'Квота исчерпана'],
  'Reset time unknown': ['重設時間未知', '重置时间未知', 'Срок сброса неизвестен'],
  'No account ready': ['暫無可用帳號', '暂无可用账号', 'Нет готовых аккаунтов'],
  'Check account settings': ['請確認帳號設定', '请检查账号设置', 'Проверьте настройки аккаунтов'],
  'Model unavailable · choose another': ['模型無法使用，請選擇其他模型', '模型不可用，请选择其他模型', 'Модель недоступна · выберите другую'],
  'resting': ['暫停中', '暂停中', 'на паузе'],
  'back in {0}': ['{0}後重試', '{0}后重试', 'повтор через {0}'],
  'this model unavailable': ['此模型無法使用', '此模型不可用', 'модель недоступна'],
  'unavailable': ['無法使用', '不可用', 'недоступен'],
  'disabled': ['已停用', '已停用', 'отключён'],
  '{0} not used for now': ['{0} 先不用', '{0} 先不用', '{0} пока не используется'],
  'not used for now': ['先不用', '先不用', 'пока не используется'],
  'not used for now, back {0}': ['先不用，{0} 恢復', '先不用，{0} 恢复', 'пока не используется, вернётся {0}'],
  'new, not used yet': ['新帳號，還沒使用', '新账号，还没使用', 'новый, не включён'],
  'taking over for now': ['暫時接手', '暂时接手', 'временно заменяет'],
  '{0} of {1} accounts in use': ['用 {0} 個，共 {1} 個帳號', '用 {0} 个，共 {1} 个账号', 'Используется {0} из {1}'],
  'Only {0} is used': ['只用 {0}', '只用 {0}', 'Используется только {0}'],
  'Stopped': ['停下來了', '停下来了', 'Остановлено'],
  'Stopped: {0}': ['停下來了：{0}', '停下来了：{0}', 'Остановлено: {0}'],
  'Signed out': ['登入失效', '登录失效', 'Вход истёк'],
  'Sign in again on the proxy': ['請在 proxy 重新登入', '请在代理重新登录', 'Войдите снова на прокси'],
  'All accounts are off': ['帳號全部先不用了', '账号全部先不用了', 'Все аккаунты выключены'],
  '{0} back {1}': ['{0} {1} 恢復', '{0} {1} 恢复', '{0} вернётся {1}'],
  'Change it in Quota Pilot, Settings': ['到 Quota Pilot 的「設定」更改', '到 Quota Pilot 的“设置”更改', 'Изменить: Quota Pilot, «Настройки»'],
  'Your choice of accounts could not be read. Every account is used.': ['讀不到你選的帳號，現在每個帳號都會用。', '读不到你选的账号，现在每个账号都会用。', 'Не удалось прочитать ваш выбор аккаунтов. Сейчас используются все.'],
  'removed': ['已移除', '已移除', 'удалён'],
  'previous account': ['原帳號', '原账号', 'прежний аккаунт'],
  'another account': ['其他帳號', '其他账号', 'другой аккаунт'],
  'ready': ['可用', '可用', 'готов'],
  'unknown': ['未知', '未知', 'нет данных'],
  'this session': ['這段對話', '当前对话', 'текущий диалог'],
  'same account as {0}': ['與 {0} 為同一帳號', '与 {0} 是同一账号', 'тот же аккаунт, что и {0}'],
  'just now': ['剛剛', '刚刚', 'только что'],
  '{0} ago': ['{0}前', '{0}前', '{0} назад'],
  '{0} left': ['剩 {0}', '剩 {0}', 'Осталось {0}'],
  'Retry succeeded': ['重試成功', '重试成功', 'Повтор успешен'],
  'Retrying': ['正在重試', '正在重试', 'Повтор'],
  'No answer': ['尚未回應', '尚未响应', 'Нет ответа'],
  'Service busy': ['服務忙碌中', '服务繁忙', 'Сервис занят'],
  'Request failed': ['請求失敗', '请求失败', 'Сбой запроса'],
  'Service error': ['服務錯誤', '服务错误', 'Ошибка сервиса'],
  'Sign-in refused': ['登入遭拒', '登录被拒', 'Вход отклонён'],
  'Timed out': ['等候逾時', '等待超时', 'Время истекло'],
  'Switched by you': ['你已手動切換', '你已手动切换', 'Ваш выбор'],
  'Switched to {0}': ['已切換至 {0}', '已切换到 {0}', 'Переход на {0}'],
  'the proxy did not offer {0}': ['Proxy 未提供 {0}', '代理未提供 {0}', 'Прокси не предложил {0}'],
  'reason not recorded': ['未記錄原因', '未记录原因', 'Причина не записана'],
  'Moved while idle': ['閒置時切換', '空闲时切换', 'Смена при простое'],
  'Automatic return off': ['已關閉自動換回', '已关闭自动换回', 'Автовозврат выключен'],
  'Return when ready after {0} h idle': ['閒置 {0}\u00a0小時後可用時換回', '空闲 {0}\u00a0小时后可用时换回', 'Возврат при доступности после {0}\u00a0ч простоя'],
  'Handoff suggested': ['建議交接', '建议交接', 'Предложить передачу'],
  'A switch asks first': ['切換前確認', '切换前确认', 'Подтверждать смену'],
  'off': ['關閉', '关闭', 'выкл.'],
  'New sessions avoid': ['新對話避開', '新对话避开', 'Для новых диалогов пропускать'],
  '{0} tokens': ['{0} 個 token', '{0} 个 token', 'токены · {0}'],
  '{0} warm': ['快取有效時 {0}', '缓存有效时 {0}', 'с кэшем {0}'],
  'API prices': ['API 估價', 'API 估价', 'по тарифам API'],
  'from {0}% of the context': ['上下文達 {0}%', '上下文达到 {0}%', 'от {0}% контекста'],
  'from {0} tokens, while the cache is warm': ['快取有效且達 {0} 個 token', '缓存有效且达到 {0} 个 token', 'при активном кэше от {0} токенов'],
  'at any size, while the cache is warm': ['快取有效時一律確認', '缓存有效时总是确认', 'при активном кэше'],
  'Busy. Retry the handoff.': ['忙碌中，請重試交接。', '忙碌中，请重试交接。', 'Занято. Повторите передачу.'],
  'No summary. Conversation kept.': ['未產生摘要，已保留對話。', '未生成摘要，已保留对话。', 'Нет резюме. Диалог сохранён.'],
  'Handoff interrupted. Conversation kept.': ['交接中斷，已保留對話。', '交接中断，已保留对话。', 'Передача прервана. Диалог сохранён.'],
  'Unconfirmed. Check again.': ['尚未確認，請重新確認', '尚未确认，请重新确认', 'Нет подтверждения. Проверьте ещё раз.'],
  'Done': ['已完成', '已完成', 'Готово'],
  'Not applied': ['未套用', '未应用', 'Не применено'],
  'Cache kept': ['已保留快取', '已保留缓存', 'Кэш сохранён'],
  // Whole phrases: joined from parts, Chinese gets a space inside it and Russian the wrong gender.
  'Any {0} model used up': ['任何 {0} 模型已用完', '任何 {0} 模型已用完', 'Любая модель {0}: квота исчерпана'],
  '{0} models used up': ['{0} 系列模型已用完', '{0} 系列模型已用完', 'Модели {0}: квота исчерпана'],
  '{0} used up': ['{0} 已用完', '{0} 已用完', '{0}: квота исчерпана'],
  'no account serves it': ['無可用帳號', '无可用账号', 'нет аккаунтов'],
  'not checked': ['尚未檢查', '尚未检查', 'нет проверки'],
  'unknown context limit': ['上下文上限未知', '上下文上限未知', 'лимит контекста неизвестен'],
  'quota unknown': ['額度未知', '额度未知', 'неизвестная квота'],
  'manual switch only': ['僅限手動切換', '仅限手动切换', 'только вручную'],
  'provider switching off': ['已關閉跨供應商切換', '已关闭跨供应商切换', 'смена провайдера отключена'],
  'your choice in the band': ['在額度列選擇', '在额度栏选择', 'выберите в строке квоты'],
  'stops after step {0}': ['步驟 {0} 後停止', '步骤 {0} 后停止', 'остановка после шага {0}'],
  'No 5-hour limit': ['無 5 小時限制', '无 5 小时限制', 'Нет лимита на 5\u00a0ч'],
  'Sessions': ['對話數', '对话数', 'Диалоги'],
  'used up': ['已用完', '已用完', 'исчерпано'],
  'Writing summary…': ['正在撰寫摘要…', '正在撰写摘要…', 'Создаётся резюме…'],
  'Conversation kept': ['已保留對話', '已保留对话', 'Диалог сохранён'],
  'Summary saved': ['已儲存摘要', '已保存摘要', 'Резюме сохранено'],
  'Press Enter to start': ['按 Enter 開始', '按 Enter 开始', 'Нажмите Enter для начала'],
  'Accounts and quota': ['帳號與額度', '账号与额度', 'Аккаунты и квоты'],
  'quota-band settings': ['quota-band 設定', 'quota-band 设置', 'Настройки quota-band'],
  'Quota pane opened.': ['已開啟額度面板。', '已打开额度面板。', 'Панель квот открыта.'],
  'Writing the handoff note…': ['正在撰寫摘要…', '正在撰写摘要…', 'Создаётся резюме…'],
  'Show proxy accounts, 5-hour and weekly quota windows, and fallback routes': ['顯示 proxy 帳號、5 小時與每週額度，以及替代模型順序', '显示代理账号、5 小时与每周额度，以及替代模型顺序', 'Показать аккаунты прокси, квоты за 5 часов и неделю и порядок замены моделей'],
  'Hand off to a new session: a note on this one is saved, it clears, and the new one starts from the note': ['交接到新對話：儲存這段對話的摘要並清除對話，再從摘要開始新對話', '交接到新对话：保存当前对话的摘要并清除对话，再从摘要开始新对话', 'Передать работу в новый диалог: резюме сохраняется, этот диалог очищается, новый начинается с резюме'],
  'Continue from this handoff note (saved at {0}):': ['請從這份交接摘要繼續（儲存於 {0}）：', '请从这份交接摘要继续（保存于 {0}）：', 'Продолжите с этого резюме (сохранено в {0}):'],
  'ctx': ['上下文', '上下文', 'конт.'],
  'cache': ['快取', '缓存', 'кэш'],
  'all': ['全部', '全部', 'все'],
  'New conversation': ['新對話', '新对话', 'Новый диалог'],
} as const

export function translate(locale: Locale = 'en') {
  const index = locale === 'zh-TW' ? 0 : locale === 'zh-CN' ? 1 : 2
  return (key: keyof typeof labels, ...values: (number | string)[]): string => {
    const template = locale === 'en' ? key : labels[key][index]
    return template.replace(/\{(\d+)\}/g, (_, n) => String(values[Number(n)]))
  }
}

export type Translate = ReturnType<typeof translate>
export const cells = (text: string) => text.replace(/[　-鿿！-｠]/g, '  ').length

/** `parts` on one line of `room` cells, else broken only between them. */
export function linesOf(parts: string[], room: number): string[] {
  const lines: string[] = []
  for (const part of parts) {
    const last = lines.at(-1)
    if (last !== undefined && cells(`${last} · ${part}`) <= room) lines[lines.length - 1] = `${last} · ${part}`
    else lines.push(part)
  }
  return lines
}

/** `text` on one line of `room` cells, else broken after its Chinese commas: Chinese would wrap inside a word. */
export const clausesOf = (text: string, room: number) => cells(text) <= room ? [text] : text.split(/(?<=，)/)

/** `text` in lines of `room` cells: broken after a clause where one fits, else between words or Chinese characters, never before a closing mark. */
export function wrapped(text: string, room: number): string[] {
  const lines: string[] = []
  let line = ''
  const put = (piece: string) => {
    if (cells((line + piece).trimEnd()) <= room) line += piece
    else {
      if (line.trim()) lines.push(line.trimEnd())
      line = piece.trimStart()
    }
  }
  for (const clause of text.split(/(?<=[，。？：；])|(?<=[.?!:;,] )/)) {
    if (cells(clause.trimEnd()) <= room) put(clause)
    else for (const word of clause.split(/(?<= )|(?<=[\u3040-\u9fff])(?=[\u3040-\u9fff])|(?<=[\u3040-\u9fff])(?=[A-Za-z0-9])/)) put(word)
  }
  if (line.trim()) lines.push(line.trimEnd())
  return lines
}

/** A time as a language writes it. Each number keeps its unit on its line, except in a name, which every surface writes alike. */
export function duration(value: string, locale: Locale = 'en', gap = '\u00a0') {
  if (locale === 'en') return value
  if (value === 'now') return translate(locale)('now')
  // A figure of minutes alone reads "40 分鐘", as the Ledger says it; within a longer one, "分".
  if (locale !== 'ru' && /^<?\d+m$/.test(value)) return value.replace('m', `${gap}${locale === 'zh-TW' ? '分鐘' : '分钟'}`)
  const units: Record<string, string> = locale === 'ru'
    ? { d: 'дн.', h: 'ч', m: 'мин', s: 'с' }
    : { d: '天', h: locale === 'zh-TW' ? '小時' : '小时', m: '分', s: '秒' }
  return value.replace(/(\d+)([dhms])/g, (_, n, u) => `${n}${gap}${units[u]}`)
}

/** A quota window as the Ledger names it: `7d_fable` is "Weekly Fable", `30d#secondary` "30-day · Secondary". */
export function windowName(kind: string, locale: Locale = 'en') {
  const t = translate(locale)
  const [window = kind, slot] = kind.split('#')
  const [span = window, ...family] = window.split(/[_@]/)
  const base = span === '5h' ? t('5-hour') : span === '7d' ? t('Weekly') : span === '30d' ? t('30-day') : duration(span, locale, ' ')
  const name = [base, ...family.map(w => w.charAt(0).toUpperCase() + w.slice(1))].join(' ')
  return slot === 'secondary' ? `${name} · ${t('Secondary')}` : name
}
