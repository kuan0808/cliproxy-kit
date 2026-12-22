import { useEffect, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { quotaPilotApi } from '@/services/api';
import type { QuotaPilotPolicyProblem, QuotaPilotSnapshot } from '@/types';
import type { PayerRule } from '@/types/policy.gen';
import type { PolicyEditor } from '../hooks/usePolicyEditor';
import { useQuotaPilotPick } from '../hooks/useQuotaPilotPick';
import { modelChoice } from '../pickModel';
import {
  payerFields,
  payerId,
  payerLabelled,
  payerRules,
  payerText,
  permissionText,
  problemText,
  sentences,
} from '../settingsFields';
import styles from './QuotaSettings.module.scss';

type Selectors = Awaited<ReturnType<typeof quotaPilotApi.getPayerSelectors>>;
type Props = {
  editor: PolicyEditor;
  snapshot: QuotaPilotSnapshot | null;
  problems: Map<string, QuotaPilotPolicyProblem[]>;
  focus: (id: string) => void;
};

const off = { manual: false, automatic: false };

/** What an empty field asks for. */
const EMPTY: Record<string, string> = {
  model: 'quota_settings.payer_empty_model',
  account_reference: 'quota_settings.payer_empty_account_reference',
  payer_scope: 'quota_settings.payer_inactive',
};

/** A compiler problem about a rule, in words that name the field it is about. */
function problemWords(t: TFunction, problem: QuotaPilotPolicyProblem, value: string) {
  if (problem.code === 'duplicate_rule' || problem.code === 'duplicate_item')
    return t('quota_settings.payer_duplicate');
  const key = /\]\.(\w+)$/.exec(problem.path)?.[1] ?? '';
  if (!value && EMPTY[key]) return t(EMPTY[key]);
  if (key === 'mode') return t('quota_settings.payer_mode_invalid');
  const named = payerLabelled.includes(key);
  return t('quota_settings.payer_invalid', {
    field: t(named ? `quota_settings.payer_${key}` : 'quota_settings.payer_this_rule'),
    reason: problemText(t, problem, undefined, undefined, { max: null }),
  });
}
const addId = 'settings-payer-add';

export function PayerRules({ editor, snapshot, focus, problems }: Props) {
  const { t } = useTranslation();
  const rules = payerRules(editor.history!.draft);
  const [retry, setRetry] = useState(0);
  const wanted = rules.length > 0;
  // A locked submission has its own readback status. Never infer activation from its draft.
  const running =
    !editor.locked && !editor.failure && editor.schema && !editor.schema.active.rejection
      ? (editor.schema.active.effective?.claude_extra_usage ?? [])
      : null;
  // `rows` null: the listing could not be read, which says nothing about any selector.
  const [read, setRead] = useState<{ rows: Selectors | null; boot: string } | null>(null);
  const boot = editor.schema!.bootId;
  const current = wanted && read?.boot === boot ? read : null;
  const listing = current?.rows ?? null;
  useEffect(() => {
    if (!wanted) return;
    let disposed = false;
    quotaPilotApi
      .getPayerSelectors()
      .catch(() => null)
      .then((rows) => {
        if (!disposed) setRead({ rows, boot });
      });
    return () => {
      disposed = true;
    };
  }, [wanted, boot, snapshot?.generatedAtMs, retry]);

  const replace = (next: PayerRule[]) =>
    editor.change((policy) => {
      const updated = { ...policy };
      if (next.length) updated.claude_extra_usage = next;
      else delete updated.claude_extra_usage;
      return updated;
    });
  const add = () => {
    replace([
      ...rules,
      { model: '', account_reference: '', mode: 'standard', payer_scope: '', ...off },
    ]);
    editor.setWaiting((ids) => [...ids, ...payerFields.map((key) => payerId(rules.length, key))]);
    focus(payerId(rules.length, 'model'));
  };
  /** The rules after a removed one move up a place, and so do their fields nobody left. */
  const remove = (index: number) => {
    replace(rules.filter((_, i) => i !== index));
    editor.setWaiting((ids) =>
      rules.flatMap((_, i) =>
        payerFields
          .filter((key) => i !== index && ids.includes(payerId(i, key)))
          .map((key) => payerId(i > index ? i - 1 : i, key))
      )
    );
    focus(index + 1 < rules.length ? payerId(index, 'model') : addId);
  };

  return (
    <section className={styles.card} aria-label={t('quota_settings.payer_title')}>
      <div className={styles.cardHead}>
        <h3 className={styles.cardTitle}>{t('quota_settings.payer_title')}</h3>
        <button
          id={addId}
          disabled={rules.length >= 256}
          className="btn btn-secondary btn-sm"
          onClick={add}
          type="button"
        >
          {t('quota_settings.payer_add')}
        </button>
      </div>
      {wanted && (
        <>
          {editor.schema!.active.rejection && (
            <p className={styles.warn}>{t('quota_settings.payer_suspended')}</p>
          )}
          <p className={styles.warn} id="payer-warning">
            {t('quota_settings.payer_warning')}
          </p>
          <p className={styles.muted}>{t('quota_settings.payer_hint')}</p>
          {current && !listing && (
            <p className={styles.warn}>
              {t('quota_settings.payer_selectors_unread')}{' '}
              <button type="button" className={styles.link} onClick={() => setRetry(retry + 1)}>
                {t('quota_settings.retry')}
              </button>
            </p>
          )}
          {rules.map((rule, index) => (
            <Rule
              key={index}
              index={index}
              problems={problems}
              waiting={editor.waiting}
              leave={(id) => editor.setWaiting((ids) => ids.filter((other) => other !== id))}
              running={running}
              rule={rule}
              snapshot={snapshot}
              listing={listing}
              change={(next) => replace(rules.map((item, i) => (index === i ? next : item)))}
              remove={() => remove(index)}
            />
          ))}
        </>
      )}
    </section>
  );
}

function Rule({
  index,
  problems,
  waiting,
  leave,
  running,
  rule,
  listing,
  snapshot,
  change,
  remove,
}: {
  index: number;
  problems: Props['problems'];
  /** The fields nobody left yet, and what to do when one is left. */
  waiting: string[];
  leave: (id: string) => void;
  running: PayerRule[] | null;
  rule: PayerRule;
  listing: Selectors | null;
  snapshot: QuotaPilotSnapshot | null;
  change: (rule: PayerRule) => void;
  remove: () => void;
}) {
  const { t, i18n } = useTranslation();
  const id = `settings-payer-${index}`;
  const models = (snapshot?.providers.claude?.models ?? []).filter((model) =>
    /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(model)
  );
  const view = useQuotaPilotPick(
    models.includes(rule.model) ? modelChoice('claude', rule.model) : '',
    '',
    snapshot?.generatedAtMs ?? null
  );
  // A failed read of the model's accounts says nothing about this row's account.
  const accountsRead = view.status === 'live' && !view.failure;
  const accountsUnread = view.status === 'unavailable' || (view.status === 'live' && !accountsRead);
  const accounts = new Map(
    (accountsRead ? view.pick.references : [])
      .filter(({ reference }) => /^acc_[a-zA-Z0-9_-]{2,64}$/.test(reference))
      .map(({ reference, label }) => [reference, label])
  );
  const selectors = new Map(
    listing?.map(({ selector, label }) => [selector, label])
  );
  const active = running?.find(
    (row) =>
      row.account_reference === rule.account_reference &&
      row.model === rule.model &&
      row.payer_scope === rule.payer_scope &&
      row.mode === rule.mode
  );
  const available =
    models.includes(rule.model) &&
    accounts.has(rule.account_reference) &&
    selectors.has(rule.payer_scope);
  const field = (
    key: 'model' | 'account_reference' | 'payer_scope',
    values: Map<string, string>
  ) => {
    const control = payerId(index, key);
    const errors = problems.get(control) ?? [];
    const label = t(`quota_settings.payer_${key}`);
    // A hand-edited file can hold any value here; it shows as written beside its error.
    const value = payerText(rule[key]);
    return (
      <label className={styles.payerField}>
        {label}
        <select
          id={control}
          aria-invalid={errors.length > 0}
          aria-describedby={errors.length > 0 ? `${control}-error` : undefined}
          className={styles.select}
          value={value}
          onBlur={(event) => {
            // The window losing focus is not leaving the field: it still has the page's focus.
            if (document.activeElement !== event.currentTarget && waiting.includes(control))
              leave(control);
          }}
          onChange={(event) => {
            const next = event.target.value;
            if (next && !values.has(next)) return;
            // A changed tuple never inherits a permission, even after selector loss.
            change({
              ...rule,
              ...off,
              ...(key === 'model' ? { account_reference: '' } : {}),
              [key]: next,
            });
          }}
        >
          <option value="">{t('quota_settings.payer_choose')}</option>
          {value && !values.has(value) && (
            <option value={value} disabled>
              {value}
            </option>
          )}
          {[...values].map(([value, label]) => (
            <option key={value} value={value}>
              {label ? `${label} · ${value}` : value}
            </option>
          ))}
        </select>
        {errors.length > 0 && (
          <span className={styles.fieldError} id={`${control}-error`}>
            {sentences(
              i18n.resolvedLanguage,
              errors.map((error) => problemWords(t, error, value))
            )}
          </span>
        )}
      </label>
    );
  };
  return (
    <section className={styles.payerRow} aria-labelledby={id}>
      <div className={styles.cardHead}>
        <strong id={id}>{t('quota_settings.payer_row', { n: index + 1 })}</strong>
        <button type="button" className={styles.link} onClick={remove}>
          {t('quota_settings.payer_remove', { n: index + 1 })}
        </button>
      </div>
      <div className={styles.payerFields}>
        {field('model', new Map(models.map((model) => [model, ''])))}
        {field('account_reference', accounts)}
        {field('payer_scope', selectors)}
      </div>
      {running && available && (
        <p className={styles.muted}>
          {active?.manual || active?.automatic
            ? t('quota_settings.payer_running', {
                manual: t(active.manual ? 'quota_settings.payer_on' : 'quota_settings.payer_off'),
                automatic: t(
                  active.automatic ? 'quota_settings.payer_on' : 'quota_settings.payer_off'
                ),
              })
            : t('quota_settings.payer_both_off')}
        </p>
      )}
      {listing && rule.payer_scope && !selectors.has(rule.payer_scope) && (
        <p className={styles.warn}>{t('quota_settings.payer_inactive')}</p>
      )}
      {accountsUnread && <p className={styles.warn}>{t('quota_settings.payer_accounts_unread')}</p>}
      {accountsRead &&
        (!accounts.size || (rule.account_reference && !accounts.has(rule.account_reference))) && (
          <p className={styles.warn}>{t('quota_settings.payer_no_account')}</p>
        )}
      <div className={styles.payerFields}>
        {(['manual', 'automatic'] as const).map((key) => (
          <button
            key={key}
            id={`${id}-${key}`}
            type="button"
            className={styles.permission}
            role="switch"
            aria-checked={rule[key] === true}
            aria-describedby="payer-warning"
            disabled={!available && rule[key] !== true}
            onClick={() => change({ ...rule, [key]: rule[key] !== true })}
          >
            {t(`quota_settings.payer_${key}`)}
            <span aria-hidden="true">{permissionText(t, rule[key])}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
