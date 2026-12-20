/**
 * Settings: stage a provider's account order and a requested model's replacement order in a
 * draft, compare the pick it would give with the one running now, and go back, all without
 * writing. What a draft would pick is the plugin's own preview (docs/architecture.md, "Policy
 * operations"); this view ranks nothing itself. Reporting views keep showing what runs.
 */

import { useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { openPluginsPage } from '@/host';
import { useNow } from '@/hooks/useNow';
import type { QuotaPilotPolicyProblem, QuotaPilotSnapshot } from '@/types';
import type { Effective, Target } from '@/types/policy.gen';
import { getTypeLabel } from '@/utils/providers';
import { SECOND_CLOCK } from '@/utils/time/sharedClock';
import { compareProviders } from '../ledgerModel';
import { useQuotaPilotPick } from '../hooks/useQuotaPilotPick';
import { useDraftPick, type DraftPickState, type PolicyEditor } from '../hooks/usePolicyEditor';
import { modelChoice, parseModelChoice, type LedgerPick } from '../pickModel';
import { rankParts, type NameOfRow } from '../pickText';
import * as drafts from '../settingsDraft';
import { failureText, modelName } from '../usageFormat';
import { References } from './QuotaPick';
import {
  fieldId,
  fieldKey,
  LIMIT_FIELDS,
  otherLimitId,
  payerFields,
  payerId,
  payerRules,
  payerText,
  problemsByField,
  problemText,
  rangeText,
  sentences,
} from '../settingsFields';
import { PayerRules } from './QuotaSettingsPayers';
import { PickAnswer } from './QuotaSettingsPick';
import { LimitsSection, NumberField } from './QuotaSettingsLimits';
import { ExportPanel, type ExportKind } from './QuotaSettingsExport';
import { ReviewPanel, SaveStatus } from './QuotaSettingsSave';
import { LocalSection } from './QuotaSettingsLocal';
import { LOCAL_DEFAULTS, type LocalChoices } from '../localExamples';
import type { Running } from '../settingsSave';
import { blockText, labelText, saveStateText, valueText } from '../settingsSaveText';
import styles from './QuotaSettings.module.scss';

/** The providers whose accounts quota-pilot picks, so the only ones an account order names. */
const ORDER_PROVIDERS = ['claude', 'codex'];

/** The transfer mode's control, which the finder and a problem there focus. */
const TRANSFER_ID = 'settings-transfer-mode';
const REMIND = 'transfer.remind_below_percent';

/**
 * The Settings sections: the account and model orders, quota and waiting, or the local tools'
 * examples, which the policy draft holds nothing of.
 */
type SettingsSection = 'routing' | 'limits' | 'local';
const SETTINGS_SECTIONS: readonly SettingsSection[] = ['routing', 'limits', 'local'];

export interface QuotaSettingsProps {
  snapshot: QuotaPilotSnapshot | null;
  editor: PolicyEditor;
  tab: string;
  /** The page's search, which here also finds a setting by its name. */
  search: string;
  onSearch: (text: string) => void;
  /** The requested model edited, `provider|model`; '' for the first one shown. */
  choice: string;
  onChoice: (choice: string) => void;
  /** Opens Usage, from Local tools' Gemini card; absent where there is no Usage to open. */
  onOpenUsage?: () => void;
  /** Injectable for tests; defaults to the real clock. */
  now?: number;
}

/** Every model a provider's accounts registered, as the Ledger's model select lists them. */
const modelsOf = (snapshot: QuotaPilotSnapshot | null) =>
  Object.keys(snapshot?.providers ?? {})
    .filter((provider) => (snapshot?.providers[provider].models.length ?? 0) > 0)
    .sort(compareProviders)
    .map((provider) => ({ provider, models: snapshot!.providers[provider].models }));

/** A replacement list this version only stages, which its card already says. */
const staged = (problem: QuotaPilotPolicyProblem) =>
  problem.code === 'unsupported' && problem.path.startsWith('policy.fallback_map');

/**
 * A setting the finder knows: its section, the id of the control it focuses, its words, and why
 * it cannot be changed here when that is so.
 */
type Finding = {
  key: string;
  section: SettingsSection;
  id: string;
  label: string;
  help: string;
  why: string;
};

/**
 * What runs: the snapshot's policy status, or the schema's when it is a later load on the same
 * boot, such as a save Settings just checked before the next snapshot arrives.
 */
function runningStatus(snapshot: QuotaPilotSnapshot | null, editor: PolicyEditor): Running | null {
  const schema = editor.schema;
  const shown = snapshot?.policy ? { ...snapshot.policy, bootId: snapshot.bootId } : null;
  if (!schema) return shown;
  if (!shown) return { ...schema.active, bootId: schema.bootId };
  return schema.bootId === shown.bootId && schema.active.load > shown.load
    ? { ...schema.active, bootId: schema.bootId }
    : shown;
}

export function QuotaSettings({
  snapshot,
  editor,
  tab,
  search,
  onSearch,
  choice,
  onChoice,
  onOpenUsage = () => {},
  now: nowProp,
}: QuotaSettingsProps) {
  const { t } = useTranslation();
  // Until the first rule, the finder opens this opt-in editor without changing the draft.
  const [showPayers, setShowPayers] = useState(false);
  const [announced, setAnnounced] = useState('');
  const [section, setSection] = useState<SettingsSection>('routing');
  // The local examples' choices: apart from the draft, so no undo, discard or restore reaches them.
  const [local, setLocal] = useState<LocalChoices>(LOCAL_DEFAULTS);
  // The control to focus once the section it is in has drawn.
  const [target, setTarget] = useState<string | null>(null);
  const all = modelsOf(snapshot);
  // The provider filter narrows the models to edit, never where a replacement may go.
  const shown = all.filter((group) => tab === 'all' || group.provider === tab);
  const options = shown.flatMap((group) =>
    group.models.map((model) => modelChoice(group.provider, model))
  );
  const edited = options.includes(choice) ? choice : (options[0] ?? '');
  const chosen = parseModelChoice(edited);
  const ready = editor.status === 'ready' && !!editor.history && !!editor.schema;
  const draft = editor.history?.draft ?? null;
  const shownErrors = (editor.verdict?.errors ?? []).filter((problem) => !staged(problem));
  const byField = draft
    ? problemsByField(shownErrors, draft)
    : new Map<string, QuotaPilotPolicyProblem[]>();
  const payers = editor.schema?.options.claude_extra_usage === true;
  const payerRows = draft ? payerRules(draft) : [];
  const payerProblems = payerRows
    .flatMap((_, i) => payerFields.map((field) => payerId(i, field)))
    .filter((id) => payers && byField.has(id));
  // A problem no field in this view holds is listed by itself.
  const inLimits = (field: string) =>
    LIMIT_FIELDS.includes(field) || field.startsWith('context_lengths:');
  const inTransfer = (field: string) => field.startsWith('transfer.');
  const loose = [...byField.entries()]
    .filter(([field]) => !inLimits(field) && !inTransfer(field) && !payerProblems.includes(field))
    .flatMap(([, problems]) => problems);
  const limitProblems = [...byField.entries()]
    .filter(([field]) => inLimits(field))
    .reduce((sum, [, problems]) => sum + problems.length, 0);

  useLayoutEffect(() => {
    if (!target) return;
    const element = document.getElementById(target);
    element?.focus();
    element?.scrollIntoView?.({ block: 'center' });
    setTarget(null);
  }, [target]);

  /** Focuses a control; the payer editor stays drawn while focus goes to its add button. */
  const focus = (id: string) => {
    if (id === 'settings-payer-add') setShowPayers(true);
    setTarget(id);
  };
  const sectionName = (name: SettingsSection) => t(`quota_settings.section_${name}`);
  /** Opens a section, focuses a control in it and, for a setting found, says where focus went. */
  const goTo = (next: SettingsSection, id: string, label: string) => {
    setSection(next);
    focus(id);
    if (label) setAnnounced(t('quota_settings.find_moved', { label, section: sectionName(next) }));
  };

  // Why no model is there to edit: none registered, or none under the provider filter.
  const noModel =
    all.length === 0
      ? t('quota_settings.why_no_models')
      : t('quota_settings.why_filtered', { provider: getTypeLabel(t, tab) });
  const findings: Finding[] = [
    {
      key: 'account_order',
      section: 'routing',
      id: 'settings-order-method',
      label: t('quota_settings.find_account_order'),
      help: t('quota_settings.order_hint'),
      why: !chosen
        ? noModel
        : !ORDER_PROVIDERS.includes(chosen.provider)
          ? t('quota_settings.why_order_host', { provider: getTypeLabel(t, chosen.provider) })
          : '',
    },
    {
      key: 'fallback_map',
      section: 'routing',
      id: 'settings-steps',
      label: t('quota_settings.find_fallback_map'),
      help: t('quota_settings.find_fallback_map_help'),
      why: !chosen ? noModel : '',
    },
    {
      key: 'transfer remind_below_percent',
      section: 'routing',
      id: TRANSFER_ID,
      label: t('quota_settings.find_transfer'),
      help: t('quota_settings.find_transfer_help'),
      why: '',
    },
    ...(payers
      ? [
          {
            key: 'claude_extra_usage payer_scope account_reference manual automatic standard',
            section: 'routing' as const,
            id: 'settings-payer-add',
            label: t('quota_settings.payer_title'),
            help: t('quota_settings.payer_warning'),
            why: '',
          },
          ...payerRows.flatMap((rule, i) =>
            payerFields.map((field) => ({
              key: payerId(i, field),
              section: 'routing' as const,
              id: payerId(i, field),
              label: `${t(`quota_settings.payer_${field}`)} · ${i + 1}`,
              help: payerText(rule[field]),
              why: '',
            }))
          ),
        ]
      : []),
    ...LIMIT_FIELDS.map((path) => {
      const words = path === 'context_lengths' ? '' : fieldKey(path);
      return {
        key: path,
        section: 'limits' as const,
        id: fieldId(path),
        label: words ? t(words) : t('quota_settings.card_context'),
        help: words ? t(`${words}_help`) : t('quota_settings.context_help'),
        why: !words && !chosen ? noModel : '',
      };
    }),
    ...(
      [
        ['handoffAt', 'local-handoffAt', 'local_handoff', 'local_handoff_help'],
        ['confirmColdAbove', 'local-confirmColdAbove', 'local_confirm', 'local_confirm_help'],
        ['cache_ttl', 'local-cacheTtl', 'local_cache', 'local_cache_help'],
        ['handoff_prompt', 'local-handoffPrompt', 'local_prompt', 'local_prompt_help'],
        ['quota-pool', 'local-pool-floor', 'local_pool', 'local_pool_floor_help'],
        ['codex statusline quota-session', 'local-codex', 'local_codex_find', 'local_codex_help'],
        ['gemini', 'local-gemini', 'local_gemini_find', 'local_gemini_usage'],
      ] as const
    ).map(([key, id, label, help]) => ({
      key,
      section: 'local' as const,
      id,
      label: t(`quota_settings.${label}`),
      help: t(`quota_settings.${help}`),
      why: '',
    })),
  ];
  const query = search.trim().toLowerCase();
  const hits = query
    ? findings.filter((finding) =>
        [finding.label, finding.help, finding.key].some((text) =>
          text.toLowerCase().includes(query)
        )
      )
    : [];

  /** Focuses the first control the plugin turned away, in the order the sections show them. */
  const firstProblem = () => {
    if (byField.has('transfer.mode')) return goTo('routing', TRANSFER_ID, '');
    if (byField.has(REMIND)) return goTo('routing', fieldId(REMIND), '');
    if (payerProblems.length) return goTo('routing', payerProblems[0], '');
    const own = chosen ? `context_lengths:${chosen.model}` : '';
    const field = LIMIT_FIELDS.map((path) => (path === 'context_lengths' ? own : path)).find(
      (path) => path && byField.has(path)
    );
    if (field) return goTo('limits', fieldId(field === own ? 'context_lengths' : field), '');
    const other = [...byField.keys()].find((key) => key.startsWith('context_lengths:'));
    if (other) {
      const model = other.slice('context_lengths:'.length);
      const option = options.find((o) => parseModelChoice(o)?.model === model);
      if (!option) return goTo('limits', otherLimitId(model), '');
      onChoice(option);
      return goTo('limits', fieldId('context_lengths'), '');
    }
    setTarget('settings-problems');
  };

  return (
    <section className={styles.settings} aria-label={t('quota_settings.title')}>
      <SaveStatus
        editor={editor}
        status={runningStatus(snapshot, editor)}
        models={all}
        choice={chosen}
      />
      <SurfaceNote snapshot={snapshot} editor={editor} />
      <div className={styles.sections} role="group" aria-label={t('quota_settings.section_label')}>
        {SETTINGS_SECTIONS.map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={section === name}
            onClick={() => setSection(name)}
          >
            {sectionName(name)}
            {name === 'limits' && limitProblems > 0 && (
              <span className={styles.sectionMark}>
                <span aria-hidden="true">{limitProblems}</span>
                <span className={styles.srOnly}>
                  {t('quota_settings.section_problems', { count: limitProblems })}
                </span>
              </span>
            )}
          </button>
        ))}
      </div>

      {query && (
        <div className={styles.finder} role="group" aria-label={t('quota_settings.find_label')}>
          {hits.length === 0 ? (
            <p className={styles.muted}>
              {t('quota_settings.find_none', { query: search.trim() })}
            </p>
          ) : (
            hits.map((hit) =>
              hit.why || (!ready && hit.section !== 'local') ? (
                <p key={hit.key} className={styles.muted}>
                  {t('quota_settings.find_unavailable', {
                    section: sectionName(hit.section),
                    label: hit.label,
                    why: hit.why || t('quota_settings.loading'),
                  })}
                </p>
              ) : (
                <button
                  key={hit.key}
                  type="button"
                  className={`${styles.link} ${styles.findHit}`}
                  onClick={() => {
                    onSearch('');
                    goTo(hit.section, hit.id, hit.label);
                  }}
                >
                  {t('quota_settings.find_go', {
                    section: sectionName(hit.section),
                    label: hit.label,
                  })}
                </button>
              )
            )
          )}
        </div>
      )}

      {section === 'routing' && (
        <div className={styles.modelRow}>
          <label className={styles.modelLabel} htmlFor="settings-model">
            {t('quota_settings.model_label')}
          </label>
          <select
            id="settings-model"
            className={styles.select}
            value={edited}
            onChange={(event) => onChoice(event.target.value)}
            disabled={options.length === 0}
          >
            {shown.map((group) => (
              <optgroup key={group.provider} label={getTypeLabel(t, group.provider)}>
                {group.models.map((model) => (
                  <option key={model} value={modelChoice(group.provider, model)}>
                    {`${getTypeLabel(t, group.provider)} · ${modelName(model)}`}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
      )}

      {section === 'local' ? (
        // Apart from the draft: usable while it loads, while a save locks it, and on any host.
        <LocalSection models={all} choices={local} onChange={setLocal} onOpenUsage={onOpenUsage} />
      ) : !ready ? (
        <p className={editor.status === 'unavailable' ? styles.failed : styles.muted} role="status">
          {editor.status === 'unavailable'
            ? t('quota_settings.unavailable', {
                why: editor.failure ? failureText(t, editor.failure) : '',
              })
            : t('quota_settings.loading')}
        </p>
      ) : section === 'limits' ? (
        // A save under way locks every control of the draft (usePolicyEditor ignores edits too).
        <fieldset className={styles.lock} disabled={editor.locked}>
          <LimitsSection
            snapshot={snapshot}
            editor={editor}
            choice={edited}
            options={options}
            onChoice={onChoice}
            problems={byField}
            noModel={noModel}
            now={nowProp}
          />
        </fieldset>
      ) : (
        <fieldset className={styles.lock} disabled={editor.locked}>
          {!chosen ? (
            <p className={styles.muted}>
              {all.length === 0 ? t('quota_settings.no_models') : noModel}
            </p>
          ) : (
            <Editor
              key={edited}
              snapshot={snapshot}
              editor={editor}
              provider={chosen.provider}
              model={chosen.model}
              models={all}
              search={search}
              now={nowProp}
              announce={setAnnounced}
            />
          )}
          <TransferCard editor={editor} problems={byField} />
          {payers && (showPayers || payerRows.length > 0) && (
            <PayerRules editor={editor} snapshot={snapshot} focus={focus} problems={byField} />
          )}
        </fieldset>
      )}

      {ready && <ProblemList problems={loose} />}
      {editor.history && (
        <ActionBar
          editor={editor}
          status={runningStatus(snapshot, editor)}
          problems={shownErrors.length}
          onFirstProblem={firstProblem}
        />
      )}
      {/* Always in the page, so a reader hears every move as it happens. */}
      <p className={styles.srOnly} role="status" aria-live="polite">
        {announced}
      </p>
    </section>
  );
}

/** The suffix of a text that names what the draft started from. */
const baseSuffix = (editor: PolicyEditor) => (editor.from === 'active' ? '' : `_${editor.from}`);

/**
 * The earlier fields that run with a value a policy cannot hold, kept as written in the draft
 * until the reader changes it: never rounded, clamped or replaced.
 */
function outOfRange(editor: PolicyEditor) {
  const converted = editor.schema?.active.converted?.policy;
  const draft = editor.history?.draft;
  if (editor.from !== 'legacy' || !converted || !draft || !editor.verdict) return [];
  const at = (policy: Effective, field: string) =>
    field.startsWith('context_lengths:')
      ? policy.context_lengths[field.slice('context_lengths:'.length)]
      : field === 'min_five_hour_left_percent' || field === 'idle_poll_minutes'
        ? policy[field]
        : undefined;
  const fields = editor.verdict.errors.map((error) => drafts.fieldOfProblem(error, draft));
  return [...new Set(fields)]
    .map((field) => ({ field, value: at(draft, field) }))
    .filter(({ field, value }) => value !== undefined && value === at(converted, field))
    .map(({ field, value }) => ({ path: field.replace(':', '.'), value }));
}

/** What runs, who edits it, and what a draft here can and cannot do. */
function SurfaceNote({
  snapshot,
  editor,
}: {
  snapshot: QuotaPilotSnapshot | null;
  editor: PolicyEditor;
}) {
  const { t, i18n } = useTranslation();
  const status = runningStatus(snapshot, editor);
  const mode = status?.mode ?? '';
  const policy = mode === 'policy';
  const host = editor.schema
    ? editor.schema.host
      ? t('quota_settings.host_named', { version: editor.schema.host })
      : t('quota_settings.host_unknown')
    : 'CLIProxyAPI';
  // Whether this page saves here, and why not; never decided by the version.
  const gate = editor.gate;
  const saving = !editor.schema?.save
    ? t('quota_settings.surface_export_only', { host })
    : !gate
      ? t('quota_settings.surface_save_reading', { host })
      : gate.save
        ? t(
            gate.at === 'settings'
              ? 'quota_settings.surface_save_adopt'
              : 'quota_settings.surface_save',
            { host }
          )
        : t('quota_settings.surface_export_reason', {
            host,
            why: blockText(t, gate.why, gate.fields, gate.rule),
          });
  return (
    <div className={styles.surface}>
      <p className={styles.surfaceHead}>
        {policy
          ? t('quota_settings.surface_policy', { digest: status?.digest.slice(0, 8) ?? '' })
          : mode === 'legacy'
            ? t('quota_settings.surface_legacy')
            : mode === 'safe'
              ? t('quota_settings.surface_safe')
              : t('quota_settings.surface_defaults')}
      </p>
      <p className={styles.surfaceBody}>
        {sentences(i18n.resolvedLanguage, [
          t(policy ? 'quota_settings.surface_policy_body' : 'quota_settings.surface_flat_body'),
          policy ? '' : t('quota_settings.surface_adopt'),
        ])}
      </p>
      <p className={styles.surfaceBody}>{saving}</p>
      {status && status.ignoredFields.length > 0 && (
        <div className={styles.surfaceFoot}>
          <p className={styles.warn}>
            {t('quota_settings.mixed', { fields: status.ignoredFields.join(', ') })}
          </p>
          {gate && !gate.save && gate.cleanup && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={editor.locked}
              onClick={editor.cleanup}
            >
              {t('quota_settings.cleanup_open')}
            </button>
          )}
        </div>
      )}
      {mode === 'legacy' &&
        outOfRange(editor).map(({ path, value }) => (
          <p key={path} className={styles.warn}>
            {t('quota_settings.convert_out_of_range', {
              field: labelText(t, path),
              value: valueText(t, path, value, editor.schema?.fields ?? {}, i18n.resolvedLanguage),
              range: rangeText(
                t,
                editor.schema?.fields[
                  path.startsWith('context_lengths.') ? 'context_lengths' : path
                ],
                i18n.resolvedLanguage
              ),
            })}
          </p>
        ))}
      {status?.rejection && (
        <p className={styles.warn}>
          {t('quota_settings.rejected', {
            problem: `${status.rejection.path}: ${status.rejection.code}`,
          })}
        </p>
      )}
      {editor.baseMoved && (
        <p className={styles.warn}>{t(`quota_settings.base_moved${baseSuffix(editor)}`)}</p>
      )}
      <p className={styles.surfaceFoot}>
        <span>{t(`quota_settings.from_${editor.from}`)}</span>
        <button
          type="button"
          className={styles.link}
          onClick={() => openPluginsPage(editor.dirty, t('quota_settings.leave_confirm'))}
        >
          {t('quota_ledger.plugin_settings')}
          <span aria-hidden="true">›</span>
        </button>
      </p>
    </div>
  );
}

interface EditorProps {
  snapshot: QuotaPilotSnapshot | null;
  editor: PolicyEditor;
  provider: string;
  model: string;
  models: { provider: string; models: string[] }[];
  search: string;
  now?: number;
  announce: (text: string) => void;
}

/** Where focus goes once a list's item moved: `list`, the item's place and which arrow. */
type Focus = { list: string; index: number; arrow: 'up' | 'down' } | null;

function Editor({
  snapshot,
  editor,
  provider,
  model,
  models,
  search,
  now: nowProp,
  announce,
}: EditorProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const tick = useNow(nowProp === undefined, SECOND_CLOCK);
  const now = nowProp ?? tick;
  const after = snapshot?.generatedAtMs ?? null;
  const active = useQuotaPilotPick(modelChoice(provider, model), '', after);
  const draftPick = useDraftPick(editor, provider, model, after);
  const root = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<Focus>(null);

  useLayoutEffect(() => {
    if (!focus) return;
    root.current
      ?.querySelector<HTMLButtonElement>(
        `[data-list="${focus.list}"] [data-index="${focus.index}"] [data-arrow="${focus.arrow}"]`
      )
      ?.focus();
    setFocus(null);
  }, [focus]);

  /** Moves a list's item, keeps focus on it and says where it went. */
  const onMove = (list: string, name: string, from: number, to: number, length: number) => {
    setFocus({ list, ...drafts.focusAfterMove(from, to, length) });
    announce(t('quota_settings.moved', { name, position: to + 1, count: length }));
  };

  return (
    <div ref={root} className={styles.editor}>
      {ORDER_PROVIDERS.includes(provider) ? (
        <AccountOrder
          editor={editor}
          provider={provider}
          active={active.status === 'live' ? active.pick : null}
          draftPick={draftPick}
          search={search}
          now={now}
          locale={locale}
          onMove={onMove}
        />
      ) : (
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>
            {t('quota_settings.order_title', { provider: getTypeLabel(t, provider) })}
          </h2>
          <p className={styles.muted}>
            {t('quota_settings.order_host', { provider: getTypeLabel(t, provider) })}
          </p>
        </section>
      )}
      <Replacements
        snapshot={snapshot}
        editor={editor}
        draftPick={draftPick}
        provider={provider}
        model={model}
        models={models}
        search={search}
        onMove={onMove}
      />
    </div>
  );
}

type OnMove = (list: string, name: string, from: number, to: number, length: number) => void;

const matches = (search: string, ...texts: string[]) => {
  const q = search.trim().toLowerCase();
  return q !== '' && texts.some((text) => text.toLowerCase().includes(q));
};

/** How a provider's equally ready accounts rank, and the pick the draft gives. */
function AccountOrder({
  editor,
  provider,
  active,
  draftPick,
  search,
  now,
  locale,
  onMove,
}: {
  editor: PolicyEditor;
  provider: string;
  active: LedgerPick | null;
  draftPick: DraftPickState;
  search: string;
  now: number;
  locale?: string;
  onMove: OnMove;
}) {
  const { t } = useTranslation();
  const draft = editor.history!.draft;
  const order = drafts.orderOf(draft, provider);
  const pick = draftPick.status === 'live' ? draftPick.pick : null;
  // The sign-ins as the model view counts them: their labels and references.
  const signIns = (pick ?? active)?.references ?? [];
  const byReference = new Map(
    signIns.filter((row) => row.reference).map((row) => [row.reference, row])
  );
  const labelOf = (id: string, label = '') =>
    signIns.find((row) => row.id === id)?.label || label || id;
  const name: NameOfRow = (row, id = row?.authId ?? '') => labelOf(id, row?.label);
  const ranked = (pick ?? active)?.order ?? [];
  // A list starts in the order the plugin ranks the accounts now.
  const seed = ranked
    .map((id) => signIns.find((row) => row.id === id)?.reference ?? '')
    .filter(Boolean);
  const listed = order.by === 'listed' ? order.accounts : [];
  const providerName = getTypeLabel(t, provider);
  // A row's deciding facts. The list's own numbers show each place, so a listed row says what it
  // has left and when it resets instead.
  const rowFacts = (id: string) => {
    const row = pick?.rows.get(id)?.row;
    if (!row) return [];
    const params = { ...row.params };
    delete params.listed_position;
    return rankParts(t, { ...row, params }, now, locale);
  };
  // An account matches by its label or its reference, wherever it is shown.
  const referenceOf = (id: string) => signIns.find((row) => row.id === id)?.reference ?? '';
  const unlisted = signIns.filter((row) => !row.reference || !listed.includes(row.reference));
  const matched =
    order.by === 'listed'
      ? listed.filter((reference) =>
          matches(search, byReference.get(reference)?.label ?? '', reference)
        ).length + unlisted.filter((row) => matches(search, row.label, row.reference)).length
      : ranked.filter((id) => matches(search, labelOf(id), referenceOf(id))).length;

  return (
    <section className={styles.card} data-list="accounts">
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle}>
          {t('quota_settings.order_title', { provider: providerName })}
        </h2>
        <select
          id="settings-order-method"
          className={styles.select}
          aria-label={t('quota_settings.order_method_label', { provider: providerName })}
          value={order.by}
          onChange={(event) =>
            editor.change((policy) =>
              drafts.setOrderMethod(
                policy,
                provider,
                event.target.value as drafts.OrderMethod,
                seed
              )
            )
          }
        >
          {drafts.ORDER_METHODS.map((by) => (
            <option
              key={by}
              value={by}
              disabled={by === 'listed' && seed.length === 0 && order.by !== 'listed'}
            >
              {t(`quota_settings.order_${by}`)}
            </option>
          ))}
        </select>
      </div>
      <p className={styles.muted}>{t('quota_settings.order_hint')}</p>
      {search.trim() && (
        <p className={styles.muted} role="status">
          {t('quota_settings.search_kept', { count: matched })}
        </p>
      )}

      {order.by === 'listed' ? (
        <>
          <OrderedList
            items={listed.map((reference) => {
              const row = byReference.get(reference);
              return {
                key: reference,
                name: row ? row.label : t('quota_settings.unknown_account'),
                detail: row
                  ? rowFacts(row.id)
                  : [t('quota_settings.unknown_reference', { reference })],
                warn: !row,
                match: matches(search, row?.label ?? '', reference),
              };
            })}
            onMove={(from, to, item) => {
              editor.change((policy) => drafts.moveListed(policy, provider, from, to));
              onMove('accounts', item, from, to, listed.length);
            }}
            onRemove={
              listed.length > 1
                ? (index) => editor.change((policy) => drafts.removeListed(policy, provider, index))
                : undefined
            }
          />
          {unlisted.map((row) => (
            <div
              key={row.id}
              className={styles.aside}
              data-match={matches(search, row.label, row.reference) || undefined}
            >
              <span className={styles.itemName}>{row.label}</span>
              <span className={styles.itemDetail}>
                {row.reference ? t('quota_settings.unlisted') : t('quota_settings.unverified')}
              </span>
              {row.reference && (
                <button
                  type="button"
                  className={styles.link}
                  onClick={() =>
                    editor.change((policy) => drafts.addListed(policy, provider, row.reference))
                  }
                >
                  {t('quota_settings.add_to_list', { name: row.label })}
                </button>
              )}
            </div>
          ))}
        </>
      ) : (
        <ol className={styles.readOnly}>
          {ranked.map((id, index) => (
            <li key={id} data-match={matches(search, labelOf(id), referenceOf(id)) || undefined}>
              <span className={styles.num}>{index + 1}</span>
              <span className={styles.itemName}>{labelOf(id)}</span>
              <Detail parts={rowFacts(id)} />
            </li>
          ))}
        </ol>
      )}

      {pick && pick.references.length > 0 && <References pick={pick} nameOf={labelOf} />}
      <PickAnswer
        draftPick={draftPick}
        active={active}
        dirty={editor.dirty}
        fromDefaults={editor.from === 'defaults'}
        name={name}
        now={now}
        locale={locale}
      />
    </section>
  );
}

/**
 * The replacement orders the draft holds for a Google product, which quota-pilot only observes:
 * kept as written and never run, since nothing proves its tools and conversation carry over.
 * Nothing when the draft holds none, or is not read yet.
 */
export function ObservedRules({ editor, provider }: { editor: PolicyEditor; provider: string }) {
  const { t } = useTranslation();
  const draft = editor.history?.draft;
  const rules = draft ? drafts.observedRules(draft, provider) : [];
  if (rules.length === 0) return null;
  const name = getTypeLabel(t, provider);
  return (
    <section className={styles.card} aria-labelledby="observed-rules-title">
      <h2 className={styles.cardTitle} id="observed-rules-title">
        {t('quota_settings.observed_rules_title', { provider: name })}
      </h2>
      <div className={styles.answer}>
        <p className={styles.answerWhy}>{t('quota_settings.observed_rules_why')}</p>
        <p className={styles.answerLabel}>{t('quota_settings.observed_rules_kept')}</p>
        <ul className={styles.explain}>
          {rules.map(([source, steps]) => (
            <li key={source}>
              <code>{source}</code>
              {' → '}
              {steps.length > 0
                ? steps
                    .map((step) =>
                      t('quota_settings.observed_rules_step', {
                        model: step.model,
                        provider: getTypeLabel(t, step.provider),
                      })
                    )
                    .join(', ')
                : t('quota_settings.observed_rules_none')}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/** A step on another provider by the preview's reason code: why it never switches on its own. */
const CROSSING_TEXT: Record<string, string> = {
  crossing_inactive: 'quota_settings.step_crossing',
  crossing_unverified: 'quota_settings.step_unverified',
  legacy_alert: 'quota_settings.step_legacy_alert',
  transfer_manual: 'quota_settings.step_transfer_manual',
  transfer_off: 'quota_settings.step_transfer_off',
};

/** Which model replaces the edited one when it is used up, staged as a list of its own. */
function Replacements({
  snapshot,
  editor,
  draftPick,
  provider,
  model,
  models,
  search,
  onMove,
}: {
  snapshot: QuotaPilotSnapshot | null;
  editor: PolicyEditor;
  draftPick: DraftPickState;
  provider: string;
  model: string;
  models: { provider: string; models: string[] }[];
  search: string;
  onMove: OnMove;
}) {
  const { t, i18n } = useTranslation();
  const [example, setExample] = useState(false);
  const draft = editor.history!.draft;
  const base = editor.history!.base;
  const rule = drafts.ruleFor(draft, provider, model);
  const before = drafts.ruleFor(base, provider, model);
  const own = modelName(model);
  const runs = editor.schema?.options.fallback_map === true;
  const registered = (target: Pick<Target, 'provider' | 'model'>) =>
    snapshot?.providers[target.provider]?.models.includes(target.model) ?? false;
  const providerModels = models.find((group) => group.provider === provider)?.models ?? [];
  const shared =
    rule.kind === 'inherited'
      ? drafts.modelsUnder(draft, rule.key, provider, providerModels).filter((m) => m !== model)
      : [];
  // Automatic routes from the model that the draft would stop: under a running policy, those whose
  // target its order no longer runs automatically; otherwise every one, since a policy suspends
  // routes it did not start. Sessions switched by hand keep their route.
  const policy = runningStatus(snapshot, editor)?.mode === 'policy';
  const automatic = (target: string) =>
    rule.steps.some(
      (step) => step.mode === 'auto' && step.provider === provider && step.model === target
    );
  const routes = (snapshot?.providers[provider]?.fallbacks ?? [])
    .filter((fallback) => fallback.from === model && !(policy && automatic(fallback.model)))
    .reduce((sum, fallback) => sum + fallback.sessions, 0);
  const offer = drafts.exampleFor(provider, model);
  const set = (next: (policy: Effective) => Effective) => editor.change(next);
  // Why a step on another provider stays inactive, as the plugin's preview says; none until it does.
  const previewed = draftPick.status === 'live' ? draftPick.steps : [];
  const crossing = (step: Pick<Target, 'provider' | 'model'>) =>
    previewed.find((p) => p.provider === step.provider && p.model === step.model)?.reasonCode ?? '';
  const stepText = (step: Target, index: number, count: number) => {
    const name = modelName(step.model);
    if (step.provider !== provider)
      return t(CROSSING_TEXT[crossing(step)] ?? 'quota_settings.step_other_provider', {
        model: name,
      });
    const parts = [
      t(step.mode === 'auto' ? 'quota_settings.step_auto' : 'quota_settings.step_ask', {
        model: name,
      }),
      index + 1 < count ? t('quota_settings.step_next') : t('quota_settings.step_last'),
    ];
    if (!registered(step)) parts.push(t('quota_settings.step_unregistered', { model: name }));
    if (!runs) parts.push(t('quota_settings.step_not_run'));
    return sentences(i18n.resolvedLanguage, parts);
  };
  const chosen = new Set(rule.steps.map((step) => `${step.provider}:${step.model}`));
  const changed =
    before.key !== rule.key || JSON.stringify(before.steps) !== JSON.stringify(rule.steps);
  const suspended = routes > 0;
  const ruleText =
    rule.kind === 'exact'
      ? rule.steps.length > 0
        ? t('quota_settings.rule_own', { model: own })
        : t('quota_settings.rule_empty', { model: own })
      : rule.kind === 'inherited'
        ? t('quota_settings.rule_inherited', { pattern: rule.key })
        : t('quota_settings.rule_none', { model: own });

  return (
    <section className={styles.card} data-list="steps">
      <h2 className={styles.cardTitle} id="settings-steps" tabIndex={-1}>
        {t('quota_settings.steps_title', { model: own })}
      </h2>
      <p className={styles.muted}>{t('quota_settings.steps_hint', { model: own })}</p>
      <div className={styles.ruleRow}>
        <span className={styles.ruleText}>{ruleText}</span>
        {rule.kind === 'inherited' && (
          <button
            type="button"
            className={styles.link}
            onClick={() => set((p) => drafts.ownSteps(p, provider, model))}
          >
            {t('quota_settings.rule_make_own', { model: own })}
          </button>
        )}
        {rule.kind === 'exact' && (
          <button
            type="button"
            className={styles.link}
            onClick={() => set((p) => drafts.inheritSteps(p, provider, model))}
          >
            {t('quota_settings.rule_inherit')}
          </button>
        )}
      </div>
      {shared.length > 0 && (
        <p className={styles.muted}>
          {t('quota_settings.rule_shared', {
            pattern: rule.key,
            models: shared.map(modelName).join(', '),
          })}
        </p>
      )}

      {rule.steps.length > 0 && (
        <OrderedList
          editable={rule.kind === 'exact'}
          items={rule.steps.map((step, index) => ({
            key: `${step.provider}:${step.model}`,
            name: modelName(step.model),
            meta: getTypeLabel(t, step.provider),
            // The box below explains every step; a row repeats only why one is skipped.
            detail:
              step.provider !== provider || !registered(step)
                ? [stepText(step, index, rule.steps.length)]
                : [],
            inactive: step.provider !== provider && crossing(step) !== 'legacy_alert',
            match: matches(search, step.model, modelName(step.model)),
            control:
              step.provider === provider && rule.kind === 'exact' ? (
                <select
                  className={styles.smallSelect}
                  aria-label={t('quota_settings.step_mode_label', { model: modelName(step.model) })}
                  value={step.mode}
                  onChange={(event) =>
                    set((p) =>
                      drafts.setStepMode(
                        p,
                        provider,
                        model,
                        index,
                        event.target.value as Target['mode']
                      )
                    )
                  }
                >
                  <option value="auto">{t('quota_settings.mode_auto')}</option>
                  <option value="ask">{t('quota_settings.mode_ask')}</option>
                </select>
              ) : (
                <span className={styles.itemMeta}>{t(`quota_settings.mode_${step.mode}`)}</span>
              ),
          }))}
          onMove={(from, to, item) => {
            set((p) => drafts.moveStep(p, provider, model, from, to));
            onMove('steps', item, from, to, rule.steps.length);
          }}
          onRemove={(index) => set((p) => drafts.removeStep(p, provider, model, index))}
        />
      )}

      <div className={styles.stepActions}>
        {rule.kind !== 'inherited' && (
          <select
            className={styles.select}
            aria-label={t('quota_settings.add_label', { model: own })}
            value=""
            onChange={(event) => {
              const [to, ...rest] = event.target.value.split(':');
              if (to)
                set((p) =>
                  drafts.addStep(p, provider, model, { provider: to, model: rest.join(':') })
                );
            }}
          >
            <option value="">{t('quota_settings.add_placeholder')}</option>
            {models.map((group) => (
              <optgroup key={group.provider} label={getTypeLabel(t, group.provider)}>
                {group.models
                  .filter((m) => !(group.provider === provider && m === model))
                  .filter((m) => !chosen.has(`${group.provider}:${m}`))
                  .map((m) => (
                    <option key={m} value={`${group.provider}:${m}`}>
                      {`${getTypeLabel(t, group.provider)} · ${modelName(m)}`}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        )}
        {offer && (
          <button
            type="button"
            className={styles.link}
            aria-expanded={example}
            onClick={() => setExample(!example)}
          >
            {t(`quota_settings.example_${offer.name}`)}
          </button>
        )}
        {(rule.steps.length > 0 || rule.kind !== 'exact') && (
          <button
            type="button"
            className={styles.link}
            onClick={() => set((p) => drafts.noReplacement(p, provider, model))}
          >
            {t('quota_settings.rule_set_empty')}
          </button>
        )}
      </div>

      {example && offer && (
        <div
          className={styles.example}
          role="group"
          aria-label={t(`quota_settings.example_${offer.name}`)}
        >
          <p className={styles.answerLabel}>{t('quota_settings.example_effect', { model: own })}</p>
          <ol className={styles.explain}>
            {offer.steps.map((step, index) => (
              <li key={step.model}>{stepText(step, index, offer.steps.length)}</li>
            ))}
          </ol>
          <p className={styles.muted}>{t('quota_settings.example_scope', { model: own })}</p>
          <div className={styles.buttons}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                set((p) => drafts.applyExample(p, provider, model));
                setExample(false);
              }}
            >
              {t('quota_settings.example_apply')}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setExample(false)}
            >
              {t('quota_settings.cancel')}
            </button>
          </div>
        </div>
      )}

      {(rule.steps.length > 0 || changed || suspended) && (
        <div className={styles.answer}>
          {rule.steps.length > 0 && (
            <ol className={styles.explain}>
              {rule.steps.map((step, index) => (
                <li key={`${step.provider}:${step.model}`}>
                  {stepText(step, index, rule.steps.length)}
                </li>
              ))}
            </ol>
          )}
          {changed && (
            <p className={styles.muted}>
              {t(`quota_settings.steps_changed${baseSuffix(editor)}`, { model: own })}
            </p>
          )}
          {suspended && (
            <p className={styles.rest}>
              {t(policy ? 'quota_settings.routes_ending' : 'quota_settings.routes_suspended', {
                count: routes,
                model: own,
              })}
            </p>
          )}
        </div>
      )}
      <details className={styles.more}>
        <summary>{t('quota_settings.manual_title')}</summary>
        <p>{t('quota_settings.manual_body', { model: own })}</p>
        <p>{t('quota_settings.header_turns')}</p>
      </details>
    </section>
  );
}

/**
 * How a session may reach another provider, for every model: the band's alert and switch menu,
 * the menu alone, or neither. Only Ask when used up takes a reminder, which this version stages.
 */
function TransferCard({
  editor,
  problems,
}: {
  editor: PolicyEditor;
  problems: Map<string, QuotaPilotPolicyProblem[]>;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const transfer = editor.history!.draft.transfer;
  const field = editor.schema?.fields[REMIND];
  const modeProblems = problems.get('transfer.mode') ?? [];
  const remindProblems = problems.get(REMIND) ?? [];
  return (
    <section className={styles.card} aria-labelledby="settings-transfer-title">
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle} id="settings-transfer-title">
          {t('quota_settings.transfer_title')}
        </h2>
        <select
          id={TRANSFER_ID}
          className={styles.select}
          aria-label={t('quota_settings.transfer_title')}
          aria-describedby="settings-transfer-help"
          aria-invalid={modeProblems.length > 0 || undefined}
          value={transfer.mode}
          onChange={(event) =>
            editor.change((policy) =>
              drafts.setTransferMode(
                policy,
                event.target.value as (typeof drafts.TRANSFER_MODES)[number]
              )
            )
          }
        >
          {drafts.TRANSFER_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {t(`quota_settings.transfer_${mode}`)}
            </option>
          ))}
        </select>
      </div>
      {modeProblems.length > 0 && (
        <p className={styles.fieldError}>
          {modeProblems
            .map((problem) => problemText(t, problem, transfer.mode, undefined, { max: 0 }, locale))
            .join(' ')}
        </p>
      )}
      <p className={styles.ruleText}>{t('quota_settings.transfer_scope')}</p>
      <p className={styles.muted} id="settings-transfer-help">
        {sentences(locale, [
          t('quota_settings.transfer_help'),
          transfer.mode === 'off' ? t('quota_settings.transfer_old_band') : '',
        ])}
      </p>
      {(transfer.mode === 'suggest' || transfer.remind_below_percent !== 0) && (
        <NumberField
          path={REMIND}
          id={fieldId(REMIND)}
          label={t(fieldKey(REMIND))}
          help={t(`${fieldKey(REMIND)}_help`)}
          value={transfer.remind_below_percent}
          field={field}
          off={field?.min === 0 ? t(`${fieldKey(REMIND)}_off`) : ''}
          notes={[]}
          problems={remindProblems}
          maxRest={null}
          onChange={(value) => editor.change((policy) => drafts.setValue(policy, REMIND, value))}
        />
      )}
    </section>
  );
}

/** A row's facts, each part on its own line, so none wraps on a '·' between them. */
function Detail({ parts, warn }: { parts: string[]; warn?: boolean }) {
  if (parts.length === 0) return null;
  return (
    <span className={warn ? styles.itemWarn : styles.itemDetail}>
      {parts.map((part) => (
        <span key={part} className={styles.detailPart}>
          {part}
        </span>
      ))}
    </span>
  );
}

interface Item {
  key: string;
  name: string;
  meta?: string;
  detail: string[];
  warn?: boolean;
  inactive?: boolean;
  match?: boolean;
  control?: ReactNode;
}

/**
 * A list the user orders: drag an item by its handle, or press its arrows, which do the same.
 * Each arrow names its item and direction. Read-only when not `editable`.
 */
function OrderedList({
  items,
  editable = true,
  onMove,
  onRemove,
}: {
  items: Item[];
  editable?: boolean;
  onMove: (from: number, to: number, name: string) => void;
  onRemove?: (index: number) => void;
}) {
  const { t } = useTranslation();
  const [dragged, setDragged] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const drop = (event: DragEvent, to: number) => {
    event.preventDefault();
    if (dragged !== null && dragged !== to) onMove(dragged, to, items[dragged].name);
    setDragged(null);
    setOver(null);
  };
  return (
    <ol className={styles.list}>
      {items.map((item, index) => (
        <li
          key={item.key}
          className={styles.item}
          data-index={index}
          data-over={over === index || undefined}
          data-match={item.match || undefined}
          data-inactive={item.inactive || undefined}
          onDragOver={
            editable
              ? (event) => {
                  event.preventDefault();
                  setOver(index);
                }
              : undefined
          }
          onDragLeave={editable ? () => setOver(null) : undefined}
          onDrop={editable ? (event) => drop(event, index) : undefined}
        >
          {editable ? (
            <span
              className={styles.handle}
              draggable
              aria-hidden="true"
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', item.key);
                setDragged(index);
              }}
              onDragEnd={() => {
                setDragged(null);
                setOver(null);
              }}
            >
              ⠿
            </span>
          ) : (
            <span className={styles.handle} aria-hidden="true" />
          )}
          <span className={styles.num}>{index + 1}</span>
          <span className={styles.itemMain}>
            <span className={styles.itemName}>
              {item.name}
              {item.meta && <span className={styles.itemMeta}>{item.meta}</span>}
            </span>
            <Detail parts={item.detail} warn={item.warn} />
          </span>
          <span className={styles.itemActions}>
            {item.control}
            {editable && onRemove && (
              <button
                type="button"
                className={styles.remove}
                aria-label={t('quota_settings.remove_label', { name: item.name })}
                onClick={() => onRemove(index)}
              >
                {t('quota_settings.remove')}
              </button>
            )}
            {editable && (
              <>
                <button
                  type="button"
                  className={styles.arrow}
                  data-arrow="up"
                  disabled={index === 0}
                  aria-label={t('quota_settings.move_up', { name: item.name })}
                  onClick={() => onMove(index, index - 1, item.name)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className={styles.arrow}
                  data-arrow="down"
                  disabled={index === items.length - 1}
                  aria-label={t('quota_settings.move_down', { name: item.name })}
                  onClick={() => onMove(index, index + 1, item.name)}
                >
                  ↓
                </button>
              </>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** The plugin's problems with the draft that no field here holds, by path and code. */
function ProblemList({ problems }: { problems: QuotaPilotPolicyProblem[] }) {
  const { t } = useTranslation();
  if (problems.length === 0) return null;
  return (
    <div className={styles.problems} id="settings-problems" tabIndex={-1} role="status">
      {problems.map((problem) => (
        <p key={`${problem.path}|${problem.code}`} className={styles.warn}>
          {t('quota_settings.problem', { path: problem.path, code: problem.code })}
        </p>
      ))}
    </div>
  );
}

/**
 * Undo, discard and restore, in the draft only, and the two exports; nothing here writes. There is
 * no save: the page has not verified a guarded write and its activation (docs/adr/0013).
 */
function ActionBar({
  editor,
  status,
  problems,
  onFirstProblem,
}: {
  editor: PolicyEditor;
  status: Running | null;
  /** How many problems the plugin found with the draft, a staged list's left out. */
  problems: number;
  onFirstProblem: () => void;
}) {
  const { t } = useTranslation();
  // At most one of restore's confirmation and an export is open below the bar.
  const [open, setOpen] = useState<ExportKind | 'restore' | null>(null);
  const confirming = open === 'restore';
  const confirm = useRef<HTMLButtonElement>(null);
  const restore = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (confirming) confirm.current?.focus();
  }, [confirming]);
  const history = editor.history!;
  const invalid = problems > 0;
  const locked = editor.locked;
  const reviewing = editor.save.phase === 'review';
  const reviewButton = useRef<HTMLButtonElement>(null);
  const wasReviewing = useRef(reviewing);
  // Leaving the confirmation without saving returns focus to the button that opened it.
  useLayoutEffect(() => {
    if (wasReviewing.current && editor.save.phase === 'idle') reviewButton.current?.focus();
    wasReviewing.current = reviewing;
  }, [reviewing, editor.save.phase]);
  const gate = editor.gate;
  const canSave = gate?.save === true;
  const draftState = invalid
    ? t('quota_settings.state_invalid')
    : editor.dirty
      ? t('quota_settings.state_dirty')
      : t(`quota_settings.state_clean${baseSuffix(editor)}`);
  const stateText =
    saveStateText(t, editor.save, status) ||
    (canSave ? draftState : t('quota_settings.state_export_only', { state: draftState }));
  const exportButton = (kind: ExportKind) => (
    <button
      type="button"
      className={styles.link}
      aria-expanded={open === kind}
      onClick={(event) => {
        opener.current = event.currentTarget;
        setOpen(kind);
      }}
    >
      {t(kind === 'backup' ? 'quota_settings.export_backup' : 'quota_settings.export_draft')}
    </button>
  );
  return (
    <div className={styles.bar} data-dirty={editor.dirty || undefined}>
      <div className={styles.barStart}>
        <button
          ref={restore}
          type="button"
          className={styles.link}
          disabled={locked}
          onClick={() => setOpen('restore')}
        >
          {t('quota_settings.restore')}
        </button>
        <button
          type="button"
          className={styles.link}
          disabled={locked || history.past.length === 0}
          onClick={editor.undo}
        >
          {t('quota_settings.undo')}
        </button>
        {exportButton('backup')}
        {exportButton('draft')}
      </div>
      <div className={styles.barEnd}>
        <span className={styles.state} role="status">
          {stateText}
        </span>
        {invalid && (
          <button type="button" className={styles.link} onClick={onFirstProblem}>
            {problems === 1
              ? t('quota_settings.first_problem_single')
              : t('quota_settings.first_problem', { count: problems })}
          </button>
        )}
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={locked || !editor.dirty}
          onClick={editor.discard}
        >
          {t('quota_settings.discard')}
        </button>
        {canSave && (
          <button
            ref={reviewButton}
            type="button"
            className="btn btn-primary btn-sm"
            // A first policy may adopt the draft as it is; a policy already there needs a change.
            disabled={locked || invalid || (!editor.dirty && gate.at === 'policy')}
            onClick={() => {
              setOpen(null);
              editor.review();
            }}
          >
            {t('quota_settings.save_review')}
          </button>
        )}
      </div>
      {reviewing && <ReviewPanel editor={editor} />}
      {confirming && !locked && (
        <div className={styles.confirm} role="group" aria-label={t('quota_settings.restore')}>
          <p>{t('quota_settings.restore_body')}</p>
          <div className={styles.buttons}>
            <button
              ref={confirm}
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                editor.restoreDefaults();
                setOpen(null);
                restore.current?.focus();
              }}
            >
              {t('quota_settings.restore_apply')}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setOpen(null);
                restore.current?.focus();
              }}
            >
              {t('quota_settings.cancel')}
            </button>
          </div>
        </div>
      )}
      {(open === 'backup' || open === 'draft') && !reviewing && (
        <ExportPanel
          kind={open}
          editor={editor}
          status={status}
          onClose={() => {
            setOpen(null);
            opener.current?.focus();
          }}
        />
      )}
    </div>
  );
}
