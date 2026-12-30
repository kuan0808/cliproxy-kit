/**
 * quota-pilot's page in the management panel: the ledger (each account's quota in routing order),
 * the usage report (what each session used) and the forecast (quota left over time, continued at
 * a pace) and Settings (which accounts are used and in what order), under
 * one header with provider tabs, a search and a refresh. Without a management key it asks for one.
 */

import { Navigation, type Visit, type Destination } from '@/features/quota/visit';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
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
import { QuotaUsage } from '@/features/quota/components/QuotaUsage';
import { Desk } from '@/features/quota/components/settings/Desk';
import { HelpButton } from '@/features/quota/components/settings/Help';
import { Trouble, UndoButton } from '@/features/quota/components/settings/Pill';
import { Settings } from '@/features/quota/components/settings/Settings';
import { QUOTA_VIEWS, providerRank, type QuotaView } from '@/features/quota/constants';
import { useQuotaPilotSnapshot } from '@/features/quota/hooks/useQuotaPilotSnapshot';
import { useSettingsStore } from '@/features/quota/hooks/useSettingsStore';
import { inUse, observedQuota, snapshotAgeParts, usageOnlyNote } from '@/features/quota/ledgerModel';
import { updatedText } from '@/features/quota/pickText';
import { readQuotaUiState, writeQuotaUiState } from '@/features/quota/uiState';
import { keepInPlace } from '@/features/quota/keepInPlace';
import { unsaved, useSettingsState } from '@/features/quota/settingsStore';
import { bumpUsageVersion, refreshMessage, refreshUsage } from '@/features/quota/usageRefresh';
import pageStyles from '@/features/quota/QuotaPage.module.scss';
import headerStyles from '@/features/quota/components/QuotaHeader.module.scss';
import settingsStyles from '@/features/quota/components/settings/settings.module.scss';
import type { QuotaPilotRefreshResult } from '@/types';
import styles from './App.module.scss';

export function App() {
  const resolvedTheme = useResolvedTheme();
  return (
    <main className={styles.page}>
      <div className={styles.topFade} aria-hidden="true" />
      <QuotaPilotPage resolvedTheme={resolvedTheme} />
    </main>
  );
}

function QuotaPilotPage({ resolvedTheme }: { resolvedTheme: ResolvedTheme }) {
  const { t } = useTranslation();
  const key = useManagementKey();
  const [view, setView] = useState<QuotaView>(() => readQuotaUiState()?.view ?? 'ledger');
  // What the last refresh came to, until a later read succeeds after one that failed.
  const [refreshed, setRefreshed] = useState<QuotaPilotRefreshResult | 'failed' | null>(null);
  const recovered = useCallback(() => setRefreshed((r) => (r === 'failed' ? null : r)), []);
  useEffect(() => setRefreshed(null), [key]);
  const snapshot = useQuotaPilotSnapshot(view !== 'usage', recovered);
  const live = snapshot.status === 'live' ? snapshot.snapshot : null;
  const [showEmails, setShowEmails] = useState(() => readQuotaUiState()?.showEmails ?? false);
  const [pickedTab, setPickedTab] = useState(() => readQuotaUiState()?.tab ?? 'all');
  const [search, setSearch] = useState('');
  // The quota window the Usage and Forecast views look at: one pick for both, and the Ledger's
  // run-out lines open the Forecast on theirs.
  const [kind, setKind] = useState(() => readQuotaUiState()?.window ?? '7d');
  const searchRef = useRef<HTMLInputElement>(null);
  const [refreshing, setRefreshing] = useState(false);
  const store = useSettingsStore(
    key,
    view === 'settings',
    snapshot.status === 'live' && snapshot.full ? snapshot.snapshot : null
  );
  const state = useSettingsState(store);
  const hasPolicy = !!live?.policy;
  useEffect(() => {
    if (hasPolicy && store.get().status === 'loading') void store.load();
  }, [hasPolicy, store]);
  // Read the newly active account set without waiting for the next polling interval.
  const digest = state.schema?.active.digest;
  const lastDigest = useRef(digest);
  useEffect(() => {
    if (digest && lastDigest.current && digest !== lastDigest.current) bumpUsageVersion();
    if (digest) lastDigest.current = digest;
  }, [digest]);

  const { types, counts, sessions, attention, resting } = useMemo(() => {
    const providers = Object.entries(live?.providers ?? {}).filter(
      ([, provider]) => provider.credentials.length > 0
    );
    const credentials = providers.flatMap(([, provider]) => provider.credentials);
    // An account that is not in use needs no attention; its sessions still count until they leave.
    const used = credentials.filter(inUse);
    // Observed products have separate tabs counted by enabled sign-ins.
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
      attention: used.filter((credential) => credential.unavailable).length,
      // Resting is told apart from unavailable: the account still serves when nothing else can. As
      // of the snapshot, which the page reads again every 15 seconds.
      resting: used.filter(
        (credential) =>
          !credential.unavailable &&
          credential.rest !== null &&
          credential.rest.untilMs > (live?.generatedAtMs ?? 0)
      ).length,
    };
  }, [live, t]);
  // A remembered tab whose provider is gone falls back to all; while loading it is kept.
  const [visit, setVisit] = useState<Visit>(() => ({ choices: new Map() }));
  const sharedTab = !live || types.includes(pickedTab) ? pickedTab : 'all';
  const tab = visit.target?.provider ??
    (visit.firstProvider && sharedTab === 'all' && types[1] ? types[1] : sharedTab);

  // The panel owns the URL. History gets an opaque index only, never a session or account.
  type Origin = {
    view: QuotaView;
    search: string;
    kind: string;
    visit: Visit;
    scroll: number;
    focus: string | null;
    offset?: number;
  };
  const [trail, setTrail] = useState<Origin[]>([]);
  const restoring = useRef<Origin | null>(null);
  useEffect(() => {
    if (key) return;
    setVisit({ choices: new Map() });
    setTrail([]);
    setSearch('');
    restoring.current = null;
  }, [key]);
  const open = (target: Destination) => {
    const origin = {
      view,
      search,
      kind,
      visit,
      scroll: document.getElementById('root')?.scrollTop ?? 0,
      focus: document.activeElement?.getAttribute('aria-label') ?? null,
      offset: document.activeElement?.getBoundingClientRect().top,
    };
    if ((history.state?.quotaVisit ?? 0) !== trail.length) {
      history.replaceState({ quotaVisit: trail.length }, '');
    }
    history.pushState({ quotaVisit: trail.length + 1 }, '');
    setTrail([...trail, origin]);
    setVisit({ target, choices: new Map() });
    setView(target.view);
    setSearch('');
    setKind(target.kind);
  };
  useEffect(() => {
    if (!trail.length) return;
    const restore = (event: PopStateEvent) => {
      const index = event.state?.quotaVisit ?? 0;
      const prev = trail[index];
      if (!prev) return;
      restoring.current = prev;
      setTrail(trail.slice(0, index));
      setVisit(prev.visit);
      setView(prev.view);
      setSearch(prev.search);
      setKind(prev.kind);
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [trail]);
  useLayoutEffect(() => {
    const origin = restoring.current;
    restoring.current = null;
    const root = document.getElementById('root');
    if (!origin) {
      if (visit.target && !document.activeElement?.closest('[data-part]')) {
        root?.scrollTo?.(0, 0);
        const meter = root?.querySelector<HTMLButtonElement>('[data-selected] button');
        const heading = document.getElementById('view-' + visit.target.view);
        (meter ?? heading)?.focus({ preventScroll: true });
        meter?.scrollIntoView?.({ block: 'nearest' });
      }
      return;
    }
    const restore = () => {
      const button = [...document.querySelectorAll('button')].find(
        (el) => origin.focus && el.getAttribute('aria-label') === origin.focus
      );
      if (origin.focus && !button) return false;
      button?.focus({ preventScroll: true });
      root?.scrollTo?.(0, origin.scroll);
      if (button && root && origin.offset !== undefined) {
        // Estimates and expanded rows can arrive after their links. Keep the link in place.
        const top = origin.offset;
        const pin = () => {
          if (document.activeElement !== button) return;
          root.scrollTop += button.getBoundingClientRect().top - top;
        };
        keepInPlace(root, pin, 1000);
      }
      return true;
    };
    if (restore() || !root) return;
    const observer = new MutationObserver(() => {
      if (restore()) observer.disconnect();
    });
    observer.observe(root, { childList: true, subtree: true });
    const timer = window.setTimeout(() => observer.disconnect(), 5000);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [visit]);

  const pickTab = (next: string) => {
    setVisit({ choices: new Map() });
    setPickedTab(next);
    writeQuotaUiState({ tab: next });
  };
  const pickView = (next: QuotaView) => {
    if (next === view) return;
    setSearch('');
    document.getElementById('root')?.scrollTo(0, 0);
    setVisit({ choices: new Map(), firstProvider: next === 'usage' });
    setView(next);
    writeQuotaUiState({ view: next });
  };
  const openProductUsage = (provider: string) => {
    open({ view: 'usage', provider, kind: '7d' });
    writeQuotaUiState({ usageView: 'providers', usagePeriod: '7d' });
  };
  const pickKind = (next: string) => {
    setKind(next);
    writeQuotaUiState({ window: next });
  };
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshed(null);
    try {
      setRefreshed(await refreshUsage());
    } catch {
      setRefreshed('failed');
    } finally {
      setRefreshing(false);
    }
  };
  const error =
    refreshed === 'failed'
      ? t('quota_pilot.refresh_failed')
      : refreshed && refreshMessage(t, refreshed);

  if (!key) return <KeyPrompt />;
  const waitingForSettings = view === 'settings' && (!state.policy || !state.world);
  const searches = view === 'settings'
    ? !waitingForSettings
    : search || (view === 'usage' ? types.length > 1 : counts.all > 6);
  const searchStyle =
    view === 'settings' ? `${pageStyles.search} ${settingsStyles.find}` : pageStyles.search;
  return (
    <Desk store={store}>
    <div className={pageStyles.page} data-section={view}>
      <header className={headerStyles.header}>
        <div className={headerStyles.copy}>
          <h1 className={headerStyles.title}>{t('quota_pilot.title')}</h1>
          {/* A read that failed is said once, in the view, beside its Retry. */}
          {!waitingForSettings && snapshot.status !== 'unavailable' && (
            <p className={headerStyles.meta}>
              {live ? (
                <>
                  {view === 'ledger' && sessions > 0 && (
                    <span title={t('quota_pilot.meta_sessions', { count: sessions })}>
                      {t('quota_usage.sessions', { count: sessions })}
                    </span>
                  )}
                  {view === 'settings' && (
                    <span className={sessions > 0 ? headerStyles.metaLoaded : headerStyles.metaMuted}>
                      {t('quota_pilot.meta_sessions', { count: sessions })}
                    </span>
                  )}
                  {attention > 0 && (
                    <span className={headerStyles.metaAttention}>
                      {t('quota_pilot.meta_attention', { count: attention })}
                    </span>
                  )}
                  {resting > 0 && (
                    <span className={headerStyles.metaResting}>
                      {t('quota_pilot.meta_resting', { count: resting })}
                    </span>
                  )}
                  <SnapshotAge
                    generatedAtMs={live.generatedAtMs}
                    compact={view === 'ledger' && sessions > 0 && attention + resting > 0}
                  />
                </>
              ) : (
                <span className={headerStyles.metaMuted}>{t('quota_ledger.source_loading')}</span>
              )}
            </p>
          )}
        </div>
        {!waitingForSettings && (
          <div className={headerStyles.actions}>
            <button
              type="button"
              className={headerStyles.primaryAction}
              onClick={() => void refresh()}
              // Not `disabled`, which would drop the keyboard's focus while it reads.
              aria-disabled={refreshing || undefined}
              title={t('quota_pilot.refresh_title')}
            >
              <IconRefreshCw size={14} className={refreshing ? headerStyles.spinning : undefined} />
              {t('quota_pilot.refresh')}
            </button>
          </div>
        )}
      </header>

      <section className={pageStyles.workbench}>
        {/* One row to steer by: the views first, then which provider and a search within it. */}
        <div className={pageStyles.nav}>
          <div className={pageStyles.views} role="group" aria-label={t('quota_ledger.view_label')}>
            {QUOTA_VIEWS.map((value) => (
              <button
                key={value}
                id={`view-${value}`}
                type="button"
                aria-pressed={view === value}
                onClick={() => pickView(value)}
              >
                {t(`quota_ledger.view_${value}`)}
              </button>
            ))}
          </div>
          <div className={pageStyles.navEnd}>
            {types.length > 1 && view !== 'settings' && (
              <ProviderTabs
                types={types}
                counts={counts}
                active={tab}
                observed={Object.keys(live?.observed ?? {})}
                onChange={pickTab}
              />
            )}
            {view === 'settings' && !waitingForSettings && <UndoButton />}
            {searches && <div className={searchStyle}>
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
            </div>}
            {view === 'settings' && !waitingForSettings && <HelpButton />}
          </div>
        </div>

        {trail.length > 0 && visit.target && (
          <button type="button" className={pageStyles.scopeLink} onClick={() => history.back()}>
            {t('quota_management.back', {
              view: t(`quota_ledger.view_${trail[trail.length - 1].view}`),
            })}
          </button>
        )}

        {error && (
          <div className={pageStyles.errorBanner} role="alert">
            {error}
          </div>
        )}

        {view !== 'settings' && (
          <Trouble className={pageStyles.troubleBanner} onSettings={() => pickView('settings')} />
        )}

        <Navigation.Provider value={{ visit, open }} key={trail.length}>
        {live?.observed[tab] && view === 'forecast' ? (
          <EmptyState
            title={
              observedQuota(live.observed[tab]) === 'readings'
                ? t('quota_ledger.observed_unavailable')
                : t(usageOnlyNote(live.observed[tab]), { count: live.observed[tab].quota.length })
            }
            action={
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => openProductUsage(tab)}
              >
                {t('quota_ledger.observed_see_usage')}
              </button>
            }
          />
        ) : view === 'settings' ? (
          <Settings
            resolvedTheme={resolvedTheme}
            showEmails={showEmails}
            onShowEmailsChange={(value) => {
              setShowEmails(value);
              writeQuotaUiState({ showEmails: value });
            }}
            snapshot={snapshot.status === 'live' && snapshot.full ? snapshot.snapshot : null}
            failure={snapshot.status === 'loading' ? null : snapshot.failure}
            search={search}
            onSearch={setSearch}
          />
        ) : view === 'usage' ? (
          <QuotaUsage
            key={tab}
            saving={unsaved(state)}
            policy={state.policy}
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
            saving={unsaved(state)}
            accountFailure={snapshot.status === 'loading' ? null : snapshot.failure}
            policy={state.policy}
            snapshot={live}
            tab={tab}
            search={search}
            resolvedTheme={resolvedTheme}
            kind={kind}
            onKind={pickKind}
          />
        ) : (
          <QuotaLedger
            showEmails={showEmails}
            policy={state.policy}
            snapshot={snapshot}
            tab={tab}
            search={search}
            resolvedTheme={resolvedTheme}
            onOpenForecast={(next, provider) =>
              open({ view: 'forecast', provider: provider ?? tab, kind: next })
            }
            onClearSearch={() => setSearch('')}
            onOpenSettings={(to) => open({ view: 'settings', kind, ...to })}
            onOpenUsage={openProductUsage}
            saving={unsaved(state)}
          />
        )}
        </Navigation.Provider>
      </section>
    </div>
    </Desk>
  );
}

/** How old the snapshot is, ticking by the second on its own. */
function SnapshotAge({
  generatedAtMs,
  compact,
}: {
  generatedAtMs: number | null;
  compact: boolean;
}) {
  const { t, i18n } = useTranslation();
  const now = useNow(true, SECOND_CLOCK);
  if (generatedAtMs === null) return null;
  const locale = i18n.resolvedLanguage;
  const full = updatedText(t, generatedAtMs, now, locale);
  const age = snapshotAgeParts(generatedAtMs, now);
  if (compact && age && age.value < 60 && (locale === 'en' || locale === 'ru')) {
    return (
      <span title={full} className={headerStyles.metaMuted}>
        {new Intl.RelativeTimeFormat(locale, { style: 'short' }).format(-age.value, age.unit)}
      </span>
    );
  }
  return <span className={headerStyles.metaMuted}>{full}</span>;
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
