/**
 * What comes when a model has run out, as the settings page shows and changes it: one path for each
 * entry of `fallback_map`, and one for each model somebody may pay for. The plugin says what
 * happens at a step; `skipOf` stands in between a press and its next answer.
 *
 * Pure: no React, no request and no clock of its own.
 */

import type { QuotaPilotPolicySchema, QuotaPilotSnapshot } from '@/types';
import type { Target } from '@/types/policy.gen';
import {
  payerRules,
  payingNow,
  payMode,
  PROVIDERS,
  sameChoice,
  serving,
  skipOf,
  usedUp,
  type Policy,
  type Provider,
  type World,
} from './accountChoice';
import { addStep, supportsReplacement } from './settingsDraft';
import { ruleKey } from './settingsWords';

/** As many steps as the plugin takes. */
const MOST_STEPS = 8;

export interface Path {
  /** As the settings file writes it: `claude:claude-fable-5-2`, or a pattern such as `claude:*`. */
  key: string;
  provider: Provider;
  model: string;
  /** The entry whose steps these are: its own, a pattern that covers it, or '' for neither. */
  source: string;
  steps: Target[];
}

const has = (p: Policy, key: string) => Object.prototype.hasOwnProperty.call(p.fallback_map, key);
export const isPattern = (key: string) => key.endsWith('*');
const partsOf = (key: string) => {
  const at = key.indexOf(':');
  return { provider: key.slice(0, at) as Provider, model: key.slice(at + 1) };
};
export const keyOf = (provider: Provider, model: string) => `${provider}:${model}`;
export const stepId = (step: Pick<Target, 'provider' | 'model'>) =>
  `${step.provider}:${step.model}`;

/** The pattern that decides for a model without steps of its own; '' for none. */
function patternFor(p: Policy, key: string): string {
  const others = { ...p.fallback_map };
  delete others[key];
  const found = ruleKey({ ...p, fallback_map: others }, key);
  return found === key ? '' : found;
}

export function pathOf(p: Policy, key: string): Path {
  const source = has(p, key) ? key : patternFor(p, key);
  const steps = source ? p.fallback_map[source] : [];
  // A pattern can lead to the very model it covers, which is no step for that one.
  return { key, ...partsOf(key), source, steps: steps.filter((step) => stepId(step) !== key) };
}

/** Every path, served models first in the plugin's order, then the wider and wider patterns. */
export function pathsOf(w: World, p: Policy, fresh = ''): Path[] {
  const paid = payerRules(p)
    .filter(payMode)
    .map((rule) => keyOf('claude', rule.model));
  // Rules for a provider the plugin only observes stay in the file and are not shown.
  const mine = Object.keys(p.fallback_map).filter((key) =>
    PROVIDERS.includes(partsOf(key).provider)
  );
  const keys = [...new Set([...mine, ...paid, ...(fresh ? [fresh] : [])])];
  const served = PROVIDERS.flatMap((provider) => w.models[provider].map((m) => keyOf(provider, m)));
  const place = (key: string) => {
    if (isPattern(key)) return served.length + 1000 - key.length;
    const at = served.indexOf(key);
    return at < 0 ? served.length : at;
  };
  return keys.sort((a, b) => place(a) - place(b) || (a < b ? -1 : 1)).map((key) => pathOf(p, key));
}

/** The served models that have no path yet and can get one: a pattern's steps, or a first step. */
export const withoutPath = (w: World, p: Policy, fresh = '') => {
  const shown = pathsOf(w, p, fresh).map((path) => path.key);
  const can = (path: Path) => path.steps.length > 0 || freeSteps(w, path).length > 0;
  return PROVIDERS.flatMap((provider) =>
    w.models[provider]
      .map((model) => ({ provider, model, key: keyOf(provider, model) }))
      .filter(({ key }) => !shown.includes(key) && can(pathOf(p, key)))
  );
};

/** "Other models stop" is true for some model: no pattern covers all of both providers. */
export const othersStop = (p: Policy) =>
  !PROVIDERS.every((provider) => has(p, keyOf(provider, '*')));

/** What can replace it: models it may go to that are not on the way yet. */
export const freeSteps = (w: World, path: Path) =>
  path.steps.length >= MOST_STEPS
    ? []
    : PROVIDERS.filter((provider) => supportsReplacement(path.provider, provider))
        .flatMap((provider) => w.models[provider].map((model) => ({ provider, model })))
        .filter(
          (to) => stepId(to) !== path.key && !path.steps.some((s) => stepId(s) === stepId(to))
        );

export const withPath = (p: Policy, key: string, steps: Target[]): Policy => ({
  ...p,
  fallback_map: { ...p.fallback_map, [key]: steps },
});
/** Its own entry goes, so a pattern that covers it decides again. */
export function withoutOwn(p: Policy, key: string): Policy {
  const map = { ...p.fallback_map };
  delete map[key];
  return { ...p, fallback_map: map };
}
/** The mode follows from where it leads: the plugin allows no other. */
export const withStep = (p: Policy, path: Path, to: Pick<Target, 'provider' | 'model'>): Policy =>
  addStep(withPath(p, path.key, path.steps), path.provider, path.model, to);

/**
 * Whether its entry can go: it is empty, and something else shows once it is gone. A model somebody
 * pays for keeps its row, so there only the pattern behind it is news.
 */
export const canDrop = (p: Policy, { key, steps }: Path) =>
  has(p, key) &&
  steps.length === 0 &&
  (!!patternFor(p, key) ||
    !payerRules(p).some((rule) => payMode(rule) && keyOf('claude', rule.model) === key));

// ---------- what happens at a step ----------

type Answers = QuotaPilotSnapshot['config']['fallbackMap'];

/** The plugin's own word about the steps, while what it runs is what the page shows. */
export function answersOf(
  snapshot: QuotaPilotSnapshot | null,
  schema: QuotaPilotPolicySchema | null,
  w: World,
  p: Policy,
  now: number
): Answers | null {
  const active = schema?.active;
  if (!snapshot || !active?.effective || snapshot.policy?.digest !== active.digest) return null;
  return sameChoice(w, active.effective as Policy, p, now) ? snapshot.config.fallbackMap : null;
}

export type StepWhy =
  /** Passed over. */
  | 'mode'
  | 'none'
  | 'off'
  | 'spent'
  | 'paid'
  | 'unserved'
  | 'other'
  /** Stops there. */
  | 'context'
  /** Would run, with something to know about it. */
  | 'ask'
  | 'unread'
  | 'unchecked'
  | 'after'
  | null;

export interface StepState {
  says: 'auto' | 'ask' | 'skipped' | 'paid' | 'context';
  why: StepWhy;
}

const SKIPS: StepWhy[] = ['mode', 'none', 'off', 'spent', 'unserved', 'other'];

export function stepState(
  w: World | null,
  p: Policy,
  path: Path,
  step: Target,
  answers: Answers | null,
  now: number
): StepState {
  const said = answers?.[path.source]?.find((one) => stepId(one) === stepId(step));
  const why = said ? told(w, p, step, said, now) : guessed(w, p, path, step, now);
  // Somebody pays for this model when it is asked for, which does not make it a replacement.
  if (why === 'spent' && w && payingNow(w, p, now).some((rule) => rule.model === step.model))
    return { says: 'paid', why: 'paid' };
  if (SKIPS.includes(why)) return { says: 'skipped', why };
  if (why === 'context') return { says: 'context', why };
  return { says: step.mode, why: why ?? (step.mode === 'ask' ? 'ask' : null) };
}

function told(
  w: World | null,
  p: Policy,
  step: Target,
  { stop, offer, after }: Answers[string][number],
  now: number
): StepWhy {
  if (after > 0) return 'after';
  if (offer === 'used_up') return 'spent';
  switch (stop.replace(/^target_/, '')) {
    case '':
      return null;
    case 'transfer_manual':
    case 'transfer_off':
      return 'mode';
    case 'used_up':
      return 'spent';
    case 'unserved':
      return nobody(w, p, step, now) ?? 'unserved';
    case 'context_unknown':
      return 'context';
    case 'unread':
      return 'unread';
    case 'unchecked':
      return 'unchecked';
  }
  return 'other';
}

function nobody(w: World | null, p: Policy, step: Target, now: number): StepWhy {
  if (!w) return null;
  const s = serving(w, p, step.provider as Provider, now);
  return s.state === 'empty' ? 'none' : s.on.length || s.filling.length ? null : 'off';
}

function guessed(w: World | null, p: Policy, path: Path, step: Target, now: number): StepWhy {
  if (w) {
    const why = skipOf(w, p, path.key, step, now);
    if (why !== 'spent') return why;
    return usedUp(serving(w, p, step.provider as Provider, now)) ? 'spent' : 'other';
  }
  return step.provider !== path.provider && p.transfer.mode !== 'suggest' ? 'mode' : null;
}

/** What "Switching to Codex" means now, the last part of `codex_now_*`. */
export function codexNow(w: World | null, p: Policy, now: number) {
  const { mode } = p.transfer;
  if (mode !== 'suggest' || !w) return mode;
  const s = serving(w, p, 'codex', now);
  return s.state === 'empty' ? 'none' : s.on.length || s.filling.length ? mode : 'asleep';
}
