/**
 * quota-pilot's page in the management panel: the ledger (each account's quota in routing order),
 * the usage report (what each session used) and the forecast (quota left over time, continued at
 * a pace) and Settings (a draft of the account and model orders, previewed, never written), under
 * one header with provider tabs, a search and a refresh. Without a management key it asks for one.
 */

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ProviderTabs } from '@/components/ProviderTabs';
import { EmptyState } from '@/components/ui/EmptyState';
import { IconRefreshCw, IconSearch, IconX } from '@/components/ui/icons';
import { useNow } from '@/hooks/useNow';
import { useResolvedTheme, type ResolvedTheme } from '@/host';
import { SECOND_CLOCK } from '@/utils/time/sharedClock';
import { getTypeLabel } from '@/utils/providers';
import { submitKey, useKeyRefused, useManagementKey } from '@/services/api';
import { QuotaForecast } from '@/features/quota/components/QuotaForecast';
import { QuotaLedger } from '@/features/quota/components/QuotaLedger';
import { ObservedRules, QuotaSettings } from '@/features/quota/components/QuotaSettings';
import { QuotaUsage } from '@/features/quota/components/QuotaUsage';
import { QUOTA_VIEWS, providerRank, type QuotaView } from '@/features/quota/constants';
import { usePolicyEditor } from '@/features/quota/hooks/usePolicyEditor';
import { useQuotaPilotSnapshot } from '@/features/quota/hooks/useQuotaPilotSnapshot';
import { snapshotAgeParts } from '@/features/quota/ledgerModel';
import { readQuotaUiState, writeQuotaUiState } from '@/features/quota/uiState';
import { refreshMessage, refreshUsage } from '@/features/quota/usageRefresh';
import pageStyles from '@/features/quota/QuotaPage.module.scss';
import headerStyles from '@/features/quota/components/QuotaHeader.module.scss';
import styles from './App.module.scss';

export function App() {
  const key = useManagementKey();
  const resolvedTheme = useResolvedTheme();
  return (
    <main className={styles.page}>
      <div className={styles.topFade} aria-hidden="true" />
      {key ? <QuotaPilotPage resolvedTheme={resolvedTheme} /> : <KeyPrompt />}
    </main>
  );
}

function QuotaPilotPage({ resolvedTheme }: { resolvedTheme: ResolvedTheme }) {
  const { t } = useTranslation();
  const snapshot = useQuotaPilotSnapshot();
  const live = snapshot.status === 'live' ? snapshot.snapshot : null;
  const [view, setView] = useState<QuotaView>(() => readQuotaUiState()?.view ?? 'ledger');
  const [pickedTab, setPickedTab] = useState(() => readQuotaUiState()?.tab ?? 'all');
  const [search, setSearch] = useState('');
  // The quota window the Usage and Forecast views look at: one pick for both, and the Ledger's
  // run-out lines open the Forecast on theirs.
  const [kind, setKind] = useState(() => readQuotaUiState()?.window ?? '7d');
  const searchRef = useRef<HTMLInputElement>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  // The model Settings edits, `provider|model`; the Ledger's link opens Settings on its model.
  const [settingsChoice, setSettingsChoice] = useState('');
  // Settings' draft lives for the page, so it survives a look at the other views. It is read again
  // when what runs changes: another boot, or any change in the policy status, a rejection or an
  // ignored flat field included.
  const editor = usePolicyEditor(
    view === 'settings',
    live ? `${live.bootId}|${JSON.stringify(live.policy)}` : ''
  );
  const dirty = editor.dirty;
  useEffect(() => {
    if (!dirty) return;
    // A draft is never saved, so leaving the page loses it: the browser asks first.
    const guard = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [dirty]);

  const { types, counts, sessions, attention, resting } = useMemo(() => {
    const providers = Object.entries(live?.providers ?? {}).filter(
      ([, provider]) => provider.credentials.length > 0
    );
    const credentials = providers.flatMap(([, provider]) => provider.credentials);
    // A provider whose quota is not read gets its tab too, counted by the sign-ins the proxy holds.
    const observed = Object.entries(live?.observed ?? {}).filter(([, o]) => o.accounts > 0);
    const tabCounts: Record<string, number> = {
      all: credentials.length + observed.reduce((sum, [, o]) => sum + o.accounts, 0),
    };
    providers.forEach(([name, provider]) => (tabCounts[name] = provider.credentials.length));
    observed.forEach(([name, o]) => (tabCounts[name] = o.accounts));
    return {
      types: [
        'all',
        ...providers
          .map(([name]) => name)
          .sort((a, b) => providerRank(a) - providerRank(b) || a.localeCompare(b)),
        ...observed
          .map(([name]) => name)
          .sort((a, b) => getTypeLabel(t, a).localeCompare(getTypeLabel(t, b))),
      ],
      counts: tabCounts,
      sessions: credentials.reduce((sum, credential) => sum + credential.sessions, 0),
      attention: credentials.filter((credential) => credential.unavailable).length,
      // Resting is told apart from unavailable: the account still serves when nothing else can. As
      // of the snapshot, which the page reads again every 15 seconds.
      resting: credentials.filter(
        (credential) =>
          !credential.unavailable &&
          credential.rest !== null &&
          credential.rest.untilMs > (live?.generatedAtMs ?? 0)
      ).length,
    };
  }, [live, t]);
  // A remembered tab whose provider is gone falls back to all; while loading it is kept.
  const tab = !live || types.includes(pickedTab) ? pickedTab : 'all';

  const pickTab = (next: string) => {
    setPickedTab(next);
    writeQuotaUiState({ tab: next });
  };
  const pickView = (next: QuotaView) => {
    setView(next);
    writeQuotaUiState({ view: next });
  };
  const pickKind = (next: string) => {
    setKind(next);
    writeQuotaUiState({ window: next });
  };
  const refresh = async () => {
    setRefreshing(true);
    setError('');
    try {
      const result = await refreshUsage();
      setError(refreshMessage(t, result));
    } catch (err: unknown) {
      setError(
        `${t('quota_pilot.refresh_failed')}${err instanceof Error && err.message ? `: ${err.message}` : ''}`
      );
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className={pageStyles.page}>
      <header className={headerStyles.header}>
        <div className={headerStyles.copy}>
          <h1 className={headerStyles.title}>{t('quota_pilot.title')}</h1>
          <p className={headerStyles.meta}>
            {live ? (
              <>
                <span className={sessions > 0 ? headerStyles.metaLoaded : headerStyles.metaMuted}>
                  {t('quota_pilot.meta_sessions', { count: sessions })}
                </span>
                {attention > 0 && (
                  <>
                    <span className={headerStyles.metaDot} aria-hidden="true">
                      ·
                    </span>
                    <span className={headerStyles.metaAttention}>
                      {t('quota_pilot.meta_attention', { count: attention })}
                    </span>
                  </>
                )}
                {resting > 0 && (
                  <>
                    <span className={headerStyles.metaDot} aria-hidden="true">
                      ·
                    </span>
                    <span className={headerStyles.metaResting}>
                      {t('quota_pilot.meta_resting', { count: resting })}
                    </span>
                  </>
                )}
                <span className={headerStyles.metaDot} aria-hidden="true">
                  ·
                </span>
                <SnapshotAge generatedAtMs={live.generatedAtMs} />
              </>
            ) : (
              <span className={headerStyles.metaMuted}>
                {snapshot.status === 'loading' ? t('quota_ledger.source_loading') : t('quota_ledger.source_unavailable')}
              </span>
            )}
          </p>
        </div>
        <div className={headerStyles.actions}>
          <button
            type="button"
            className={headerStyles.primaryAction}
            onClick={() => void refresh()}
            disabled={refreshing}
            title={t('quota_pilot.refresh_title')}
          >
            <IconRefreshCw size={14} className={refreshing ? headerStyles.spinning : undefined} />
            {t('quota_pilot.refresh')}
          </button>
        </div>
      </header>

      <section className={pageStyles.workbench}>
        {/* One row to steer by: the views first, then which provider and a search within it. */}
        <div className={pageStyles.nav}>
          <div className={pageStyles.views} role="group" aria-label={t('quota_ledger.view_label')}>
            {QUOTA_VIEWS.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={view === value}
                onClick={() => pickView(value)}
              >
                {t(`quota_ledger.view_${value}`)}
                {value === 'settings' && dirty && (
                  <span className={pageStyles.dirtyMark} title={t('quota_settings.state_dirty')}>
                    <span aria-hidden="true">●</span>
                    <span className={pageStyles.srOnly}>{t('quota_settings.state_dirty')}</span>
                  </span>
                )}
              </button>
            ))}
          </div>
          <div className={pageStyles.navEnd}>
            <ProviderTabs
              types={types}
              counts={counts}
              active={tab}
              resolvedTheme={resolvedTheme}
              onChange={pickTab}
            />
            <div className={pageStyles.search}>
              <IconSearch size={16} className={pageStyles.searchIcon} aria-hidden="true" />
              <input
                ref={searchRef}
                className={pageStyles.searchInput}
                name="search"
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t(`quota_management.search_placeholder_${view}`)}
                aria-label={t(`quota_management.search_label_${view}`)}
              />
              {search && (
                <button
                  type="button"
                  className={pageStyles.clearSearch}
                  aria-label={t('quota_management.search_clear')}
                  title={t('quota_management.search_clear')}
                  onClick={() => {
                    setSearch('');
                    searchRef.current?.focus();
                  }}
                >
                  <IconX size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>

        {error && (
          <div className={pageStyles.errorBanner} role="alert">
            {error}
          </div>
        )}

        {dirty && view !== 'settings' && (
          <p className={pageStyles.draftBanner} role="status">
            {t('quota_settings.draft_banner')}
            <button type="button" onClick={() => pickView('settings')}>
              {t('quota_settings.draft_return')}
            </button>
          </p>
        )}

        {live?.observed[tab] && (view === 'forecast' || view === 'settings') ? (
          // A provider whose quota is not read has nothing to forecast or set; Settings names the
          // replacement orders the draft holds for it, which never run.
          <>
            <EmptyState
              title={t('quota_ledger.observed_view_title', { provider: getTypeLabel(t, tab) })}
              description={t('quota_ledger.observed_view_desc')}
              action={
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => pickView('usage')}
                >
                  {t('quota_ledger.observed_see_usage')}
                </button>
              }
            />
            {view === 'settings' && <ObservedRules editor={editor} provider={tab} />}
          </>
        ) : view === 'settings' ? (
          <QuotaSettings
            snapshot={live}
            editor={editor}
            tab={tab}
            search={search}
            onSearch={setSearch}
            choice={settingsChoice}
            onChoice={setSettingsChoice}
            onOpenUsage={() => pickView('usage')}
          />
        ) : view === 'usage' ? (
          <QuotaUsage
            snapshot={snapshot}
            tab={tab}
            search={search}
            onClearSearch={() => setSearch('')}
            resolvedTheme={resolvedTheme}
            kind={kind}
            onKind={pickKind}
          />
        ) : view === 'forecast' ? (
          <QuotaForecast
            tab={tab}
            search={search}
            resolvedTheme={resolvedTheme}
            kind={kind}
            onKind={pickKind}
          />
        ) : (
          <QuotaLedger
            snapshot={snapshot}
            tab={tab}
            search={search}
            resolvedTheme={resolvedTheme}
            onOpenForecast={(next) => {
              pickKind(next);
              pickView('forecast');
            }}
            onOpenSettings={(choice) => {
              if (choice) setSettingsChoice(choice);
              pickView('settings');
            }}
            onOpenUsage={(provider) => {
              pickTab(provider);
              pickView('usage');
            }}
            draftDirty={dirty}
          />
        )}
      </section>
    </div>
  );
}

/** How old the snapshot is, ticking by the second on its own. */
function SnapshotAge({ generatedAtMs }: { generatedAtMs: number | null }) {
  const { t } = useTranslation();
  const age = snapshotAgeParts(generatedAtMs, useNow(true, SECOND_CLOCK));
  if (!age) return null;
  return (
    <span className={headerStyles.metaMuted}>
      {age.unit === 'second'
        ? t('quota_ledger.updated_seconds', { seconds: age.value })
        : t('quota_ledger.updated_minutes', { minutes: age.value })}
    </span>
  );
}

/** Asks for the management key when the panel did not save one, or the one in use was refused. */
function KeyPrompt() {
  const { t } = useTranslation();
  const refused = useKeyRefused();
  const [value, setValue] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim()) submitKey(value.trim());
  };
  return (
    <form className={styles.prompt} onSubmit={submit}>
      <h1 className={styles.promptTitle}>{t('quota_pilot.key_title')}</h1>
      <p className={styles.promptText}>{t('quota_pilot.key_desc')}</p>
      <label className={styles.promptField}>
        <span>{t('quota_pilot.key_label')}</span>
        <input
          className="input"
          name="management-key"
          type="password"
          autoComplete="off"
          autoFocus
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      {refused && (
        <p className={styles.promptError} role="alert">
          {t('quota_pilot.key_refused')}
        </p>
      )}
      <button type="submit" className="btn btn-primary" disabled={!value.trim()}>
        {t('quota_pilot.key_submit')}
      </button>
    </form>
  );
}
