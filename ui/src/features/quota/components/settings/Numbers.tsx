/**
 * "Other settings": quiet rows with what they do now, and the numbers behind each. The bounds,
 * steps and defaults are the plugin's own (settingsFields.ts).
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { IconChevronDown } from '@/components/ui/icons';
import type { QuotaPilotPolicyField, QuotaPilotSnapshot } from '@/types';
import type { Policy } from '../../accountChoice';
import { setContextLimit, setValue, valueAt } from '../../settingsDraft';
import {
  amount,
  boundsOf,
  fieldKey,
  problemText,
  REMIND,
  ROW_KEYS,
  ROWS,
  stepNumber,
  typed,
  type RowKey,
} from '../../settingsFields';
import { useSettingsState, type SettingsState, type SettingsStore } from '../../settingsStore';
import { useSay } from '../../settingsWords';
import { modelName } from '../../usageFormat';
import { Layer } from '../Layer';
import { useArrival, type PartProps } from './goto';
import { Minus, Plus } from './pieces';
import { numberRows, rowChanged, rowValue } from './numberRows';
import page from './settings.module.scss';
import styles from './rules.module.scss';

type Ready = SettingsState & { policy: Policy; schema: NonNullable<SettingsState['schema']> };

export function Numbers({ store, snapshot, now, goto, onArrive }: PartProps) {
  const state = useSettingsState(store);
  const { t, locale } = useSay(now);
  const say = (key: string) => t(`quota_rules.${key}`);
  const box = useRef<HTMLElement>(null);
  const [open, setOpen] = useState<{ row: RowKey; field?: string; el: HTMLElement } | null>(null);
  const { policy, schema } = state;
  const part = goto?.part;
  const mine = !!part && (ROW_KEYS as string[]).includes(part);
  useArrival(
    goto,
    mine && !!policy && !!schema,
    () => {
      const el = box.current?.querySelector<HTMLElement>(`[data-part="${part}"] button`);
      if (!el) return;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus({ preventScroll: true });
      const field = goto && 'field' in goto ? goto.field : undefined;
      const value = el.querySelector<HTMLElement>('[data-value]')!;
      // A scroll is told with the next frame, and a menu goes away with it: so one frame later.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (value.isConnected) setOpen({ row: part as RowKey, field, el: value });
        })
      );
    },
    onArrive
  );
  if (!policy || !schema) return null;
  const ready = { ...state, policy, schema };
  return (
    <section
      ref={box}
      className={`${page.tray} ${styles.part}`}
      data-part="rest"
      aria-labelledby="rest"
    >
      <header className={styles.cap}>
        <h2 id="rest" tabIndex={-1}>
          {say('rest')}
        </h2>
      </header>
      <ul className={`${page.sheet} ${styles.pairs}`}>
        {numberRows(schema).map((row) => (
          <li key={row} data-part={row}>
            <button
              type="button"
              className={page.setting}
              aria-haspopup="dialog"
              onClick={(event) =>
                setOpen({ row, el: event.currentTarget.querySelector('[data-value]')! })
              }
            >
              <span>
                <strong>{say(`row_${row}`)}</strong>
              </span>
              <span data-value="" data-changed={rowChanged(schema, policy, row) || undefined}>
                {rowValue(t, policy, row, locale)}
                <IconChevronDown size={14} aria-hidden="true" />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {open && (
        <Layer
          key={open.row}
          kind="menu"
          side="end"
          wide
          label={say(`row_${open.row}`)}
          closeLabel={t('quota_choice.close')}
          anchor={open.el}
          onClose={() => setOpen(null)}
        >
          <Panel
            store={store}
            state={ready}
            snapshot={snapshot}
            row={open.row}
            field={open.field}
          />
        </Layer>
      )}
    </section>
  );
}

function Panel({
  store,
  state,
  snapshot,
  row,
  field,
}: {
  store: SettingsStore;
  state: Ready;
  snapshot: QuotaPilotSnapshot | null;
  row: RowKey;
  field?: string;
}) {
  const { t } = useSay(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!field) return;
    const named = [...box.current!.querySelectorAll<HTMLElement>('[data-field]')];
    const at = named.find((el) => el.dataset.field === field);
    at?.querySelector<HTMLElement>('input')?.focus();
  }, [field]);
  const paths: readonly string[] = ROWS[row];
  return (
    <div ref={box} className={styles.numbers}>
      {row === 'size' ? (
        <Sizes store={store} state={state} snapshot={snapshot} />
      ) : (
        paths.map((path) => (
          <NumberRow
            key={path}
            store={store}
            state={state}
            path={path}
            // The title of the panel already says what a single number is.
            name={paths.length === 1 ? t(`quota_rules.row_${row}`) : undefined}
          />
        ))
      )}
    </div>
  );
}

/** What was typed last, while it stands: why the field holds something else. */
type Said = { text: string; bad: boolean; at: unknown } | null;

function NumberRow({
  store,
  state: { policy, schema },
  path,
  name,
}: {
  store: SettingsStore;
  state: Ready;
  path: string;
  name?: string;
}) {
  const { t, locale } = useSay(0);
  const say = (key: string, params: Record<string, unknown> = {}) =>
    t(`quota_rules.${key}`, params);
  const id = useId();
  const [text, setText] = useState<string | null>(null);
  const [said, setSaid] = useState<Said>(null);
  const field = schema.fields[path];
  if (!field) return null;
  const key = path.split('.').pop()!;
  const label = name ?? t(fieldKey(path));
  const value = Number(valueAt(policy, path));
  const usual = Number(valueAt(schema.defaults, path));
  const idle = path === REMIND && policy.transfer.mode !== 'suggest';
  const { low, high } = boundsOf(path, field, policy);
  const set = (next: number) => {
    if (next !== value) store.change(setValue(store.get().policy!, path, next));
  };
  const step = (by: 1 | -1) => {
    setText(null);
    setSaid(null);
    set(stepNumber(path, field, store.get().policy!, by));
  };
  const settle = () => {
    if (text === null) return;
    setText(null);
    const now = typed(text, path, field, policy);
    if ('code' in now) {
      const problem = { path: `policy.${path}`, code: now.code };
      const max = policy.recovery.max_rest_minutes;
      setSaid({
        text: problemText(t, problem, now.value, field, { max }, locale),
        bad: true,
        at: value,
      });
      return;
    }
    const why =
      now.held === 'most'
        ? say('number_max', { value: amount(t, high, field.unit, locale) })
        : now.held === 'rest'
          ? t('quota_settings.error_above_max_rest', {
              max: amount(t, now.max, 'minutes', locale),
            })
          : '';
    setSaid(why ? { text: why, bad: false, at: now.value } : null);
    set(now.value);
  };
  const stands = said?.at === value ? said : null;
  const help = idle
    ? t('quota_settings.error_incompatible_mode')
    : (stands?.text ??
      (value === 0
        ? key === 'remind_below_percent'
          ? say('remind_none')
          : t(`${fieldKey(path)}_off`)
        : path === 'idle_poll_minutes' && value > 25
          ? say('help_poll_long')
          : say(`help_${key}`)));
  return (
    <div className={styles.number} data-field={path}>
      <div>
        <label htmlFor={id} className={name ? page.srOnly : styles.label}>
          {label}
        </label>
        <small id={`${id}-help`} role="status" data-tone={stands?.bad ? 'stop' : undefined}>
          {help}
        </small>
        {value !== usual && !idle && (
          <button
            type="button"
            className={page.link}
            onClick={(event) => {
              setText(null);
              setSaid(null);
              // This button goes with the change, and the focus must not go with it.
              event.currentTarget
                .closest('[data-field]')
                ?.querySelector<HTMLElement>('input')
                ?.focus({ preventScroll: true });
              set(usual);
            }}
          >
            {usual === 0 && path === REMIND
              ? say('to_default_none')
              : say('to_default', { value: amount(t, usual, field.unit, locale) })}
          </button>
        )}
      </div>
      <Stepper
        less={say('less', { name: label })}
        more={say('plus', { name: label })}
        atLeast={idle || value <= Math.ceil(low)}
        atMost={idle || value >= Math.floor(high)}
        unit={
          field.unit === 'percent' ? '%' : t(`quota_settings.unit_${field.unit}`, { count: value })
        }
        onStep={step}
      >
        <input
          id={id}
          name={key}
          type="text"
          inputMode={field.step < 1 ? 'decimal' : 'numeric'}
          autoComplete="off"
          disabled={idle}
          aria-describedby={`${id}-help`}
          aria-invalid={stands?.bad || undefined}
          value={text ?? String(value)}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setText(event.target.value)}
          onBlur={settle}
          onKeyDown={(event) => {
            if (event.key === 'Enter') settle();
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            step(event.key === 'ArrowUp' ? 1 : -1);
          }}
        />
      </Stepper>
    </div>
  );
}

function Stepper(props: {
  less: string;
  more: string;
  atLeast: boolean;
  atMost: boolean;
  unit: string;
  onStep: (by: 1 | -1) => void;
  children: ReactNode;
}) {
  return (
    <span className={styles.stepper}>
      <button
        type="button"
        aria-label={props.less}
        disabled={props.atLeast}
        onClick={() => props.onStep(-1)}
      >
        <Minus />
      </button>
      <span>
        {props.children}
        <small>{props.unit}</small>
      </span>
      <button
        type="button"
        aria-label={props.more}
        disabled={props.atMost}
        onClick={() => props.onStep(1)}
      >
        <Plus />
      </button>
    </span>
  );
}

// ---------- the size of a model ----------

/** The built-in sizes by model. Undefined when the plugin tells none, as an older one does. */
function builtIn(snapshot: QuotaPilotSnapshot | null): Record<string, number> | undefined {
  const sizes = {
    ...snapshot?.providers.claude?.contextBuiltIn,
    ...snapshot?.providers.codex?.contextBuiltIn,
  };
  return Object.keys(sizes).length ? sizes : undefined;
}

function Sizes({
  store,
  state: { policy, schema, world },
  snapshot,
}: {
  store: SettingsStore;
  state: Ready;
  snapshot: QuotaPilotSnapshot | null;
}) {
  const { t } = useSay(0);
  const served = world ? [...world.models.claude, ...world.models.codex] : [];
  const models = [...new Set([...served, ...Object.keys(policy.context_lengths)])];
  const sizes = builtIn(snapshot);
  return (
    <>
      <p className={styles.lead}>
        {t('quota_rules.size_help')}
        {sizes && (
          <>
            <br />
            {t('quota_rules.size_grey')}
          </>
        )}
      </p>
      {models.map((model) => (
        <SizeRow
          key={model}
          model={model}
          policy={policy}
          field={schema.fields.context_lengths}
          usual={sizes && (sizes[model] ?? 0)}
          onChange={(value) => store.change(setContextLimit(store.get().policy!, model, value))}
        />
      ))}
    </>
  );
}

function SizeRow({
  model,
  policy,
  field,
  usual,
  onChange,
}: {
  model: string;
  policy: Policy;
  field: QuotaPilotPolicyField | undefined;
  /** 0: the plugin knows none. Undefined: it has not told. */
  usual: number | undefined;
  onChange: (value: number | null) => void;
}) {
  const { t, locale } = useSay(0);
  const id = useId();
  const [text, setText] = useState<string | null>(null);
  const [said, setSaid] = useState<Said>(null);
  const value = policy.context_lengths[model] ?? null;
  if (!field) return null;
  const settle = () => {
    if (text === null) return;
    setText(null);
    setSaid(null);
    if (!text.trim()) {
      if (value !== null) onChange(null);
      return;
    }
    const now = typed(text, 'context_lengths', field, policy);
    if ('code' in now) {
      const problem = { path: 'policy.context_lengths', code: now.code };
      setSaid({
        text: problemText(t, problem, now.value, field, { max: null }, locale),
        bad: true,
        at: value,
      });
      return;
    }
    if (now.held) {
      const most = amount(t, now.value, field.unit, locale);
      setSaid({ text: t('quota_rules.number_max', { value: most }), bad: false, at: now.value });
    }
    if (now.value !== value) onChange(now.value);
  };
  const stands = said && said.at === value ? said : null;
  return (
    <div className={styles.size} data-field={model}>
      <label htmlFor={id}>{modelName(model)}</label>
      <input
        id={id}
        name={model}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder={
          usual === undefined
            ? undefined
            : usual > 0
              ? usual.toLocaleString(locale)
              : t('quota_rules.size_unknown')
        }
        aria-invalid={stands?.bad || undefined}
        aria-describedby={stands ? `${id}-said` : undefined}
        value={text ?? (value === null ? '' : value.toLocaleString(locale))}
        onChange={(event) => setText(event.target.value)}
        onBlur={settle}
        onKeyDown={(event) => {
          if (event.key === 'Enter') settle();
        }}
      />
      <small>{t('quota_settings.unit_tokens')}</small>
      <p id={`${id}-said`} role="status" data-tone={stands?.bad ? 'stop' : undefined}>
        {stands?.text}
      </p>
    </div>
  );
}
