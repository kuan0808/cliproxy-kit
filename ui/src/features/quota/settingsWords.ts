/**
 * What the settings say in the reader's language: times, names, and what a change did in one to
 * four short sentences.
 */

import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { QuotaPilotPolicyProblem, QuotaPilotPolicySchema } from '@/types';
import type { PayerRule, Target } from '@/types/policy.gen';
import { getTypeLabel } from '@/utils/providers';
import { unbroken } from '@/utils/time/relativeTime';
import {
  accountOf,
  accountsOf,
  backAt,
  eachClient,
  forClient,
  lentUntil,
  payersOf,
  payingNow,
  payMode,
  PROVIDERS,
  ranked,
  sameChoice,
  serving,
  settled,
  standing,
  stepsTaken,
  takersOf,
  unpaidOf,
  whenUsedUp,
  type AccountFacts,
  type Policy,
  type World,
} from './accountChoice';
import type { Clients } from './hooks/usePayerSelectors';
import { fallbackSource } from './pickText';
import { orderOf, sameValue, valueAt } from './settingsDraft';
import { allowed, usable } from './settingsExtra';
import { amount, fieldKey, NUMBERS, problemLine, REMIND } from './settingsFields';
import type { Note } from './settingsStore';
import { formatDayTime, formatTime, ledgerReset, modelName } from './usageFormat';

const DAY = 86_400_000;

export type Line = { key: string; text: string; tone?: 'stop' };

/** Chinese takes no space between two of its own characters, which a filled-in word can leave. */
const close = (text: string) =>
  text.replace(/([\u4e00-\u9fff，。：、]) +(?=[\u4e00-\u9fff「])/g, '$1');

export function voiceOf(t: TFunction, locale: string | undefined, now: number) {
  /** The words of one group of the language files. */
  const words = (group: string) => (key: string, params?: Record<string, unknown>) =>
    close(t(`${group}.${key}`, params));
  const say = words('quota_choice');
  /** Rounded up, so nothing comes back before the time it says. */
  const minute = (at: number) => Math.ceil(at / 60_000) * 60_000;
  const today = (at: number) =>
    new Date(minute(at)).toDateString() === new Date(now).toDateString();
  /** A time in a sentence, never broken over two lines. */
  const when = (at: number) => (today(at) ? formatTime : formatDayTime)(minute(at), locale);
  /** In a row: the weekday is enough inside a week, the date after that. */
  const short = (at: number) => {
    if (today(at)) return formatTime(minute(at), locale);
    const day =
      at - now > 6.5 * DAY
        ? ({ month: 'numeric', day: 'numeric' } as const)
        : ({ weekday: 'short' } as const);
    const clock = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
    const text = new Intl.DateTimeFormat(locale, { ...day, ...clock }).format(minute(at));
    return unbroken(text.replace(',', ''));
  };
  /** A reset inside a sentence, and one that stands alone. */
  const rowTime = (at: number) =>
    ledgerReset(t, at, now, locale)?.inline ?? t('quota_ledger.reset_unknown');
  const loneTime = (at: number) =>
    ledgerReset(t, at, now, locale)?.text ?? t('quota_ledger.reset_unknown');
  const list = (names: string[]) => names.join(t('quota_usage.list_separator'));
  /** As the Ledger writes it. */
  const money = (hundredths: number, currency: string) => {
    const digits = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
    const figure = new Intl.NumberFormat(locale, digits).format(hundredths / 100);
    return currency ? `${currency}\u00a0${figure}` : figure;
  };
  const label = (a: AccountFacts) => a.label || t('quota_settings.unknown_account');
  return { t, locale, words, say, when, short, rowTime, loneTime, list, money, label };
}
export type Voice = ReturnType<typeof voiceOf>;

export function useSay(now: number): Voice {
  const { t, i18n } = useTranslation();
  return voiceOf(t, i18n.resolvedLanguage, now);
}

// ---------- parts of a sentence ----------

const nameOf = (v: Voice, w: World, p: Policy, reference: string) =>
  v.label(accountOf(w, p, reference));

/** The limit and what is used of it; '' while that is not known. */
export function amountsText(v: Voice, w: World, p: Policy, reference: string) {
  const { extra } = accountOf(w, p, reference);
  if (extra && !extra.on) return v.say('extra_gone');
  if (!extra || extra.limit === null || extra.used === null) return '';
  const { limit, used, currency } = extra;
  return v.say('extra_amounts', { limit: v.money(limit, currency), used: v.money(used, currency) });
}

/** A step that is passed over is not promised. */
const stepsText = (v: Voice, steps: Target[]) =>
  steps
    .map((step) => v.say(`eff_step_${step.mode}`, { model: modelName(step.model) }))
    .join(v.say('eff_steps_then'));

/** What happens to a model that is used up when he presses nothing. */
export function elseText(v: Voice, w: World, p: Policy, model: string, now: number) {
  const [payer] = payersOf(w, p, model, now);
  if (payer) return v.say('extra_else_paid', { account: nameOf(v, w, p, payer.account_reference) });
  const steps = stepsTaken(w, p, ruleKey(p, `claude:${model}`), now);
  return v.say(steps.length ? 'extra_else_chain' : 'extra_else_stop');
}

/**
 * The entry of the replacement models that decides for `provider:model` or a pattern: its own,
 * else the longest pattern that covers it (`Matches`, plugin/policy/replacement.go).
 */
export function ruleKey(p: Policy, own: string) {
  if (Object.prototype.hasOwnProperty.call(p.fallback_map, own)) return own;
  const fits = Object.keys(p.fallback_map).filter(
    (key) => key.endsWith('*') && own.startsWith(key.slice(0, -1))
  );
  return fits.sort((a, b) => b.length - a.length)[0] ?? own;
}

/** Who was allowed to pay and does not, with the reason: those with the same reason in one sentence. */
export function unpaidText(v: Voice, w: World, p: Policy, references: string[], now: number) {
  const why = new Map<string, { key: string; until: number | null; labels: string[] }>();
  for (const reference of new Set(references)) {
    const reason = unpaidOf(w, p, reference, now);
    if (!reason) continue;
    const until = reason === 'off' ? backAt(p, accountOf(w, p, reference), now) : null;
    const key = until === null ? reason : 'until';
    const id = `${key} ${until}`;
    const one = why.get(id) ?? { key, until, labels: [] };
    one.labels.push(nameOf(v, w, p, reference));
    why.set(id, one);
  }
  return [...why.values()].map(({ key, until, labels }) =>
    v.say(`unpaid_${key}`, {
      account: v.list(labels),
      count: labels.length,
      when: until === null ? '' : v.when(until),
    })
  );
}

/** Several may pay for one model: who does first, and who after. */
export function turnText(v: Voice, w: World, p: Policy, model: string, now: number) {
  const names = payersOf(w, p, model, now).map((r) => nameOf(v, w, p, r.account_reference));
  const [first, ...rest] = names;
  // The sentence follows another one, so its first space stays.
  return rest.length ? v.say('extra_turn', { first, next: v.list(rest) }) : '';
}

/** Which models somebody pays for right now, and who. */
export function paidText(
  v: Voice,
  w: World,
  p: Policy,
  now: number,
  key = 'quota_choice.paid_now'
) {
  const by = new Map<string, Set<string>>();
  for (const { account_reference: ref, model } of payingNow(w, p, now))
    by.set(ref, (by.get(ref) ?? new Set()).add(modelName(model)));
  return [...by].map(([ref, models]) =>
    close(v.t(key, { account: nameOf(v, w, p, ref), model: v.list([...models]) }))
  );
}

/** Whoever is paid for has every Claude model paid for, so none of them has stopped. */
export function allPaid(w: World, p: Policy, now: number) {
  const paid = eachClient(p)
    .map((own) => payingNow(w, own, now).map((rule) => rule.model))
    .filter((models) => models.length > 0);
  const all = (models: string[]) => w.models.claude.every((model) => models.includes(model));
  return w.models.claude.length > 0 && paid.length > 0 && paid.every(all);
}

// ---------- what a change did ----------

const ids = (accounts: AccountFacts[]) => accounts.map((a) => a.id).sort();

/** The accounts of one provider: who is used, where new sessions start and what follows from it. */
function accountLines(
  v: Voice,
  w: World,
  provider: (typeof PROVIDERS)[number],
  base: Policy,
  next: Policy,
  now: number
): Line[] {
  const { t, when, list, label } = v;
  const lines: Line[] = [];
  const [before, after] = [base, next].map((p) => serving(w, p, provider, now));
  const [was, is] = [base, next].map((p) => accountsOf(w, p, provider));
  const state = (p: Policy, a: AccountFacts) => [
    standing(p, a, now),
    backAt(p, a, now),
    lentUntil(p, a, now),
  ];
  const all = [...is, ...was.filter((a) => !is.some((b) => b.id === a.id))];
  const gone = all.filter((a) => !is.some((b) => b.id === a.id));
  const used = !sameValue(ids(before.on), ids(after.on));
  const offs =
    used || gone.length > 0 || all.some((a) => !sameValue(state(base, a), state(next, a)));
  const by = orderOf(next, provider).by;
  const order = !sameValue(orderOf(base, provider), orderOf(next, provider));
  const moved =
    order &&
    (orderOf(base, provider).by !== by ||
      !sameValue(
        ranked(w, base, provider, now)
          .map((a) => a.id)
          .filter((id) => !gone.some((a) => a.id === id)),
        ranked(w, next, provider, now).map((a) => a.id)
      ));
  const rule = whenUsedUp(next, provider);
  const out = whenUsedUp(base, provider) !== rule;
  if (!offs && !order && !out) return lines;

  const set = (key: string, params: object = {}, tone?: 'stop') =>
    lines.push({
      key: `${provider}-${key}-${lines.length}`,
      text: v.say(key, { provider: getTypeLabel(v.t, provider), ...params }),
      tone,
    });
  const names = (accounts: AccountFacts[]) => list(accounts.map(label));
  const untils = () => {
    for (const a of is) {
      const at = backAt(next, a, now);
      if (at !== null && standing(next, a, now) === 'off' && at !== backAt(base, a, now))
        set('eff_until', { account: label(a), when: when(at) });
    }
  };

  if (after.state === 'none') {
    set('eff_none', {}, 'stop');
    untils();
    return lines;
  }
  // Where new sessions start is the plugin's to say. Without its answer only one account is sure.
  const sure = settled(w, next, provider) || after.able.length === 1;
  const [first] = after.able;
  const lent = after.using.filter(
    (a) => standing(next, a, now) === 'lent' && standing(base, a, now) !== 'lent'
  );
  const paid = provider === 'claude' ? paidText(v, w, next, now) : [];
  const fills = !sameValue(ids(before.filling), ids(after.filling));
  if (lent.length && before.state === 'out' && after.spent) {
    const until = lentUntil(next, lent[0], now)!;
    const account = label(after.spent.account);
    set('eff_fill_until', { others: names(lent), account, when: when(until) });
    if (rule === 'stop') set('eff_fill_once');
  } else if (after.state === 'filling') {
    if (fills && after.spent)
      set('eff_fill', { others: names(after.filling), account: label(after.spent.account) });
    if (fills && out) set('eff_fill_stays');
  } else if (after.state === 'out' && paid.length)
    set(allPaid(w, next, now) ? 'eff_all_paid' : 'eff_out_paid', { who: list(paid) }, 'stop');
  else if (after.state === 'out') set('eff_out', {}, 'stop');
  else if (used && after.on.length === 1) {
    const account = label(after.on[0]);
    set('eff_only', { account });
    const [back] = after.off.flatMap((a) => backAt(next, a, now) ?? []).sort((x, y) => x - y);
    if (rule === 'stop' && after.off.length)
      set(back ? 'eff_only_out_until' : 'eff_only_out', { account, when: back && when(back) });
  } else if (used && sure && first)
    set('eff_use', { accounts: names(after.on), first: label(first) });
  else if (used)
    for (const a of all) {
      if (!before.on.includes(a) && after.on.includes(a)) set('eff_keep', { account: label(a) });
      if (before.on.includes(a) && standing(next, a, now) === 'off' && !backAt(next, a, now))
        set('eff_open', { account: label(a) });
    }
  else if (moved && sure && after.able.length > 1)
    set('eff_order', { first: label(first), accounts: names(after.able.slice(1)) });
  else if (moved && after.on.length === 1) set('eff_only', { account: label(after.on[0]) });

  for (const a of all)
    if (standing(base, a, now) === 'lent' && standing(next, a, now) === 'on' && !gone.includes(a))
      set('eff_keep', { account: label(a) });
  for (const a of gone) set('eff_forget', { account: label(a) });
  untils();
  const left = is.filter((a) => standing(next, a, now) === 'off');
  const waited = left.every((a) => standing(base, a, now) === 'new');
  for (const a of left)
    if (!backAt(next, a, now) && (waited || backAt(base, a, now)))
      set('eff_open', { account: label(a) });
  if (by !== orderOf(base, provider).by)
    set(by === 'listed' ? 'eff_own' : 'eff_by', { order: t(`quota_settings.order_${by}`) });
  if (offs && takersOf(after).length) {
    const moves = before.using.filter((a) => !after.using.includes(a) && a.sessions > 0);
    const count = moves.reduce((sum, a) => sum + a.sessions, 0);
    if (count) set('eff_move', { account: names(moves), count });
  }
  const lends = after.using.some((a) => standing(next, a, now) === 'lent');
  if (out && after.state !== 'filling' && (!offs || lends))
    set(rule === 'stop' ? 'eff_stop' : 'eff_others');
  return lines;
}

const samePayer = (a: PayerRule, b: PayerRule) =>
  a.account_reference === b.account_reference && a.model === b.model;

/** Paying: what was allowed or ended, and who stops or starts again because of the accounts. */
function payerLines(v: Voice, w: World, base: Policy, next: Policy, clients: Clients, now: number) {
  const { say } = v;
  const text = (p: Policy, rule: PayerRule, key: string, otherwise = '') =>
    say(key, {
      account: nameOf(v, w, p, rule.account_reference),
      model: modelName(rule.model),
      else: otherwise,
    });
  const live = [base, next].map((p) => usable(p, null, clients));
  const [had, has] = live.map(allowed);
  /** What the rules let one account pay for one model, whichever client asks. */
  const mode = (rules: PayerRule[], rule: PayerRule) => {
    const modes = rules.filter((r) => samePayer(r, rule)).map(payMode);
    return modes.includes('automatic') ? 'automatic' : (modes[0] ?? null);
  };
  const each = (rules: PayerRule[]) =>
    rules.filter((rule, at) => rules.findIndex((r) => samePayer(r, rule)) === at);

  const lines: Line[] = [];
  /** Said right after what changed. */
  const after: Line[] = [];
  for (const one of each(has)) {
    const how = mode(has, one)!;
    const rule = has.find((r) => samePayer(r, one) && payMode(r) === how)!;
    const key = `x-${rule.account_reference}-${rule.model}`;
    const [is, was] = [next, base].map((p) => !unpaidOf(w, p, rule.account_reference, now));
    if (mode(had, rule) === how) {
      if (is === was) continue;
      const line = text(next, rule, is ? `eff_pay_back_${how}` : 'eff_pay_off');
      if (!after.some((l) => l.text === line)) after.unshift({ key, text: line });
      continue;
    }
    if (!is) {
      const [why] = unpaidText(v, w, next, [rule.account_reference], now);
      lines.push({ key, text: `${why}${say('stop')}` });
      continue;
    }
    const own = forClient(live[1], rule.payer_scope);
    const turn = how === 'automatic' ? turnText(v, w, own, rule.model, now) : '';
    const paysNow = payingNow(w, own, now).some((r) => samePayer(r, rule));
    const [payer] = how === 'automatic' ? payersOf(w, own, rule.model, now) : [rule];
    const says = paysNow
      ? text(next, rule, 'eff_extra_now')
      : text(next, payer, `eff_extra_${how}`, elseText(v, w, own, rule.model, now));
    lines.push({ key, text: `${says}${turn}` });
  }
  for (const rule of each(allowed(base)))
    if (!mode(allowed(next), rule))
      lines.push({
        key: `n-${rule.account_reference}-${rule.model}`,
        text: text(base, rule, 'eff_extra_off'),
      });
  // The order of the accounts is also the order in which they pay.
  for (const { model, payer_scope } of has) {
    const [was, is] = live.map((p) =>
      payersOf(w, forClient(p, payer_scope), model, now).map((rule) => rule.account_reference)
    );
    const key = `t-${is[0]}-${model}`;
    if (lines.some((line) => line.key === key)) continue;
    if (is.length > 1 && was[0] !== is[0] && sameValue([...was].sort(), [...is].sort()))
      lines.push({
        key,
        text: say('eff_turn', { model: modelName(model), account: nameOf(v, w, next, is[0]) }),
      });
  }
  return { after, lines };
}

/** What a change did, the most important first. `w` is the plugin's answer to it. */
export function effects(
  v: Voice,
  w: World,
  base: Policy,
  next: Policy,
  clients: Clients,
  now: number
): Line[] {
  const { t, say, locale } = v;
  const live = usable(next, null, clients);
  const lines = PROVIDERS.flatMap((provider) => accountLines(v, w, provider, base, live, now));
  const payers = payerLines(v, w, base, next, clients, now);

  const chains = new Set([...Object.keys(base.fallback_map), ...Object.keys(next.fallback_map)]);
  for (const from of chains) {
    if (sameValue(base.fallback_map[from] ?? null, next.fallback_map[from] ?? null)) continue;
    const [provider, name] = from.split(':');
    const model = name.endsWith('*') ? fallbackSource(t, from) : modelName(name);
    // Without its own way a model follows a pattern again.
    const steps = stepsTaken(w, next, ruleKey(next, from), now);
    const firsts = eachClient(live).flatMap((own) => payersOf(w, own, name, now).slice(0, 1));
    const paid = provider === 'claude' ? firsts.map((rule) => rule.account_reference) : [];
    // Who pays by itself does so before any replacement, and then nothing stops.
    for (const ref of new Set(paid)) {
      const account = nameOf(v, w, next, ref);
      const line = say('eff_extra_automatic', { account, model });
      lines.push({ key: `${from}-paid-${ref}`, text: line });
    }
    if (steps.length)
      lines.push({ key: from, text: say('eff_chain', { model, steps: stepsText(v, steps) }) });
    else if (!paid.length) lines.push({ key: from, text: say('eff_chain_none', { model }) });
  }
  if (base.transfer.mode !== next.transfer.mode)
    lines.push({
      key: 'codex',
      text: say('eff_codex', { mode: say(`transfer_${next.transfer.mode}`) }),
    });
  lines.push(...payers.lines);
  lines.splice(1, 0, ...payers.after);

  const changed = NUMBERS.filter((path) => valueAt(base, path) !== valueAt(next, path));
  const value = (path: string) => Number(valueAt(next, path) ?? 0);
  const figure = (path: string) => amount(t, value(path), path.split('_').pop()!, locale);
  // The reminder has a sentence of its own, also when it goes with the way to another provider.
  const numbers = changed.filter((path) => path !== REMIND);
  if (changed.includes(REMIND) && numbers.length === 0)
    lines.push({
      key: 'remind',
      text: value(REMIND) ? say('eff_remind', { value: figure(REMIND) }) : say('eff_remind_0'),
    });
  else if (changed.length === 1)
    lines.push({
      key: 'number',
      text: say('eff_number', { label: t(fieldKey(changed[0])), to: figure(changed[0]) }),
    });
  else if (changed.length)
    lines.push({ key: 'numbers', text: say('eff_numbers', { count: changed.length }) });

  const [had, has] = [base.context_lengths, next.context_lengths];
  for (const model of new Set([...Object.keys(had), ...Object.keys(has)]))
    if (had[model] !== has[model])
      lines.push({
        key: `s-${model}`,
        text: say('eff_size', {
          model: modelName(model),
          to: has[model] ? amount(t, has[model], 'tokens', locale) : say('size_built_in'),
        }),
      });
  if (lines.length) return lines;
  // A change no sentence is about still counts, and "the same" would be wrong.
  return [
    sameChoice(w, base, next, now)
      ? { key: 'same', text: say('eff_same') }
      : { key: 'applied', text: t('quota_settings.write_applied') },
  ];
}

// ---------- the message under the page ----------

const REPLIES = {
  not_saved: 'quota_settings.write_not_saved',
  conflict: 'quota_choice.conflict',
  refused: 'quota_settings.write_refused',
  unconfirmed: 'quota_settings.write_unconfirmed',
  other_server: 'quota_settings.write_other_server',
  failed: 'quota_choice.failed',
} as const;

/** The words of the button a message has. */
export const OFFERS = {
  undo: 'quota_settings.undo',
  again: 'quota_choice.again',
  check: 'quota_settings.check_again',
} as const;

/** Why the plugin refuses the settings: where the problem is, and what is wrong there. */
export function reasonText(
  v: Voice,
  problem: QuotaPilotPolicyProblem,
  schema: QuotaPilotPolicySchema | null,
  p: Policy
) {
  const draft = { max: p.recovery.max_rest_minutes, sources: p.fallback_map };
  return problemLine(v.t, problem, schema?.fields, draft, v.locale);
}

/** A message, one short sentence per line and at most four. */
export function noteLines(
  v: Voice,
  note: Note,
  schema: QuotaPilotPolicySchema | null,
  clients: Clients,
  now: number
): Line[] {
  const { t, say } = v;
  const { kind, from, to, world, stay, back, problem } = note;
  if (kind === 'rejected') {
    const reason = problem ? reasonText(v, problem, schema, to) : '';
    return [{ key: kind, text: t('quota_settings.write_rejected', { reason }), tone: 'stop' }];
  }
  if (kind === 'unpaid') return [{ key: kind, text: say(`stay_${stay ?? 'free'}`) }];
  if (kind === 'back')
    return back && world
      ? [
          {
            key: kind,
            text: say('came_back', {
              account: nameOf(v, world, to, back.reference),
              when: v.when(back.at),
            }),
          },
        ]
      : [];
  if (kind !== 'done' && kind !== 'undone' && kind !== 'elsewhere')
    return [{ key: kind, text: t(REPLIES[kind]) }];
  const what = world
    ? effects(v, world, from, to, clients, now)
    : [{ key: 'applied', text: t('quota_settings.write_applied') }];
  const head = [
    ...(kind === 'undone' ? [{ key: kind, text: say('undone') }] : []),
    ...(kind === 'elsewhere' ? [{ key: kind, text: say('elsewhere') }] : []),
    ...(stay ? [{ key: 'stay', text: say(`stay_${stay}`) }] : []),
  ];
  return [...head, ...what].slice(0, 4);
}
