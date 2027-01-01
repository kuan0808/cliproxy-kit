/** What the search finds: each part of the page has a function here that lists its own. */

import { getTypeLabel } from '@/utils/providers';
import {
  accountsOf,
  PROVIDERS,
  serving,
  whenUsedUp,
  type Policy,
  type World,
} from '../../accountChoice';
import { orderOf } from '../../settingsDraft';
import type { Voice } from '../../settingsWords';
import type { Hit } from './goto';
import { someOut } from './rows';

/** The accounts of each provider, and what happens when those in use have run out. */
export function accountHits(v: Voice, w: World, p: Policy, now: number): Hit[] {
  const say = v.words('quota_accounts');
  const shown = PROVIDERS.filter((provider) => accountsOf(w, p, provider).length > 0);
  return [
    ...shown.map((provider) => ({
      to: { part: provider },
      label: `${getTypeLabel(v.t, provider)} ${v.say('open_accounts')}`,
      value: v.t(`quota_settings.order_${orderOf(p, provider).by}`),
      more: [
        say('find_accounts'),
        v.say('all_on'),
        ...accountsOf(w, p, provider).map(v.label),
      ].join(' '),
    })),
    ...shown.map((provider) => ({
      to: { part: provider, focus: '[data-foot]:not([inert]) [data-out]' },
      label: v.say('when_out'),
      place: getTypeLabel(v.t, provider),
      value: someOut(p, serving(w, p, provider, now), now)
        ? say(`out_${whenUsedUp(p, provider)}_short`)
        : say('find_all_on'),
      more: [say('out_stop'), say('out_others'), say('out_others_short')].join(' '),
    })),
  ];
}
