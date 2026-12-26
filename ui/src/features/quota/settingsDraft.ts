/**
 * Settings' draft: a policy staged in this page, edited here until Save. Every function
 * returns a new policy and leaves the one given unchanged, so the draft keeps its undo history and
 * the policy it started from stays as it was.
 *
 * Pure: no React and no request. It ranks no account: the plugin's own preview says what a draft
 * would pick (docs/architecture.md, "Policy operations").
 */

import type { Effective, Order, Target } from '@/types/policy.gen';
import type { PolicyInput } from '@/types/quotaPilot';

/** How a provider's equally ready accounts rank; a provider the policy leaves out is `reset_first`. */
export const ORDER_METHODS = ['reset_first', 'most_left', 'listed'] as const;
export type OrderMethod = (typeof ORDER_METHODS)[number];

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

/**
 * The provider's accounts ranked by `by`. A list starts from `seed`, the references in the order
 * the plugin ranks them now, and keeps a list the policy already has. `reset_first` leaves the
 * provider out, which is what an empty account order means.
 */
export function setOrderMethod(
  policy: Effective,
  provider: string,
  by: OrderMethod,
  seed: string[]
): Effective {
  const next = copy(policy);
  const current = orderOf(policy, provider);
  if (by === 'reset_first') delete next.account_order[provider];
  else if (by === 'most_left') next.account_order[provider] = { by };
  else if (current.by === 'listed') return policy;
  else next.account_order[provider] = { by, accounts: [...new Set(seed)] };
  return next;
}

/** The listed references, [] unless the provider's order is a list. */
const listedOf = (policy: Effective, provider: string): string[] => {
  const order = orderOf(policy, provider);
  return order.by === 'listed' ? order.accounts : [];
};

const withListed = (policy: Effective, provider: string, accounts: string[]): Effective => {
  const next = copy(policy);
  next.account_order[provider] = { by: 'listed', accounts };
  return next;
};

/** Moves an item from one place to another; the others keep their order. */
function moved<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  if (from < 0 || from >= next.length || to < 0 || to >= next.length) return next;
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export const moveListed = (policy: Effective, provider: string, from: number, to: number) =>
  withListed(policy, provider, moved(listedOf(policy, provider), from, to));

/** Adds a reference at the end of the list. */
export const addListed = (policy: Effective, provider: string, reference: string) =>
  listedOf(policy, provider).includes(reference)
    ? policy
    : withListed(policy, provider, [...listedOf(policy, provider), reference]);

export function replaceListed(policy: Effective, provider: string, index: number, ref: string) {
  const accounts = listedOf(policy, provider);
  if (!ref || accounts.includes(ref) || !accounts[index]) return policy;
  return withListed(policy, provider, accounts.map((value, i) => (i === index ? ref : value)));
}

/** Removing the last missing reference restores reset order. */
export function removeListed(policy: Effective, provider: string, index: number): Effective {
  const accounts = listedOf(policy, provider);
  if (accounts.length <= 1 || index < 0 || index >= accounts.length) return policy;
  return withListed(
    policy,
    provider,
    accounts.filter((_, at) => at !== index)
  );
}

// ---------- replacement order (the fallback map) ----------

/** The fallback map's key for one requested model: `provider:model`. */
const sourceKey = (provider: string, model: string) => `${provider}:${model}`;

/** Edit only a concrete row. Only the plugin matches inherited patterns. */
export function ruleFor(policy: Effective, provider: string, model: string, source = '') {
  const own = sourceKey(provider, model);
  const map = policy.fallback_map;
  if (Object.prototype.hasOwnProperty.call(map, own))
    return { kind: 'exact', key: own, steps: map[own] };
  if (source && Object.prototype.hasOwnProperty.call(map, source)) {
    return { kind: 'inherited', key: source, steps: map[source] };
  }
  return { kind: 'none', key: '', steps: [] };
}

/**
 * The replacement orders a draft holds for a provider quota-pilot only observes (a Google product),
 * by source key: kept as written, never run, since no replacement there is verified.
 */
export const observedRules = (policy: Effective, provider: string): [string, Target[]][] =>
  Object.entries(policy.fallback_map)
    .filter(([key]) => key.startsWith(`${provider}:`))
    .sort(([a], [b]) => a.localeCompare(b));

const withSteps = (policy: Effective, provider: string, model: string, steps: Target[]) => {
  const next = copy(policy);
  next.fallback_map[sourceKey(provider, model)] = steps;
  return next;
};

/** A list of the model's own, starting as a copy of the one it inherits. */
export const ownSteps = (policy: Effective, provider: string, model: string, steps: Target[]) =>
  withSteps(policy, provider, model, structuredClone(steps));

/** Drops the model's own list, so the pattern that matches it decides again. */
export function inheritSteps(policy: Effective, provider: string, model: string): Effective {
  const next = copy(policy);
  delete next.fallback_map[sourceKey(provider, model)];
  return next;
}

/** An explicit empty list: no replacement for the model, whatever a pattern says. */
export const noReplacement = (policy: Effective, provider: string, model: string) =>
  withSteps(policy, provider, model, []);

/**
 * Adds a step at the end. A step within the provider switches automatically; one to another
 * provider can only ask, the one mode the policy allows for a crossing.
 */
export const supportsReplacement = (provider: string, target: string) =>
  (provider === 'claude' && (target === 'claude' || target === 'codex')) ||
  (provider === 'codex' && target === 'codex');

export function addStep(
  policy: Effective,
  provider: string,
  model: string,
  target: Pick<Target, 'provider' | 'model'>
): Effective {
  const steps = ruleFor(policy, provider, model).steps;
  if (
    !supportsReplacement(provider, target.provider) ||
    !target.model ||
    (target.provider === provider && model === target.model) ||
    steps.length >= 8 ||
    steps.some((step) => step.provider === target.provider && step.model === target.model)
  )
    return policy;
  const mode = target.provider === provider ? 'auto' : 'ask';
  return withSteps(policy, provider, model, [...structuredClone(steps), { ...target, mode }]);
}

export const removeStep = (policy: Effective, provider: string, model: string, index: number) =>
  withSteps(
    policy,
    provider,
    model,
    ruleFor(policy, provider, model).steps.filter((_, at) => at !== index)
  );

export const moveStep = (
  policy: Effective,
  provider: string,
  model: string,
  from: number,
  to: number
) => withSteps(policy, provider, model, moved(ruleFor(policy, provider, model).steps, from, to));

/**
 * Named examples, by the requested model they are for: staged as that model's own list only, so
 * every other rule stays as it was.
 */
const EXAMPLES: Record<string, { name: string; steps: Target[] }> = {
  'claude:claude-fable-5-2': {
    name: 'fable',
    steps: [
      { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
      { provider: 'codex', model: 'gpt-6.3-astra', mode: 'ask' },
    ],
  },
};

export const exampleFor = (provider: string, model: string) =>
  EXAMPLES[sourceKey(provider, model)] ?? null;

export const applyExample = (policy: Effective, provider: string, model: string) => {
  const example = exampleFor(provider, model);
  return example ? withSteps(policy, provider, model, structuredClone(example.steps)) : policy;
};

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

/** Keep the threshold in the undoable draft, including while its field is hidden. */
export function setTransferMode(policy: Effective, mode: Effective['transfer']['mode']): Effective {
  const next = copy(policy);
  next.transfer.mode = mode;
  return next;
}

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

/**
 * Which field a compiler problem is about: a number field's path (`idle_poll_minutes`), or
 * `context_lengths:<model>` for a model's limit, whose problem the compiler names by its place
 * among the limits sent. '' for a problem no field here holds.
 */
export function fieldOfProblem(problem: { path: string }, policy: Effective): string {
  const limit = /^policy\.context_lengths\[(\d+)\]$/.exec(problem.path);
  if (limit) {
    const model = Object.keys(policy.context_lengths)[Number(limit[1])];
    return model === undefined ? '' : `context_lengths:${model}`;
  }
  if (!problem.path.startsWith('policy.')) return '';
  const path = problem.path.slice('policy.'.length);
  const value = valueAt(policy, path);
  return value !== null && typeof value === 'object' ? '' : path;
}

// ---------- the draft and its history ----------

export interface DraftHistory {
  /** What the draft started from: the running policy or the editable rejected file. */
  base: Effective;
  draft: Effective;
  /**
   * Ids of the fields of a new rule, and of those the page itself emptied, that nobody left yet:
   * one still empty is not called a mistake.
   */
  waiting: string[];
  /** Earlier drafts, the latest last: undo takes them back one at a time. */
  past: { draft: Effective; waiting: string[] }[];
}

export const startDraft = (base: Effective): DraftHistory => ({
  base,
  draft: base,
  waiting: [],
  past: [],
});

/** A new draft; an edit that changes nothing keeps no history. */
export const edit = (
  history: DraftHistory,
  next: Effective,
  waiting = history.waiting
): DraftHistory =>
  samePolicy(next, history.draft)
    ? history
    : {
        ...history,
        draft: next,
        waiting,
        past: [...history.past, { draft: history.draft, waiting: history.waiting }],
      };

export const undo = (history: DraftHistory): DraftHistory =>
  history.past.length === 0
    ? history
    : { ...history, ...history.past[history.past.length - 1], past: history.past.slice(0, -1) };

/** Back to the policy the draft started from, which undo can take back too. */
export const discard = (history: DraftHistory) => edit(history, history.base, []);

/** The shipped defaults, in the draft only. */
export const restoreDefaults = (history: DraftHistory, defaults: Effective) =>
  edit(history, structuredClone(defaults), []);

export const isDirty = (history: DraftHistory) =>
  !samePolicy(submission(history.draft), submission(history.base));

/**
 * Where focus goes after an item moved to `to` in a list of `length`: the same arrow, up or down,
 * on the item, or the other one when the item reached the end the arrow points to.
 */
export function focusAfterMove(
  from: number,
  to: number,
  length: number
): { index: number; arrow: 'up' | 'down' } {
  const arrow = to < from ? 'up' : 'down';
  if (arrow === 'up' && to === 0) return { index: to, arrow: 'down' };
  if (arrow === 'down' && to === length - 1) return { index: to, arrow: 'up' };
  return { index: to, arrow };
}

/** An order or list is one choice. Splitting a list by index can attach permissions
 * to a different caller or restore a deleted step. Map keys are literal model names. */
export interface Difference {
  field: keyof Effective;
  key?: string;
  saved: unknown;
  edit: unknown;
}

export function applySavedValue(draft: Effective, { field, key, saved }: Difference): Effective {
  const replace = (object: object, name: string) => {
    const updated: Record<string, unknown> = { ...object, [name]: saved };
    if (saved === undefined) delete updated[name];
    return updated;
  };
  if (key === undefined) return replace(draft, field) as Effective;
  return { ...draft, [field]: replace(draft[field] as object, key) };
}

/** Preserve only local edits over the latest revision. Never replay a stale Undo stack. */
export function reconcile(history: DraftHistory, saved: Effective, pending: Difference[]) {
  const { base, draft, waiting } = history;
  let merged = draft;
  const conflicts: Difference[] = [];
  const compare = (difference: Difference, original: unknown) => {
    const { edit, saved: value } = difference;
    if (sameValue(edit, value)) return;
    const unresolved = pending.some(
      ({ field, key }) => field === difference.field && key === difference.key
    );
    if (sameValue(original, value) && !unresolved) return;
    if (sameValue(edit, original)) merged = applySavedValue(merged, difference);
    else conflicts.push(difference);
  };
  const fields = new Set([
    ...Object.keys(base),
    ...Object.keys(saved),
    ...Object.keys(draft),
  ] as (keyof Effective)[]);
  for (const field of fields) {
    const before = base[field];
    const after = saved[field];
    const local = draft[field];
    if (
      field !== 'claude_extra_usage' &&
      typeof before === 'object' &&
      before &&
      typeof after === 'object' &&
      after &&
      typeof local === 'object' &&
      local
    ) {
      const value = (object: object, key: string) =>
        Object.prototype.hasOwnProperty.call(object, key)
          ? (object as Record<string, unknown>)[key]
          : undefined;
      for (const key of new Set([
        ...Object.keys(before),
        ...Object.keys(after),
        ...Object.keys(local),
      ])) {
        compare(
          { field, key, saved: value(after, key), edit: value(local, key) },
          value(before, key)
        );
      }
    } else {
      compare({ field, saved: after, edit: local }, before);
    }
  }
  return { history: { ...startDraft(saved), draft: merged, waiting }, conflicts };
}
