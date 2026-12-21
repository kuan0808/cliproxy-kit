import { useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getTypeLabel } from '@/utils/providers';
import { kindLabel } from '../usageFormat';
import { Navigation, type Destination } from '../visit';
import styles from '../QuotaPage.module.scss';

export function ScopeLink({
  label,
  children,
  value,
  ...to
}: Destination & { label?: string; children?: ReactNode; value?: string }) {
  const nav = useContext(Navigation);
  const { t, i18n } = useTranslation();
  if (!nav) return children;
  const view = t(`quota_ledger.view_${to.view}`);
  const name = label || getTypeLabel(t, to.provider);
  return (
    <button
      type="button"
      className={styles.scopeLink}
      aria-description={value}
      aria-label={[view, name, kindLabel(t, to.kind, i18n.resolvedLanguage)].join(' · ')}
      onClick={() => nav.open(to)}
    >
      {children ?? view}
    </button>
  );
}
