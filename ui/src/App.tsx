/**
 * quota-pilot's page in the management panel: the ledger (each account's quota in routing order),
 * the usage report (what each session used) and the forecast (quota left over time, continued at
 * a pace) and Settings (a draft of the account and model orders, previewed and saved), under
 * one header with provider tabs, a search and a refresh. Without a management key it asks for one.
 */

import { Navigation, type Visit, type Destination } from '@/features/quota/visit';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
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
import { QuotaSettings } from '@/features/quota/components/QuotaSettings';
import { QuotaUsage } from '@/features/quota/components/QuotaUsage';
import { QUOTA_VIEWS, providerRank, type QuotaView } from '@/features/quota/constants';
import { settingsNotice } from '@/features/quota/settingsNotice';
import { usePolicyEditor } from '@/features/quota/hooks/usePolicyEditor';
import { useQuotaPilotSnapshot } from '@/features/quota/hooks/useQuotaPilotSnapshot';
import { observedQuota, usageOnlyNote } from '@/features/quota/ledgerModel';
import { updatedText } from '@/features/quota/pickText';
import { readQuotaUiState, writeQuotaUiState } from '@/features/quota/uiState';
import { refreshMessage, refreshUsage } from '@/features/quota/usageRefresh';
import pageStyles from '@/features/quota/QuotaPage.module.scss';
import headerStyles from '@/features/quota/components/QuotaHeader.module.scss';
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
  const snapshot = useQuotaPilotSnapshot(view === 'ledger');
  const live = snapshot.status === 'live' ? snapshot.snapshot : null;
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
  // Keep the draft across tabs and refresh it when the running revision changes.
  const editor = usePolicyEditor(
    view === 'settings',
    live ? `${live.bootId}|${JSON.stringify(live.policy)}` : ''
  );
  const unwritten = editor.dirty && !('sent' in editor.save && editor.save.sent.stored);
  const dirty = unwritten && !('sent' in editor.save) && editor.save.phase !== 'saving';
  const notice = settingsNotice(t, editor);
  useEffect(() => {
    if (!unwritten) return;
    // Protect unsaved edits when leaving the page.
    const guard = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [unwritten]);

  const { types, counts, sessions, attention, resting } = useMemo(() => {
    const providers = Object.entries(live?.providers ?? {}).filter(
      ([, provider]) => provider.credentials.length > 0
    );
    const credentials = providers.flatMap(([, provider]) => provider.credentials);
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
  const [visit, setVisit] = useState<Visit>(() => ({ choices: new Map() }));
  const tab = visit.target || !live || types.includes(pickedTab) ? pickedTab : 'all';

  // The panel owns the URL. History gets an opaque index only, never a session or account.
  type Origin = {
    view: QuotaView;
    tab: string;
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
      tab,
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
    setPickedTab(target.provider);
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
      setPickedTab(prev.tab);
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
      if (visit.target && document.activeElement?.id !== 'settings-payer-add') {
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
        pin();
        const observer = new MutationObserver(pin);
        observer.observe(root, { childList: true, subtree: true });
        const stop = () => {
          observer.disconnect();
          root.removeEventListener('wheel', stop);
          root.removeEventListener('touchstart', stop);
          root.removeEventListener('keydown', stop);
        };
        root.addEventListener('wheel', stop);
        root.addEventListener('touchstart', stop);
        root.addEventListener('keydown', stop);
        window.setTimeout(stop, 1000);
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
    setVisit({ choices: new Map() });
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
    setError('');
    try {
      const result = await refreshUsage();
      setError(refreshMessage(t, result));
    } catch {
      setError(t('quota_pilot.refresh_failed'));
    } finally {
      setRefreshing(false);
    }
  };

  // Keep the page's local draft through reauthentication, hidden until the key works.
  if (!key) return <KeyPrompt />;
  return (
    <div className={pageStyles.page}>
      <header className={headerStyles.header}>
        <div className={headerStyles.copy}>
          <h1 className={headerStyles.title}>{t('quota_pilot.title')}</h1>
          {/* A read that failed is said once, in the view, beside its Retry. */}
          {snapshot.status !== 'unavailable' && (
            <p className={headerStyles.meta}>
              {live ? (
                <>
                  <span className={sessions > 0 ? headerStyles.metaLoaded : headerStyles.metaMuted}>
                    {t('quota_pilot.meta_sessions', { count: sessions })}
                  </span>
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
                  <SnapshotAge generatedAtMs={live.generatedAtMs} />
                </>
              ) : (
                <span className={headerStyles.metaMuted}>{t('quota_ledger.source_loading')}</span>
              )}
            </p>
          )}
        </div>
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
            {types.length > 1 && (
              <ProviderTabs
                types={types}
                counts={counts}
                active={tab}
                observed={Object.keys(live?.observed ?? {})}
                onChange={pickTab}
              />
            )}
            {(types.length > 1 || search || (view === 'settings' && editor.status === 'ready')) && <div className={pageStyles.search}>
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

        {notice && view !== 'settings' && (
          <p className={pageStyles.draftBanner} role="status">
            {notice}
            <button type="button" onClick={() => pickView('settings')}>
              {t('quota_settings.draft_return')}
            </button>
          </p>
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
          <QuotaSettings
            snapshot={live}
            snapshotStatus={snapshot.status}
            editor={editor}
            focusPermissions={visit.target?.permissions}
            tab={tab}
            search={search}
            onSearch={setSearch}
            choice={settingsChoice}
            onChoice={setSettingsChoice}
            onOpenUsage={openProductUsage}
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
            snapshot={live}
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
            onOpenForecast={(next, provider) =>
              open({ view: 'forecast', provider: provider ?? tab, kind: next })
            }
            onClearSearch={() => setSearch('')}
            onOpenSettings={(choice, permissions) => {
              if (choice) setSettingsChoice(choice);
              open({ view: 'settings', provider: tab, kind, permissions });
            }}
            onOpenUsage={openProductUsage}
            draftDirty={unwritten}
          />
        )}
        </Navigation.Provider>
      </section>
    </div>
  );
}

/** How old the snapshot is, ticking by the second on its own. */
function SnapshotAge({ generatedAtMs }: { generatedAtMs: number | null }) {
  const { t, i18n } = useTranslation();
  const now = useNow(true, SECOND_CLOCK);
  if (generatedAtMs === null) return null;
  return (
    <span className={headerStyles.metaMuted}>
      {updatedText(t, generatedAtMs, now, i18n.resolvedLanguage)}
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
