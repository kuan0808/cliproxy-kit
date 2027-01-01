/** A change that would stop everything asks first, and so does an undo that would pay again. */

import { Fragment, useRef } from 'react';
import { accountOf, payerRules, payMode, type Policy } from '../../accountChoice';
import type { Clients } from '../../hooks/usePayerSelectors';
import { useSettingsState, type SettingsState } from '../../settingsStore';
import { amountsText, useSay } from '../../settingsWords';
import { modelName } from '../../usageFormat';
import type { PayerRule } from '@/types/policy.gen';
import { getTypeLabel } from '@/utils/providers';
import { Layer } from '../Layer';
import { useDesk } from './context';
import { askWords } from './rows';
import styles from './settings.module.scss';

interface AskProps {
  asking: NonNullable<SettingsState['asking']>;
  clients: Clients;
}

export function Ask({ asking, clients }: AskProps) {
  const { store, now } = useDesk();
  const { world } = useSettingsState(store);
  const v = useSay(now);
  const say = v.words('quota_accounts');
  if (!world) return null;
  const { title, lines, pays } = askWords(v, world, asking, clients, now);
  return (
    <Layer kind="ask" label={title} onClose={() => store.answer(false)}>
      <p>
        {lines.map((line, i) => (
          <Fragment key={line}>
            {i > 0 && <br />}
            {line}
          </Fragment>
        ))}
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
          {say(pays ? 'ask_yes_paid' : 'ask_yes', { provider: getTypeLabel(v.t, asking.provider) })}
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
                <small>{v.t(`quota_rules.extra_${payMode(rule)}`)}</small>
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
