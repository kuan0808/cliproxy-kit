/**
 * While the file holds something this page cannot show, no change is written over it. This says so
 * above the accounts, and offers to replace it with what the page shows.
 */

import { useRef, useState } from 'react';
import { payerRules, payMode } from '../../accountChoice';
import { unshown, useSettingsState } from '../../settingsStore';
import { reasonText, useSay } from '../../settingsWords';
import { Layer } from '../Layer';
import { useDesk } from './context';
import { useHandOver } from './focus';
import styles from './settings.module.scss';

export function Repair() {
  const { store, now } = useDesk();
  const { schema, policy, world } = useSettingsState(store);
  const v = useSay(now);
  const { t } = v;
  const say = v.words('quota_accounts');
  const block = useHandOver<HTMLDivElement>();
  /** The button, while its question is open. */
  const [asking, setAsking] = useState<HTMLElement | null>(null);
  const yes = useRef(false);
  const problem = unshown(schema);
  const reason = problem && policy ? reasonText(v, problem, schema, policy) : '';
  const rejected = (why: string) => t('quota_settings.write_rejected', { reason: why }).trim();
  return (
    <div ref={block}>
      <div className={styles.trouble} role="status">
        <p>
          <strong>{world?.unread ? say('unread') : rejected('')}</strong>
          {world?.unread ? rejected(reason) : reason}
        </p>
        <button
          type="button"
          className={styles.strong}
          aria-haspopup="dialog"
          onClick={(event) => {
            yes.current = false;
            setAsking(event.currentTarget);
          }}
        >
          {t('quota_settings.repair')}
        </button>
      </div>
      {asking && (
        <Layer
          kind="ask"
          label={t('quota_settings.repair')}
          anchor={asking}
          onClose={() => {
            setAsking(null);
            if (yes.current) store.repair();
          }}
        >
          {(shut) => (
            <>
              <p>
                {t('quota_settings.repair_body')}
                {policy && payerRules(policy).some(payMode) && (
                  <>
                    <br />
                    {t('quota_settings.repair_pays')}
                  </>
                )}
              </p>
              <div className={styles.askEnd}>
                <button type="button" className={styles.strong} data-first="" onClick={shut}>
                  {say('ask_no')}
                </button>
                <button
                  type="button"
                  className={styles.stop}
                  onClick={() => {
                    yes.current = true;
                    shut();
                  }}
                >
                  {t('quota_settings.repair')}
                </button>
              </div>
            </>
          )}
        </Layer>
      )}
    </div>
  );
}
