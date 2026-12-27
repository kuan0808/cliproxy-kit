/** What the search of the settings page finds below the accounts, and in Help. */
import { accountOf, type World } from '../../accountChoice';
import { valueAt } from '../../settingsDraft';
import { allowed } from '../../settingsExtra';
import { amount, fieldKey, ROWS } from '../../settingsFields';
import type { SettingsState } from '../../settingsStore';
import type { Voice } from '../../settingsWords';
import type { Goto } from './goto';
import { numberRows, rowValue } from './numberRows';

export interface Find {
  /** 'help' opens Help; everything else is a place on the page. */
  to: Goto | 'help';
  label: string;
  place: string;
  value?: string;
  /** Also searched, and not shown. */
  more: string;
}

const HELP = ['first', 'bars', 'ring', 'drag', 'undo'].map((key) => `how_${key}`);
const RUNS = ['runs', 'runs_1', 'runs_2', 'runs_3', 'runs_4', 'runs_press'];
const TOOLS = ['local_sub', 't_claude', 't_pool', 'local_codex', 't_gemini', 'find_local'];

export function findsBelow(v: Voice, state: SettingsState): Find[] {
  const { t, locale } = v;
  const { policy, schema, world } = state;
  const say = (key: string, params: Record<string, unknown> = {}) =>
    t(`quota_rules.${key}`, params);
  const help = (keys: string[]) => keys.map((key) => t(`quota_help.${key}`)).join(' ');
  const place = v.say('help');
  const always: Find[] = [
    { to: 'help', label: t('quota_help.how'), place, more: help([...HELP, ...RUNS]) },
    { to: 'help', label: t('quota_help.local'), place, more: help(TOOLS) },
  ];
  if (!policy || !schema) return always;

  const extra = schema.options.claude_extra_usage
    ? [
        {
          to: { part: 'extra' } as const,
          label: say('extra'),
          place: '',
          value: world ? payersText(v, world, state) : undefined,
          more: ['find_extra', 'extra_automatic', 'extra_manual'].map((key) => say(key)).join(' '),
        },
      ]
    : [];
  const rest = say('rest');
  const numbers = numberRows(schema).flatMap((row): Find[] => {
    const name = say(`row_${row}`);
    const value = rowValue(t, policy, row, locale);
    if (row === 'size')
      return [{ to: { part: row }, label: name, place: rest, value, more: say('find_size') }];
    const paths: readonly string[] = ROWS[row];
    return paths.map((path) => {
      const unit = schema.fields[path]?.unit ?? '';
      const words = [
        t(fieldKey(path)),
        say(`help_${path.split('.').pop()}`),
        unit === 'percent' ? '%' : t(`quota_settings.unit_${unit}`, { count: 2 }),
      ];
      const one = paths.length === 1;
      return {
        to: { part: row, field: path },
        label: one ? name : words[0],
        place: one ? rest : name,
        value: one ? value : amount(t, Number(valueAt(policy, path)), unit, locale),
        more: words.join(' '),
      };
    });
  });
  return [
    { to: { part: 'models' }, label: say('models'), place: '', more: say('find_models') },
    ...extra,
    ...numbers,
    ...always,
  ];
}

function payersText(v: Voice, w: World, { policy }: SettingsState) {
  const rules = allowed(policy!);
  const names = [...new Set(rules.map((r) => v.label(accountOf(w, policy!, r.account_reference))))];
  return names.length
    ? v.t('quota_rules.pays', { account: v.list(names), count: names.length })
    : undefined;
}
