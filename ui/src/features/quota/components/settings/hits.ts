/** What the search finds: each part of the page has a function here that lists its own. */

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
import { providerTitle } from '../../usageFormat';
import { someOut } from './rows';

export interface Hit {
  /** The `data-part` it leads to. */
  part: string;
  /** What takes the focus in it. Its heading does without this, or when that is not there. */
  focus?: string;
  label: string;
  place?: string;
  /** What it is set to now. */
  value?: string;
  /** Other words people may type for it. Never shown. */
  more: string;
}

/** The accounts of each provider, and what happens when those in use have run out. */
export function accountHits(v: Voice, w: World, p: Policy, now: number): Hit[] {
  const say = v.words('quota_accounts');
  const shown = PROVIDERS.filter((provider) => accountsOf(w, p, provider).length > 0);
  return [
    ...shown.map((provider) => ({
      part: provider,
      label: `${providerTitle(provider)} ${v.say('open_accounts')}`,
      value: v.t(`quota_settings.order_${orderOf(p, provider).by}`),
      more: [
        say('find_accounts'),
        v.say('all_on'),
        ...accountsOf(w, p, provider).map(v.label),
      ].join(' '),
    })),
    ...shown.map((provider) => ({
      part: provider,
      focus: '[data-foot]:not([inert]) [data-out]',
      label: v.say('when_out'),
      place: providerTitle(provider),
      value: someOut(p, serving(w, p, provider, now), now)
        ? say(`out_${whenUsedUp(p, provider)}_short`)
        : say('find_all_on'),
      more: [say('out_stop'), say('out_others'), say('out_others_short')].join(' '),
    })),
  ];
}
