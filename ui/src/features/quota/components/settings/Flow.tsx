/**
 * "When a model runs out": what comes instead, drawn as the way it goes and changed right there.
 * What a path holds and what happens at a step is decided in settingsRules.ts.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import claude from '@/assets/icons/claude.svg';
import codex from '@/assets/icons/codex.svg';
import { IconChevronDown } from '@/components/ui/icons';
import type { Target } from '@/types/policy.gen';
import { getTypeLabel } from '@/utils/providers';
import {
  accountOf,
  payerRules,
  payersOf,
  pays,
  type Policy,
  type World,
} from '../../accountChoice';
import { useDeck } from '../../hooks/useDeck';
import type { Clients } from '../../hooks/usePayerSelectors';
import { still } from '../../motion';
import { useClaudeModelCooling } from '../../hooks/useQuotaPilotPick';
import { withinClaude } from '../../pickModel';
import { fallbackSource } from '../../pickText';
import { TRANSFER_MODES } from '../../settingsDraft';
import { allowed, clientGone, usable } from '../../settingsExtra';
import {
  answersOf,
  canDrop,
  codexNow,
  freeSteps,
  isPattern,
  othersStop,
  pathOf,
  pathsOf,
  stepId,
  stepState,
  withoutOwn,
  withoutPath,
  withPath,
  withStep,
  type Path as PathOf,
  type StepState,
} from '../../settingsRules';
import { useSettingsState } from '../../settingsStore';
import { unpaidText, useSay } from '../../settingsWords';
import { modelName } from '../../usageFormat';
import { Group, Item, Layer } from '../Layer';
import { show, useArrival, type PartProps } from './goto';
import { Grip, Plus } from './pieces';
import page from './settings.module.scss';
import styles from './rules.module.scss';

const ICONS: Record<string, string> = { claude, codex };
const NOBODY: World = {
  accounts: [],
  models: { claude: [], codex: [] },
  ran: null,
  unread: false,
};

const pathName = (t: TFunction, { key, model }: Pick<PathOf, 'key' | 'model'>) =>
  isPattern(key) ? fallbackSource(t, key) : modelName(model);
const asTitle = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

type Open = { what: 'add' | 'codex'; el: HTMLElement } | null;

export function Flow(props: PartProps & { clients: Clients }) {
  const { store, snapshot, clients, now, goto, onArrive } = props;
  const { schema, policy, world } = useSettingsState(store);
  const { t } = useTranslation();
  const v = useSay(now);
  const say = (key: string, params: Record<string, unknown> = {}) =>
    t(`quota_rules.${key}`, params);
  const cooling = useClaudeModelCooling(
    Object.entries(policy?.fallback_map ?? {}).some(([from, steps]) =>
      steps.some((step) => withinClaude(from, step.provider))
    ),
    snapshot?.generatedAtMs ?? null
  );
  const [open, setOpen] = useState<Open>(null);
  /** A model being added: it counts with its first step, and goes again without one. */
  const [fresh, setFresh] = useState('');
  const endFresh = useCallback(() => setFresh(''), []);
  const box = useRef<HTMLElement>(null);

  const start = (key: string) => {
    const p = store.get().policy!;
    const { steps } = pathOf(p, key);
    // Under a pattern it starts with the pattern's steps, which are a whole path already.
    if (steps.length) store.change(withPath(p, key, steps));
    else setFresh(key);
  };
  const find = (key: string) =>
    [...(box.current?.querySelectorAll<HTMLElement>('[data-chain]') ?? [])].find(
      (el) => el.dataset.chain === key
    );
  const wanted = goto?.part === 'models' ? goto.model : undefined;
  useArrival(
    goto,
    // Whether a model has a path or can get one is known only with the accounts.
    goto?.part === 'models' && !!policy && (!wanted || !!world),
    () => {
      const title = box.current?.querySelector<HTMLElement>('h2');
      if (!wanted) return show(title);
      const path = pathOf(store.get().policy!, wanted);
      const at = find(wanted) ?? find(path.source);
      if (at) show(at.querySelector<HTMLElement>('button') ?? title, 'center');
      else if (freeSteps(store.get().world ?? NOBODY, path).length) setFresh(wanted);
      else show(title);
    },
    onArrive
  );

  if (!policy) return null;
  const w = world ?? NOBODY;
  const answers = answersOf(snapshot, schema, w, policy, now);
  const live = usable(policy, schema, clients);
  const paths = pathsOf(w, policy, fresh);
  const more = withoutPath(w, policy, fresh);
  const { mode } = policy.transfer;
  return (
    <section
      ref={box}
      className={`${page.tray} ${styles.part}`}
      data-part="models"
      aria-labelledby="models"
    >
      <header className={styles.cap}>
        <h2 id="models" tabIndex={-1}>
          {say('models')}
        </h2>
        {more.length > 0 && (
          <button
            type="button"
            className={styles.quiet}
            aria-haspopup="dialog"
            onClick={(event) => setOpen({ what: 'add', el: event.currentTarget })}
          >
            <Plus />
            {say('model_add')}
          </button>
        )}
      </header>
      <div className={page.sheet}>
        {paths.map((path) => (
          <Path
            key={path.key}
            {...props}
            path={path}
            cooling={cooling}
            policy={policy}
            live={live}
            world={world}
            refused={!!schema?.active.rejection}
            states={path.steps.map((step) => stepState(world, live, path, step, answers, now))}
            fresh={fresh === path.key}
            onFresh={endFresh}
          />
        ))}
        {othersStop(policy) && (
          <div className={styles.path} data-plain="">
            <strong>{say(paths.length ? 'models_other' : 'models_all')}</strong>
            <p>{say('models_stop')}</p>
          </div>
        )}
        <div className={styles.path} data-plain="" data-codex="">
          <strong>{say('codex_first')}</strong>
          <button
            type="button"
            className={page.pick}
            aria-haspopup="dialog"
            aria-label={`${say('codex_first')}, ${v.say(`transfer_${mode}`)}`}
            onClick={(event) => setOpen({ what: 'codex', el: event.currentTarget })}
          >
            <span>{v.say(`transfer_${mode}`)}</span>
            <IconChevronDown size={13} aria-hidden="true" />
          </button>
          <small>{say(`codex_now_${codexNow(world, policy, now)}`)}</small>
        </div>
      </div>
      {open?.what === 'add' && (
        <Layer
          key="add"
          kind="menu"
          plain
          side="end"
          label={say('model_add')}
          closeLabel={v.say('close')}
          anchor={open.el}
          onClose={() => setOpen(null)}
        >
          {(shut) =>
            more.map(({ key, provider, model }, i) => (
              <Item
                key={key}
                first={i === 0}
                detail={getTypeLabel(t, provider)}
                onPress={() => {
                  start(key);
                  shut();
                }}
              >
                {modelName(model)}
              </Item>
            ))
          }
        </Layer>
      )}
      {open?.what === 'codex' && (
        <Layer
          key="codex"
          kind="menu"
          plain
          label={say('codex_first')}
          closeLabel={v.say('close')}
          anchor={open.el}
          onClose={() => setOpen(null)}
        >
          {(shut) =>
            TRANSFER_MODES.map((next) => (
              <Item
                key={next}
                on={mode === next}
                first={mode === next}
                detail={say(`codex_${next}`)}
                onPress={() => {
                  const p = store.get().policy!;
                  store.change({ ...p, transfer: { ...p.transfer, mode: next } });
                  shut();
                }}
              >
                {v.say(`transfer_${next}`)}
              </Item>
            ))
          }
        </Layer>
      )}
    </section>
  );
}

/** What a step's menu says about it. */
function noteOf(
  { t, say: choice }: ReturnType<typeof useSay>,
  step: Target,
  { why }: StepState,
  p: Policy
): string {
  const say = (key: string) =>
    t(`quota_rules.${key}`, {
      provider: getTypeLabel(t, step.provider),
      model: modelName(step.model),
      mode: choice(`transfer_${p.transfer.mode}`),
    });
  switch (why) {
    case 'mode':
    case 'none':
    case 'off':
    case 'spent':
      return say(`skip_${why}`);
    case 'paid':
      return `${say('skip_spent')}${say('skip_paid')}`;
    case 'ask':
      return say('auto_not');
    case 'unserved':
      return t('quota_settings.reason_target_unserved');
    case 'other':
      return t(LABELS.skipped);
    case 'context':
      return t('quota_settings.context_unknown');
    case 'unread':
      return t('quota_settings.reason_target_unread');
    case 'unchecked':
      return t('quota_settings.reason_target_unchecked');
    case 'after':
      return t('quota_settings.reason_step_unreachable');
  }
  return '';
}

const LABELS: Record<StepState['says'], string> = {
  auto: 'quota_settings.mode_auto',
  ask: 'quota_rules.ask_you',
  skipped: 'quota_rules.skipped',
  paid: 'quota_rules.skipped_paid',
  context: 'quota_settings.context_unknown',
};

/** Two or three words under the step: what it does, or why it is skipped. */
function labelOf({ t }: ReturnType<typeof useSay>, step: Target, s: StepState, p: Policy) {
  const { why } = s;
  if (s.says !== 'skipped') return t(LABELS[s.says]);
  if (why === 'mode') return t(`quota_rules.short_mode_${p.transfer.mode}`);
  if (why === 'other') return t(LABELS.skipped);
  return t(`quota_rules.short_${why}`, { provider: getTypeLabel(t, step.provider) });
}

const isPhone = () => document.documentElement.hasAttribute('data-mobile');

function Path({
  store,
  clients,
  now,
  onGo,
  cooling,
  path,
  policy,
  live,
  world,
  refused,
  states,
  fresh,
  onFresh,
}: PartProps & {
  clients: Clients;
  path: PathOf;
  cooling: ReturnType<typeof useClaudeModelCooling>;
  policy: Policy;
  /** With the permissions that count now, to ask who pays. */
  live: Policy;
  world: World | null;
  refused: boolean;
  states: StepState[];
  fresh: boolean;
  onFresh: () => void;
}) {
  const v = useSay(now);
  const { t, list } = v;
  const say = (key: string, params: Record<string, unknown> = {}) =>
    t(`quota_rules.${key}`, params);
  const { key, model, steps } = path;
  const name = pathName(t, path);
  const [open, setOpen] = useState<{ step: string; el: HTMLElement } | null>(null);
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const [lay, setLay] = useState<'cols' | 'rows'>('cols');
  const frame = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);

  const change = (next: Target[]) => store.change(withPath(store.get().policy!, key, next));
  const by = (ref: string) => steps.findIndex((step) => stepId(step) === ref);
  const { box, order, view, held, lifted, down, keys, nudge } = useDeck<HTMLDivElement>({
    shelves: { on: steps.map(stepId), off: [] },
    lay,
    two: false,
    onDrop: ({ on }) => change(on.map((ref) => steps[by(ref)])),
  });

  // Paying by itself is a stop on the way. Paying on a press is not: the way goes on without it.
  const w = world ?? NOBODY;
  const extra = allowed(policy).filter((r) => path.provider === 'claude' && r.model === model);
  const gone = extra.filter((rule) => clientGone(clients, rule));
  const counts = payerRules(live);
  const awake = extra.filter((rule) => counts.includes(rule) && pays(w, policy, rule, now));
  const labels = (rules: { account_reference: string }[]) => [
    ...new Set(rules.map((rule) => v.label(accountOf(w, policy, rule.account_reference)))),
  ];
  const itself = labels(payersOf(w, live, model, now));
  const asked = labels(awake.filter((rule) => !rule.automatic)).filter((l) => !itself.includes(l));
  const asleep = extra.filter((rule) => !awake.includes(rule) && !gone.includes(rule));
  const why =
    refused && extra.length
      ? [t('quota_settings.payer_suspended')]
      : world
        ? unpaidText(
            v,
            w,
            policy,
            asleep.map((rule) => rule.account_reference),
            now
          )
        : [];

  // Side by side while the whole way fits, else one below the other. The way is measured as it
  // would lie side by side, whichever it is now.
  const says = steps.map((step, i) => stepId(step) + labelOf(v, step, states[i], policy));
  const words = [v.locale, ...itself, ...says].join();
  useLayoutEffect(() => {
    const el = frame.current!;
    const all = root.current!;
    const check = () => {
      if (el.querySelector('[data-held]')) return;
      const is = all.dataset.lay!;
      all.dataset.lay = 'cols';
      const end = el.lastElementChild!.getBoundingClientRect().right;
      const fits = end - el.getBoundingClientRect().left <= el.clientWidth + 0.5;
      all.dataset.lay = is;
      setLay(isPhone() || !fits ? 'rows' : 'cols');
    };
    check();
    const watch = new ResizeObserver(check);
    watch.observe(el);
    return () => watch.disconnect();
  }, [words]);

  // The list of replacements opens by itself for a model being added: after the menu it came from
  // has closed and given the focus back, with room for the list, and once the page stands still,
  // for a menu goes away with the first scroll.
  useEffect(() => {
    if (!fresh) return;
    let turn = 0;
    const scroller = document.getElementById('root') ?? document.documentElement;
    const more = () => frame.current?.querySelector<HTMLElement>('[data-more]');
    const timer = setTimeout(() => {
      const below = (more()?.getBoundingClientRect().bottom ?? 0) + 350 - innerHeight;
      const above = root.current?.getBoundingClientRect().top ?? 0;
      const by = isPhone() || below > 0 ? below : Math.min(0, above - 90);
      if (by) scroller.scrollBy({ top: by, behavior: still() ? 'instant' : 'smooth' });
      let last = scroller.scrollTop;
      let calm = 0;
      const since = performance.now();
      const look = () => {
        calm = scroller.scrollTop === last ? calm + 1 : 0;
        last = scroller.scrollTop;
        if (calm <= 5 && performance.now() - since <= 1500) {
          turn = requestAnimationFrame(look);
          return;
        }
        const el = more();
        if (el) setAdding(el);
        else onFresh();
      };
      look();
    }, 200);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(turn);
    };
  }, [fresh, onFresh]);

  /** A step or a row that goes takes its focus with it: the next thing on the way has it then. */
  const removed = useRef(-1);
  useEffect(() => {
    if (removed.current < 0) return;
    const at = removed.current;
    removed.current = -1;
    const all = frame.current!.querySelectorAll<HTMLElement>('[data-step]');
    const next = all[Math.min(at, all.length - 1)] ?? frame.current!.querySelector('[data-more]');
    (next as HTMLElement | null)?.focus({ preventScroll: true });
  }, [steps.length]);

  const free = freeSteps(w, path);
  const id = useId();
  const shown = open ? by(open.step) : -1;
  return (
    <div
      ref={root}
      className={styles.path}
      data-chain={key}
      data-lay={lay}
      role="group"
      aria-label={say('model_out', { model: name })}
    >
      <div className={styles.from}>
        <strong>{asTitle(name)}</strong>
        {(cooling === false || cooling === 'unknown') &&
          steps.some((step) => withinClaude(key, step.provider)) && (
            <small className={styles.may}>
              {t(cooling === false
                ? 'quota_ledger.fallback_cooling_off'
                : 'quota_ledger.fallback_cooling_unchecked')}
            </small>
          )}
        {asked.length > 0 && (
          <small className={styles.may}>
            {say('pays_press', { account: asked.join(say('or')) })}
          </small>
        )}
        {[...why, ...(gone.length ? [t('quota_settings.payer_inactive')] : [])].map((text) => (
          <small key={text} className={styles.may}>
            {text}
          </small>
        ))}
      </div>
      <div ref={frame} className={styles.way}>
        {itself.length > 0 && (
          <button
            type="button"
            className={`${styles.step} ${styles.pays}`}
            onClick={() => onGo({ part: 'extra' })}
            aria-label={`${say('extra')}, ${list(itself)}, ${say('pays_first')}`}
          >
            <span>
              <b>{say('pays', { account: list(itself), count: itself.length })}</b>
              <small>{say('pays_first')}</small>
            </span>
          </button>
        )}
        <div ref={box} role="list" className={styles.steps} data-lifted={lifted || undefined}>
          {order.map((ref) => {
            const step = steps[by(ref)];
            if (!step) return null;
            const state = states[by(ref)];
            const at = view.on.indexOf(ref) + 1;
            const label = modelName(step.model);
            const said = labelOf(v, step, state, policy);
            return (
              <div
                key={ref}
                role="listitem"
                data-flip={ref}
                data-held={held === ref ? (lifted ? 'up' : 'drop') : undefined}
                className={styles.hop}
                style={{ '--at': at } as CSSProperties}
              >
                <button
                  type="button"
                  className={styles.step}
                  data-step=""
                  data-says={state.says}
                  aria-haspopup="dialog"
                  aria-label={`${at}. ${label}, ${said}`}
                  aria-describedby={`${id}-hint`}
                  onPointerDown={down(ref)}
                  onKeyDown={keys(ref)}
                  onClick={(event) => setOpen({ step: ref, el: event.currentTarget })}
                  onContextMenu={(event) => {
                    if (held) event.preventDefault();
                  }}
                >
                  {steps.length > 1 && <Grip />}
                  {ICONS[step.provider] && (
                    <img
                      src={ICONS[step.provider]}
                      alt=""
                      width="18"
                      height="18"
                      draggable={false}
                    />
                  )}
                  <span>
                    <b>{label}</b>
                    <small>{said}</small>
                  </span>
                  <IconChevronDown size={13} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
        <span className={styles.tail}>
          {free.length > 0 && (
            <button
              type="button"
              className={styles.more}
              data-more=""
              aria-label={say('step_add')}
              title={say('step_add')}
              aria-haspopup="dialog"
              onClick={(event) => setAdding(event.currentTarget)}
            >
              <Plus />
              <span>{say('step_add')}</span>
            </button>
          )}
          <span className={styles.end}>
            <i aria-hidden="true" />
            {say('then_stop')}
          </span>
        </span>
      </div>
      {canDrop(policy, path) && (
        <button
          type="button"
          className={styles.quiet}
          onClick={(event) => {
            event.currentTarget
              .closest('[data-part]')
              ?.querySelector<HTMLElement>('h2')
              ?.focus({ preventScroll: true });
            store.change(withoutOwn(store.get().policy!, key));
          }}
        >
          {say('model_drop')}
        </button>
      )}
      <span id={`${id}-hint`} className={page.srOnly}>
        {v.say('hint')}
      </span>
      {open && steps[shown] && (
        <Layer
          key={open.step}
          kind="menu"
          label={modelName(steps[shown].model)}
          closeLabel={v.say('close')}
          anchor={open.el}
          onClose={() => setOpen(null)}
        >
          {(shut) => {
            const step = steps[shown];
            const state = states[shown];
            const note = noteOf(v, step, state, policy);
            return (
              <>
                {note && (
                  <p className={page.menuNote} data-tone={state.why === 'context' ? 'stop' : ''}>
                    {note}
                  </p>
                )}
                <Group>
                  {state.why === 'context' && (
                    <Item
                      onPress={() => {
                        shut();
                        onGo({ part: 'size', field: step.model });
                      }}
                    >
                      {say('row_size')}
                    </Item>
                  )}
                  {steps.length > 1 && (
                    <div className={page.place}>
                      <span>
                        {v.say('m_place')} <b>{shown + 1}</b> / {steps.length}
                      </span>
                      <button
                        type="button"
                        aria-disabled={shown === 0 || undefined}
                        onClick={() => nudge(open.step, -1)}
                      >
                        {v.say('m_earlier')}
                      </button>
                      <button
                        type="button"
                        aria-disabled={shown === steps.length - 1 || undefined}
                        onClick={() => nudge(open.step, 1)}
                      >
                        {v.say('m_later')}
                      </button>
                    </div>
                  )}
                  <Item
                    tone="stop"
                    onPress={() => {
                      removed.current = shown;
                      setOpen(null);
                      change(steps.filter((other) => other !== step));
                    }}
                  >
                    {t('quota_settings.remove')}
                  </Item>
                </Group>
              </>
            );
          }}
        </Layer>
      )}
      {adding && (
        <Layer
          key="add"
          kind="menu"
          plain={!fresh}
          label={say('then_use', { model: name })}
          closeLabel={v.say('close')}
          anchor={adding}
          onClose={() => {
            setAdding(null);
            if (fresh) onFresh();
          }}
        >
          {(shut) =>
            free.map((to, i) => (
              <Item
                key={stepId(to)}
                first={i === 0}
                detail={getTypeLabel(t, to.provider)}
                onPress={() => {
                  store.change(withStep(store.get().policy!, path, to));
                  shut();
                }}
              >
                {modelName(to.model)}
              </Item>
            ))
          }
        </Layer>
      )}
    </div>
  );
}
