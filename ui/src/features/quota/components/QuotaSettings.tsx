/** Edit a policy, preview the plugin's decisions and save through the host. */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useNow } from '@/hooks/useNow';
import type { QuotaPilotPolicyProblem, QuotaPilotSnapshot } from '@/types';
import type { Effective, Target } from '@/types/policy.gen';
import { getTypeLabel } from '@/utils/providers';
import { SECOND_CLOCK } from '@/utils/time/sharedClock';
import { compareProviders, observedQuota, usageOnlyNote } from '../ledgerModel';
import { useQuotaPilotPick, type QuotaPilotPickState } from '../hooks/useQuotaPilotPick';
import { useDraftPick, type DraftPickState, type PolicyEditor } from '../hooks/usePolicyEditor';
import { inPickOrder, modelChoice, parseModelChoice, previewedSession } from '../pickModel';
import { fallbackSource, rankParts, sessionOption, type NameOfRow } from '../pickText';
import { usePayerSelectors } from '../hooks/usePayerSelectors';
import { keepInPlace } from '../keepInPlace';
import { searchText } from '../searchText';
import { settingsNotice } from '../settingsNotice';
import * as drafts from '../settingsDraft';
import { failureText, formatPercent, modelName } from '../usageFormat';
import { References } from './QuotaPick';
import {
  amount,
  emptyPayerFields,
  fieldId,
  fieldKey,
  LIMIT_FIELDS,
  listNames,
  otherLimitId,
  payerFields,
  payerId,
  payerRules,
  payerText,
  problemLine,
  problemPlace,
  permissionText,
  problemsByField,
  problemText,
  shownProblems,
  unnamedAccount,
} from '../settingsFields';
import { PayerRules } from './QuotaSettingsPayers';
import { PickAnswer } from './QuotaSettingsPick';
import { LimitsSection, NumberField } from './QuotaSettingsLimits';
import { LocalSection } from './QuotaSettingsLocal';
import { LOCAL_DEFAULTS, type LocalChoices } from '../localExamples';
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
  focusPermissions?: boolean;
  snapshot: QuotaPilotSnapshot | null;
  snapshotStatus?: 'loading' | 'unavailable' | 'live';
  editor: PolicyEditor;
  tab: string;
  /** The page's search, which here also finds a setting by its name. */
  search: string;
  onSearch: (text: string) => void;
  /** The requested model edited, `provider|model`; '' for the first one shown. */
  choice: string;
  onChoice: (choice: string) => void;
  /** Opens Usage, from Local tools' Gemini card; absent where there is no Usage to open. */
  onOpenUsage?: (provider: string) => void;
  /** Injectable for tests; defaults to the real clock. */
  now?: number;
}

/** Every model a provider's accounts registered, as the Ledger's model select lists them. */
const modelsOf = (snapshot: QuotaPilotSnapshot | null) =>
  Object.keys(snapshot?.providers ?? {})
    .filter((provider) => (snapshot?.providers[provider].models.length ?? 0) > 0)
    .sort(compareProviders)
    .map((provider) => ({ provider, models: snapshot!.providers[provider].models }));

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

export function QuotaSettings({
  focusPermissions = false,
  snapshot,
  snapshotStatus,
  editor,
  tab,
  search,
  onSearch,
  choice,
  onChoice,
  onOpenUsage = () => {},
  now: nowProp,
}: QuotaSettingsProps) {
  const { t, i18n } = useTranslation();
  // Until the first rule, the finder opens this opt-in editor without changing the draft.
  const [showPayers, setShowPayers] = useState(false);
  const clock = useNow(nowProp === undefined, SECOND_CLOCK);
  const [selectedSession, setSession] = useState('');
  const [announced, setAnnounced] = useState('');
  const [section, setSection] = useState<SettingsSection>('routing');
  const sectionButton = useRef<HTMLButtonElement>(null);
  // The local examples' choices: apart from the draft, so no undo, discard or restore reaches them.
  const [local, setLocal] = useState<LocalChoices>(LOCAL_DEFAULTS);
  // The control to focus once the section it is in has drawn.
  const [target, setTarget] = useState<string | null>(
    focusPermissions ? 'settings-payer-add' : null
  );
  const all = modelsOf(snapshot);
  // The provider filter narrows the models to edit, never where a replacement may go.
  const shown = all.filter((group) => tab === 'all' || group.provider === tab);
  const options = shown.flatMap((group) =>
    group.models.map((model) => modelChoice(group.provider, model))
  );
  const edited = options.includes(choice) ? choice : (options[0] ?? '');
  const chosen = parseModelChoice(edited);
  const sessions = (snapshot?.sessions ?? []).filter(
    (item) => item.provider === chosen?.provider && item.authLabel
  );
  const session = previewedSession(sessions, edited, selectedSession);
  const ready = editor.status === 'ready' && !!editor.history && !!editor.schema;
  const draft = editor.history?.draft ?? null;
  const errors = editor.verdict?.errors ?? [];
  const shownErrors =
    !errors.length && editor.save.phase === 'rejected' ? [editor.save.problem] : errors;
  const allProblems = draft
    ? problemsByField(shownErrors, draft)
    : new Map<string, QuotaPilotPolicyProblem[]>();
  const byField = draft ? shownProblems(allProblems, draft, editor.waiting) : allProblems;
  const payers = editor.schema?.options.claude_extra_usage === true;
  const reminders = editor.schema?.options[REMIND] === true;
  const payerRows = draft ? payerRules(draft) : [];
  const ruleWarnings = (editor.verdict?.warnings ?? []).filter(
    (warning) => warning.path.startsWith('policy.fallback_map[')
  );
  const payerIds = payers
    ? payerRows.flatMap((_, i) => payerFields.map((field) => payerId(i, field)))
    : [];
  // An empty field of a rule stands in the way of a save. Save then says which ones.
  const unfinished = !!draft && emptyPayerFields(draft).some((id) => allProblems.has(id));
  // A problem no field in this view holds is listed by itself.
  const inLimits = (field: string) =>
    LIMIT_FIELDS.includes(field) || field.startsWith('context_lengths:');
  const inTransfer = (field: string) => field.startsWith('transfer.');
  const loose = [...byField.entries()]
    .filter(([field]) => !inLimits(field) && !inTransfer(field) && !payerIds.includes(field))
    .flatMap(([, problems]) => problems);
  const limitProblems = [...byField.entries()]
    .filter(([field]) => inLimits(field))
    .reduce((sum, [, problems]) => sum + problems.length, 0);

  // The cards above a control load after it, and would push it off the screen.
  const settled = useRef(() => {});
  useEffect(() => () => settled.current(), []);
  useLayoutEffect(() => {
    if (!target || !ready) return;
    settled.current();
    const element = document.getElementById(target);
    const root = document.getElementById('root');
    element?.focus();
    const place = () => {
      if (document.activeElement === element) element?.scrollIntoView?.({ block: 'center' });
    };
    if (root) settled.current = keepInPlace(root, place, 5000);
    else place();
    setTarget(null);
  }, [target, ready]);

  /** Focuses a control; the payer editor stays drawn while focus goes to its add button. */
  const focus = (id: string) => {
    if (id === 'settings-payer-add') setShowPayers(true);
    setTarget(id);
  };
  const sectionName = (name: SettingsSection) => t(`quota_settings.section_${name}`);
  /** Opens a section, focuses a control in it and, for a setting found, says where focus went. */
  const goTo = (next: SettingsSection, id: string, label: string) => {
    if (next === 'local') {
      const client = id.startsWith('local-pool') ? 'pool' : id.startsWith('local-codex')
        ? 'codex' : id.startsWith('local-gemini') ? 'gemini' : 'claude';
      setLocal((previous) => ({ ...previous, client }));
    }
    setSection(next);
    focus(id);
    if (label) setAnnounced(t('quota_settings.find_moved', { label, section: sectionName(next) }));
  };

  // Why no model is there to edit: none registered, or none under the provider filter.
  const noModel =
    snapshotStatus === 'loading' ? t('quota_ledger.source_loading') :
    snapshotStatus === 'unavailable' ? t('quota_ledger.source_unavailable') :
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
      key: reminders ? 'transfer remind_below_percent' : 'transfer',
      section: 'routing',
      id: TRANSFER_ID,
      label: t(reminders ? 'quota_settings.find_transfer' : 'quota_settings.transfer_title'),
      help: t(reminders ? 'quota_settings.find_transfer_help' : 'quota_settings.transfer_scope'),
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
        ['gemini', 'local-gemini-env', 'local_gemini_find', 'local_gemini_usage'],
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
  const query = searchText(search);
  const hits = query
    ? findings.filter((finding) =>
        [finding.label, finding.help, finding.key].some((text) => searchText(text).includes(query))
      )
    : [];

  /** Focuses the first control the plugin turned away, in the order the sections show them. */
  const firstProblem = (problems: typeof byField) => {
    const order = [...problems.values()]
      .flat()
      .find((problem) => problem.path.startsWith('policy.account_order'));
    if (order && chosen) {
      const index = Number(/\[(\d+)\]/.exec(order.path)?.[1]);
      const provider = Object.keys(draft!.account_order)[index];
      const option = options.find((item) => parseModelChoice(item)?.provider === provider);
      if (option && ORDER_PROVIDERS.includes(provider)) {
        onChoice(option);
        return goTo('routing', 'settings-order-method', '');
      }
    }
    if (problems.has('transfer.mode')) return goTo('routing', TRANSFER_ID, '');
    if (problems.has(REMIND)) return goTo('routing', fieldId(REMIND), '');
    const payer = payerIds.find((id) => problems.has(id));
    if (payer) return goTo('routing', payer, '');
    const own = chosen ? `context_lengths:${chosen.model}` : '';
    const field = LIMIT_FIELDS.map((path) => (path === 'context_lengths' ? own : path)).find(
      (path) => path && problems.has(path)
    );
    if (field) return goTo('limits', fieldId(field === own ? 'context_lengths' : field), '');
    const other = [...problems.keys()].find((key) => key.startsWith('context_lengths:'));
    if (other) {
      const model = other.slice('context_lengths:'.length);
      const option = options.find((o) => parseModelChoice(o)?.model === model);
      if (!option) return goTo('limits', otherLimitId(model), '');
      onChoice(option);
      return goTo('limits', fieldId('context_lengths'), '');
    }
    setTarget(
      document.getElementById('settings-problems') ? 'settings-problems' : 'settings-result'
    );
  };

  return (
    <section className={styles.settings} aria-label={t('quota_settings.title')}>
      {ready &&
        !editor.failure &&
        editor.save.phase !== 'other_server' &&
        editor.schema?.active.effective && (
          <p className={styles.summary}>
            {t('quota_settings.running_summary', {
              floor: formatPercent(
                editor.schema.active.effective.min_five_hour_left_percent,
                i18n.resolvedLanguage
              ),
              minutes: editor.schema.active.effective.idle_poll_minutes,
            })}
          </p>
        )}
      <div className={styles.sections} role="group" aria-label={t('quota_settings.section_label')}>
        {SETTINGS_SECTIONS.map((name) => (
          <button
            key={name}
            ref={section === name ? sectionButton : undefined}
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
                    why: hit.why || t(editor.failure ? 'quota_settings.unavailable' : 'quota_settings.loading'),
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

      {section === 'routing' && ready && chosen && (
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

      {ready && section !== 'local' && sessions.length > 0 && (
        <div className={styles.modelRow}>
          <label className={styles.modelLabel} htmlFor="preview-session">
            {t('quota_ledger.pick_session_label')}
          </label>
          <select
            id="preview-session"
            name="preview-session"
            className={styles.select}
            value={session}
            onChange={(event) => setSession(event.target.value)}
          >
            <option value="">{t('quota_ledger.pick_session_new')}</option>
            {sessions.map((item) => (
              <option key={item.id} value={item.id}>
                {sessionOption(
                  t,
                  item,
                  sessions,
                  (_, label) => label,
                  nowProp ?? clock,
                  i18n.resolvedLanguage
                )}
              </option>
            ))}
          </select>
        </div>
      )}

      {section === 'local' ? (
        // Apart from the draft: usable while it loads, while a save locks it, and on any host.
        <LocalSection
          models={all}
          kinds={Object.values(snapshot?.providers ?? {}).flatMap((provider) =>
            provider.credentials.flatMap((account) => account.windows.map((w) => w.kind))
          )}
          choices={local}
          onChange={setLocal}
          onOpenUsage={
            snapshot?.observed.gemini?.accounts ? () => onOpenUsage('gemini') : undefined
          }
        />
      ) : !ready ? (
        <div className={styles.card}>
          {editor.failure ? (
            <>
              <h2 className={styles.cardTitle}>{t('quota_settings.unavailable')}</h2>
              <p className={styles.failed} role="status">
                {failureText(t, editor.failure)}
              </p>
              <button type="button" className={styles.link} onClick={editor.retry}>
                {t('quota_settings.retry')}
              </button>
            </>
          ) : (
            <p className={styles.muted} role="status">
              {t('quota_settings.loading')}
            </p>
          )}
        </div>
      ) : section === 'limits' ? (
        // A save under way locks every control of the draft (usePolicyEditor ignores edits too).
        <fieldset className={styles.lock} disabled={editor.locked}>
          <LimitsSection
            session={session}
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
          {snapshot?.observed[tab] ? (
            <div className={styles.card}>
              <h2 className={styles.cardTitle}>
                {observedQuota(snapshot.observed[tab]) === 'readings'
                  ? t('quota_ledger.observed_host')
                  : t(usageOnlyNote(snapshot.observed[tab]), {
                      count: snapshot.observed[tab].quota.length,
                    })}
              </h2>
              <button type="button" className={styles.link} onClick={() => onOpenUsage(tab)}>
                {t('quota_ledger.observed_see_usage')}
              </button>
              <ObservedRules editor={editor} provider={tab} />
            </div>
          ) : !chosen ? (
            <p className={styles.muted}>{noModel}</p>
          ) : (
            <Editor
              session={session}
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
          {payers && (tab === 'all' || tab === 'claude' || showPayers || payerRows.length > 0) && (
            <PayerRules editor={editor} snapshot={snapshot} focus={focus} problems={byField} />
          )}
        </fieldset>
      )}

      {ready && section === 'routing' && ruleWarnings.length > 0 && (
        <details className={styles.more}>
          <summary>{t('quota_settings.review_replacements')}</summary>
          <RuleProblems problems={ruleWarnings} editor={editor} />
        </details>
      )}
      {ready && (
        <ProblemList
          problems={editor.save.phase === 'rejected' && !errors.length ? [] : loose}
          editor={editor}
        />
      )}
      {ready && (
        <ActionBar
          editor={editor}
          snapshot={snapshot}
          choice={edited}
          // Local tools shows nothing of the draft, so nothing there could be reset.
          resettable={section !== 'local'}
          fallback={sectionButton}
          problems={[...byField.values()].flat().length}
          onFirstProblem={() => firstProblem(byField)}
          onUnfinished={
            unfinished
              ? () => {
                  editor.setWaiting(() => []);
                  firstProblem(allProblems);
                }
              : undefined
          }
        />
      )}
      {/* Always in the page, so a reader hears every move as it happens. */}
      <p className={styles.srOnly} role="status" aria-live="polite">
        {announced}
      </p>
    </section>
  );
}

interface EditorProps {
  session: string;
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
  session,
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
  const draftPick = useDraftPick(editor, provider, model, active, undefined, session);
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
          active={active}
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
  const q = searchText(search);
  return q !== '' && texts.some((text) => searchText(text).includes(q));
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
  active: QuotaPilotPickState;
  draftPick: DraftPickState;
  search: string;
  now: number;
  locale?: string;
  onMove: OnMove;
}) {
  const { t } = useTranslation();
  const draft = editor.history!.draft;
  const order = drafts.orderOf(draft, provider);
  // A pick that ranks no account of this provider (a route elsewhere, or a turn it stops) leaves
  // the order as a new session meets it.
  const pick =
    draftPick.status === 'live' && draftPick.pick.decision.provider === provider
      ? draftPick.pick
      : null;
  // The sign-ins as the model view counts them: their labels and references.
  const view = pick ?? (active.status === 'live' ? active.pick : null);
  // An account no view names: missing from a view read, or not known while none can be read.
  const nameless = unnamedAccount(
    t,
    view ? 'read' : active.status === 'unavailable' ? 'unread' : 'loading'
  );
  const signIns = view ? inPickOrder(view.references, (row) => row.id, view) : [];
  const byReference = new Map<string, (typeof signIns)[number]>();
  const labelOf = (id: string, label = '') =>
    signIns.find((row) => row.id === id)?.label || label || t('quota_settings.unknown_account');
  // The preview's own rows name an account of another provider it ranks.
  const name: NameOfRow = (row, id = row?.authId ?? '') =>
    labelOf(
      id,
      row?.label || (draftPick.status === 'live' ? draftPick.pick.rows.get(id)?.row.label : '')
    );
  const ranked = view?.order ?? [];
  for (const row of signIns) {
    if (row.reference && !byReference.has(row.reference)) byReference.set(row.reference, row);
  }
  // A list starts in the order the plugin ranks the accounts now.
  const seed = [...byReference.keys()];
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
  const unlisted = signIns.filter(
    (row) =>
      !row.reference || (byReference.get(row.reference) === row && !listed.includes(row.reference))
  );
  const alternatives = unlisted.filter((row) => row.reference);
  // Where the pick ranks an account; a listed row names it only where it is not the row's place.
  const rank = (id: string, place = 0) => {
    const position = pick?.rows.get(id)?.row.order;
    return position && position !== place ? t('quota_settings.rank', { position }) : '';
  };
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
            items={listed.map((reference, index) => {
              const row = byReference.get(reference);
              const repeat = listed.slice(0, index).filter((r) => r === reference).length;
              return {
                key: repeat ? `${reference}#${repeat}` : reference,
                name: row ? row.label : nameless,
                meta: row ? rank(row.id, index + 1) : '',
                detail: row
                  ? rowFacts(row.id)
                  : view
                    ? [t('quota_settings.unknown_reference')]
                    : [],
                warn: !row,
                control: !row && alternatives.length > 0 && (
                  <select
                    className={styles.smallSelect}
                    name="replace-account"
                    aria-label={t('quota_settings.replace_missing', { position: index + 1 })}
                    value=""
                    onChange={(event) => {
                      const ref = event.target.value;
                      editor.change((p) => drafts.replaceListed(p, provider, index, ref));
                    }}
                  >
                    <option value="" disabled>{t('quota_settings.replace')}</option>
                    {alternatives.map((item) => (
                      <option key={item.reference} value={item.reference}>{item.label}</option>
                    ))}
                  </select>
                ),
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
                : view && !byReference.has(listed[0])
                  ? () =>
                      editor.change((p) => drafts.setOrderMethod(p, provider, 'reset_first', []))
                  : undefined
            }
          />
          {unlisted.map((row) => (
            <div
              key={row.id}
              className={styles.aside}
              data-match={matches(search, row.label, row.reference) || undefined}
            >
              <span className={styles.itemName}>
                {row.label} <span className={styles.itemMeta}>{rank(row.id)}</span>
              </span>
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
          {ranked.map((id) => (
            <li key={id} data-match={matches(search, labelOf(id), referenceOf(id)) || undefined}>
              <span className={styles.num}>{pick?.rows.get(id)?.row.order || ''}</span>
              <span className={styles.itemName}>{labelOf(id)}</span>
              <Detail parts={rowFacts(id)} />
            </li>
          ))}
        </ol>
      )}

      {pick && pick.references.length > 0 && <References pick={pick} nameOf={labelOf} />}
      <PickAnswer
        draftPick={draftPick}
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
function ObservedRules({ editor, provider }: { editor: PolicyEditor; provider: string }) {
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
  const { t } = useTranslation();
  const [example, setExample] = useState(false);
  const draft = editor.history!.draft;
  const comparison = draftPick.status === 'live' ? draftPick.comparison : null;
  const rule = drafts.ruleFor(draft, provider, model, comparison?.source);
  const own = modelName(model);
  const registered = (target: Pick<Target, 'provider' | 'model'>) =>
    snapshot?.providers[target.provider]?.models.includes(target.model) ?? false;
  const shared = comparison?.shared ?? [];
  const offer = drafts.exampleFor(provider, model);
  const set = (next: (policy: Effective) => Effective) => editor.change(next);
  const steps = draftPick.status === 'live' ? draftPick.steps : [];
  const keyOf = (step: Pick<Target, 'provider' | 'model'>) => `${step.provider}:${step.model}`;
  const results = new Map(steps.map((result) => [keyOf(result), result]));
  const stopper = steps.find((s) => s.after > 0);
  const stop = stopper ? steps[stopper.after - 1] : undefined;
  const end = stop ? rule.steps.findIndex((step) => keyOf(step) === keyOf(stop)) : -1;
  const suspended = draft.transfer.mode !== 'suggest' && rule.steps.some((s) => s.mode === 'ask');
  const chosen = new Set(rule.steps.map(keyOf));
  const choices = models.filter((group) => drafts.supportsReplacement(provider, group.provider));
  const describe = (step: Target, index: number) => {
    const result = results.get(keyOf(step));
    const code = result?.reasonCode;
    if (end >= 0 && end < index) return t('quota_settings.step_after', { n: end + 1 });
    if (code === 'mapped_alert') return t('quota_settings.mode_ask');
    if (code && code !== 'not_reached')
      return t(`quota_settings.reason_${code}`, {
        ...result.params,
        defaultValue: t('quota_settings.step_inactive'),
      });
    if (!registered(step)) return t('quota_settings.reason_target_unserved');
    return t(step.mode === 'auto' ? 'quota_settings.mode_auto' : 'quota_settings.step_inactive');
  };
  const unresolved = !comparison && rule.kind === 'none' &&
    Object.keys(draft.fallback_map).some((key) => key.endsWith('*'));
  const ruleText = unresolved
    ? t(
        draftPick.status === 'loading' ? 'quota_ledger.pick_loading' : 'quota_settings.pick_invalid'
      )
    : rule.kind === 'exact'
      ? rule.steps.length > 0
        ? t('quota_settings.rule_own', { model: own })
        : t('quota_settings.rule_empty', { model: own })
      : rule.kind === 'inherited'
        ? t('quota_settings.rule_inherited', { pattern: fallbackSource(t, rule.key) })
        : t('quota_settings.rule_none', { model: own });

  return (
    <section className={styles.card} data-list="steps">
      <h2 className={styles.cardTitle} id="settings-steps" tabIndex={-1}>
        {t('quota_settings.steps_title', { model: own })}
      </h2>
      <div className={styles.ruleRow}>
        <span className={styles.ruleText}>{ruleText}</span>
        {rule.kind === 'inherited' && (
          <button
            type="button"
            className={styles.link}
            onClick={() => set((p) => drafts.ownSteps(p, provider, model, rule.steps))}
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
      {!!comparison?.shadowed.length && (
        <p className={styles.muted}>
          {t('quota_settings.shadowed', {
            rules: comparison.shadowed
              .map((key) => fallbackSource(t, key))
              .join(t('quota_usage.list_separator')),
          })}
        </p>
      )}
      {shared.length > 0 && (
        <p className={styles.muted}>
          {t('quota_settings.rule_shared', {
            pattern: fallbackSource(t, rule.key),
            models: shared.map(modelName).join(t('quota_usage.list_separator')),
          })}
        </p>
      )}

      {rule.steps.length > 0 && (
        <OrderedList
          editable={rule.kind === 'exact'}
          items={rule.steps.map((step, index) => ({
            key: keyOf(step),
            name: modelName(step.model),
            meta: getTypeLabel(t, step.provider),
            detail: [describe(step, index)],
            inactive:
              (end >= 0 && end < index) ||
              (step.mode === 'ask' && results.get(keyOf(step))?.reasonCode !== 'mapped_alert') ||
              results.get(keyOf(step))?.outcome === 'skipped',
            match: matches(search, step.model, modelName(step.model)),
          }))}
          onMove={(from, to, item) => {
            set((p) => drafts.moveStep(p, provider, model, from, to));
            onMove('steps', item, from, to, rule.steps.length);
          }}
          onRemove={(index) => set((p) => drafts.removeStep(p, provider, model, index))}
        />
      )}

      <div className={styles.stepActions}>
        {suspended && (
          <button
            type="button"
            className={styles.link}
            onClick={() => document.getElementById(TRANSFER_ID)?.focus()}
          >
            {t('quota_settings.change_transfer')}
          </button>
        )}
        {rule.kind !== 'inherited' && rule.steps.length < 8 && (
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
            {choices.map((group) => (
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
            {offer.steps.map((step) => (
              <li key={step.model}>
                {modelName(step.model)} · {getTypeLabel(t, step.provider)}
                {!registered(step) && ` · ${t('quota_settings.reason_target_unserved')}`}
              </li>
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

      {!!comparison?.routesEnding && (
        <p className={styles.rest}>
          {t('quota_settings.routes_ending', { count: comparison.routesEnding })}
        </p>
      )}
      {!!comparison?.routesSuspended && (
        <p className={styles.rest}>
          {t('quota_settings.routes_suspended', { count: comparison.routesSuspended })}
        </p>
      )}
      {!!comparison?.routesResuming && (
        <p className={styles.rest}>
          {t('quota_settings.routes_resuming', { count: comparison.routesResuming })}
        </p>
      )}
      {provider === 'claude' && (
        <details className={styles.more}>
          <summary>{t('quota_settings.manual_title')}</summary>
          <p>{t('quota_settings.manual_body')}</p>
        </details>
      )}
      {provider === 'codex' && (
        <p className={styles.muted}>{t('quota_settings.new_conversation')}</p>
      )}
    </section>
  );
}

/**
 * How a session may reach another provider, for every model: the band's alert and switch menu,
 * the menu alone, or neither. Only Ask allows reminders.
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
      <p className={styles.muted} id="settings-transfer-help">
        {transfer.mode === 'off' || editor.schema?.active.effective?.transfer.mode === 'off'
          ? t('quota_settings.transfer_resume')
          : t('quota_settings.transfer_help')}
      </p>
      {transfer.mode !== 'suggest' && transfer.remind_below_percent > 0 && (
        <p className={styles.ruleText} role="status">
          {t('quota_settings.reminder_clear')}
        </p>
      )}
      {transfer.mode === 'suggest' && editor.schema?.options[REMIND] && (
        <NumberField
          path={REMIND}
          id={fieldId(REMIND)}
          label={t(fieldKey(REMIND))}
          help={t(`${fieldKey(REMIND)}_help`)}
          value={transfer.remind_below_percent}
          field={field}
          off=""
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
  const movable = editable && items.length > 1;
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
            movable
              ? (event) => {
                  event.preventDefault();
                  setOver(index);
                }
              : undefined
          }
          onDragLeave={movable ? () => setOver(null) : undefined}
          onDrop={movable ? (event) => drop(event, index) : undefined}
        >
          {movable ? (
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
            {movable && (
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

/** The plugin's problems with the draft that no field here holds, each where it is and why. */
function ProblemList({
  problems,
  editor,
}: {
  problems: QuotaPilotPolicyProblem[];
  editor: PolicyEditor;
}) {
  if (problems.length === 0) return null;
  return (
    <div className={styles.problems} id="settings-problems" tabIndex={-1} role="status">
      <RuleProblems problems={problems} editor={editor} />
    </div>
  );
}

/** Advisories about a step's readings, which removing the step does not settle. */
const READING_ADVISORIES = ['target_unread', 'target_unchecked', 'context_unknown'];

function RuleProblems({
  problems,
  editor,
}: {
  problems: QuotaPilotPolicyProblem[];
  editor: PolicyEditor;
}) {
  const { t } = useTranslation();
  const map = editor.history?.draft.fallback_map;
  return problems.map((problem) => {
    const match = READING_ADVISORIES.includes(problem.code)
      ? null
      : /^policy\.fallback_map\[(\d+)\]\[(\d+)\]/.exec(problem.path);
    const source = match && map && Object.keys(map)[Number(match[1])];
    const row = Number(match?.[2]);
    const steps = source && map?.[source];
    return (
      <p key={`${problem.path}|${problem.code}`} className={styles.warn}>
        {problemWords(t, problem, editor)}{' '}
        {source && Array.isArray(steps) && row < steps.length && (
          <button
            type="button"
            className={styles.link}
            onClick={() =>
              editor.change((policy) => ({
                ...policy,
                fallback_map: {
                  ...policy.fallback_map,
                  [source]: steps.filter((_, i) => i !== row),
                },
              }))
            }
          >
            {t('quota_settings.remove')}
          </button>
        )}
      </p>
    );
  });
}

function problemWords(
  t: ReturnType<typeof useTranslation>['t'],
  problem: QuotaPilotPolicyProblem,
  editor: PolicyEditor
) {
  return problemLine(t, problem, editor.schema?.fields, {
    sources: editor.history?.draft.fallback_map,
    max: editor.history?.draft.recovery.max_rest_minutes,
  });
}

function Compare({
  editor,
  snapshot,
  choice,
}: {
  editor: PolicyEditor;
  snapshot: QuotaPilotSnapshot | null;
  choice: string;
}) {
  const { t, i18n } = useTranslation();
  const { field, key = '', saved, edit } = editor.conflict!;
  // Any model view of a provider names all its accounts; the model edited has been read already.
  const provider =
    field === 'account_order' ? key : field === 'claude_extra_usage' ? 'claude' : '';
  const [first] = snapshot?.providers[provider]?.models ?? [];
  const asked =
    parseModelChoice(choice)?.provider === provider
      ? choice
      : first
        ? modelChoice(provider, first)
        : '';
  const after = snapshot?.generatedAtMs ?? null;
  const view = useQuotaPilotPick(provider && asked, '', after);
  const accounts = listNames(
    new Map(
      (view.status === 'live' ? view.pick.references : [])
        .filter((row) => row.reference)
        .map((row) => [row.reference, row.label])
    )
  );
  const account = (reference: unknown) => {
    const text = payerText(reference);
    const listing =
      view.status === 'live' ? 'read' : view.status === 'loading' ? 'loading' : 'unread';
    return text && (accounts.get(text) ?? unnamedAccount(t, listing));
  };
  const selectors = usePayerSelectors(
    field === 'claude_extra_usage',
    editor.schema?.bootId ?? '',
    after
  );
  const clients = listNames(
    new Map(selectors?.rows?.map(({ selector, label }) => [selector, label]))
  );
  const comparison = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    comparison.current?.focus({ preventScroll: true });
  }, [field, key]);
  const map = ['context_lengths', 'fallback_map', 'account_order'].includes(field);
  const path = key && !map ? field + '.' + key : field;
  const entry =
    field === 'fallback_map'
      ? fallbackSource(t, key)
      : field === 'account_order'
        ? getTypeLabel(t, key)
        : modelName(key);
  const label = [problemPlace(t, path), map && key && entry].filter(Boolean).join(' · ');
  const show = (value: unknown): string => {
    if (value === undefined || value === null) return t('quota_settings.compare_missing');
    if (Array.isArray(value)) {
      if (!value.length) return t('quota_settings.compare_empty');
      return value
        .map((row) =>
          (field === 'fallback_map'
            ? [
                getTypeLabel(t, row.provider),
                modelName(row.model),
                t('quota_settings.mode_' + row.mode),
              ]
            : [
                modelName(payerText(row.model)),
                account(row.account_reference),
                clients.get(row.payer_scope) ?? payerText(row.payer_scope),
                t('quota_settings.payer_manual') + ' ' + permissionText(t, row.manual),
                t('quota_settings.payer_automatic') + ' ' + permissionText(t, row.automatic),
              ]
          )
            .filter(Boolean)
            .join(' · ')
        )
        .join(' / ');
    }
    if (field === 'account_order') {
      const order = value as import('@/types/policy.gen').Order;
      return order.by === 'listed'
        ? order.accounts.map(account).join(', ')
        : t('quota_settings.order_' + order.by);
    }
    const unit = editor.schema?.fields[path]?.unit;
    if (typeof value === 'number' && unit) return amount(t, value, unit, i18n.resolvedLanguage);
    if (path === 'transfer.mode') return t('quota_settings.transfer_' + value);
    return String(value);
  };
  return (
    <div ref={comparison} tabIndex={-1} className={styles.compare} role="group" aria-label={label}>
      <strong>{label}</strong>
      <span>
        {t('quota_settings.compare_saved')} · {show(saved)}
      </span>
      <span>
        {t('quota_settings.compare_edit')} · {show(edit)}
      </span>
      <div className={styles.buttons}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => editor.resolve(true)}
        >
          {t('quota_settings.compare_use')}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => editor.resolve(false)}
        >
          {t('quota_settings.compare_keep')}
        </button>
      </div>
    </div>
  );
}

function ActionBar({
  editor,
  snapshot,
  choice,
  resettable,
  fallback,
  problems,
  onFirstProblem,
  onUnfinished,
}: {
  editor: PolicyEditor;
  snapshot: QuotaPilotSnapshot | null;
  /** The model edited, `provider|model`. */
  choice: string;
  /** Whether the section shown holds the draft's settings, so may offer to reset them. */
  resettable: boolean;
  /** What takes the focus of a control that goes, when the bar has nothing else to give it to. */
  fallback: RefObject<HTMLElement | null>;
  problems: number;
  onFirstProblem: () => void;
  /** What Save does while a rule has an empty field: marks them all and goes to the first. */
  onUnfinished?: () => void;
}) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const confirm = useRef<HTMLButtonElement>(null);
  const restore = useRef<HTMLButtonElement>(null);
  const result = useRef<HTMLSpanElement>(null);
  // The bar's control that has the keyboard's focus.
  const held = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (confirming) confirm.current?.focus();
  }, [confirming]);
  // Most controls here go once pressed. Focus then moves to what came of it, not to the page.
  useLayoutEffect(() => {
    const from = held.current;
    // The result shows no box, so holds no focus, once it has nothing to say.
    const said = result.current?.textContent ? result.current : null;
    if (!from || (from === result.current ? said : from.isConnected)) return;
    held.current = null;
    if (![document.body, from].includes(document.activeElement as HTMLElement)) return;
    (said ?? restore.current ?? fallback.current)?.focus({ preventScroll: true });
  });
  const history = editor.history!;
  const { save, schema, locked, dirty } = editor;
  const message = settingsNotice(t, editor);
  const invalid = problems > 0;
  const replace = !!schema?.active.rejection && !schema.active.file;
  const retry =
    editor.failure ||
    editor.checkFailure ||
    save.phase === 'failed' ||
    save.phase === 'other_server';
  const applied = save.phase === 'applied';
  const showActions = !locked && !editor.conflict;
  const [repairing, setRepairing] = useState(false);
  const asking = confirming && showActions && (repairing || resettable);
  const cancel = () => {
    setConfirming(false);
    setRepairing(false);
    requestAnimationFrame(() => restore.current?.focus({ preventScroll: true }));
  };
  return (
    <>
      {showActions && !replace && resettable && (
        <button
          ref={restore}
          type="button"
          className={styles.link}
          onClick={() => setConfirming(true)}
        >
          {t('quota_settings.restore')}
        </button>
      )}
      <div
        className={styles.bar}
        data-active={!!message || asking || undefined}
        onFocus={(event) => {
          held.current = event.target;
        }}
        onBlur={() => {
          held.current = null;
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && asking) cancel();
        }}
      >
        <span
          ref={result}
          id="settings-result"
          tabIndex={-1}
          className={styles.state}
          role="status"
        >
          {message}
        </span>
        {editor.conflict ? (
          <Compare editor={editor} snapshot={snapshot} choice={choice} />
        ) : asking ? (
          <div className={styles.confirm}>
            <p>{t(repairing ? 'quota_settings.write_replaces' : 'quota_settings.restore_body')}</p>
            <div className={styles.buttons}>
              <button
                ref={confirm}
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  if (repairing) editor.submit();
                  else editor.restoreDefaults();
                  cancel();
                }}
              >
                {t(repairing ? 'quota_settings.save' : 'quota_settings.restore_apply')}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={cancel}>
                {t('quota_settings.cancel')}
              </button>
            </div>
          </div>
        ) : (
          <div className={styles.barEnd}>
            {save.phase === 'unconfirmed' && (
              <button type="button" className="btn btn-primary btn-sm" onClick={editor.recheck}>
                {t('quota_settings.check_again')}
              </button>
            )}
            {retry && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={editor.retry}>
                {t('quota_settings.retry')}
              </button>
            )}
            {showActions && applied && save.previous && !retry && (
              <button type="button" className={styles.link} onClick={editor.revert}>
                {t('quota_settings.save_undo')}
              </button>
            )}
            {showActions && history.past.length > 0 && (
              <button type="button" className={styles.link} onClick={editor.undo}>
                {t('quota_settings.undo')}
              </button>
            )}
            {showActions && dirty && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={editor.discard}>
                {t('quota_settings.discard')}
              </button>
            )}
            {showActions && invalid && (
              <button type="button" className={styles.link} onClick={onFirstProblem}>
                {problems === 1
                  ? t('quota_settings.first_problem_single')
                  : t('quota_settings.first_problem', { count: problems })}
              </button>
            )}
            {showActions && !retry && (dirty || replace || save.phase === 'rejected') && (
              <button
                ref={replace ? restore : undefined}
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!onUnfinished && !editor.verdict?.valid}
                onClick={() => {
                  if (onUnfinished) return onUnfinished();
                  if (!replace) return editor.submit();
                  setRepairing(true);
                  setConfirming(true);
                }}
              >
                {t(replace ? 'quota_settings.repair' : 'quota_settings.save')}
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
