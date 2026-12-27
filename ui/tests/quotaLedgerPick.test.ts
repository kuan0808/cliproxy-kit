import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import { submitKey } from '@/services/api/client';
import {
  CLAUDE_MODEL_COOLING_PATH,
  normalizeQuotaPilotModelView,
  normalizeQuotaPilotSnapshot,
  quotaPilotApi,
} from '@/services/api/quotaPilot';
import {
  QuotaLedgerView,
  type QuotaLedgerViewProps,
} from '@/features/quota/components/QuotaLedger';
import { PickPanel } from '@/features/quota/components/QuotaPick';
import { PickAnswer } from '@/features/quota/components/QuotaSettingsPick';
import {
  buildLedgerPick,
  extraUsageKind,
  inPickOrder,
  previewedSession,
  type LedgerPick,
} from '@/features/quota/pickModel';
import { rankParts, rankText, rankTone } from '@/features/quota/pickText';
import { formatDayTime } from '@/features/quota/usageFormat';
import type { QuotaPilotModelView, QuotaPilotObserved } from '@/types';
import { rawModelView } from './fixtures/quotaPilotModelView';
import { NOW_MS, rawSnapshot } from './fixtures/quotaPilotSnapshot';

const snapshot = normalizeQuotaPilotSnapshot({
  ...rawSnapshot,
  providers: {
    ...rawSnapshot.providers,
    claude: {
      ...rawSnapshot.providers.claude,
      models: ['claude-fable-5-2', 'claude-opus-5-5'],
    },
  },
})!;
const view = normalizeQuotaPilotModelView(rawModelView)!;
const ALICE = 'claude-alice@example.com.json';
const ALICE_2 = 'claude-alice-2@example.com.json';
const BOB = 'claude-bob@example.com.json';

/** The plugin's all_resting stop reason, on the unqualified path every client is on. */
const restingStop = (retryAt: string) => ({
  code: 'all_resting',
  reason: 'every account offered is resting; the original order still gives one',
  provider: 'claude',
  model: 'claude-fable-5-2',
  retry_at: retryAt || undefined,
  qualified: false,
});

/** The fixture with its preview and serving rows changed as `edit` says. */
const viewWith = (edit: (raw: typeof rawModelView) => void): QuotaPilotModelView => {
  const raw = structuredClone(rawModelView);
  edit(raw);
  return normalizeQuotaPilotModelView(raw)!;
};

const ledger = (pick: LedgerPick, props: Partial<QuotaLedgerViewProps> = {}) =>
  renderToStaticMarkup(
    createElement(QuotaLedgerView, {
      tab: 'all',
      search: '',
      resolvedTheme: 'light',
      snapshot: { status: 'live', snapshot, failure: null },
      showEmails: false,
      onShowEmailsChange: () => {},
      now: NOW_MS,
      choice: 'claude|claude-fable-5-2',
      pick: { status: 'live', pick, failure: null },
      ...props,
    })
  );

const panel = (pick: LedgerPick) =>
  renderToStaticMarkup(
    createElement(PickPanel, {
      snapshot,
      choice: 'claude|claude-fable-5-2',
      onChoice: () => {},
      session: '',
      onSession: () => {},
      state: { status: 'live', pick, failure: null },
      nameOf: (_id: string, label: string) => label,
      now: NOW_MS,
    })
  );

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

/** Each extra usage line's own words, apart from the rest of the row. */
const extraLines = (html: string) =>
  [...html.matchAll(/<div class="[^"]*extra[^"]*"[^>]*>(.*?)<\/div>/g)].map((m) => text(m[1]));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('the likely pick, from the model snapshot', () => {
  test('the winner, the account ranked after it, and the order', () => {
    const pick = buildLedgerPick(view);
    expect(pick.chosen?.authId).toBe(BOB);
    expect(pick.runnerUp?.authId).toBe(ALICE);
    expect(pick.order).toEqual([BOB, ALICE]);
    expect(inPickOrder([ALICE, 'claude-unranked.json', BOB], (id) => id, pick)).toEqual([
      BOB,
      ALICE,
      'claude-unranked.json',
    ]);
  });

  test('extra usage comes from a serving row only, never a duplicate or a decision row', () => {
    const pick = buildLedgerPick(view);
    expect(pick.extraUsage.get(ALICE)?.reasonCode).toBe('extra_usage_some_left');
    // The decision row says used up; the serving row, which the page reads, says off.
    expect(pick.extraUsage.get(BOB)?.reasonCode).toBe('extra_usage_off');
    expect(pick.extraUsage.has(ALICE_2)).toBe(false);
    expect(view.serving.rows.find((row) => row.id === ALICE_2)?.extraUsage).toBeNull();
    expect('extraUsage' in view.preview.rows[0]).toBe(false);
  });

  test('says each uncertainty it knows, and any other once', () => {
    expect(buildLedgerPick(view).notes).toEqual(['offer_assumed', 'other']);
  });

  test('with no account named, the other causes sit under Details, never under Why', () => {
    for (const edit of [
      (preview: typeof rawModelView.preview) => Object.assign(preview, { outcome: 'host' }),
      (preview: typeof rawModelView.preview) =>
        Object.assign(preview, { stop: restingStop('2026-10-04T00:02:00Z') }),
    ]) {
      const unsure = viewWith((raw) => {
        edit(raw.preview);
        raw.preview.uncertain = ['registry_unchecked', 'session_unseen'];
      });
      const html = panel(buildLedgerPick(unsure));
      expect(html).not.toContain('Why this account?');
      const details = html.slice(html.indexOf('<details'), html.indexOf('</details>'));
      expect(details).toContain('<summary>Details</summary>');
      expect(details).toContain('The proxy has not seen this session yet.');
      expect(html.replace(details, '')).toContain(
        'Which models some accounts serve is not known yet.'
      );
    }
  });

  test('one uncertainty stands beside the pick; every other cause is under Why', async () => {
    const unsure = viewWith((raw) => {
      raw.preview.uncertain = ['session_unseen', 'registry_unchecked', 'offer_assumed'];
    });
    const words = {
      en: [
        'Which models some accounts serve is not known yet.',
        'The proxy has not seen this session yet.',
      ],
      'zh-TW': ['還不知道部分帳號提供哪些模型。', 'proxy 還沒看過這段對話。'],
    };
    try {
      for (const [locale, [inline, under]] of Object.entries(words)) {
        await i18n.changeLanguage(locale);
        const html = panel(buildLedgerPick(unsure));
        const why = html.slice(html.indexOf('<details'), html.indexOf('</details>'));
        const outside = html.replace(why, '');
        expect(why).toContain(under);
        expect(why).not.toContain(inline);
        expect(outside).toContain(inline);
        expect(outside).not.toContain(under);
        expect(html).not.toContain(i18n.t('quota_ledger.pick_note_offer_assumed'));
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('marks the bound account and the takeover from the session asked about', () => {
    const asked = viewWith((raw) => {
      Object.assign(raw.preview, {
        session: 's1',
        outcome: 'keep',
        auth_id: ALICE,
        reason_code: 'kept',
        bound: ALICE,
        takeover: BOB,
      });
    });
    const pick = buildLedgerPick(view, asked);
    expect(pick.rows.get(ALICE)).toMatchObject({ bound: true, takeover: false });
    expect(pick.rows.get(BOB)).toMatchObject({ bound: false, takeover: true });
    const html = ledger(pick);
    expect(text(html)).toContain('Current');
    expect(text(html)).toContain('If unavailable');
    expect(text(panel(pick))).toContain('If a••• cannot serve, b••• takes over');
  });

  test('every account resting keeps the original order and never says stopped (S1/S2)', () => {
    const resting = viewWith((raw) => {
      Object.assign(raw.preview, {
        auth_id: ALICE,
        retry_at: '2026-10-04T00:30:00Z',
        stop: restingStop('2026-10-04T00:30:00Z'),
      });
      for (const row of raw.preview.rows) {
        Object.assign(row, {
          reason_code: 'resting',
          chosen: row.auth_id === ALICE,
          reason_params: { until: '2026-10-04T00:30:00Z' },
          back_at: '2026-10-04T00:30:00Z',
        });
      }
    });
    const pick = buildLedgerPick(resting);
    expect(pick.chosen?.authId).toBe(ALICE);
    const words = text(panel(pick));
    expect(words).toContain(
      'All accounts resting. Earliest retry 00:30. Starting now may still use a resting account.'
    );
    expect(words.match(/00:30/g)).toHaveLength(1);
    expect(words).not.toMatch(/nothing sent|stopped|Every account offered/i);
    expect(text(ledger(pick))).toContain('Resting until 00:30');
  });

  test('every account resting still gives the earliest retry when another rests less', () => {
    const resting = viewWith((raw) => {
      Object.assign(raw.preview, {
        auth_id: ALICE,
        retry_at: '2026-10-04T00:10:00Z',
        stop: restingStop('2026-10-04T00:10:00Z'),
      });
      for (const row of raw.preview.rows) {
        const until = row.auth_id === ALICE ? '2026-10-04T00:30:00Z' : '2026-10-04T00:10:00Z';
        Object.assign(row, {
          reason_code: 'resting',
          chosen: row.auth_id === ALICE,
          reason_params: { until },
          back_at: until,
        });
      }
    });
    const pick = buildLedgerPick(resting);
    expect(text(panel(pick))).toContain('Earliest retry 00:10.');
  });

  test('a session asked about keeps the new-session warning beside the new-session pick', () => {
    const resting = viewWith((raw) => {
      Object.assign(raw.preview, { stop: restingStop('2026-10-04T00:30:00Z') });
    });
    const held = viewWith((raw) => {
      Object.assign(raw.preview, {
        session: 's1',
        outcome: 'decline',
        auth_id: ALICE,
        reason_code: 'retry_held',
        bound: ALICE,
        retry_at: '2026-10-04T00:01:00Z',
      });
    });
    const words = text(panel(buildLedgerPick(resting, held)));
    expect(words).toContain(
      'All accounts resting. Earliest retry 00:30. Starting now may still use a resting account.'
    );
    expect(words).toContain('Likely next');
    const cooling = viewWith((raw) => {
      Object.assign(raw.preview, {
        session: 's1',
        outcome: 'keep',
        auth_id: ALICE,
        reason_code: 'kept',
        bound: ALICE,
        stop: { ...restingStop('2026-10-04T00:02:00Z'), code: 'cooling' },
      });
    });
    const both = text(panel(buildLedgerPick(resting, cooling)));
    expect(both).toContain('Proxy cooldown. Earliest retry 00:02.');
    expect(both.match(/Starting now may still use a resting account/g)).toHaveLength(1);
  });
});

describe('the chosen model preflight', () => {
  /** Every account held back by the proxy, the plugin's stop reason `code` until `retry`. */
  const heldBack = (code: string, retry: string | undefined) =>
    viewWith((raw) => {
      Object.assign(raw.preview, { stop: { ...restingStop(retry ?? ''), code } });
    });

  test('only a future deadline gives a retry clock', () => {
    for (const [code, label] of Object.entries({
      cooling: 'Proxy cooldown',
      rate_limited: 'Rate limited',
      used_up: 'Quota used up',
    })) {
      const words = text(panel(buildLedgerPick(heldBack(code, '2026-10-04T00:02:00Z'))));
      expect(words).toContain(label + '. Earliest retry 00:02.');
      expect(words).not.toMatch(/not used up|try again now/i);
      for (const time of [undefined, '2026-10-04T00:00:00Z']) {
        expect(text(panel(buildLedgerPick(heldBack(code, time))))).not.toMatch(/00:00|try again now/i);
      }
    }
  });

  test('the retry clock rounds up to the minute, as the plugin says it', () => {
    // Never a minute before an account can serve: 00:02:20 and 00:02:37 both read 00:03.
    for (const [retry, clock] of [
      ['2026-10-04T00:02:20Z', '00:03'],
      ['2026-10-04T00:02:37Z', '00:03'],
      ['2026-10-04T00:02:00Z', '00:02'],
    ]) {
      const words = text(panel(buildLedgerPick(heldBack('cooling', retry))));
      expect(words).toContain(`Proxy cooldown. Earliest retry ${clock}.`);
    }
  });

  test('a mix of causes counts each and keeps the pick only beside a rest', async () => {
    const mixed = (counts: Record<string, number>, retry: string | undefined) =>
      viewWith((raw) => {
        Object.assign(raw.preview, {
          stop: { ...restingStop(retry ?? ''), code: 'mixed', counts },
        });
      });
    const all = { resting: 1, cooling: 1, rate_limited: 1, used_up: 2, reset_unknown: 1 };
    try {
      for (const [locale, words] of Object.entries({
        en: 'No account free now: 1 resting, 1 on proxy cooldown, 1 rate limited, 2 used up, 1 reset unknown. Earliest retry 00:08. Starting now may still use a resting account.',
        'zh-TW':
          '目前沒有可用帳號：1 個暫停中、1 個 Proxy 冷卻中、1 個請求頻率受限、2 個額度已用完、1 個重設時間未知。最早可在 00:08 重試。現在開始仍可能用到暫停中的帳號。',
        'zh-CN':
          '当前没有可用账号：1 个已暂停、1 个代理冷却中、1 个请求频率受限、2 个额度已用完、1 个重置时间未知。最早可在 00:08 重试。现在开始仍可能使用暂停中的账号。',
        ru: 'Сейчас нет доступных аккаунтов: 1 на паузе, 1 с ограничением прокси, 1 с ограничением частоты, 2 с исчерпанной квотой, 1 с неизвестным сбросом. Повторите не раньше 00:08. Запрос может попасть на аккаунт на паузе.',
      })) {
        await i18n.changeLanguage(locale);
        expect(text(panel(buildLedgerPick(mixed(all, '2026-10-04T00:08:00Z'))))).toContain(words);
      }
      await i18n.changeLanguage('en');
      const resting = text(panel(buildLedgerPick(mixed({ resting: 1, cooling: 1 }, undefined))));
      expect(resting).toContain(
        'No account free now: 1 resting, 1 on proxy cooldown. Check again before starting. Starting now may still use a resting account.'
      );
      expect(resting).not.toContain('All accounts resting');
      expect(resting).toContain('Likely next');
      const none = text(panel(buildLedgerPick(mixed({ cooling: 1, used_up: 1 }, undefined))));
      expect(none).toContain(
        'No account free now: 1 on proxy cooldown, 1 used up. Check again before starting.'
      );
      expect(none).not.toMatch(/may still use a resting account|Likely next/);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('a draft warning for a replacement model names that model', () => {
    const replaced = viewWith((raw) => {
      Object.assign(raw.preview, {
        model: 'claude-opus-5-5',
        stop: { ...restingStop('2026-10-04T00:02:00Z'), code: 'used_up', model: 'claude-opus-5-5' },
      });
    });
    const html = renderToStaticMarkup(
      createElement(PickAnswer, {
        draftPick: {
          status: 'live',
          pick: buildLedgerPick(replaced),
          running: null,
          comparison: null,
          context: null,
        } as never,
        name: (row) => row?.label ?? '',
        now: NOW_MS,
      })
    );
    expect(text(html)).toContain('Opus 5.5 · Quota used up. Earliest retry 00:02.');
  });

  test('missing reset, registration, offer and disabled accounts stay distinct', () => {
    for (const [code, label] of Object.entries({
      retry_unknown: 'Reset time unknown',
      no_offer: 'No account offer',
      disabled: 'Accounts disabled',
      unserved: 'Model unavailable',
    })) {
      expect(text(panel(buildLedgerPick(heldBack(code, undefined))))).toContain(label);
    }
  });

  test('a stop of the choice of accounts says so, in place of a pick', async () => {
    const stopped = (code: string, retryAt?: string) =>
      viewWith((raw) => {
        Object.assign(raw.preview, {
          outcome: 'stop',
          auth_id: undefined,
          label: undefined,
          reason_code: code,
          rows: [],
          uncertain: [],
          stop: {
            code,
            reason: 'raw plugin text',
            provider: 'claude',
            model: '',
            retry_at: retryAt,
            qualified: true,
          },
        });
      });
    const words = {
      en: [
        'Signed out. Sign in again on the proxy.',
        'All accounts are off. Turn one on in Settings.',
      ],
      'zh-TW': ['帳號登入失效，請在 proxy 重新登入。', '帳號全部先不用了，請在設定裡打開一個。'],
      'zh-CN': ['账号登录失效，请在代理重新登录。', '账号全部先不用了，请在设置里打开一个。'],
      ru: [
        'Вход недействителен. Войдите снова на прокси.',
        'Все аккаунты выключены. Включите один в настройках.',
      ],
    };
    try {
      for (const [locale, [signedOut, allOff]] of Object.entries(words)) {
        await i18n.changeLanguage(locale);
        expect(text(panel(buildLedgerPick(stopped('signed_out'))))).toContain(signedOut);
        expect(text(panel(buildLedgerPick(stopped('accounts_off'))))).toContain(allOff);
      }
    } finally {
      await i18n.changeLanguage('en');
    }
    const used = text(panel(buildLedgerPick(stopped('used_up', '2026-10-04T00:08:00Z'))));
    expect(used).toContain('Quota used up. Earliest retry 00:08.');
    expect(used).not.toMatch(/Likely next|No explanation/);
    // A session that stops for the same reason does not say it a second time.
    const both = text(panel(buildLedgerPick(stopped('accounts_off'), stopped('accounts_off'))));
    expect(both.split('All accounts are off.')).toHaveLength(2);
    // One that stops while a new session would not says it on its own line.
    const one = text(panel(buildLedgerPick(view, stopped('accounts_off'))));
    expect(one).toContain('Likely next · b•••');
    expect(one.split('All accounts are off.')).toHaveLength(2);
    // A code this page does not know says nothing of its own and shows no plugin text.
    const later = text(panel(buildLedgerPick(stopped('a_later_code'))));
    expect(later).not.toMatch(/raw plugin text|a_later_code|Signed out|are off/);
  });

  test('the warning advises waiting in every supported language', async () => {
    try {
      for (const [locale, warning] of Object.entries({
        en: 'Starting now may still use a resting account',
        'zh-TW': '現在開始仍可能用到暫停中的帳號',
        'zh-CN': '现在开始仍可能使用暂停中的账号',
        ru: 'Запрос может попасть на аккаунт на паузе',
      })) {
        await i18n.changeLanguage(locale);
        const pick = buildLedgerPick(heldBack('all_resting', '2026-10-04T00:08:00Z'));
        expect(text(panel(pick))).toContain(warning);
        expect(text(panel(pick))).toContain('00:08');
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('a Google product’s tab offers no pick to preview: the proxy picks its sign-ins', () => {
    const pick = buildLedgerPick(view);
    const gemini: QuotaPilotObserved = {
      accounts: 2,
      disabled: 0,
      unchecked: 0,
      projects: 1,
      noProject: 0,
      quota: [],
    };
    const observed = { gemini };
    const live = { status: 'live' as const, snapshot: { ...snapshot, observed }, failure: null };
    expect(ledger(pick, { snapshot: live })).toContain('name="pick-model"');
    const tabbed = ledger(pick, { snapshot: live, tab: 'gemini' });
    expect(tabbed).not.toContain('name="pick-model"');
    expect(tabbed).toContain('aria-label="Gemini API" data-observed="true"');
  });

});

describe('the session previewed', () => {
  test('is the chosen one only while the snapshot lists it for the chosen provider', () => {
    const fable = 'claude|claude-fable-5-2';
    const listed = [
      { id: 's1', provider: 'claude' },
      { id: 's2', provider: 'codex' },
    ];
    expect(previewedSession(listed, fable, 's1')).toBe('s1');
    // It idled out of the snapshot: the select says a new session, so the preview asks for one.
    expect(previewedSession([{ id: 's2', provider: 'codex' }], fable, 's1')).toBe('');
    expect(previewedSession(listed, fable, 's2')).toBe('');
    expect(previewedSession(listed, '', 's1')).toBe('');
  });

  // The plugin's answer for a session whose held route cannot run its next turn
  // (docs/architecture.md, "preview"): outcome stop, no model, no account, rows empty.
  test('a held route the turn cannot run reads as stopped, with what clears it', () => {
    const stopped = (code: string, cause: string, leave: string) =>
      viewWith((raw) => {
        Object.assign(raw.preview, {
          session: 's1',
          provider: undefined,
          model: '',
          outcome: 'stop',
          auth_id: undefined,
          label: undefined,
          reason_code: cause,
          reason_params: { provider: 'codex', model: 'gpt-6.1-sol', leave },
          bound: undefined,
          takeover: undefined,
          rows: [],
          uncertain: [],
          stop: { code, reason: '', provider: 'codex', model: 'gpt-6.1-sol', qualified: false },
        });
      });
    for (const [code, cause, leave, words] of [
      [
        'route_suspended',
        'route_suspended',
        'back',
        'Route to Codex · gpt-6.1-sol paused. Enable provider changes or choose “Back to requested model” in the band.',
      ],
      [
        'route_unfit',
        'route_no_account',
        'back',
        'Stopped: this session is routed to gpt-6.1-sol, but Codex has no account on the proxy. Add one, or choose “Back to requested model” in the band.',
      ],
      [
        'route_unfit',
        'route_too_long',
        'back',
        'Stopped: this session is routed to gpt-6.1-sol but is too long for it. Raise or clear its context limit, or choose “Back to requested model” in the band.',
      ],
      // A Codex session has no band: like Intercept, the line says to start a new session.
      [
        'route_unfit',
        'route_too_long',
        'new_session',
        'Stopped: this session is routed to gpt-6.1-sol but is too long for it. Raise or clear its context limit, or start a new session to leave the route.',
      ],
      [
        'route_unfit',
        'route_context_unknown',
        'back',
        'Stopped: this session is routed to gpt-6.1-sol, whose context limit is unknown. Set one, or choose “Back to requested model” in the band.',
      ],
    ]) {
      const pick = buildLedgerPick(view, stopped(code, cause, leave));
      const said = text(panel(pick)).replace(/&quot;/g, '"');
      expect(said).toContain(words);
      expect(said).not.toContain('This session likely gets');
      expect(said).not.toContain('takes over');
      if (leave === 'new_session') expect(said).not.toContain('in the band');
    }
  });
});

describe('an account the choice leaves out, with a model chosen', () => {
  const FRIDAY = '2026-10-09T08:00:00Z';
  const leftOut = (backAt?: string) => ({
    ...view.preview.rows[1],
    offered: false,
    reasonCode: 'not_in_use',
    reason: 'not in use',
    params: {},
    backAtMs: backAt ? Date.parse(backAt) : null,
  });
  /** a•••'s row with that use, under a pick whose row for it has that code. */
  const rowOf = (use: string, code: string, backAt?: string) => {
    const live = structuredClone(snapshot);
    const [alice] = live.providers.claude.credentials;
    Object.assign(alice, { use, useUntilMs: backAt ? Date.parse(backAt) : null });
    const picked = viewWith((raw) => {
      if (code === 'not_in_use')
        Object.assign(raw.preview.rows[1], {
          offered: false,
          reason_code: code,
          reason: 'not in use',
          reason_params: undefined,
          back_at: backAt,
        });
    });
    const html = ledger(buildLedgerPick(picked), {
      snapshot: { status: 'live', snapshot: live, failure: null },
    });
    const row = html.split('<li ').find((part) => part.includes('"identity">a•••<'))!;
    return { row, words: text(row.split('class="routing"')[1].slice(1)) };
  };

  test('has a rank in the words of its row, with the time when it has one', () => {
    const when = formatDayTime(Date.parse(FRIDAY), 'en');
    expect(rankParts(i18n.t, leftOut(), NOW_MS, 'en')).toEqual(['Not used for now']);
    expect(rankParts(i18n.t, leftOut(FRIDAY), NOW_MS, 'en')).toEqual([`Not used until ${when}`]);
    expect(rankParts(i18n.t, leftOut('2026-10-03T00:00:00Z'), NOW_MS, 'en')).toEqual([
      'Not used for now',
    ]);
    expect(rankTone('not_in_use')).toBe('plain');
  });

  test('says it once on the row', () => {
    const { row, words } = rowOf('off', 'not_in_use', FRIDAY);
    expect(words.split('Not used until')).toHaveLength(2);
    expect(row).toContain('data-unused="true"');
    // The decision does not know that an account is new; the row does.
    const fresh = rowOf('new', 'not_in_use').words;
    expect(fresh).toContain('New, not used yet');
    expect(fresh).not.toContain('Not used for now');
  });

  test('the model chosen decides who takes over', () => {
    // Off, but this model's own week is used up on the others, so it serves this one.
    const serves = rowOf('off', 'used_up', FRIDAY);
    expect(serves.words).toContain('Taking over for now');
    expect(serves.words).not.toContain('Not used');
    expect(serves.row).not.toContain('data-unused');
    // Taking over otherwise, but an account in use still serves this model.
    const spared = rowOf('filling', 'not_in_use');
    expect(spared.words).toContain('Not used for now');
    expect(spared.words).not.toContain('Taking over');
    expect(spared.row).toContain('data-unused="true"');
  });
});

describe('the pick in words', () => {
  test('heads with the likely account and why against the runner-up', () => {
    const words = text(panel(buildLedgerPick(view)));
    expect(words).toContain('Likely next · b•••');
    expect(words).toContain('b•••: Weekly quota resets');
    expect(words).toContain('Next: a•••: Weekly quota used up · back in 11 hours');
    expect(words).toContain('Something else it depends on is not known yet.');
  });

  test('a low, resting or left-out row says why, and when it is back', () => {
    const row = view.preview.rows[1];
    const words = (reasonCode: string, params: Record<string, string>) =>
      rankText(i18n.t, { ...row, reasonCode, params, backAtMs: null }, NOW_MS, 'en');
    expect(
      words('five_hour_low', { window: '5h', floor_percent: '30', back_at: '2026-10-04T02:00:00Z' })
    ).toBe('5-hour quota below the 30% floor · back in\u00a02\u00a0hours');
    expect(words('resting', { until: '2026-10-04T00:20:00Z' })).toBe(
      'Resting until 00:20'
    );
    const parts = (reasonCode: string, params: Record<string, string>) =>
      rankParts(i18n.t, { ...row, reasonCode, params, backAtMs: null }, NOW_MS, 'en');
    expect(parts('used_up', { window: '7d', back_at: '2026-10-04T02:00:00Z' })).toEqual([
      'Weekly quota used up',
      'back in\u00a02\u00a0hours',
    ]);
    expect(parts('used_up', { window: '7d' })).toEqual(['Weekly quota used up']);
    expect(words('not_offered', {})).toBe('Not offered now');
    expect(words('not_registered', {})).toBe('Model not registered');
    expect(words('quota_unknown', { window: '7d_fable' })).toBe('Weekly Fable quota not known');
  });

  test('unknown codes do not expose raw plugin payloads', () => {
    const row = { ...view.preview.rows[0], reasonCode: 'a_new_rank', reason: 'a new rank' };
    expect(rankText(i18n.t, row, NOW_MS, 'en')).toBe('No explanation for this yet');
    expect(rankText(i18n.t, { ...row, reason: '' }, NOW_MS, 'en')).toBe(
      'No explanation for this yet'
    );
    const decision = viewWith((raw) => {
      raw.preview.outcome = 'a_new_outcome';
      raw.preview.reason = 'something new';
    });
    expect(text(panel(buildLedgerPick(decision)))).not.toContain('something new');
  });

  test('a model no account serves, and an unchecked inventory, are said apart', () => {
    const host = (status: string) =>
      viewWith((raw) => {
        raw.serving.status = status;
        raw.serving.rows = [];
        Object.assign(raw.preview, {
          outcome: 'host',
          auth_id: '',
          reason_code: 'host',
          reason_params: { why: 'no_candidates' },
          uncertain: status === 'unchecked' ? ['registry_unchecked', 'inventory_unread'] : [],
          rows: [],
        });
      });
    expect(text(panel(buildLedgerPick(host('unserved'))))).toContain('No account serves Fable 5.2');
    expect(text(ledger(buildLedgerPick(host('unserved'))))).not.toContain('First for new sessions');
    const unchecked = text(panel(buildLedgerPick(host('unchecked'))));
    expect(unchecked).toContain('Not known yet which accounts serve Fable 5.2');
    expect(unchecked).toContain('Which models some accounts serve is not known yet');
  });

  test('offers the full account reference to copy, once per sign-in', () => {
    const html = panel(buildLedgerPick(view));
    expect(html).toContain('<details');
    expect(text(html)).toContain('claude:alice-ref');
    expect(text(html)).toContain('Identity not verified: no reference');
  });
});

describe('the extra usage line', () => {
  test('shows the three amounts in the reported currency beside the reading and its age', () => {
    const pick = buildLedgerPick(viewWith((raw) => {
      Object.assign(raw.serving.rows[0].extra_usage!, {
        amounts: { currency: 'EUR', monthly_limit: 5000, used_credits: 1250, remaining: 3750 },
      });
    }));
    const lines = [text(ledger(pick))];
    const alice = lines.find((l) => l.includes('Last known'));
    expect(alice).toContain('Last known · On · some left');
    for (const value of ['EUR 50.00', 'EUR 12.50', 'EUR 37.50']) expect(alice).toContain(value);
    expect(lines[0].match(/EUR/g)).toHaveLength(3);
  });

  test('separates the state from its age and withholds unknown payloads', () => {
    for (const [code, words] of [
      ['extra_usage_used_up', 'On · limit reached'],
      ['extra_usage_left_unknown', 'On · remaining unknown'],
      ['extra_usage_unverified', 'Unconfirmed'],
      ['extra_usage_absent', 'Unavailable'],
      ['extra_usage_unread', 'No reading yet'],
      ['extra_usage_from_later', 'Unavailable'],
    ] as const) {
      const pick = buildLedgerPick(
        viewWith((raw) => {
          Object.assign(raw.serving.rows[2].extra_usage!, {
            reason_code: code,
            reason: 'a later reading',
            stale: code === 'extra_usage_unread',
          });
        })
      );
      const line = extraLines(ledger(pick)).find((l) => !l.includes('Last known'))!;
      expect(line).toContain(words);
      expect(line).not.toContain('a later reading');
    }
    expect(extraUsageKind({ ...view.serving.rows[0].extraUsage!, reasonCode: 'x' })).toEqual({
      key: '',
      known: false,
      on: false,
    });
  });

  test('a reading that is on warns Claude may still charge; one that is off does not', () => {
    const note = 'Claude may still charge after included quota runs out.';
    const count = (code?: string) => {
      const v = code
        ? viewWith((raw) => {
            for (const row of raw.serving.rows)
              if (row.extra_usage) Object.assign(row.extra_usage, { reason_code: code });
          })
        : view;
      return text(ledger(buildLedgerPick(v))).split(note).length - 1;
    };
    expect(count()).toBe(1);
    for (const code of ['extra_usage_some_left', 'extra_usage_used_up', 'extra_usage_left_unknown'])
      expect(count(code)).toBeGreaterThan(0);
    for (const code of ['extra_usage_off', 'extra_usage_unverified', 'extra_usage_absent'])
      expect(count(code)).toBe(0);
  });

  test('is on no row while no model is chosen', () => {
    expect(extraLines(ledger(buildLedgerPick(view), { pick: { status: 'idle' } }))).toEqual([]);
  });

  test('shows the last reading and status in Traditional Chinese', async () => {
    await i18n.changeLanguage('zh-TW');
    try {
      const lines = extraLines(ledger(buildLedgerPick(view)));
      expect(lines.join(' ')).toContain('額外用量 · 上次讀數 · 已開啟 · 還有餘額');
      expect(lines.join(' ')).toContain('額外用量 · 已關閉');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

/**
 * The fixture's two rows ranked by an account order: b first, then a, each ready, with the
 * parameters the plugin adds for the method (`plugin/core/order.go`).
 */
const ordered = (b: Record<string, string>, a: Record<string, string>, warnings: unknown[] = []) =>
  viewWith((raw) => {
    const [bob, alice] = raw.preview.rows;
    Object.assign(alice, { tier: 1, reason_code: 'ready', reason: 'listed in the account order' });
    delete (alice as { back_at?: string }).back_at;
    bob.reason_params = { window: '7d', reset_at: '2026-10-10T00:00:00Z', ...b };
    alice.reason_params = { window: '7d', reset_at: '2026-10-05T00:00:00Z', ...a };
    (raw.preview as { warnings?: unknown[] }).warnings = warnings;
  });

describe('the account order in words', () => {
  const why = (v: QuotaPilotModelView) => text(panel(buildLedgerPick(v)));

  test('a list says each place, and why the first wins over the next', () => {
    const v = ordered(
      { order_by: 'listed', listed_position: '1' },
      { order_by: 'listed', listed_position: '2' }
    );
    expect(why(v)).toContain('Both accounts meet the floor; b••• is listed before a•••.');
    expect(rankText(i18n.t, v.preview.rows[1], NOW_MS, 'en')).toBe('Number 2 in the account order');
  });

  test('a low account stays below the floor whatever the list says (P2-2)', () => {
    const v = viewWith((raw) => {
      const [bob, alice] = raw.preview.rows;
      bob.reason_params = { window: '7d', order_by: 'listed', listed_position: '2' } as never;
      Object.assign(alice, { tier: 3, reason_code: 'five_hour_low' });
      alice.reason_params = { window: '5h', floor_percent: '30' } as never;
      delete (alice as { back_at?: string }).back_at;
    });
    expect(why(v)).toContain(
      'b•••: Number 2 in the account order. Next: a•••: 5-hour quota below the 30% floor.'
    );
  });

  test('most left compares what each has left, on the same limit or naming the other', () => {
    const same = ordered(
      { order_by: 'most_left', window: '5h', left_percent: '48' },
      { order_by: 'most_left', window: '5h', left_percent: '26' }
    );
    expect(why(same)).toContain('5-hour quota has 48% left, more than a•••’s 26%.');
    expect(rankText(i18n.t, same.preview.rows[1], NOW_MS, 'en')).toBe('5-hour quota: 26% left');
    const other = ordered(
      { order_by: 'most_left', window: '5h', left_percent: '48' },
      { order_by: 'most_left', window: '7d', left_percent: '30' }
    );
    expect(why(other)).toContain(
      '5-hour quota has 48% left, more than a•••’s Weekly quota at 30%.'
    );
  });

  test('an equal most left that the earlier reset decided names that reset', () => {
    const left = { order_by: 'most_left', window: '7d', left_percent: '50' };
    const v = viewWith((raw) => {
      const [bob, alice] = raw.preview.rows;
      Object.assign(alice, { tier: 1, reason_code: 'ready', reason: 'most quota left' });
      delete (alice as { back_at?: string }).back_at;
      bob.reason_params = { ...left, order_reset_at: '2026-10-04T06:00:00Z' } as never;
      alice.reason_params = {
        ...left,
        order_reset_at: '2026-10-06T00:00:00Z',
        tie: 'reset',
      } as never;
    });
    const said = why(v);
    expect(said).toContain('b••• and a••• both have 50% left; b••• resets sooner, in 6 hours.');
    expect(said).not.toContain('more than');
    expect(said).not.toContain('rank alike');
  });

  test('an equal rank, limits that differ and an unlisted account each say so', () => {
    expect(
      why(ordered({ order_by: 'reset_first' }, { order_by: 'reset_first', tie: 'id' }))
    ).toContain('b••• and a••• rank alike; the account ID decides.');
    const incomparable = ordered(
      { order_by: 'most_left', order_fallback: 'incomparable' },
      { order_by: 'most_left', order_fallback: 'incomparable' }
    );
    expect(why(incomparable)).toContain(
      'Different limits. Using reset time. b•••: Weekly quota resets'
    );
    const unlisted = ordered(
      { order_by: 'listed', listed_position: '1' },
      { order_by: 'listed', order_fallback: 'unlisted' }
    );
    expect(rankText(i18n.t, unlisted.preview.rows[1], NOW_MS, 'en')).toMatch(
      /^Weekly quota resets .+ · not in the account order$/
    );
    const unverified = ordered(
      { order_by: 'listed', listed_position: '1' },
      { order_by: 'listed', order_fallback: 'identity_unverified' }
    );
    expect(rankText(i18n.t, unverified.preview.rows[1], NOW_MS, 'en')).toContain(
      'Unverified account'
    );
  });

  test('a ready account with no known reset says that is why it ranks after the others', () => {
    const v = viewWith((raw) => {
      const [bob, alice] = raw.preview.rows;
      Object.assign(alice, { tier: 1, reason_code: 'ready', reason: 'ready' });
      delete (alice as { back_at?: string }).back_at;
      bob.reason_params = {
        window: '7d',
        reset_at: '2026-10-05T00:00:00Z',
        order_by: 'reset_first',
      } as never;
      alice.reason_params = { window: '7d', order_by: 'reset_first', reset: 'unknown' } as never;
    });
    const unknown =
      'Weekly quota · reset unknown';
    expect(rankText(i18n.t, v.preview.rows[1], NOW_MS, 'en')).toBe(unknown);
    expect(why(v)).toContain(`Next: a•••: ${unknown}.`);
    expect(ledger(buildLedgerPick(v))).toContain(unknown);
    expect(why(v)).not.toContain('has some left');
  });

  test('a listed reference no verified account matches is counted, never shown', () => {
    const v = ordered(
      { order_by: 'listed', listed_position: '1' },
      { order_by: 'listed', listed_position: '2' },
      [{ path: 'policy.account_order[0].accounts[2]', code: 'unknown_reference' }]
    );
    const words = why(v);
    expect(words).toContain(
      '1 account in the account order matches no verified account; the order skips it.'
    );
    expect(words).not.toContain('policy.account_order');
    expect(why(ordered({}, {}))).not.toContain('account order');
  });

  test('reads in Traditional Chinese as the reviewed mockup words it', async () => {
    await i18n.changeLanguage('zh-TW');
    try {
      expect(
        why(
          ordered(
            { order_by: 'listed', listed_position: '1' },
            { order_by: 'listed', listed_position: '2' }
          )
        )
      ).toContain('兩個帳號都達到門檻，b••• 排在 a••• 前面。');
      expect(
        why(
          ordered(
            { order_by: 'most_left', window: '5h', left_percent: '48' },
            { order_by: 'most_left', window: '5h', left_percent: '26' }
          )
        )
      ).toContain('5 小時額度剩餘 48%，比 a••• 的 26% 多。');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('a percentage with hundredths has the reader’s decimal mark', async () => {
    const most = (window: string, left_percent: string) => ({
      order_by: 'most_left',
      window,
      left_percent,
    });
    const same = ordered(most('5h', '63.37'), most('5h', '26.5'));
    const other = ordered(most('5h', '63.37'), most('7d', '26.5'));
    const tied = ordered(
      { ...most('7d', '50.25'), order_reset_at: '2026-10-05T00:00:00Z' },
      { ...most('7d', '50.25'), tie: 'reset' }
    );
    const low = (floor: Record<string, string>) => ({
      ...same.preview.rows[1],
      reasonCode: 'five_hour_low',
      params: { window: '5h', ...floor },
      backAtMs: null,
    });
    expect(text(ledger(buildLedgerPick(same)))).toContain('5-hour quota: 26.5% left');
    expect(why(same)).toContain('5-hour quota has 63.37% left, more than a•••’s 26.5%.');
    expect(rankText(i18n.t, low({ floor_percent: '12.5' }), NOW_MS, 'en')).toBe(
      '5-hour quota below the 12.5% floor'
    );
    await i18n.changeLanguage('ru');
    try {
      expect(text(ledger(buildLedgerPick(same)))).toContain('Квота «5 часов»: осталось 26,5%');
      expect(why(same)).toContain(
        'Квота «5 часов»: осталось 63,37%, больше, чем у a••• (26,5%).'
      );
      expect(why(other)).toContain(
        'Квота «5 часов»: осталось 63,37%, больше, чем у a••• (Квота «Неделя»: 26,5%).'
      );
      expect(why(tied)).toContain('У b••• и a••• осталось по 50,25%;');
      expect(rankText(i18n.t, low({ floor_percent: '12.5' }), NOW_MS, 'ru')).toBe(
        'Квота «5 часов»: ниже порога 12,5%'
      );
      expect(rankText(i18n.t, low({}), NOW_MS, 'ru')).toBe('Квота «5 часов»: ниже порога %');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('the Ledger around the pick', () => {
  test('keeps the plugin settings link and adds no other', () => {
    const html = ledger(buildLedgerPick(view));
    expect(text(html)).toContain('Plugin settings');
    expect(html).not.toMatch(/href="[^"]*settings/i);
  });

  test('a Claude-to-Claude rule notes model-level cooling from the host setting alone', () => {
    const rule = (provider: string) => ({
      ...snapshot,
      config: {
        ...snapshot.config,
        fallbackMap: {
          'claude:claude-fable-5-2': [
            { provider, model: 'claude-opus-5-5', mode: 'auto', stop: '', offer: '', after: 0 },
          ],
        },
      },
    });
    const words = (cooling: boolean | 'unknown' | null, provider = 'claude') =>
      text(
        ledger(buildLedgerPick(view), {
          snapshot: { status: 'live', snapshot: rule(provider), failure: null },
          cooling,
        })
      );
    const off = 'One refusal puts the whole account on proxy cooldown · model-level-cooling off';
    const unchecked =
      'One refusal may put the whole account on proxy cooldown · model-level-cooling unchecked';
    expect(words(false)).toContain(off);
    expect(words('unknown')).toContain(unchecked);
    expect(words(false)).not.toContain(unchecked);
    for (const quiet of [words(true), words(null), words(false, 'codex')]) {
      expect(quiet).toContain('Opus 5.5');
      expect(quiet).not.toContain('model-level-cooling');
    }
  });
});

describe('reading the pick changes nothing', () => {
  const realFetch = globalThis.fetch;
  const calls: { url: string; method: string }[] = [];
  const answer = (status: number, body: unknown) => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET' });
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  };
  afterEach(() => {
    globalThis.fetch = realFetch;
    calls.length = 0;
  });

  test('one GET of the model snapshot, with the session when asked', async () => {
    submitKey('k1');
    answer(200, rawModelView);
    await quotaPilotApi.getModelView('claude', 'claude-fable-5-2');
    await quotaPilotApi.getModelView('claude', 'claude-fable-5-2', 'abc/def');
    expect(calls.map((call) => call.method)).toEqual(['GET', 'GET']);
    expect(calls[0].url).toEndWith(
      '/v0/management/quota-pilot/snapshot?provider=claude&model=claude-fable-5-2'
    );
    expect(calls[1].url).toEndWith('&session=abc%2Fdef');
  });

  test('model-level cooling is read by its own path; not set is off', async () => {
    submitKey('k1');
    answer(200, true);
    expect(await quotaPilotApi.getClaudeModelCooling()).toBe(true);
    answer(200, false);
    expect(await quotaPilotApi.getClaudeModelCooling()).toBe(false);
    answer(404, { error: 'not_found' });
    expect(await quotaPilotApi.getClaudeModelCooling()).toBe(false);
    answer(500, { error: 'read_failed' });
    await expect(quotaPilotApi.getClaudeModelCooling()).rejects.toThrow();
    expect(calls.every((call) => call.url.endsWith(CLAUDE_MODEL_COOLING_PATH))).toBe(true);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });


});
