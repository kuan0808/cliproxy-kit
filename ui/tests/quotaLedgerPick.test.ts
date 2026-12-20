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
import {
  buildLedgerPick,
  extraUsageKind,
  inPickOrder,
  previewedSession,
  withinClaude,
  type LedgerPick,
} from '@/features/quota/pickModel';
import { rankParts, rankText } from '@/features/quota/pickText';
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
    expect(pick.allResting).toBe(false);
    expect(pick.stop).toBeNull();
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
    expect(text(html)).toContain('This session is bound here');
    expect(text(html)).toContain('Takes over this session');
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
    expect(pick.allResting).toBe(true);
    expect(pick.stop).toBeNull();
    expect(pick.chosen?.authId).toBe(ALICE);
    const words = text(panel(pick));
    expect(words).toContain(
      'New sessions likely get a••• Keeps the original account order, so it may still pick a resting account.'
    );
    // The time it is back is said once, by the clock and about how long until then (C3).
    expect(words).toContain(
      'a•••: Resting · back at 00:30, in about 30 min. Every account offered is resting.'
    );
    expect(words.match(/00:30/g)).toHaveLength(1);
    expect(words).not.toContain('The earliest an account can serve again');
    // In the row's narrow cell each part is a line of its own, so no line starts or ends on '·'.
    expect(ledger(pick)).toMatch(
      /data-tone="resting">Resting<\/span><span class="[^"]*rank[^"]*" data-tone="resting">back at 00:30, in\u00a0about\u00a030\u00a0min<\/span>/
    );
    expect(words.toLowerCase()).not.toMatch(/stop|wait/);

    // C3 is worded only for a path qualified to stop, which none is: a synthetic plugin answer.
    const qualified = buildLedgerPick(
      viewWith((raw) => {
        Object.assign(raw.preview, {
          auth_id: ALICE,
          retry_at: '2026-10-04T00:30:00Z',
          stop: { ...restingStop('2026-10-04T00:30:00Z'), qualified: true },
        });
        for (const row of raw.preview.rows) Object.assign(row, { chosen: row.auth_id === ALICE });
      })
    );
    expect(qualified.stop).toEqual({ retryAtMs: Date.parse('2026-10-04T00:30:00Z') });
    expect(text(panel(qualified))).toContain(
      'New sessions wait; try again at 00:30, in about 30 min'
    );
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
    expect(pick.allResting).toBe(true);
    expect(text(panel(pick))).toContain(
      'a•••: Resting · back at 00:30, in about 30 min. Every account offered is resting. The earliest an account can serve again is at 00:10, in about 10 min.'
    );
  });
});

describe('a result with no ready account, in the C3 words (ticket 19)', () => {
  /** The fixture with only a offered and chosen, held as `code` says, and the decision's retry. */
  const held = (code: string, params: Record<string, string>, retry: string | null) =>
    viewWith((raw) => {
      raw.preview.rows = raw.preview.rows.filter((row) => row.auth_id === ALICE);
      Object.assign(raw.preview, {
        auth_id: ALICE,
        retry_at: retry ?? undefined,
        // The plugin's stop reason: alone and resting, it is every account offered.
        stop: code === 'resting' ? restingStop(retry ?? '') : undefined,
      });
      Object.assign(raw.preview.rows[0], {
        chosen: true,
        reason_code: code,
        reason_params: params,
        back_at: params.back_at ?? params.until,
      });
    });

  test('gives a known retry by its clock and about how long until then', () => {
    const resting = held(
      'resting',
      { until: '2026-10-04T00:08:00.000Z' },
      '2026-10-04T00:08:00.317Z'
    );
    const words = text(panel(buildLedgerPick(resting)));
    // Alone and resting, it is all the accounts offered: the order stands, the time said once.
    expect(words).toContain('Keeps the original account order');
    expect(words).toContain('a•••: Resting · back at 00:08, in about 8 min. Every account offered');
    expect(words.match(/00:08/g)).toHaveLength(1);

    const used = held(
      'used_up',
      { window: '7d', back_at: '2026-10-04T02:00:00Z' },
      '2026-10-04T01:20:00Z'
    );
    const later = text(panel(buildLedgerPick(used)));
    expect(later).toContain(
      'The earliest an account can serve again is at 01:20, in about 80 min.'
    );
    expect(later).not.toContain('Keeps the original account order');
  });

  test('a retry a day or more away gives its day and time, without a guessed delay', () => {
    const used = held('used_up', { window: '7d' }, '2026-10-06T09:00:00Z');
    const words = text(panel(buildLedgerPick(used)));
    expect(words).toMatch(/serve again is [^.]*10\/6[^.]*09:00\./);
    expect(words).not.toContain('in about');
  });

  test('an unknown retry is left out and what can change it said instead', () => {
    for (const row of [held('disabled', {}, null), held('used_up', { window: '7d' }, null)]) {
      const words = text(panel(buildLedgerPick(row)));
      expect(words).toContain(
        'No account offered can serve now. It is not known yet when to try again. Wait until an account succeeds once or a reading updates.'
      );
      expect(words).not.toMatch(/\d\d:\d\d/);
    }
  });

  test('an account that can serve, or one with a known time, is never told to wait', () => {
    const serving = [
      held('quota_unknown', { window: '7d' }, null),
      held('nonweekly_measured', {}, null),
      held(
        'five_hour_low',
        { window: '5h', floor_percent: '30', back_at: '2026-10-04T02:00:00Z' },
        null
      ),
      held('used_up', { window: '7d', back_at: '2026-10-04T02:00:00Z' }, null),
    ];
    for (const row of serving) {
      const words = text(panel(buildLedgerPick(row)));
      expect(words).toContain('New sessions likely get a•••');
      expect(words).not.toContain('It is not known yet when to try again');
      expect(words).not.toContain('Wait until');
    }
    const low = text(panel(buildLedgerPick(serving[2])));
    expect(low).toContain('5-hour quota below the 30% floor · back in 2 hours');
    expect(low).not.toContain('No account offered can serve now');
  });

  test('no serving account, a cooldown and used-up quota never read as all resting or a stop', () => {
    const unserved = viewWith((raw) => {
      raw.serving.status = 'unserved';
      raw.serving.rows = [];
      Object.assign(raw.preview, {
        outcome: 'host',
        auth_id: '',
        reason_code: 'host_selects',
        reason_params: { why: 'no_candidates' },
        rows: [],
      });
    });
    const cooling = held('cooling_other_model', {}, null);
    const used = held('used_up', { window: '7d', back_at: '2026-10-04T02:00:00Z' }, null);
    for (const pick of [unserved, cooling, used].map((v) => buildLedgerPick(v))) {
      expect(pick.allResting).toBe(false);
      expect(pick.stop).toBeNull();
      expect(text(panel(pick))).not.toContain('Keeps the original account order');
    }
    // A qualified path stops only when every account offered rests.
    const qualifiedCooling = viewWith((raw) => {
      Object.assign(raw.preview, {
        stop: { ...restingStop(''), code: 'cooling', qualified: true },
      });
    });
    expect(buildLedgerPick(qualifiedCooling).stop).toBeNull();
    const none = text(panel(buildLedgerPick(unserved)));
    expect(none).toContain('No account serves Fable 5.2');
    expect(none).not.toContain('Choose a model');
    expect(text(panel(buildLedgerPick(cooling)))).toContain(
      'cooling down on some model, so the proxy holds it back; when that ends is not shown'
    );
  });

  test('a Google product’s tab offers no pick to preview: the proxy picks its sign-ins', () => {
    const pick = buildLedgerPick(view);
    const gemini: QuotaPilotObserved = {
      accounts: 2,
      disabled: 0,
      unchecked: 0,
      projects: 1,
      noProject: 0,
      controls: [{ control: 'account', needs: ['account_identity'] }],
    };
    const observed = { gemini };
    const live = { status: 'live' as const, snapshot: { ...snapshot, observed }, failure: null };
    expect(ledger(pick, { snapshot: live })).toContain('name="pick-model"');
    const tabbed = ledger(pick, { snapshot: live, tab: 'gemini' });
    expect(tabbed).not.toContain('name="pick-model"');
    expect(tabbed).toContain('aria-label="Gemini API" data-observed="true"');
  });

  test('reads in Traditional Chinese with the explanation under its heading', async () => {
    await i18n.changeLanguage('zh-TW');
    try {
      const resting = held('resting', { until: '2026-10-04T00:08:00Z' }, '2026-10-04T00:08:00Z');
      const html = panel(buildLedgerPick(resting));
      expect(html).toMatch(
        /<h2[^>]*>新 session 預估會用 a•••<\/h2><p[^>]*>沿用原本的帳號順序，仍可能選到暫停中的帳號。<\/p>/
      );
      expect(text(html)).toContain(
        'a•••：暫停中 · 00:08 恢復，約 8 分鐘後。所有提供的帳號都暫停。'
      );
      const unknown = text(panel(buildLedgerPick(held('disabled', {}, null))));
      expect(unknown).toContain('還不知道何時能再試。請等任一帳號成功一次或讀數更新。');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('the proxy holding back every account, in the C3 words (ticket 32)', () => {
  /** Every account held back by the proxy, the plugin's stop reason `code` until `retry`. */
  const heldBack = (code: string, retry: string | undefined) =>
    viewWith((raw) => {
      Object.assign(raw.preview, { stop: { ...restingStop(retry ?? ''), code } });
    });

  test('a short rate and a cooldown say about how long, right under the heading', () => {
    const rate = panel(buildLedgerPick(heldBack('rate_limited', '2026-10-04T00:00:50Z'))).replace(
      /\u00a0/g,
      ' '
    );
    expect(rate).toMatch(
      /<\/h2><p[^>]*>Too many requests\. Try again in about 1 min; the quota is not used up\.<\/p>/
    );
    const cooling = text(panel(buildLedgerPick(heldBack('cooling', '2026-10-04T00:02:10Z'))));
    expect(cooling).toContain(
      'The proxy holds back Fable 5.2 on every account. Wait for its cooldown to end, in about 3 min.'
    );
    // Its end passed before the page drew: what must happen, with no time.
    const ended = text(panel(buildLedgerPick(heldBack('cooling', '2026-10-03T23:59:00Z'))));
    expect(ended).toContain('Wait for its cooldown to end.');
    expect(ended).not.toContain('in about');
    for (const pick of ['rate_limited', 'cooling'].map((c) => buildLedgerPick(heldBack(c, '')))) {
      expect(pick.allResting).toBe(false);
      expect(pick.stop).toBeNull();
      expect(text(panel(pick))).not.toMatch(/nothing was sent|New sessions wait/);
    }
    // Every other reason, or none, gives no such notice.
    for (const code of ['retry_unknown', 'unserved', 'all_resting', 'later']) {
      expect(buildLedgerPick(heldBack(code, '2026-10-04T00:02:10Z')).held).toBeNull();
    }
    expect(buildLedgerPick(view).held).toBeNull();
  });

  test('reads in Traditional Chinese as the C3 copy', async () => {
    await i18n.changeLanguage('zh-TW');
    try {
      expect(
        text(panel(buildLedgerPick(heldBack('rate_limited', '2026-10-04T00:00:50Z'))))
      ).toContain('請求太頻繁。約 1 分鐘後再試，額度尚未用完。');
      expect(text(panel(buildLedgerPick(heldBack('cooling', '2026-10-04T00:02:10Z'))))).toContain(
        'proxy 暫時不讓任何帳號用 Fable 5.2。請等冷卻結束，約 3 分鐘後再試。'
      );
    } finally {
      await i18n.changeLanguage('en');
    }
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
        'Stopped: this session is routed to gpt-6.1-sol on Codex, and "Never switch providers" turns that route off. Change that setting, or choose Back in the band.',
      ],
      [
        'route_unfit',
        'route_no_account',
        'back',
        'Stopped: this session is routed to gpt-6.1-sol, but Codex has no account on the proxy. Add one, or choose Back in the band.',
      ],
      [
        'route_unfit',
        'route_too_long',
        'back',
        'Stopped: this session is routed to gpt-6.1-sol, but the conversation is too long for it. Raise or clear its context limit, or choose Back in the band.',
      ],
      // A Codex session has no band: like Intercept, the line says to start a new session.
      [
        'route_unfit',
        'route_too_long',
        'new_session',
        'Stopped: this session is routed to gpt-6.1-sol, but the conversation is too long for it. Raise or clear its context limit, or start a new session to leave the route.',
      ],
      [
        'route_unfit',
        'route_context_unknown',
        'back',
        'Stopped: this session is routed to gpt-6.1-sol, whose context limit is unknown. Set one, or choose Back in the band.',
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

describe('the pick in words', () => {
  test('heads with the likely account and why against the runner-up', () => {
    const words = text(panel(buildLedgerPick(view)));
    expect(words).toContain('New sessions likely get b•••');
    expect(words).toContain('b•••: Weekly quota resets');
    expect(words).toContain('Next: a•••: Weekly quota used up · back in 11 hours');
    expect(words).toContain('cooling down or weighted 0');
    expect(words).toContain('Something else it depends on is not known yet.');
  });

  test('a low, resting or left-out row says why, and when it is back', () => {
    const row = view.preview.rows[1];
    const words = (reasonCode: string, params: Record<string, string>) =>
      rankText(i18n.t, { ...row, reasonCode, params, backAtMs: null }, NOW_MS, 'en');
    expect(
      words('five_hour_low', { window: '5h', floor_percent: '30', back_at: '2026-10-04T02:00:00Z' })
    ).toBe('5-hour quota below the 30% floor · back in 2 hours');
    expect(words('resting', { until: '2026-10-04T00:20:00Z' })).toBe(
      'Resting · back at 00:20, in\u00a0about\u00a020\u00a0min'
    );
    const parts = (reasonCode: string, params: Record<string, string>) =>
      rankParts(i18n.t, { ...row, reasonCode, params, backAtMs: null }, NOW_MS, 'en');
    expect(parts('used_up', { window: '7d', back_at: '2026-10-04T02:00:00Z' })).toEqual([
      'Weekly quota used up',
      'back in 2 hours',
    ]);
    expect(parts('used_up', { window: '7d' })).toEqual(['Weekly quota used up']);
    expect(words('not_offered', {})).toBe('Not offered now');
    expect(words('not_registered', {})).toBe('The proxy does not run this model on it');
    expect(words('quota_unknown', { window: '7d_fable' })).toBe('Weekly Fable quota not known');
  });

  test('a code it does not know reads as the plugin wrote it', () => {
    const row = { ...view.preview.rows[0], reasonCode: 'a_new_rank', reason: 'a new rank' };
    expect(rankText(i18n.t, row, NOW_MS, 'en')).toBe('a new rank');
    expect(rankText(i18n.t, { ...row, reason: '' }, NOW_MS, 'en')).toBe(
      'No explanation for this yet'
    );
    const decision = viewWith((raw) => {
      raw.preview.outcome = 'a_new_outcome';
      raw.preview.reason = 'something new';
    });
    expect(text(panel(buildLedgerPick(decision)))).toContain('something new');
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
    expect(unchecked).toContain('has not been read yet');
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
    const alice = lines.find((l) => l.includes('was on'));
    expect(alice).toContain('Extra usage was on, some left');
    for (const value of ['EUR 50.00', 'EUR 12.50', 'EUR 37.50']) expect(alice).toContain(value);
    expect(lines[0].match(/EUR/g)).toHaveLength(3);
  });

  test('the note sits beside every reading that is on, used up too', () => {
    for (const [code, words, note] of [
      ['extra_usage_used_up', 'Extra usage: on, used up', true],
      ['extra_usage_left_unknown', 'Extra usage: on, amount left unknown', true],
      ['extra_usage_unverified', 'Extra usage: mentioned, cannot be confirmed', false],
      ['extra_usage_absent', 'Extra usage: not in the last reading', false],
      ['extra_usage_unread', 'Extra usage: not read yet', false],
      ['extra_usage_from_later', 'Extra usage: a later reading', false],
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
      const line = extraLines(ledger(pick)).find((l) => !l.includes('was on'))!;
      expect(line).toContain(words);
      expect(line.includes('Claude may still charge')).toBe(note);
    }
    expect(extraUsageKind({ ...view.serving.rows[0].extraUsage!, reasonCode: 'x' })).toEqual({
      key: '',
      known: false,
      on: false,
    });
  });

  test('is on no row while no model is chosen', () => {
    expect(extraLines(ledger(buildLedgerPick(view), { pick: { status: 'idle' } }))).toEqual([]);
  });

  test('shows the last reading and warning in Traditional Chinese', async () => {
    await i18n.changeLanguage('zh-TW');
    try {
      const lines = extraLines(ledger(buildLedgerPick(view)));
      expect(lines.join(' ')).toContain('額外用量：之前讀到已開啟，還有剩');
      expect(lines.join(' ')).toContain('方案額度用完後，Claude 仍可能收費。');
      expect(lines.join(' ')).toContain('額外用量：未開啟');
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
      'Their limits differ, so the default order decides. b•••: Weekly quota resets'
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
      'identity not verified, so not ordered by the list'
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
      'Weekly quota: reset time unknown, so it ranks after accounts with a known reset';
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
});

describe('the Ledger around the pick', () => {
  test('keeps the plugin settings link and adds no other', () => {
    const html = ledger(buildLedgerPick(view));
    expect(text(html)).toContain('Plugin settings');
    expect(html).not.toMatch(/href="[^"]*settings/i);
  });

  test('a fallback within Claude notes model-level cooling, from the host setting alone', () => {
    const within = {
      ...snapshot,
      config: { ...snapshot.config, fallbackMap: { 'claude:claude-fable-5-2': [{ provider: 'claude', model: 'claude-opus-5-5', mode: 'auto', stop: '', offer: '', after: 0 }] } },
    };
    const words = (cooling: boolean | 'unknown' | null) =>
      text(
        ledger(buildLedgerPick(view), {
          snapshot: { status: 'live', snapshot: within, failure: null },
          cooling,
        })
      );
    expect(words(false)).toContain('model-level-cooling: true on the proxy');
    expect(words('unknown')).toContain('could not check model-level-cooling');
    expect(words(true)).not.toContain('model-level-cooling');
    expect(withinClaude('claude:claude-fable-5-2', 'claude')).toBe(true);
    expect(withinClaude('claude:*', 'codex')).toBe(false);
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
    answer(404, { error: 'not_found' });
    expect(await quotaPilotApi.getClaudeModelCooling()).toBe(false);
    answer(500, { error: 'read_failed' });
    await expect(quotaPilotApi.getClaudeModelCooling()).rejects.toThrow();
    expect(calls.every((call) => call.url.endsWith(CLAUDE_MODEL_COOLING_PATH))).toBe(true);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });
});
