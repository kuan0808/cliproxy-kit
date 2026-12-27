import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { leaveFor } from '@/host';
import { useNow } from '@/hooks/useNow';
import { SECOND_CLOCK } from '@/utils/time/sharedClock';
import { unsaved, type SettingsStore } from '../../settingsStore';
import { DeskContext } from './context';

/** Gives the parts of the settings one store and one clock. Nothing else renders by the second. */
export function Desk({ store, children }: { store: SettingsStore; children: ReactNode }) {
  const { t } = useTranslation();
  const now = useNow(true, SECOND_CLOCK);
  const desk = useMemo(
    () => ({
      store,
      now,
      leaveFor: (route: string) => leaveFor(route, unsaved(store.get()), t('quota_choice.leaving')),
    }),
    [store, now, t]
  );
  return <DeskContext.Provider value={desk}>{children}</DeskContext.Provider>;
}
