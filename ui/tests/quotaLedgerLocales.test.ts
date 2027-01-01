import { describe, expect, test } from 'bun:test';
import { phrases } from '../../mod/hooks/phrases';
import en from '../src/i18n/locales/en.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';
import ru from '../src/i18n/locales/ru.json';

const variables = (text: string) => (text.match(/\{\{\w+\}\}/g) ?? []).sort();
// i18next plural forms differ per language (en: one/other, ru: one/few/many/other, zh: none).
const base = (key: string) => key.replace(/_(zero|one|two|few|many|other)$/, '');
const baseKeys = (doc: Record<string, string>) => [...new Set(Object.keys(doc).map(base))].sort();

const SECTIONS = [
  'quota_pilot',
  'quota_accounts',
  'quota_ledger',
  'quota_usage',
  'quota_rules',
  'quota_help',
  'quota_forecast',
  'quota_choice',
  'quota_settings',
  'quota_management',
] as const;

for (const section of SECTIONS) describe(`${section} translations`, () => {
  const reference = en[section] as Record<string, string>;

  for (const [locale, document] of Object.entries({ zhCN, zhTW, ru })) {
    test(`${locale} has every key with matching interpolation`, () => {
      const translated = document[section] as Record<string, string>;
      expect(baseKeys(translated)).toEqual(baseKeys(reference));
      for (const [key, text] of Object.entries(translated)) {
        const english = reference[key] ?? reference[`${base(key)}_other`] ?? reference[base(key)];
        expect(text.trim().length).toBeGreaterThan(0);
        // A plural form may name the count where English does not: Russian `one` also covers 21
        // and 31, which English `one` (exactly 1) never meets. Every other variable must match.
        const plural = key !== base(key);
        const named = (value: string) =>
          variables(value).filter((name) => !plural || name !== '{{count}}');
        expect(named(text)).toEqual(named(english));
      }
    });
  }
});

describe('zh-TW words', () => {
  test("a name the panel shows is quoted as the panel shows it; the page's own words are its own", () => {
    // The panel's section is 插件; this page calls a plugin 外掛 (CONTEXT.md, Words in zh-TW).
    expect(zhTW.quota_pilot.failure_missing).toContain('「插件」');
    expect(zhTW.quota_ledger.last_error).toBe('外掛最近錯誤');
  });

  test('the band is 額度列 and a session is 對話; 狀態列 is only Codex CLI', () => {
    for (const section of SECTIONS) {
      for (const [key, text] of Object.entries(zhTW[section] as Record<string, string>)) {
        expect(text).not.toContain('工作階段');
        if (text.includes('狀態列')) expect(key).toStartWith('local_codex');
      }
    }
    expect(zhTW.quota_ledger.pick_route_leave_back).toContain('額度列');
  });

  test('a line that sends the reader to the refresh button names it as the button does', () => {
    const button = `「${zhTW.quota_pilot.refresh}」`;
    expect(zhTW.quota_ledger.observed_bucket_reset).toContain(button);
    expect(zhTW.quota_ledger.empty_none_desc).toContain(button);
  });
});

describe('zh-CN words', () => {
  test('Forecast counts an account regardless of its 套餐, as Ledger does', () => {
    expect(zhCN.quota_ledger.method_note).toContain('不分套餐');
    expect(zhCN.quota_forecast.method_size).toContain('不分套餐');
  });
});

describe('the Ledger names the band control that ends a route', () => {
  for (const [locale, document] of [
    ['en', en],
    ['ru', ru],
    ['zh-CN', zhCN],
    ['zh-TW', zhTW],
  ] as const) {
    test(`${locale} uses the band's return action`, () => {
      const action = phrases(locale)('back', '').trim();
      const word = {
        en: `the ${action.replace(/ to$/, '')} button`,
        ru: `кнопку ${action.replace(/^Вернуть$/, 'возврата')} к исходной модели`,
        'zh-CN': `${action.replace(/^换回$/, '切回')}原模型的按钮`,
        'zh-TW': `${action}模型的按鈕`,
      }[locale];
      const text = document.quota_ledger.pick_route_leave_back;
      expect(text).toContain(word);
      expect(text).not.toMatch(/\bback\b/);
    });
  }
});

describe('one word per idea in every language', () => {
  const texts = (document: object) =>
    SECTIONS.flatMap((section) =>
      Object.entries((document as Record<string, Record<string, string>>)[section]).map(
        ([key, text]) => [`${section}.${key}`, text] as const
      )
    );
  const naming = (document: object, words: RegExp) =>
    texts(document)
      .filter(([, text]) => words.test(text))
      .map(([key]) => key);

  test('a share of the quota is not called a share of usage', () => {
    expect(naming(zhTW, /用量占比/)).toEqual([]);
    expect(naming(zhCN, /用量占比/)).toEqual([]);
  });

  test('an attempt is not called a request', () => {
    for (const document of [zhTW, zhCN]) {
      expect(document.quota_usage.observed_attempts).toMatch(/嘗試|尝试/);
      expect(document.quota_ledger.observed_empty).toMatch(/嘗試|尝试/);
    }
  });

  test('replacing a model and an unknown reset have one name each', () => {
    // 替换 stays in zh-CN for an account or a list the reader swaps.
    expect(naming(zhTW, /替換|重設時間不明/)).toEqual([]);
    expect(naming(zhCN, /自动替换|不替换|重置时间不明/)).toEqual([]);
    expect(naming(ru, /Время сброса неизвестно/i)).toEqual([]);
  });

  test("Russian names the band, which is not the panel the reader is in", () => {
    // What is left with «панель» is the management panel, never where a band's control is.
    for (const [key, text] of texts(ru))
      if (/Claude Code|quota-band|handoff|quota-session/.test(text))
        expect([key, text]).toEqual([key, expect.not.stringMatching(/панел/i)]);
  });

  test('the mode a reminder needs is quoted as its choice names it', () => {
    for (const document of [en, zhTW, zhCN, ru])
      expect(document.quota_settings.error_incompatible_mode).toContain(
        document.quota_choice.transfer_suggest
      );
  });

  test("the proxy's unit is a session; a conversation is what Claude Code's window holds", () => {
    // These are about the text itself: what a turn reads again, who wrote it, what is handed over.
    expect(naming(en, /conversation/i)).toEqual([
      'quota_usage.kind_cacheRead_hint',
      'quota_usage.main_vs_agent',
    ]);
  });

  test('no line names a seat', () => {
    expect(naming(en, /\bseats?\b/i)).toEqual([]);
  });
});
