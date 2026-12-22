// Each quota window's name in each language, as the band, quota-session and the Codex footer all
// draw it. scripts/test_quota_session.py and test_quota_statusline.py read the object as JSON.
export const windowNames = {
  "en": {
    "5h": "5-hour",
    "7d": "Weekly",
    "7d_fable": "Weekly Fable",
    "30d": "30-day",
    "30d#secondary": "30-day · Secondary",
    "12h": "12h",
    "90m": "90m",
    "14d": "14d",
    "45s": "45s",
    "14d@opus#secondary": "14d Opus · Secondary"
  },
  "zh-TW": {
    "5h": "5 小時",
    "7d": "每週",
    "7d_fable": "每週 Fable",
    "30d": "30 天",
    "30d#secondary": "30 天 · 次要時段",
    "12h": "12 小時",
    "90m": "90 分鐘",
    "14d": "14 天",
    "45s": "45 秒",
    "14d@opus#secondary": "14 天 Opus · 次要時段"
  },
  "zh-CN": {
    "5h": "5 小时",
    "7d": "每周",
    "7d_fable": "每周 Fable",
    "30d": "30 天",
    "30d#secondary": "30 天 · 次要时段",
    "12h": "12 小时",
    "90m": "90 分钟",
    "14d": "14 天",
    "45s": "45 秒",
    "14d@opus#secondary": "14 天 Opus · 次要时段"
  },
  "ru": {
    "5h": "5 часов",
    "7d": "Неделя",
    "7d_fable": "Неделя Fable",
    "30d": "30 дней",
    "30d#secondary": "30 дней · Второй лимит",
    "12h": "12 ч",
    "90m": "90 мин",
    "14d": "14 дн.",
    "45s": "45 с",
    "14d@opus#secondary": "14 дн. Opus · Второй лимит"
  }
}
