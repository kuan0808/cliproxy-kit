/**
 * A quota-pilot model snapshot's `serving` and `preview` in the plugin's wire format
 * (`plugin/core/serving.go`, `decision.go`), for the Claude accounts of `quotaPilotSnapshot.ts`.
 * Identities are fictional and no reading carries an amount.
 */

const fresh = '2026-10-03T23:59:00Z';

/** b••• wins on its weekly reset; a••• is used up until the morning. */
export const rawModelView = {
  serving: {
    provider: 'claude',
    model: 'claude-fable-5-2',
    status: 'checked',
    health: 'healthy',
    accounts: 2,
    rows: [
      {
        id: 'claude-alice@example.com.json',
        label: 'a•••',
        status: 'serving',
        account_reference: 'claude:alice-ref',
        extra_usage: {
          enabled: 'on',
          left: 'some',
          read_at: '2026-10-03T20:00:00Z',
          stale: true,
          reason_code: 'extra_usage_some_left',
          reason: 'extra usage is on, with some of its limit left',
        },
      },
      {
        // The same seat signed in twice: its reading is the counted row's, not this one's.
        id: 'claude-alice-2@example.com.json',
        label: 'a•••',
        status: 'same_account',
        counted_under: 'claude-alice@example.com.json',
        account_reference: 'claude:alice-ref',
        extra_usage: {
          enabled: 'on',
          left: 'none',
          read_at: fresh,
          stale: false,
          reason_code: 'extra_usage_used_up',
          reason: 'extra usage is on and used up',
        },
      },
      {
        id: 'claude-bob@example.com.json',
        label: 'b•••',
        status: 'serving',
        reference_reason: 'identity_unverified',
        extra_usage: {
          enabled: 'off',
          left: 'unknown',
          read_at: fresh,
          stale: false,
          reason_code: 'extra_usage_off',
          reason: 'extra usage is off on this account',
        },
      },
    ],
  },
  preview: {
    provider: 'claude',
    model: 'claude-fable-5-2',
    outcome: 'pick',
    auth_id: 'claude-bob@example.com.json',
    label: 'b•••',
    reason_code: 'new_binding',
    reason: 'weekly quota resets soonest',
    offer: 'assumed',
    uncertain: ['offer_assumed', 'a_code_from_a_later_plugin'],
    extra_usage_permission: 'unavailable',
    rows: [
      {
        auth_id: 'claude-bob@example.com.json',
        label: 'b•••',
        order: 1,
        offered: true,
        chosen: true,
        tier: 1,
        reason_code: 'ready',
        reason: 'weekly quota resets soonest',
        reason_params: { window: '7d', reset_at: '2026-10-10T00:00:00Z' },
        read_at: fresh,
        // Decision rows repeat the reading; the page never reads it from here.
        extra_usage: {
          enabled: 'on',
          left: 'none',
          read_at: fresh,
          stale: false,
          reason_code: 'extra_usage_used_up',
          reason: 'extra usage is on and used up',
        },
      },
      {
        auth_id: 'claude-alice@example.com.json',
        label: 'a•••',
        order: 2,
        offered: true,
        tier: 3,
        reason_code: 'used_up',
        reason: 'weekly quota used up',
        reason_params: { window: '7d', back_at: '2026-10-04T11:59:59Z' },
        back_at: '2026-10-04T11:59:59Z',
        read_at: fresh,
      },
    ],
  },
};
