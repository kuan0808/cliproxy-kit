/**
 * The settings of one visit. A change counts at once: the page shows it, the write follows, and
 * once the plugin runs it a message says what it did. One press takes it back.
 *
 * One store per sign-in; `close` ends it. Rules: accountChoice.ts. Words: settingsWords.ts.
 */

import { useSyncExternalStore } from 'react';
import { ApiError, failureOf, quotaPilotApi, type ReadFailure } from '@/services/api';
import type { QuotaPilotPolicyProblem, QuotaPilotPolicySchema, QuotaPilotSnapshot } from '@/types';
import type { PayerRule } from '@/types/policy.gen';
import {
  accountsOf,
  backAt,
  bringBack,
  merge,
  opens,
  payerRules,
  payMode,
  PROVIDERS,
  sameChoice,
  sameRule,
  stops,
  there,
  waitingIn,
  worldOf,
  type Policy,
  type Provider,
  type World,
} from './accountChoice';
import { submission } from './settingsDraft';
import {
  checkSave,
  readRevision,
  savePolicy,
  type Revision,
  type SaveState,
  type Submission,
} from './settingsSave';

/** After a write: twice soon, for the plugin takes a file within a moment, then less often. */
const CHECKS_MS = [150, 150, ...Array<number>(10).fill(750)];
const STEPS = 20;
const NOBODY: World = { accounts: [], models: { claude: [], codex: [] }, ran: null, unread: false };

export type NoteKind =
  /** What a change did, once the plugin runs it. `elsewhere`: together with another page's. */
  | 'done'
  | 'undone'
  | 'elsewhere'
  /** An undo that would only have brought paying back, and he said no. */
  | 'unpaid'
  /** An account is in use again because its time has come. */
  | 'back'
  /** Why a change does not count. */
  | 'failed'
  | 'not_saved'
  | 'conflict'
  | 'refused'
  | 'rejected'
  | 'unconfirmed'
  | 'other_server';

/** The message under the page. */
export interface Note {
  id: number;
  kind: NoteKind;
  /** The change the words are made from. */
  from: Policy;
  to: Policy;
  /** The plugin's own answer to it, with the sessions where they were at the press. */
  world: World | null;
  /** The button of the message. */
  offers: 'undo' | 'again' | 'check' | null;
  /** An account just left out by hand, which can be given a day to come back. */
  left?: string;
  /** Paying that an undo did not bring back: none is allowed, or what is allowed stays. */
  stay?: 'free' | 'paid';
  back?: { reference: string; at: number };
  problem?: QuotaPilotPolicyProblem;
  /** It is about the repair of the file, which changes nothing that the page shows. */
  repair?: boolean;
}

export interface SettingsState {
  status: 'loading' | 'ready' | 'unavailable';
  /** Why the last read failed. */
  failure: ReadFailure | null;
  /** What runs and whether the file is refused (`active.rejection`): then nobody pays. */
  schema: QuotaPilotPolicySchema | null;
  /** What the page shows: his newest change, saved or not. */
  policy: Policy | null;
  /** The accounts as last read; null before. */
  world: World | null;
  /** A change waits, is being written or is not taken yet. */
  writing: boolean;
  /** Another proxy answers: no press counts until the first one is back. */
  locked: boolean;
  note: Note | null;
  /**
   * The policy that one undo brings back, kept after the message has gone. An account that waits
   * as new by then does not start with it.
   */
  before: Policy | null;
  /**
   * A change that would stop a provider, waiting for a yes. `elsewhere`: only because another page
   * changed something too.
   */
  asking: { next: Policy; provider: Provider; elsewhere?: boolean; left?: string } | null;
  /** Paying that an undo would bring back. It costs money, so it asks again. */
  consent: PayerRule[] | null;
}

/** A change that counted is not in the file yet, or needs his answer after all: leaving asks first. */
export const unsaved = ({ writing, asking }: SettingsState) => writing || !!asking?.elsewhere;

/**
 * Why the plugin refuses a file that holds something the page cannot show. Until that is gone no
 * change is written over it: only `repair`, which he has agreed to.
 */
export const unshown = (schema: QuotaPilotPolicySchema | null) =>
  schema && !schema.active.file ? schema.active.rejection : null;

/** A change whose message waits for the plugin. */
interface Step {
  kind: 'done' | 'undone' | 'elsewhere';
  from: Policy;
  sessions: Map<string, number>;
  left?: string;
  stay?: Note['stay'];
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** What the file holds. Of a refused one, the choice of accounts is the one the plugin goes by. */
function baseOf({ schema }: Revision): Policy {
  const { file, effective } = schema.active;
  return file ? { ...file, accounts_in_use: effective!.accounts_in_use } : effective!;
}
const warn = (event: BeforeUnloadEvent) => event.preventDefault();

export function createSettingsStore({ now = Date.now, checks = CHECKS_MS } = {}) {
  let state: SettingsState = {
    status: 'loading',
    failure: null,
    schema: null,
    policy: null,
    world: null,
    writing: false,
    locked: false,
    note: null,
    before: null,
    asking: null,
    consent: null,
  };
  const listeners = new Set<() => void>();
  let closed = false;
  /** Reading or writing the file. One at a time. */
  let busy = false;
  let count = 0;

  let revision: Revision | null = null;
  /** What the file holds, or what runs when his own change was refused, and its undo steps. */
  let filed: Policy;
  let filedPast: Policy[] = [];
  /** Every state of this visit that can come back, the last one on top. */
  let past: Policy[] = [];
  let news: Step | null = null;
  /** What is being written. With `sent` it may be in the file, and only the file can tell. */
  let flight: {
    policy: Policy;
    past: Policy[];
    sent: Submission | null;
    /** The tag of the file it repairs. */
    repairs: string | null;
  } | null = null;
  /** The change a failure took off the page, for one more try. */
  let redo: {
    base: Policy;
    to: Policy;
    past: Policy[];
    news: Step | null;
    repairs: string | null;
  } | null = null;
  /** The tag of the file he agreed to replace, until that is being written. */
  let repairing: string | null = null;
  /** The newest snapshot of the proxy whose settings these are. */
  let last: QuotaPilotSnapshot | null = null;
  /** A newer one that may be another proxy's: it counts once the settings are from the same start. */
  let aside: QuotaPilotSnapshot | null = null;
  /** The references of the accounts there at his last press, and of those `meet` has dealt with. */
  let seen = new Set<string>();

  const set = (patch: Partial<SettingsState>) => {
    if (closed) return;
    const was = unsaved(state);
    state = { ...state, ...patch };
    const is = unsaved(state);
    if (is !== was && typeof window !== 'undefined')
      window[is ? 'addEventListener' : 'removeEventListener']('beforeunload', warn);
    listeners.forEach((listener) => listener());
  };
  const world = () => state.world ?? NOBODY;
  const same = (a: Policy, b: Policy) => sameChoice(world(), a, b, now());
  /** Without the accounts nobody can tell, so nothing is claimed. */
  const stopped = (from: Policy, to: Policy) =>
    state.world ? stops(state.world, from, to, now()) : null;
  /** The same for a change that goes on top of another page's: not when his alone stops it too. */
  const stoppedTogether = (base: Policy, mine: Policy, theirs: Policy, both: Policy) =>
    stopped(base, mine) ? null : stopped(theirs, both);
  const top = () => past[past.length - 1] ?? null;
  /** A step that would change nothing any more is no step. */
  const trimmed = (steps: Policy[], policy: Policy) => {
    let end = steps.length;
    while (end > 0 && same(steps[end - 1], policy)) end--;
    return steps.slice(Math.max(0, end - STEPS), end);
  };
  const sessions = () => new Map(world().accounts.map((a) => [a.id, a.sessions]));
  const say = (kind: NoteKind, more: Partial<Note> = {}): Note => ({
    id: ++count,
    kind,
    from: filed,
    to: filed,
    world: state.world,
    offers: null,
    ...more,
  });

  /**
   * What the proxy says it runs, with the snapshot that waited for it. An order read before counts
   * when it was made under just that.
   */
  function adopt(read: Revision, more: Partial<SettingsState> = {}) {
    revision = read;
    const { schema } = read;
    const fits = aside?.bootId === schema.bootId;
    if (fits) [last, aside] = [aside, null];
    const ran = ranBy(last);
    set({ schema, world: last && (fits || ran ? worldOf(last, ran) : state.world), ...more });
    if (fits) meet();
  }
  /** The policy a snapshot was made under, when that is the one that runs. */
  const ranBy = (snapshot: QuotaPilotSnapshot | null) => {
    const { digest, effective } = revision!.schema.active;
    return snapshot?.policy?.digest === digest ? (effective as Policy) : null;
  };

  // ---------- writing ----------

  /** Looks until the plugin runs it, refuses it, or nobody can tell. */
  async function follow(sent: Submission): Promise<SaveState> {
    let result: SaveState = { phase: 'unconfirmed', sent };
    for (const ms of checks) {
      await wait(ms);
      if (closed) break;
      result = await checkSave('sent' in result ? result.sent : sent);
      if (!('sent' in result)) return result;
    }
    return { phase: 'unconfirmed', sent: 'sent' in result ? result.sent : sent };
  }

  async function send(
    policy: Policy,
    repairs: boolean
  ): Promise<SaveState | { invalid: QuotaPilotPolicyProblem }> {
    // The page was not told what else the file holds, and writing what it shows would lose that.
    const rejection = unshown(revision!.schema);
    if (rejection && !repairs) return { invalid: rejection };
    const input = submission(policy);
    try {
      const verdict = await quotaPilotApi.validatePolicy(input);
      if (!verdict.valid) return { invalid: verdict.errors[0] ?? { path: 'policy', code: '' } };
      return await savePolicy(revision!, input, verdict.digest, () => !closed);
    } catch (error) {
      if (error instanceof ApiError && [401, 403].includes(error.status))
        return { phase: 'refused' };
      return { phase: 'failed', failure: failureOf(error) };
    }
  }

  /** The file as it is now, once the plugin has taken it. */
  async function reread(): Promise<Revision> {
    const read = await readRevision();
    if (!read.pending) return read;
    const result = await follow(read.pending);
    if ('revision' in result) return result.revision;
    throw new DOMException('The proxy has not taken its settings file', 'TimeoutError');
  }

  /**
   * What the page shows becomes something else under an open question. The change it asks about
   * goes on top of that, and paying is asked about anew: a yes must never bring back what was not
   * in the question.
   */
  const asked = (to: Policy): Pick<SettingsState, 'asking' | 'consent'> => {
    const { asking, policy } = state;
    const next = asking && merge(world(), policy!, asking.next, to, now());
    return { asking: asking && next && { ...asking, next }, consent: null };
  };

  /** Back to what the file holds. Nothing is lost: with `again` one press does it once more. */
  function giveBack(kind: NoteKind, more: Partial<Note> = {}) {
    const repairs = flight?.repairs ?? null;
    redo = more.offers === 'again' ? { base: filed, to: state.policy!, past, news, repairs } : null;
    const repair = repairs !== null;
    const note = say(kind, { to: state.policy!, left: news?.left, repair, ...more });
    news = flight = null;
    past = trimmed(filedPast, filed);
    set({ ...asked(filed), policy: filed, before: top(), writing: false, note });
  }

  function doubt() {
    set({ writing: false, note: say('unconfirmed', { to: state.policy!, offers: 'check' }) });
  }

  function lock() {
    repairing = null;
    if (!flight?.sent) giveBack('other_server');
    else set({ writing: false, note: say('other_server', { to: state.policy! }) });
    set({ locked: true, asking: null, consent: null });
  }

  /**
   * The file holds something else than this page knew. What he changed here goes on top of it.
   * False when that needs his answer first.
   */
  function rebase(read: Revision): boolean {
    adopt(read);
    const [base, mine, theirs] = [filed, state.policy!, baseOf(read)];
    filed = theirs;
    flight = null;
    // Only the proxy started again, or the same settings were loaded once more.
    if (same(base, theirs)) return true;
    const both = merge(world(), base, mine, theirs, now());
    const provider = stoppedTogether(base, mine, theirs, both);
    past = filedPast = [];
    if (provider) {
      news = null;
      const asking = { next: both, provider, elsewhere: true };
      set({ policy: theirs, before: null, writing: false, note: null, consent: null, asking });
      return false;
    }
    // Undo takes back this page's part. The other page's part is not his to undo here.
    past = trimmed([theirs], both);
    news = { kind: 'elsewhere', from: base, sessions: sessions() };
    set({ ...asked(both), policy: both, before: top() });
    return true;
  }

  /** Writes until the file holds what the page shows: one write at a time, the newest state only. */
  async function run() {
    if (busy || closed || state.locked || !revision) return;
    busy = true;
    let conflicts = 0;
    while (flight || repairing !== null || !same(state.policy!, filed)) {
      set({ writing: true });
      if (!flight && repairing !== null) {
        const repairs = repairing;
        repairing = null;
        // His yes was about that file, not about one that came since.
        if (!unshown(revision.schema) || revision.tag !== repairs) continue;
        flight = { policy: state.policy!, past, sent: null, repairs };
      }
      if (!flight && opens(filed, state.policy!)) {
        const snapshot = await quotaPilotApi.getSnapshot(true).catch(() => null);
        if (closed) return;
        if (snapshot) see(snapshot);
        if (same(state.policy!, filed)) continue;
      }
      flight ??= { policy: state.policy!, past, sent: null, repairs: null };
      const result = flight.sent
        ? await follow(flight.sent)
        : await send(flight.policy, flight.repairs !== null);
      if (closed) return;
      if ('invalid' in result) {
        giveBack('rejected', { problem: result.invalid });
        break;
      }
      const { phase } = result;
      if (phase === 'pending' || phase === 'checking') {
        flight.sent = result.sent;
        continue;
      }
      if (phase === 'applied' || phase === 'idle') {
        if (phase === 'applied') adopt(result.revision);
        filed = phase === 'applied' ? baseOf(result.revision) : flight.policy;
        filedPast = flight.past;
        flight = null;
        conflicts = 0;
        if (same(state.policy!, filed)) set({ policy: filed });
        continue;
      }
      if (phase === 'conflict') {
        const read = await reread().catch(failureOf);
        if (closed) return;
        if ('kind' in read) {
          if (flight.sent) doubt();
          else giveBack('unconfirmed', { offers: 'again' });
          break;
        }
        if (read.schema.server !== revision.schema.server) {
          lock();
          break;
        }
        if (flight.repairs !== null) {
          const again = unshown(read.schema) && read.tag === flight.repairs;
          if (again && ++conflicts > 1) {
            giveBack('not_saved', { offers: 'again' });
            adopt(read);
            break;
          }
          // The same file, only loaded once more, is still the one he agreed to replace.
          if (again) repairing = flight.repairs;
          flight = null;
          received(read);
          if (!again && unshown(read.schema)) set({ note: say('conflict', { repair: true }) });
          continue;
        }
        if (++conflicts < 2) {
          if (rebase(read)) continue;
          break;
        }
        const changed = !same(filed, baseOf(read));
        const others = changed || news?.kind === 'elsewhere';
        giveBack(others ? 'conflict' : 'not_saved', { offers: 'again' });
        adopt(read);
        filed = baseOf(read);
        if (changed) past = filedPast = [];
        set({ ...asked(filed), policy: filed, before: top() });
        break;
      }
      // Once something was sent, a refused look says nothing about the file.
      if (phase === 'unconfirmed' || (phase === 'refused' && flight.sent)) doubt();
      else if (phase === 'other_server') lock();
      else if (phase === 'rejected') {
        // His change is in the file and does not run. The page shows what runs.
        adopt(result.revision);
        filed = result.revision.schema.active.effective! as Policy;
        giveBack('rejected', { problem: result.problem });
      } else if (phase === 'refused') giveBack('refused');
      else giveBack(phase === 'not_saved' ? phase : 'failed', { offers: 'again' });
      break;
    }
    busy = false;
    repairing = null;
    if (flight || state.locked) return;
    set({ writing: false });
    if (news) await tell(news);
  }

  /** The message, once the plugin has said how it picks now. A newer press has its own. */
  async function tell(step: Step) {
    const { rejection } = revision!.schema.active;
    if (rejection) {
      news = null;
      set({ note: say('rejected', { problem: rejection }) });
      return;
    }
    const snapshot = await quotaPilotApi.getSnapshot(true).catch(() => null);
    if (closed || news !== step) return;
    if (snapshot) see(snapshot);
    news = null;
    const { kind, from, left, stay } = step;
    const accounts = world().accounts.map((a) => ({
      ...a,
      sessions: step.sessions.get(a.id) ?? a.sessions,
    }));
    const offers = kind !== 'undone' && top() ? 'undo' : null;
    const told = state.world && { ...state.world, accounts };
    set({ note: say(kind, { from, to: state.policy!, left, stay, offers, world: told }) });
  }

  // ---------- reading ----------

  /** Reads the file: at the start, and when something else than this page has changed it. */
  async function load() {
    if (busy || closed) return;
    busy = true;
    const read = await reread().catch(failureOf);
    busy = false;
    if (closed) return;
    if ('kind' in read) set({ failure: read, ...(!revision && { status: 'unavailable' }) });
    else received(read);
    // What he pressed meanwhile has waited.
    if (revision && !state.asking?.elsewhere) await run();
  }

  function received(read: Revision) {
    if (revision && read.schema.server !== revision.schema.server) {
      if (!state.locked) lock();
      return;
    }
    const { rejection } = read.schema.active;
    const known = revision?.schema.active;
    const { note } = state;
    const over = state.locked || (note?.kind === 'rejected' && !rejection);
    set({ failure: null, locked: false, ...(over && { note: null }) });
    if (flight?.sent) return;
    if (!revision) {
      filed = baseOf(read);
      adopt(read, { status: 'ready', policy: filed });
    } else if (rejection && known?.rejection && revision.tag === read.tag) {
      // The change of his that was refused is still in the file. What runs stays on the page.
      adopt(read);
      return;
    } else if (!same(state.policy!, filed)) {
      rebase(read);
      return;
    } else {
      adopt(read);
      const theirs = baseOf(read);
      if (!same(filed, theirs)) {
        past = filedPast = [];
        set({ ...asked(theirs), before: null, ...(note?.offers === 'undo' && { note: null }) });
      }
      filed = theirs;
      set({ policy: filed });
    }
    // What the page cannot show it says above the accounts, with the way out.
    if (unshown(read.schema)) set({ note: null });
    else if (rejection) set({ note: say('rejected', { problem: rejection }) });
  }

  /** Each snapshot the page reads, with `?ledger=1`: only that one tells about extra usage. */
  function see(snapshot: QuotaPilotSnapshot) {
    if (closed) return;
    const { bootId, sequence, policy } = snapshot;
    if ([last, aside].some((one) => one?.bootId === bootId && sequence < one.sequence)) return;
    if (!revision) {
      aside = snapshot;
      set({ world: worldOf(snapshot, null) });
      return;
    }
    // A snapshot does not name its proxy, but a look at the file does.
    if (state.locked || bootId !== revision.schema.bootId) {
      aside = snapshot;
      void load();
      return;
    }
    const since = last?.bootId === bootId ? last.generatedAtMs : null;
    last = snapshot;
    if (aside?.bootId === bootId) aside = null;
    const { active } = revision.schema;
    const ran = ranBy(snapshot);
    set({ world: worldOf(snapshot, ran) });
    meet();
    if (busy || flight) return;
    if (policy && (!ran || policy.load !== active.load || !policy.rejection !== !active.rejection))
      void load();
    else if (ran && since && !news && !state.note) comesBack(ran, since, snapshot.generatedAtMs);
  }

  /**
   * An account there for the first time that waits as new: no policy made before could name it, so
   * none may start it. What is being written stays as it is, and `run` writes once more after it.
   * A press from now on is his own word about it. `run` looks for one before a write that leaves
   * nobody off; one that signs in between that look and the write can still start.
   */
  function meet() {
    const w = world();
    const waiting = [filed, state.policy!]
      .flatMap((p) => waitingIn(w, p, now()))
      .filter((reference) => !seen.has(reference));
    for (const { reference } of w.accounts) if (reference) seen.add(reference);
    if (!waiting.length) return;
    const back = (p: Policy) => bringBack(w, p, waiting, now());
    past = past.map(back);
    filedPast = filedPast.map(back);
    if (flight) flight.past = flight.past.map(back);
    if (redo) redo = { ...redo, to: back(redo.to), past: redo.past.map(back) };
    const { asking, policy } = state;
    set({
      policy: back(policy!),
      before: top(),
      asking: asking && { ...asking, next: back(asking.next) },
    });
  }

  /** Who is in use again since the snapshot before, by the plugin's own clock. */
  function comesBack(ran: Policy, since: number, until: number | null) {
    for (const provider of PROVIDERS)
      for (const a of accountsOf(world(), ran, provider).filter(there)) {
        const at = backAt(ran, a, since);
        if (at === null || until === null || at > until) continue;
        set({ note: say('back', { back: { reference: a.reference, at } }) });
        return;
      }
  }

  // ---------- his presses ----------

  const open = () => state.status === 'ready' && !state.locked && !closed;

  /** What he presses is about the accounts there now, also when it needs his answer first. */
  const pressed = () => {
    seen = new Set(world().accounts.flatMap((a) => a.reference || []));
  };

  function take(
    wanted: Policy,
    steps: Policy[],
    step: Pick<Step, 'kind' | 'left' | 'stay'> & { from?: Policy }
  ) {
    pressed();
    const { mode } = wanted.transfer;
    // The file cannot keep a reminder that this mode does not run, so it goes with it.
    const next =
      mode === 'suggest'
        ? wanted
        : { ...wanted, transfer: { ...wanted.transfer, remind_below_percent: 0 } };
    const { kind, left, stay, from = state.policy! } = step;
    news = { kind, left, stay, from, sessions: sessions() };
    redo = null;
    past = trimmed(steps, next);
    // The last message stays until the next one is true, so nothing flickers in between.
    const note = state.note?.offers === 'undo' ? state.note : null;
    const writing = !!flight || !same(next, filed);
    set({ policy: next, before: top(), writing, asking: null, consent: null, note });
    void run();
  }

  /**
   * One change. `left` names an account it leaves out by hand. It counts at once, asks first when
   * it would stop a provider, or changes nothing. `locked`: nothing can be changed now.
   */
  function change(next: Policy, left?: string): 'counts' | 'asks' | 'same' | 'locked' {
    if (!open()) return 'locked';
    const is = state.policy!;
    if (same(is, next)) return 'same';
    const provider = stopped(is, next);
    if (provider) {
      pressed();
      set({ asking: { next, provider, left }, consent: null, note: null });
      return 'asks';
    }
    take(next, [...past, is], { kind: 'done', left });
    return 'counts';
  }

  /** Writes what the page shows over the file with this tag. He was asked before. */
  function repair(tag: string) {
    if (!open() || !unshown(state.schema)) return;
    repairing = tag;
    redo = null;
    set({ writing: true, note: null });
    void run();
  }

  return {
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    see,
    change,

    /** Replaces a file the page cannot show with what it shows: only after a yes to just that. */
    repair: () => repair(revision?.tag ?? ''),

    /** Completes the change the message is about: one message, and one undo for both. */
    amend: (next: Policy) => {
      const { note, policy } = state;
      if (!open() || !note || note.kind !== 'done' || !same(note.to, policy!) || !top())
        return change(next);
      if (stopped(policy!, next)) return change(next);
      take(next, past, { kind: 'done', from: note.from });
      return 'counts' as const;
    },

    answer: (yes: boolean) => {
      const { asking, policy } = state;
      if (!asking || !open()) return;
      if (!yes || same(policy!, asking.next)) set({ asking: null });
      else take(asking.next, [...past, policy!], { kind: 'done', left: asking.left });
    },

    /** Takes the last change back. A step that would allow more paying than now asks first. */
    undo: () => {
      if (!open()) return;
      const is = state.policy!;
      // The undo before may have left one waiting that was in use, and seen, until then.
      const waiting = waitingIn(world(), is, now());
      const steps = past.map((step) => bringBack(world(), step, waiting, now()));
      past = trimmed(steps, is);
      const to = top();
      if (!to) {
        set({ before: null });
        return;
      }
      const more = payerRules(to).filter((rule) => allowsMore(rule, is));
      if (more.length) {
        pressed();
        set({ consent: more, note: null });
      } else take(to, past, { kind: 'undone' });
    },

    /** His answer. A no holds for every earlier step too, and the rest of the step is taken back. */
    paid: (yes: boolean) => {
      const { consent } = state;
      if (!consent || !open()) return;
      const is = state.policy!;
      const refused = (rule: PayerRule) =>
        !yes && consent.some((r) => sameRule(r, rule)) && allowsMore(rule, is);
      const answered = (steps: Policy[]) =>
        steps.map((p) => {
          const rules = payerRules(p);
          if (!rules.some(refused)) return p;
          const now = (rule: PayerRule) => payerRules(is).filter((r) => sameRule(r, rule));
          const kept = rules.flatMap((rule) => (refused(rule) ? now(rule) : rule));
          return { ...p, claude_extra_usage: kept };
        });
      past = answered(past);
      filedPast = answered(filedPast);
      if (flight) flight.past = answered(flight.past);
      if (redo) redo.past = answered(redo.past);
      const stay = yes ? undefined : payerRules(is).some(payMode) ? 'paid' : 'free';
      const to = top();
      if (to && !same(to, is)) {
        take(to, past, { kind: 'undone', stay });
        return;
      }
      past = trimmed(past, is);
      set({ consent: null, before: top(), note: say('unpaid', { stay }) });
    },

    /** The change that did not get through, once more, on top of what the file holds by now. */
    retry: () => {
      if (!redo || !open()) return;
      const { base, to, past: steps, news: step, repairs } = redo;
      if (repairs !== null && same(to, filed)) {
        repair(repairs);
        return;
      }
      const moved = !same(base, filed);
      const next = moved ? merge(world(), base, to, filed, now()) : to;
      const provider = moved && stoppedTogether(base, to, filed, next);
      if (provider) {
        pressed();
        redo = null;
        const asking = { next, provider, elsewhere: true, left: step?.left };
        set({ asking, consent: null, note: null });
        return;
      }
      const from = moved || !step ? filed : step.from;
      // The page has shown the other page's change by now, so the message is about his alone.
      const kind = !step || (moved && step.kind === 'elsewhere') ? 'done' : step.kind;
      repairing = repairs;
      take(next, moved ? [filed] : steps, { ...step, kind, from });
    },

    /** Looks once more whether a change that was not confirmed is there. It writes nothing. */
    recheck: () => {
      if (flight?.sent && open()) void run();
    },

    hush: (id: number) => {
      if (state.note?.id === id) set({ note: null });
    },

    close: () => {
      set({ writing: false, asking: null });
      closed = true;
      listeners.clear();
    },
  };
}

/** The rule permits something that is not permitted under `p`. */
function allowsMore(rule: PayerRule, p: Policy) {
  const is = payerRules(p).find((r) => sameRule(r, rule));
  return (rule.manual && !is?.manual) || (rule.automatic && !is?.automatic);
}

export type SettingsStore = ReturnType<typeof createSettingsStore>;
export const useSettingsState = (store: SettingsStore) =>
  useSyncExternalStore(store.subscribe, store.get, store.get);
