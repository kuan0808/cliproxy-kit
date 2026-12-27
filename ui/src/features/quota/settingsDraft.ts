/**
 * What Settings reads from a policy and changes in it. Every function returns a new policy and
 * leaves the one given unchanged, so a step that undo brings back stays as it was.
 *
 * Pure: no React and no request. It ranks no account: the plugin's own preview says what a policy
 * would pick (docs/architecture.md, "Policy operations").
 */

import type { Effective, Order, Target } from '@/types/policy.gen';
import type { PolicyInput } from '@/types/quotaPilot';

/** How a provider's equally ready accounts rank; a provider the policy leaves out is `reset_first`. */
export type OrderMethod = 'reset_first' | 'most_left' | 'listed';

const copy = (policy: Effective): Effective => structuredClone(policy);

/** JSON with object keys sorted and arrays in their order: one text for one meaning. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The same JSON value, whatever order its object keys come in; arrays keep theirs. */
export const sameValue = (a: unknown, b: unknown) => stable(a) === stable(b);

/**
 * The same policy. An empty payer rule list or choice of accounts is the part left out, and a
 * missing reminder threshold is 0, as the plugin's digest has them.
 */
export function samePolicy(a: PolicyInput, b: PolicyInput): boolean {
  const plain = (policy: PolicyInput) => {
    const { claude_extra_usage: rules, accounts_in_use: choice, transfer, ...rest } = policy;
    return {
      ...rest,
      ...(transfer && { transfer: { remind_below_percent: 0, ...transfer } }),
      ...(rules && rules.length > 0 && { claude_extra_usage: rules }),
      ...(choice && Object.keys(choice).length > 0 && { accounts_in_use: choice }),
    };
  };
  return stable(plain(a)) === stable(plain(b));
}

// ---------- account order ----------

export const orderOf = (policy: Effective, provider: string): Order =>
  policy.account_order[provider] ?? { by: 'reset_first' };

// ---------- replacement order (the fallback map) ----------

export const supportsReplacement = (provider: string, target: string) =>
  (provider === 'claude' && (target === 'claude' || target === 'codex')) ||
  (provider === 'codex' && target === 'codex');

/**
 * Adds a step at the end. A step within the provider switches automatically; one to another
 * provider can only ask, the one mode the policy allows for a crossing.
 */
export function addStep(
  policy: Effective,
  provider: string,
  model: string,
  target: Pick<Target, 'provider' | 'model'>
): Effective {
  const key = `${provider}:${model}`;
  const steps = policy.fallback_map[key] ?? [];
  if (
    !supportsReplacement(provider, target.provider) ||
    !target.model ||
    (target.provider === provider && model === target.model) ||
    steps.length >= 8 ||
    steps.some((step) => step.provider === target.provider && step.model === target.model)
  )
    return policy;
  const mode = target.provider === provider ? 'auto' : 'ask';
  const next = copy(policy);
  next.fallback_map[key] = [...structuredClone(steps), { ...target, mode }];
  return next;
}

// ---------- one value: the waiting times and context limits ----------

/**
 * What a number field holds in the draft: the number typed, null when the field was emptied, or
 * text that is no number, as typed. The draft never fills an empty field with zero or a default:
 * the plugin's compiler turns null and text away at that field's path, as it would in a file.
 */
export type FieldValue = number | string | null;

// Compare significant digits and scale without expanding a user-supplied exponent.
function decimalKey(text: string) {
  const [mantissa, exponent = '0'] = text.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.replace(/^[+-]/, '').split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const significant = digits.replace(/0+$/, '');
  const scale = Number(exponent) - fraction.length + digits.length - significant.length;
  return `${significant}e${scale}`;
}

/** Leave invalid or lossy input as text for the compiler to reject at the field. */
export function fromText(text: string): FieldValue {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const number = Number(trimmed);
  if (!Number.isFinite(number) || !/^[+-]?[\d.]+(e[+-]?\d+)?$/i.test(trimmed)) return trimmed;
  return decimalKey(trimmed) === decimalKey(String(number)) ? number : trimmed;
}

/** The value at a dotted policy path (`recovery.first_rest_minutes`). */
export function valueAt(policy: Effective, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (value, name) =>
        value && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined,
      policy
    );
}

/** Sets one value; every other value, in its group too, stays as it was. */
export function setValue(policy: Effective, path: string, value: FieldValue): Effective {
  const next = copy(policy);
  const names = path.split('.');
  const last = names.pop()!;
  const group = names.reduce<Record<string, unknown>>(
    (at, name) => at[name] as Record<string, unknown>,
    next as unknown as Record<string, unknown>
  );
  group[last] = value;
  return next;
}

/** The ways a session may reach another provider, in the order Settings offers them. */
export const TRANSFER_MODES = ['suggest', 'manual', 'off'] as const;

/** Only the active reminder belongs in a preview, validation or save. */
export function submission(policy: Effective): PolicyInput {
  const { mode } = policy.transfer;
  return mode === 'suggest' ? policy : { ...policy, transfer: { mode } };
}

/**
 * A model's own context limit; null takes it off, so the model inherits the built-in size of its
 * family again. Never a silent zero.
 */
export function setContextLimit(policy: Effective, model: string, value: FieldValue): Effective {
  const next = copy(policy);
  if (value === null) delete next.context_lengths[model];
  else next.context_lengths[model] = value as number;
  return next;
}
