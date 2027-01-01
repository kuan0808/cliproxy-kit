import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/ui/EmptyState';
import { IconAlert } from '@/components/ui/icons';
import { leaveFor } from '@/host';
import type { ReadFailure } from '@/services/api';
import type { QuotaPilotSnapshot } from '@/types';
import { waitingForReading } from '../ledgerModel';
import { failureText } from '../usageFormat';
import { bumpUsageVersion } from '../usageRefresh';
import styles from '../QuotaPage.module.scss';

export function NoAccounts({ saving = false }: { saving?: boolean }) {
  const { t } = useTranslation();
  return (
    <EmptyState
      title={t('quota_ledger.empty_title')}
      description={t('quota_ledger.empty_none_desc')}
      action={
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => leaveFor('/oauth', saving, t('quota_choice.leaving'))}
        >
          {t('quota_ledger.connect')}
        </button>
      }
    />
  );
}

/** Only a successful account list can distinguish first use from waiting for quota. */
export function EmptyReport({
  snapshot,
  tab,
  title,
  saving,
}: {
  snapshot?: QuotaPilotSnapshot | null;
  tab: string;
  title: string;
  saving?: boolean;
}) {
  const { t } = useTranslation();
  if (snapshot) {
    const providers = Object.values(snapshot.providers);
    if (
      !providers.some((p) => p.credentials.length) &&
      !Object.values(snapshot.observed).some((p) => p.accounts)
    ) {
      return <NoAccounts saving={saving} />;
    }
    if (waitingForReading(snapshot, tab)) {
      return <EmptyState title={t('quota_usage.waiting')} />;
    }
  }
  return <EmptyState title={title} />;
}

export function ReadProblem({
  failure,
  title,
  retained = false,
  onRetry = bumpUsageVersion,
}: {
  failure: ReadFailure;
  /** What could not be read, where the page around it does not say so. */
  title?: string;
  retained?: boolean;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  const why = failureText(t, failure);
  const retry = (
    <button type="button" className="btn btn-secondary" onClick={onRetry}>
      {t('quota_settings.retry')}
    </button>
  );
  return retained ? (
    <div className={styles.notUpdated} role="status">
      <span>{t('quota_pilot.not_updated', { why })}</span>
      {retry}
    </div>
  ) : (
    <EmptyState
      icon={IconAlert}
      title={title ?? why}
      description={title && why}
      action={retry}
    />
  );
}
