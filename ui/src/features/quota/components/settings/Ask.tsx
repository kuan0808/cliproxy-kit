/** A change that would stop everything asks first, and so does an undo that would pay again. */

import { useRef } from 'react';
import { accountOf, payerRules, payMode, serving, type Policy } from '../../accountChoice';
import { useSettingsState, type SettingsState } from '../../settingsStore';
import { allPaid, amountsText, paidText, useSay } from '../../settingsWords';
import { modelName, providerTitle } from '../../usageFormat';
import type { PayerRule } from '@/types/policy.gen';
import { Layer } from '../Layer';
import { useDesk } from './context';
import { soonBack } from './rows';
import styles from './settings.module.scss';

export function Ask({ asking }: { asking: NonNullable<SettingsState['asking']> }) {
  const { store, now } = useDesk();
  const { world } = useSettingsState(store);
  const v = useSay(now);
  const say = v.words('quota_accounts');
  if (!world) return null;
  const { next, provider, elsewhere } = asking;
  const s = serving(world, next, provider, now);
  const name = providerTitle(provider);
  /** All off: who comes back by itself first. */
  const soon = s.state === 'none' ? soonBack(next, s.rest, now) : null;
  /** Paying that starts with this change is the news, and what the yes says. */
  const paid =
    provider === 'claude' ? paidText(v, world, next, now, 'quota_accounts.ask_title_paid') : [];
  const what = paid.length
    ? say('ask_spent') + (allPaid(world, next, now) ? '' : say('ask_paid'))
    : say(s.state === 'none' ? 'ask_none' : 'ask_out');
  return (
    <Layer
      kind="ask"
      label={paid.length > 0 ? v.list(paid) : say('ask_title', { provider: name })}
      onClose={() => store.answer(false)}
    >
      <p>
        {elsewhere && (
          <>
            {v.say('ask_elsewhere')}
            <br />
          </>
        )}
        {what}
        {soon && say('ask_soon', { account: v.label(soon.account), when: v.when(soon.at) })}
      </p>
      <div className={styles.askEnd}>
        <button
          type="button"
          className={styles.strong}
          data-first=""
          onClick={() => store.answer(false)}
        >
          {say('ask_no')}
        </button>
        <button type="button" className={styles.stop} onClick={() => store.answer(true)}>
          {say(paid.length > 0 ? 'ask_yes_paid' : 'ask_yes', { provider: name })}
        </button>
      </div>
    </Layer>
  );
}

/** An undo that would bring paying back asks again, for all that would pay. */
export function PayAgain({ rules, policy }: { rules: PayerRule[]; policy: Policy }) {
  const { store, now } = useDesk();
  const { world } = useSettingsState(store);
  const v = useSay(now);
  const say = v.words('quota_accounts');
  const yes = useRef(false);
  /** Allowed on a press today, and by itself after the undo. */
  const more = rules.every((rule) =>
    payerRules(policy).some(
      (r) => r.account_reference === rule.account_reference && r.model === rule.model
    )
  )
    ? '_more'
    : '';
  if (!world) return null;
  return (
    <Layer kind="ask" label={say(`pay_again${more}`)} onClose={() => store.paid(yes.current)}>
      {(shut) => (
        <>
          <ul className={styles.again}>
            {rules.map((rule) => (
              <li key={`${rule.account_reference} ${rule.model} ${rule.mode} ${rule.payer_scope}`}>
                <strong>
                  {v.label(accountOf(world, policy, rule.account_reference))}
                  <span>{modelName(rule.model)}</span>
                </strong>
                <small>{v.t(`quota_settings.payer_${payMode(rule)}`)}</small>
                <small>{amountsText(v, world, policy, rule.account_reference)}</small>
              </li>
            ))}
          </ul>
          <div className={styles.askEnd}>
            <button type="button" className={styles.strong} data-first="" onClick={shut}>
              {say(more ? 'ask_no' : 'pay_again_no')}
            </button>
            <button
              type="button"
              className={styles.stop}
              onClick={() => {
                yes.current = true;
                shut();
              }}
            >
              {say(`pay_again${more}_yes`)}
            </button>
          </div>
        </>
      )}
    </Layer>
  );
}
