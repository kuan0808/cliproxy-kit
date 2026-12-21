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
  'quota_forecast',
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
    expect(zhTW.quota_ledger.last_error).toContain('外掛');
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

// docs/band.md: the band labels the control that ends a route `back`, and 「換回原模型」 in
// Traditional Chinese; every other language gets the English band. Settings must name the same word.
describe('Settings name the band control that ends a route', () => {
  const named = [
    ['quota_ledger', 'pick_route_leave_back'],
    ['quota_settings', 'manual_body'],
    ['quota_settings', 'transfer_resume'],
  ] as const;
  for (const [locale, document, word] of [
    ['en', en, '“back”'],
    ['ru', ru, '«back»'],
    ['zh-CN', zhCN, '“back”'],
    ['zh-TW', zhTW, '「換回原模型」'],
  ] as const) {
    test(`${locale} uses ${word}`, () => {
      for (const [section, key] of named) {
        const text = (document[section] as Record<string, string>)[key]!;
        expect(text).toContain(word);
        expect(text).not.toMatch(/\bBack\b/);
      }
    });
  }
});
