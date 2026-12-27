/** Accounts as the page knows them, for the rules, the store and the words. All made up. */

import type { AccountFacts, Policy, Provider, World } from '@/features/quota/accountChoice';
import type { PayerRule } from '@/types/policy.gen';
import { DEFAULTS } from './quotaPilotPolicy';

/** A Wednesday evening, 20:05 in the tests' zone. */
export const NOW = Date.parse('2026-12-23T20:05:00Z');
export const at = (text: string) => Date.parse(`2026-12-${text}:00Z`);
/** When a•••'s 5 hours reset, and c•••'s week. */
export const TONIGHT = at('23T22:30');
export const FRIDAY = at('25T16:00');

const extra = { on: true, limit: 5000, used: 1240, currency: 'USD', spent: false, ready: true };
export const EXTRA = extra;

/** `a` is `a•••`, referenced as `acc_a`. The week that resets first comes first. */
export const account = (
  name: string,
  more: Partial<AccountFacts> = {},
  provider: Provider = 'claude'
): AccountFacts => {
  const facts = {
    id: `${provider}-${name}.json`,
    reference: `acc_${name}`,
    label: `${name}•••`,
    provider,
    cannot: null,
    sessions: 0,
    fiveLeft: provider === 'claude' ? 80 : null,
    fiveResetAt: null,
    week: { left: 50, resetAt: at('28T09:00') + name.charCodeAt(0) * 60_000 },
    absent: provider === 'claude' ? [] : ['5h'],
    plan: '',
    extra: null,
    ...more,
  };
  const { week, fiveLeft, fiveResetAt } = facts;
  const limits = [
    ...(week ? [{ kind: '7d', ...week, stale: false }] : []),
    ...(fiveLeft === null
      ? []
      : [{ kind: '5h', left: fiveLeft, resetAt: fiveResetAt, stale: false }]),
  ];
  return { limits, ...facts };
};
export const SPENT: Partial<AccountFacts> = {
  cannot: { why: '5h', until: TONIGHT },
  fiveLeft: 0,
  fiveResetAt: TONIGHT,
};
export const REMOVED: Partial<AccountFacts> = {
  cannot: { why: 'removed', until: null },
  fiveLeft: null,
  week: null,
};
export const SIGNED_OUT: Partial<AccountFacts> = { cannot: { why: 'login', until: null } };

export const FABLE = 'claude-fable-5-2';
export const OPUS = 'claude-opus-5-5';
export const worldWith = (accounts: AccountFacts[], ran: Policy | null = null): World => ({
  accounts,
  models: { claude: [FABLE, OPUS], codex: ['gpt-6.3-astra'] },
  ran,
  unread: false,
});

export const PLAIN: Policy = DEFAULTS;
/** Claude with these letters off, and the rest of `abc` on. */
export const without = (off: string, when: 'stop' | 'others' = 'stop', all = 'abc'): Policy => ({
  ...PLAIN,
  accounts_in_use: {
    claude: {
      accounts: Object.fromEntries([...all].map((x) => [`acc_${x}`, { in_use: !off.includes(x) }])),
      when_used_up: when,
    },
  },
});
export const rule = (name: string, more: Partial<PayerRule> = {}): PayerRule => ({
  account_reference: `acc_${name}`,
  model: FABLE,
  mode: 'standard',
  payer_scope: 'sel-0123456789abcdef01234567',
  manual: false,
  automatic: true,
  ...more,
});
