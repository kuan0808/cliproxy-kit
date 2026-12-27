import { describe, expect, test } from 'bun:test';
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

  test('the band is 額度列 and a session is session; 狀態列 is only Codex CLI', () => {
    // CONTEXT.md, Words in zh-TW: band 額度列, session session (not 工作階段).
    for (const section of SECTIONS) {
      for (const [key, text] of Object.entries(zhTW[section] as Record<string, string>)) {
        expect(text).not.toContain('工作階段');
        if (text.includes('狀態列')) expect(key).toStartWith('local_codex');
      }
    }
    expect(zhTW.quota_settings.manual_body).toContain('額度列');
  });
});

// The band labels the control that ends a route in each language (mod/hooks/offer.ts, `back`).
// Settings must name it with the same words.
describe('Settings name the band control that ends a route', () => {
  const named = [
    ['quota_ledger', 'pick_route_leave_back'],
    ['quota_settings', 'manual_body'],
    ['quota_settings', 'transfer_resume'],
  ] as const;
  for (const [locale, document, word] of [
    ['en', en, '“Back to requested model”'],
    ['ru', ru, '«Вернуть модель»'],
    ['zh-CN', zhCN, '「换回原模型」'],
    ['zh-TW', zhTW, '「換回原模型」'],
  ] as const) {
    test(`${locale} uses ${word}`, () => {
      for (const [section, key] of named) {
        const text = (document[section] as Record<string, string>)[key]!;
        expect(text).toContain(word);
        expect(text).not.toMatch(/\bback\b/);
      }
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

  test('Russian quotes the mode a reminder needs as its choice names it', () => {
    const words = ru.quota_settings;
    for (const key of ['error_incompatible_mode', 'reminder_clear'] as const)
      expect(words[key]).toContain(`«${words.transfer_suggest}»`);
  });

  test('dropping the edits and going back to the defaults do not read alike in Russian', () => {
    const { discard, restore, restore_apply, restore_body } = ru.quota_settings;
    for (const text of [restore, restore_apply, restore_body])
      expect(text.split(' ')[0]).not.toBe(discard.split(' ')[0]);
  });

  test("the proxy's unit is a session; a conversation is what Claude Code's window holds", () => {
    // These are about the text itself: what a turn reads again, who wrote it, what is handed over.
    expect(naming(en, /conversation/i)).toEqual([
      'quota_usage.kind_cacheRead_hint',
      'quota_usage.main_vs_agent',
      'quota_settings.local_handoff_help',
      'quota_settings.new_conversation',
    ]);
  });

  test('no line names a seat', () => {
    expect(naming(en, /\bseats?\b/i)).toEqual([]);
  });
});
