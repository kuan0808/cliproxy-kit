/** Policy v1 as the plugin answers it (`plugin/policy`); values are made up. */

import type { Effective } from '@/types/policy.gen';

/** The shipped defaults' shape. */
export const DEFAULTS: Effective = {
  version: 1,
  min_five_hour_left_percent: 25,
  idle_poll_minutes: 10,
  context_lengths: {},
  account_order: {},
  fallback_map: {},
  switching: { refill_soon_minutes: 30, move_after_idle_hours: 1, return_after_idle_hours: 6 },
  transfer: { mode: 'suggest', remind_below_percent: 10 },
  recovery: {
    retry_window_seconds: 60,
    rest_window_minutes: 5,
    first_rest_minutes: 5,
    max_rest_minutes: 60,
  },
};
