import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import {
  everyOne,
  leave,
  onlyThis,
  comeBack,
  orderBy,
  ranked,
  standing,
  turnOn,
  type Policy,
} from '@/features/quota/accountChoice';
import { createSettingsStore, type SettingsStore } from '@/features/quota/settingsStore';
import { noteLines, voiceOf } from '@/features/quota/settingsWords';
import i18n from '@/i18n';
import { quotaPilotApi } from '@/services/api';
import { submitKey } from '@/services/api/client';
import { FRIDAY, NOW, PLAIN, rule, without } from './fixtures/accountChoice';
import { clientsOf } from './fixtures/settingsDesk';

// These wait on real timers, which a loaded machine runs late.
setDefaultTimeout(30_000);

const root = '/v8/management/config/plugins/configs/quota-pilot';
const realFetch = globalThis.fetch;
const digest = (value: unknown) => Bun.hash(JSON.stringify(value)).toString(16).padStart(64, '0');
const problem = { path: 'policy.idle_poll_minutes', code: 'out_of_range' };

/** The proxy with its file, and the plugin that takes the file `lag` after a write. */
let file: Policy;
let running: Policy;
let tag: string;
let load: number;
let boot: string;
let server: string;
let rejection: typeof problem | null;
/** The refused file holds a name the plugin does not know, so the page is not told what it holds. */
let hidden: boolean;
let writes: Policy[];
let lag: number | null;
/** What happens to the next writes, one entry each; 'ok' after the last. */
let fates: ('ok' | 'failing' | 'dropped' | 'lost' | 'blocked' | 'refused' | (() => void))[];
/** No answer to anything. */
let dead: boolean;
let invalid: boolean;
let spent: string[];
let generated: number;
let store: SettingsStore;
/** The accounts in the plugin's order. */
let names: string[];
/** What the snapshot says besides about one of them. */
let more: Record<string, object>;

const deliver = () => {
  load++;
  running = file;
  rejection = null;
};
/** Another page, or a hand in the file. */
const elsewhere = (policy: Policy) => {
  file = policy;
  tag = `"elsewhere-${Math.random()}"`;
  deliver();
};

const answer = async (path: string, init: RequestInit): Promise<Response> => {
  if (dead) throw new TypeError('Failed to fetch');
  const headers = { ETag: tag, 'X-CPA-SERVER-ID': server };
  if (path === root && init.method === 'GET')
    return Response.json({ enabled: true, policy: file }, { headers });
  if (init.method === 'PUT') {
    const wanted = JSON.parse(String(init.body)) as Policy;
    writes.push(wanted);
    const fate = fates.shift() ?? 'ok';
    if (typeof fate === 'function') fate();
    if (fate === 'blocked') return new Response(null, { status: 403 });
    if (fate === 'failing') return Response.json({ error: 'write failed' }, { status: 500 });
    if (fate === 'dropped') throw new TypeError('Failed to fetch');
    if (new Headers(init.headers).get('If-Match') !== tag)
      return Response.json({ error: 'precondition_failed' }, { status: 412 });
    file = wanted;
    tag = `"revision-${writes.length}"`;
    const taken = tag;
    if (fate === 'refused')
      setTimeout(() => {
        load++;
        rejection = problem;
      }, 5);
    else if (lag !== null) setTimeout(() => taken === tag && deliver(), lag);
    if (fate === 'lost') throw new TypeError('Failed to fetch');
    return Response.json({ status: 'ok' }, { headers: { ...headers, ETag: tag } });
  }
  if (path.endsWith('/schema'))
    return Response.json(
      {
        active: {
          digest: digest(running),
          load,
          effective: running,
          rejection,
          file: rejection && !hidden ? file : null,
        },
        defaults: { policy: PLAIN },
        server: { boot_id: boot },
        capabilities: { options: { claude_extra_usage: true } },
      },
      { headers }
    );
  if (path.endsWith('/validate')) {
    const { policy } = JSON.parse(String(init.body));
    if (invalid || policy.idle_poll_minutes < 1 || 'reminder_percent' in policy)
      return Response.json({ valid: false, warnings: [], errors: [problem] }, { status: 422 });
    return Response.json({ valid: true, digest: digest(policy), effective: policy, errors: [] });
  }
  if (path.includes('/quota-pilot/snapshot'))
    return Response.json({
      schema_version: 1,
      boot_id: boot,
      sequence: ++generated,
      generated_at: new Date(NOW + generated * 1000).toISOString(),
      policy: { digest: digest(running), load, ...(rejection && { rejection }) },
      providers: {
        claude: {
          health: 'healthy',
          models: ['claude-fable-5-2'],
          credentials: names.map((name, i) => ({
            id: `${name}.json`,
            label: `${name}•••`,
            order: i + 1,
            tier: 1,
            sessions: 1,
            windows: [
              {
                kind: '7d',
                remaining: spent.includes(name) ? 0 : 0.5,
                reset_at: `2026-12-${26 + 'abcd'.indexOf(name)}T09:00:00Z`,
              },
            ],
            ...more[name],
          })),
        },
      },
    });
  throw new Error(`unexpected request ${path}`);
};

beforeEach(async () => {
  submitKey('test-key');
  file = running = PLAIN;
  [tag, load, boot, server] = ['"a"', 1, 'boot', 'test'];
  rejection = null;
  hidden = false;
  writes = [];
  names = ['a', 'b', 'c'];
  more = {};
  [lag, fates, dead, invalid, spent, generated] = [5, [], false, false, [], 0];
  globalThis.fetch = answer as typeof fetch;
  // The parser learns references with ticket 03. Until then the test puts them in.
  const real = quotaPilotApi.getSnapshot;
  spyOn(quotaPilotApi, 'getSnapshot').mockImplementation(async (ledger) => {
    const snapshot = await real.call(quotaPilotApi, ledger);
    for (const cred of snapshot.providers.claude.credentials)
      Object.assign(cred, { reference: `acc_${cred.id[0]}` });
    return snapshot;
  });
});
afterEach(() => {
  store?.close();
  (quotaPilotApi.getSnapshot as unknown as { mockRestore: () => void }).mockRestore();
  globalThis.fetch = realFetch;
});

const get = () => store.get();
const look = async () => store.see(await quotaPilotApi.getSnapshot(true));
/** Waits for what the page shows, and says what it shows if that never comes. */
const until = async (what: () => boolean, limit = 12_000) => {
  const end = Date.now() + limit;
  while (!what() && Date.now() < end) await Bun.sleep(5);
  if (!what()) throw new Error(`waited for ${what}: ${JSON.stringify(get())}`);
};
const told = (kind: string) => until(() => get().note?.kind === kind && !get().writing);
async function open(checks = Array<number>(12).fill(20)) {
  store = createSettingsStore({ now: () => NOW, checks });
  await look();
  await store.load();
  expect(get().status).toBe('ready');
}
const world = () => get().world!;
const is = () => get().policy!;
const off = (...refs: string[]) => {
  let next = is();
  for (const ref of refs) next = leave(world(), next, `acc_${ref}`, null, NOW);
  return next;
};
const poll = (idle_poll_minutes: number): Policy => ({ ...is(), idle_poll_minutes });
const uses = (p: Policy | null) =>
  Object.entries(p?.accounts_in_use?.claude?.accounts ?? {})
    .filter(([, use]) => !use.in_use)
    .map(([ref]) => ref.slice(-1))
    .join('');

describe('saving', () => {
  test('a change shows at once, and the message waits until the plugin runs it', async () => {
    lag = null;
    await open();
    expect(store.change(off('b'), 'acc_b')).toBe('counts');
    expect([uses(is()), get().writing, get().note]).toEqual(['b', true, null]);
    await until(() => writes.length === 1);
    await Bun.sleep(80);
    expect([get().writing, get().note]).toEqual([true, null]);
    deliver();
    await told('done');
    const note = get().note!;
    expect([uses(note.from), uses(note.to), note.offers, note.left]).toEqual([
      '',
      'b',
      'undo',
      'acc_b',
    ]);
    // Where new sessions start is the plugin's own answer to this policy.
    expect(note.world!.ran).toEqual(running);
    expect(uses(file)).toBe('b');
  });

  test('three quick presses are two writes, the second with the newest state', async () => {
    await open();
    store.change(poll(20));
    store.change(poll(30));
    store.change(poll(40));
    await told('done');
    expect(writes.map((p) => p.idle_poll_minutes)).toEqual([20, 40]);
    expect(running.idle_poll_minutes).toBe(40);
    // Each press is its own step.
    store.undo();
    await until(() => running.idle_poll_minutes === 30);
  });

  test('a press that changes nothing writes nothing', async () => {
    await open();
    expect(store.change(everyOne(is(), 'claude'))).toBe('same');
    expect(store.change({ ...is(), accounts_in_use: {} })).toBe('same');
    expect(writes).toEqual([]);
  });

  test('it looks after about 150 and 300 ms, then every 750 ms, twelve times in all', async () => {
    lag = null;
    store = createSettingsStore({ now: () => NOW });
    await look();
    await store.load();
    // Time passes at once, and only as much as somebody waits for.
    let clock = 0;
    const looks: number[] = [];
    const realTimeout = globalThis.setTimeout;
    const waits = spyOn(globalThis, 'setTimeout').mockImplementation(((
      done: () => void,
      ms = 0
    ) => {
      clock += ms;
      return realTimeout(done, 0);
    }) as typeof setTimeout);
    globalThis.fetch = (async (path: string, init: RequestInit) => {
      if (writes.length && path.endsWith('/schema')) looks.push(clock);
      return answer(path, init);
    }) as typeof fetch;
    try {
      store.change(poll(20));
      await told('unconfirmed');
    } finally {
      waits.mockRestore();
    }
    expect(looks).toEqual([150, 300, 1050, 1800, 2550, 3300, 4050, 4800, 5550, 6300, 7050, 7800]);
  });

  test('without the accounts a change still counts, and nothing is claimed about them', async () => {
    store = createSettingsStore({ now: () => NOW, checks: [20, 20, 20] });
    await store.load();
    const read = quotaPilotApi.getSnapshot as unknown as {
      mockImplementation: (f: () => Promise<never>) => void;
    };
    read.mockImplementation(async () => {
      throw new Error('unavailable');
    });
    store.change(poll(20));
    await told('done');
    expect(get().note!.world).toBeNull();
  });

  test('the browser asks before it leaves only while a write is under way', async () => {
    const calls: string[] = [];
    const page = {
      addEventListener: (name: string) => calls.push(`+${name}`),
      removeEventListener: (name: string) => calls.push(`-${name}`),
    };
    (globalThis as { window?: unknown }).window = page;
    try {
      await open();
      expect(calls).toEqual([]);
      store.change(poll(20));
      expect(calls).toEqual(['+beforeunload']);
      await told('done');
      expect(calls).toEqual(['+beforeunload', '-beforeunload']);
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe('when it could not be saved', () => {
  test('failed: no answer, the page goes back, and "Try again" does it once more', async () => {
    await open();
    dead = true;
    store.change(off('b'), 'acc_b');
    await told('failed');
    expect([uses(is()), get().before, get().note!.offers]).toEqual(['', null, 'again']);
    expect([writes.length, file]).toEqual([0, PLAIN]);
    dead = false;
    store.retry();
    await told('done');
    expect([uses(running), get().note!.left]).toEqual(['b', 'acc_b']);
    store.undo();
    await told('undone');
    expect(uses(running)).toBe('');
  });

  test('what waited behind a failed write comes back with "Try again", as its own step', async () => {
    await open();
    fates = ['failing'];
    store.change(poll(20));
    store.change(poll(30));
    await told('not_saved');
    expect([is().idle_poll_minutes, get().before]).toEqual([10, null]);
    store.retry();
    await told('done');
    expect(running.idle_poll_minutes).toBe(30);
    store.undo();
    await until(() => running.idle_poll_minutes === 20);
  });

  for (const fate of ['failing', 'dropped'] as const)
    test(`not_saved: ${fate}, the file is unchanged`, async () => {
      await open();
      fates = [fate];
      store.change(poll(20));
      await told('not_saved');
      expect([is().idle_poll_minutes, get().note!.offers]).toEqual([10, 'again']);
      expect(file).toEqual(PLAIN);
      store.retry();
      await told('done');
      expect(running.idle_poll_minutes).toBe(20);
    });

  test('refused: the page goes back and offers no second try', async () => {
    await open();
    fates = ['blocked'];
    store.change(poll(20));
    await told('refused');
    expect([is().idle_poll_minutes, get().note!.offers]).toEqual([10, null]);
    store.retry();
    expect(writes).toHaveLength(1);
  });

  test('a lost answer is no failure when the file holds the change', async () => {
    await open();
    fates = ['lost'];
    store.change(poll(20));
    await told('done');
    expect(writes).toHaveLength(1);
  });

  test('unconfirmed: the change stays, and "Check again" only looks', async () => {
    lag = null;
    await open([10, 10, 10]);
    store.change(poll(20));
    await told('unconfirmed');
    expect([is().idle_poll_minutes, get().note!.offers]).toEqual([20, 'check']);
    store.recheck();
    await until(() => !get().writing);
    expect(get().note!.kind).toBe('unconfirmed');
    deliver();
    store.recheck();
    await told('done');
    expect(writes).toHaveLength(1);
  });

  test('unconfirmed, then the next press: his own change is not called another page', async () => {
    lag = null;
    await open([10, 10, 10]);
    store.change(poll(20));
    await told('unconfirmed');
    deliver();
    lag = 5;
    store.change(off('b'));
    await told('done');
    expect([running.idle_poll_minutes, uses(running), writes.length]).toEqual([20, 'b', 2]);
  });

  test('sent and then no answer at all: nobody says that nothing was changed', async () => {
    await open([10, 10, 10]);
    fates = [() => (dead = true)];
    lag = null;
    store.change(poll(20));
    await told('unconfirmed');
    expect(is().idle_poll_minutes).toBe(20);
  });

  test('rejected by the check before the write: nothing is written', async () => {
    await open();
    store.change(poll(0));
    await told('rejected');
    expect([is().idle_poll_minutes, get().note!.problem]).toEqual([10, problem]);
    expect(writes).toEqual([]);
  });

  test('rejected by the plugin: back to what runs, and the next change repairs the file', async () => {
    await open();
    fates = ['refused'];
    store.change(poll(20));
    await told('rejected');
    expect([is().idle_poll_minutes, get().note!.problem]).toEqual([10, problem]);
    expect(get().schema!.active.rejection).toEqual(problem);
    await look();
    expect(is().idle_poll_minutes).toBe(10);
    store.change(poll(30));
    await told('done');
    expect([running.idle_poll_minutes, get().schema!.active.rejection]).toEqual([30, null]);
  });

  test('another proxy: no press counts until he is back on the first one', async () => {
    await open();
    server = 'other';
    store.change(poll(20));
    await told('other_server');
    expect([get().locked, is().idle_poll_minutes, writes.length]).toEqual([true, 10, 0]);
    expect(store.change(poll(30))).toBe('locked');
    await look();
    await Bun.sleep(30);
    expect(get().locked).toBe(true);
    server = 'test';
    await look();
    await until(() => !get().locked);
    expect(get().note).toBeNull();
    expect(store.change(poll(30))).toBe('counts');
    await told('done');
  });
});

describe('a file that holds something the page cannot show', () => {
  const name = { path: 'policy', code: 'unknown_field' };
  /** A hand in the file. The plugin turns it away, and what it took before still runs. */
  const breaks = (minutes = 45) => {
    file = { ...file, idle_poll_minutes: minutes, reminder_percent: 5 } as Policy;
    [tag, rejection, hidden] = [`"by hand ${minutes}"`, name, true];
    load++;
  };
  const broken = async () => {
    file = running = { ...PLAIN, idle_poll_minutes: 20 };
    breaks();
    await open();
    expect([is().idle_poll_minutes, get().note]).toEqual([20, null]);
  };
  const repaired = () => until(() => !get().writing && !get().schema!.active.rejection);

  test('no change is written over it, also when it broke during the visit', async () => {
    await open();
    store.change(poll(20));
    await told('done');
    breaks();
    await look();
    await until(() => !!get().schema!.active.rejection);
    expect(get().note).toBeNull();
    const mine = file;
    store.change(poll(30));
    await told('rejected');
    expect([is().idle_poll_minutes, get().note!.problem]).toEqual([20, name]);
    store.undo();
    await until(() => !get().writing);
    expect([writes.length, file]).toEqual([1, mine]);
  });

  test('a repair writes what the page shows, once and without a message', async () => {
    await broken();
    store.repair();
    expect(get().writing).toBe(true);
    await repaired();
    expect(writes).toEqual([{ ...PLAIN, idle_poll_minutes: 20 }]);
    expect([running, get().note]).toEqual([writes[0], null]);
    // There is nothing to repair any more.
    store.repair();
    await Bun.sleep(30);
    expect([writes.length, get().writing]).toEqual([1, false]);
  });

  test('a file that changed since it was read is not written over', async () => {
    await broken();
    breaks(50);
    const theirs = file;
    store.repair();
    await told('conflict');
    expect([writes.length, file, is().idle_poll_minutes]).toEqual([0, theirs, 20]);
    // The next yes is about the file as it is now.
    store.repair();
    await repaired();
    expect(running.idle_poll_minutes).toBe(20);
  });

  test('one that changed just before the write is not written over either', async () => {
    await broken();
    fates = [() => breaks(50)];
    store.repair();
    await told('conflict');
    expect(file.idle_poll_minutes).toBe(50);
  });

  test('one corrected meanwhile counts, and nothing is written', async () => {
    await broken();
    elsewhere({ ...PLAIN, idle_poll_minutes: 45 });
    store.repair();
    await repaired();
    expect([writes.length, is().idle_poll_minutes, get().note]).toEqual([0, 45, null]);
  });

  test('the same file, loaded once more meanwhile, is repaired', async () => {
    await broken();
    load++;
    store.repair();
    await repaired();
    expect(writes).toEqual([{ ...PLAIN, idle_poll_minutes: 20 }]);
  });

  test('no answer: it says so, and "Try again" repairs it', async () => {
    await broken();
    dead = true;
    store.repair();
    await told('failed');
    expect(get().note).toMatchObject({ offers: 'again', repair: true });
    dead = false;
    store.retry();
    await repaired();
    expect([writes.length, running.idle_poll_minutes, get().note]).toEqual([1, 20, null]);
  });

  test('"Try again" does not repair a file that came since', async () => {
    await broken();
    fates = ['failing'];
    store.repair();
    await told('not_saved');
    breaks(50);
    await look();
    await until(() => get().note === null);
    store.retry();
    await until(() => !get().writing);
    expect([writes.length, file.idle_poll_minutes]).toEqual([1, 50]);
  });

  test('not confirmed: "Check again" only reads', async () => {
    await broken();
    lag = null;
    store.repair();
    await told('unconfirmed');
    deliver();
    store.recheck();
    await repaired();
    expect([writes.length, get().schema!.active.rejection]).toEqual([1, null]);
  });

  test('a press while the repair is written counts after it', async () => {
    await broken();
    store.repair();
    store.change(poll(30));
    await told('done');
    expect([running.idle_poll_minutes, get().schema!.active.rejection]).toEqual([30, null]);
  });
});

describe('another proxy at the same address', () => {
  /** The other one, with accounts of its own. Gives the way back to the first. */
  const away = () => {
    const first = { file, running, tag, load, boot, server, names };
    file = running = PLAIN;
    [tag, load, boot, server, names] = ['"other"', 1, 'other boot', 'other', ['x', 'y']];
    return () => ({ file, running, tag, load, boot, server, names } = first);
  };
  const shown = () => world().accounts.map((a) => `${a.label[0]}${a.sessions}`);
  const withoutB = async () => {
    names = ['a', 'b'];
    await open();
    store.change(off('b'));
    await told('done');
  };
  /** Back on the first one: its accounts are there at once, and undo leads to the start. */
  const undoesAt = async (back: () => void) => {
    expect([get().locked, shown()]).toEqual([true, ['a1', 'b1']]);
    back();
    more = { a: { sessions: 5 } };
    await look();
    await until(() => !get().locked);
    expect(shown()).toEqual(['a5', 'b1']);
    store.undo();
    await until(() => !get().writing);
    expect([get().asking, running.accounts_in_use]).toEqual([null, undefined]);
  };

  test('seen by a poll: the undo steps stay as they were', async () => {
    await withoutB();
    const back = away();
    await look();
    await told('other_server');
    await undoesAt(back);
  });

  test('met by an undo: the undo steps stay as they were', async () => {
    await withoutB();
    const back = away();
    store.undo();
    await told('other_server');
    expect(writes).toHaveLength(1);
    await undoesAt(back);
  });

  test('met right after a write: the undo steps stay as they were', async () => {
    names = ['a', 'b'];
    await open();
    let back: (() => void) | null = null;
    globalThis.fetch = (async (path: string, init: RequestInit) => {
      if (writes.length && path.includes('/snapshot')) back ??= away();
      return answer(path, init);
    }) as typeof fetch;
    store.change(off('b'));
    await told('other_server');
    await undoesAt(back!);
  });

  test('the accounts read at the way back never replace newer ones', async () => {
    names = ['a', 'b'];
    file = running = without('b', 'stop', 'ab');
    await open([10, 10, 10]);
    fates = [
      () => {
        dead = true;
        throw new TypeError('Failed to fetch');
      },
    ];
    store.change(turnOn(world(), is(), 'acc_b', NOW));
    await told('unconfirmed');
    dead = false;
    const back = away();
    await look();
    await told('other_server');
    back();
    // The connection is lost once more right after the way back, so the write stays open.
    const stop = store.subscribe(() => {
      if (!get().locked) dead = true;
    });
    await look();
    await told('unconfirmed');
    stop();
    dead = false;
    names = ['a', 'b', 'd'];
    await look();
    expect(shown()).toEqual(['a1', 'b1', 'd1']);

    elsewhere({ ...without('b', 'stop', 'ab'), min_five_hour_left_percent: 5 });
    store.recheck();
    await told('elsewhere');
    expect(running.min_five_hour_left_percent).toBe(5);
    expect(running.accounts_in_use!.claude!.accounts).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: true },
      acc_d: { in_use: false },
    });
  });

  test('its accounts go when the settings turn out to be from the first one', async () => {
    const back = away();
    store = createSettingsStore({ now: () => NOW, checks: [20, 20, 20] });
    await look();
    expect(shown()).toEqual(['x1', 'y1']);
    back();
    await store.load();
    expect([get().status, get().world]).toEqual(['ready', null]);
    await look();
    expect(shown()).toEqual(['a1', 'b1', 'c1']);
  });

  test('a restart is no other proxy: its accounts count, and the undo steps stay', async () => {
    await withoutB();
    [boot, load, names] = ['next', 1, ['a', 'b', 'd']];
    await look();
    await until(() => shown().length === 3);
    expect(get().locked).toBe(false);
    store.undo();
    await told('undone');
    expect(running.accounts_in_use!.claude!.accounts).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: true },
      acc_d: { in_use: false },
    });
  });

  test('a restart after a write nobody confirmed: its accounts and its answer count', async () => {
    names = ['a', 'b'];
    lag = null;
    await open([10, 10, 10]);
    store.change(poll(20));
    await told('unconfirmed');
    deliver();
    [boot, load, names] = ['next', 1, ['a', 'b', 'c']];
    await look();
    await told('done');
    expect([shown(), writes.length]).toEqual([['a1', 'b1', 'c1'], 1]);
  });
});

describe('another page changed something too', () => {
  test('both changes count, and undo takes back this one only', async () => {
    await open();
    elsewhere({ ...PLAIN, min_five_hour_left_percent: 5 });
    store.change(off('b'));
    await told('elsewhere');
    expect([uses(running), running.min_five_hour_left_percent]).toEqual(['b', 5]);
    expect(get().note!.offers).toBe('undo');
    store.undo();
    await told('undone');
    expect([uses(running), running.min_five_hour_left_percent]).toEqual(['', 5]);
    // Older steps are gone.
    expect(get().before).toBeNull();
  });

  test('older undo steps are gone after it', async () => {
    await open();
    store.change(poll(20));
    await told('done');
    elsewhere({ ...running, min_five_hour_left_percent: 5 });
    store.change(off('b'));
    await told('elsewhere');
    store.undo();
    await told('undone');
    store.undo();
    expect([is().idle_poll_minutes, get().before]).toEqual([20, null]);
  });

  test('the write itself can meet the other change', async () => {
    await open();
    fates = [() => elsewhere({ ...PLAIN, min_five_hour_left_percent: 5 })];
    store.change(poll(20));
    await told('elsewhere');
    expect([running.idle_poll_minutes, running.min_five_hour_left_percent]).toEqual([20, 5]);
  });

  test('the same change on both: no undo, for nothing of it was done here', async () => {
    await open();
    elsewhere(without('b'));
    store.change(off('b'));
    await told('elsewhere');
    expect([get().note!.offers, get().before, writes.length]).toEqual([null, null, 0]);
  });

  test('together they would stop Claude: it asks first', async () => {
    await open();
    elsewhere(without('bc'));
    store.change(off('a'));
    await until(() => !!get().asking);
    expect(get().asking).toMatchObject({ provider: 'claude', elsewhere: true });
    expect([uses(is()), get().writing, writes.length]).toEqual(['bc', false, 0]);
    store.answer(false);
    expect([uses(is()), get().asking]).toEqual(['bc', null]);

    store.change(off('a'));
    // Now it is his own press alone that would stop it.
    expect(get().asking).toMatchObject({ provider: 'claude' });
    expect(get().asking!.elsewhere).toBeUndefined();
    store.answer(true);
    await told('done');
    expect(uses(running)).toBe('abc');
  });

  test('only a restart of the proxy is no other page', async () => {
    await open();
    store.change(poll(20));
    await told('done');
    boot = 'next';
    load = 1;
    store.change(poll(30));
    await told('done');
    store.undo();
    await until(() => running.idle_poll_minutes === 20);
    store.undo();
    await until(() => running.idle_poll_minutes === 10);
  });

  test('a second conflict in a row gives up, shows the file and keeps the change', async () => {
    await open();
    const theirs = (percent: number) => () =>
      elsewhere({ ...PLAIN, min_five_hour_left_percent: percent });
    fates = [theirs(5), theirs(6)];
    store.change(poll(20));
    await told('conflict');
    expect([is().idle_poll_minutes, is().min_five_hour_left_percent]).toEqual([10, 6]);
    expect(get().note!.offers).toBe('again');
    store.retry();
    await told('done');
    expect([running.idle_poll_minutes, running.min_five_hour_left_percent]).toEqual([20, 6]);
  });

  test('"Try again" asks when the other page has switched off the rest meanwhile', async () => {
    await open();
    fates = ['failing'];
    store.change(off('a'), 'acc_a');
    await told('not_saved');
    elsewhere(without('bc'));
    await look();
    await until(() => uses(is()) === 'bc');
    store.retry();
    expect(get().asking).toMatchObject({ provider: 'claude', elsewhere: true, left: 'acc_a' });
    expect([uses(is()), get().writing, writes.length]).toEqual(['bc', false, 1]);
    store.answer(false);
    store.retry();
    await Bun.sleep(30);
    expect([uses(file), get().asking, writes.length]).toEqual(['bc', null, 1]);
  });

  test('after a second conflict it asks too, and a yes saves both', async () => {
    await open();
    fates = [() => elsewhere(without('b')), () => elsewhere(without('bc'))];
    store.change(off('a'), 'acc_a');
    await told('conflict');
    store.retry();
    expect(get().asking).toMatchObject({ provider: 'claude', elsewhere: true });
    store.answer(true);
    await told('done');
    expect(uses(running)).toBe('abc');
    store.undo();
    await told('undone');
    expect(uses(running)).toBe('bc');
  });

  test('a conflict and then no answer: nobody says what the file holds', async () => {
    await open();
    fates = [
      () => {
        elsewhere({ ...PLAIN, min_five_hour_left_percent: 5 });
        // The write is still answered; what comes after it is not.
        globalThis.fetch = (async () => {
          throw new TypeError('Failed to fetch');
        }) as unknown as typeof fetch;
      },
    ];
    store.change(poll(20));
    await told('unconfirmed');
    expect([is().idle_poll_minutes, get().note!.offers]).toEqual([10, 'again']);
    globalThis.fetch = answer as typeof fetch;
    store.retry();
    await told('elsewhere');
    expect([running.idle_poll_minutes, running.min_five_hour_left_percent]).toEqual([20, 5]);
  });

  test('a proxy that only starts again and again is no other page: the file is unchanged', async () => {
    await open();
    globalThis.fetch = (async (path: string, init: RequestInit) => {
      if (path.endsWith('/schema')) boot += '+';
      return answer(path, init);
    }) as typeof fetch;
    store.change(poll(20));
    await told('not_saved');
    expect([is().idle_poll_minutes, get().note!.offers, file]).toEqual([10, 'again', PLAIN]);
    globalThis.fetch = answer as typeof fetch;
    store.retry();
    await told('done');
    expect(running.idle_poll_minutes).toBe(20);
  });

  test("the plugin's order counts at once with the other page's settings", async () => {
    names = ['c', 'b', 'a'];
    await open();
    elsewhere({ ...PLAIN, account_order: { claude: { by: 'most_left' } } });
    await look();
    await until(() => is().account_order.claude?.by === 'most_left');
    const shown = ranked(world(), is(), 'claude', NOW).map((a) => a.label[0]);
    expect(shown).toEqual(['c', 'b', 'a']);
  });

  test('seen in a snapshot: the page follows, and an open question goes on top of it', async () => {
    await open();
    store.change(poll(20));
    await told('done');
    expect(store.change(off('a', 'b', 'c'))).toBe('asks');
    elsewhere({ ...running, min_five_hour_left_percent: 5 });
    await look();
    await until(() => is().min_five_hour_left_percent === 5);
    expect([get().before, get().note]).toEqual([null, null]);
    store.answer(true);
    await told('done');
    expect([uses(running), running.min_five_hour_left_percent]).toEqual(['abc', 5]);
  });
});

describe('a press while the file is being read', () => {
  /** Another page has saved, and the plugin has not taken it yet. */
  const reads = (policy: Policy) => {
    lag = null;
    file = policy;
    tag = '"other page"';
    return store.load();
  };

  test('is marked as not saved until it is, and only then', async () => {
    const calls: string[] = [];
    (globalThis as { window?: unknown }).window = {
      addEventListener: (name: string) => calls.push(`+${name}`),
      removeEventListener: (name: string) => calls.push(`-${name}`),
    };
    try {
      await open();
      const read = reads({ ...PLAIN, min_five_hour_left_percent: 5 });
      expect(get().writing).toBe(false);
      store.change(off('b'));
      expect([uses(is()), get().writing, writes.length]).toEqual(['b', true, 0]);
      store.undo();
      expect([uses(is()), get().writing]).toEqual(['', false]);
      store.change(off('b'));
      expect(calls).toEqual(['+beforeunload', '-beforeunload', '+beforeunload']);
      lag = 5;
      deliver();
      await read;
      await told('elsewhere');
      expect([uses(running), running.min_five_hour_left_percent]).toEqual(['b', 5]);
      expect(calls).toHaveLength(4);
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  test('is not marked any more when it needs his answer first', async () => {
    await open();
    const read = reads(without('ac'));
    store.change(off('b'));
    expect(get().writing).toBe(true);
    deliver();
    await read;
    expect(get().asking).toMatchObject({ provider: 'claude', elsewhere: true });
    expect([uses(is()), get().writing, writes.length]).toEqual(['ac', false, 0]);
  });

  test('is answered as any other when the read fails', async () => {
    await open();
    dead = true;
    const read = store.load();
    store.change(off('b'));
    expect([uses(is()), get().writing]).toEqual(['b', true]);
    await read;
    expect([uses(is()), get().writing, get().note]).toMatchObject([
      '',
      false,
      { kind: 'failed', offers: 'again' },
    ]);
    dead = false;
    store.retry();
    await told('done');
    expect(uses(running)).toBe('b');
  });
});

describe('a change that would stop a provider', () => {
  test('asks before anything is written', async () => {
    spent = ['b', 'c'];
    await open();
    expect(store.change(off('a'))).toBe('asks');
    expect([uses(is()), writes.length, get().writing]).toEqual(['', 0, false]);
    store.answer(false);
    expect([get().asking, writes.length]).toEqual([null, 0]);
    store.change(off('a'), 'acc_a');
    store.answer(true);
    await told('done');
    expect([uses(running), get().note!.left]).toEqual(['a', 'acc_a']);
  });

  test('a yes after a failed write does not bring back what was not saved', async () => {
    await open();
    fates = ['failing'];
    store.change(poll(20));
    store.change(off('a', 'b', 'c'));
    expect(get().asking).not.toBeNull();
    await told('not_saved');
    store.answer(true);
    await told('done');
    expect([uses(running), running.idle_poll_minutes]).toEqual(['abc', 10]);
  });
});

describe('undo', () => {
  test('20 steps, the newest first, and no more', async () => {
    await open([5, 5, 5, 5, 5, 5]);
    for (let i = 11; i <= 33; i++) store.change(poll(i));
    await told('done');
    const seen: number[] = [];
    while (get().before) {
      store.undo();
      seen.push(is().idle_poll_minutes);
    }
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => 32 - i));
    await until(() => running.idle_poll_minutes === 13);
  });

  test('a change completed with a day to come back is one step', async () => {
    await open();
    store.change(poll(20));
    await told('done');
    store.change(off('c'), 'acc_c');
    await until(() => get().note?.left === 'acc_c');
    store.amend(comeBack(world(), is(), 'acc_c', FRIDAY, NOW));
    await until(() => get().note?.kind === 'done' && !get().note?.left);
    expect(running.accounts_in_use!.claude!.accounts.acc_c).toEqual({
      in_use: false,
      back_at: '2026-12-25T16:00:00Z',
    });
    expect(uses(get().note!.from)).toBe('');
    store.undo();
    await told('undone');
    expect([uses(running), running.idle_poll_minutes]).toEqual(['', 20]);
  });

  test('a reminder goes with the way to another provider, and comes back with it', async () => {
    file = running = { ...PLAIN, transfer: { mode: 'suggest', remind_below_percent: 20 } };
    await open();
    store.change({ ...is(), transfer: { ...is().transfer, mode: 'off' } });
    expect(is().transfer).toEqual({ mode: 'off', remind_below_percent: 0 });
    await told('done');
    store.undo();
    await told('undone');
    expect(running.transfer).toEqual({ mode: 'suggest', remind_below_percent: 20 });
  });

  const allowed = { ...PLAIN, claude_extra_usage: [rule('a')] };
  test('paying never comes back by itself: yes', async () => {
    file = running = allowed;
    await open();
    store.change({ ...is(), claude_extra_usage: [] });
    await told('done');
    store.undo();
    expect(get().consent).toEqual([rule('a')]);
    expect(writes).toHaveLength(1);
    store.paid(true);
    await told('undone');
    expect(running.claude_extra_usage).toEqual([rule('a')]);
  });

  test('a no holds for every earlier step, and the rest of the step is taken back', async () => {
    file = running = allowed;
    await open();
    store.change(poll(20));
    store.change({ ...poll(30), claude_extra_usage: [] });
    await told('done');
    store.undo();
    store.paid(false);
    await told('undone');
    expect(get().note!.stay).toBe('free');
    expect([running.idle_poll_minutes, running.claude_extra_usage ?? []]).toEqual([20, []]);
    store.undo();
    expect(get().consent).toBeNull();
    await until(() => running.idle_poll_minutes === 10);
    expect(running.claude_extra_usage ?? []).toEqual([]);
  });

  test('a no to a step that was only paying writes nothing', async () => {
    file = running = allowed;
    await open();
    const manual = rule('a', { manual: true, automatic: false });
    store.change({ ...is(), claude_extra_usage: [manual] });
    await told('done');
    store.undo();
    store.paid(false);
    expect([get().note!.kind, get().note!.stay, get().before]).toEqual(['unpaid', 'paid', null]);
    expect(writes).toHaveLength(1);
  });

  test('a no still holds after a later write has failed', async () => {
    file = running = allowed;
    await open();
    store.change({ ...is(), claude_extra_usage: [] });
    await told('done');
    store.undo();
    store.paid(false);
    expect([get().note!.kind, get().before]).toEqual(['unpaid', null]);
    fates = ['failing'];
    store.change(poll(20));
    await told('not_saved');
    expect(get().before).toBeNull();
    store.undo();
    expect(get().consent).toBeNull();
  });

  test('a no holds when the undo itself, or a write under way at the no, fails', async () => {
    file = running = allowed;
    await open();
    store.change(poll(20));
    store.change({ ...poll(30), claude_extra_usage: [] });
    await told('done');
    fates = ['ok', 'failing'];
    store.change({ ...is(), min_five_hour_left_percent: 5 });
    store.undo();
    store.undo();
    expect(get().consent).toEqual([rule('a')]);
    store.paid(false);
    await told('not_saved');
    while (get().before) {
      expect(get().before!.claude_extra_usage ?? []).toEqual([]);
      store.undo();
      expect(get().consent).toBeNull();
    }
    await until(() => !get().writing);
    expect(running.claude_extra_usage ?? []).toEqual([]);
  });

  test('one that signed in later waits again after the undo', async () => {
    const waits = without('b', 'stop', 'ab');
    file = running = waits;
    await open();
    const c = world().accounts[2];
    expect(standing(is(), c, NOW)).toBe('new');
    store.change(turnOn(world(), is(), 'acc_b', NOW));
    await told('done');
    expect(running.accounts_in_use!.claude!.accounts).toEqual({
      acc_a: { in_use: true },
      acc_b: { in_use: true },
      acc_c: { in_use: false },
    });
    store.undo();
    await told('undone');
    expect(running.accounts_in_use).toEqual(waits.accounts_in_use);
    expect(standing(is(), c, NOW)).toBe('new');
  });

  describe('an account that has signed in since', () => {
    const [on, not] = [{ in_use: true }, { in_use: false }] as const;
    const signsIn = async () => {
      names = ['a', 'b', 'd'];
      await look();
      expect(standing(is(), world().accounts[2], NOW)).toBe('new');
    };
    const accounts = () => running.accounts_in_use?.claude?.accounts;
    const plain = (text: string) => text.replace(/\u00a0/g, ' ').replace(/\u2060/g, '');
    const words = () =>
      noteLines(voiceOf(i18n.getFixedT('en'), 'en', NOW), get().note!, null, clientsOf(), NOW).map(
        (line) => plain(line.text)
      );
    beforeEach(() => {
      names = ['a', 'b'];
    });

    test('does not start with an undo, nor with the next one', async () => {
      await open();
      store.change(poll(20));
      store.change(poll(30));
      store.change(off('b'));
      await told('done');
      await signsIn();
      store.undo();
      await told('undone');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      expect(words()).toEqual([
        'Undone.',
        'Claude uses a•••, b•••. New sessions start on a•••.',
        'd••• is not used until you turn it on.',
      ]);
      // Each press takes one step back, and none is spent on the step that is gone.
      store.undo();
      await until(() => running.idle_poll_minutes === 20);
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      store.undo();
      await until(() => running.idle_poll_minutes === 10);
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      expect(get().before).toBeNull();
    });

    test('does not start with the rest of an undo after a no to paying', async () => {
      file = running = allowed;
      await open();
      store.change({ ...off('b'), claude_extra_usage: [] });
      await told('done');
      store.undo();
      expect(get().consent).toEqual([rule('a')]);
      await signsIn();
      store.paid(false);
      await told('undone');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      expect([running.claude_extra_usage ?? [], get().before]).toEqual([[], null]);
    });

    test('does not start with an undo after the change was completed', async () => {
      await open();
      store.change(off('b'), 'acc_b');
      await told('done');
      await signsIn();
      store.amend(turnOn(world(), is(), 'acc_b', NOW));
      await until(() => !get().writing && accounts()?.acc_d !== undefined);
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      store.undo();
      expect(uses(is())).toBe('d');
    });

    test('does not start with "Try again", but "use all" was about it when it was there', async () => {
      file = running = without('b', 'stop', 'ab');
      await open();
      fates = ['failing'];
      store.change(turnOn(world(), is(), 'acc_b', NOW));
      await told('not_saved');
      await signsIn();
      store.retry();
      await told('done');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      store.undo();
      await told('undone');
      fates = ['failing'];
      store.change(everyOne(is(), 'claude'));
      await told('not_saved');
      store.retry();
      await told('done');
      expect(accounts()).toBeUndefined();
    });

    test('does not start with the undo after an undo that needed "Try again"', async () => {
      await open();
      store.change(poll(20));
      store.change(off('b'));
      await told('done');
      fates = ['failing'];
      store.undo();
      await told('not_saved');
      await signsIn();
      store.retry();
      await told('undone');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      store.undo();
      await until(() => running.idle_poll_minutes === 10);
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
    });

    for (const [press, change] of [
      ['turning on the last one', () => turnOn(world(), is(), 'acc_b', NOW)],
      ['"use all"', () => everyOne(is(), 'claude')],
    ] as const)
      test(`does not start with ${press} when no snapshot here has shown it`, async () => {
        file = running = without('b', 'stop', 'ab');
        await open();
        names = ['a', 'b', 'd'];
        store.change(change());
        await told('done');
        expect(writes).toHaveLength(1);
        expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
        expect(words()).toEqual([
          'Claude uses a•••, b•••. New sessions start on a•••.',
          'd••• is not used until you turn it on.',
        ]);
      });

    test('does not start with an undo when no snapshot here has shown it', async () => {
      await open();
      store.change(off('b'));
      await told('done');
      names = ['a', 'b', 'd'];
      store.undo();
      await told('undone');
      expect(writes).toHaveLength(2);
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      expect(words()).toEqual([
        'Undone.',
        'Claude uses a•••, b•••. New sessions start on a•••.',
        'd••• is not used until you turn it on.',
      ]);
    });

    test('without an answer to the look for it, the change is written all the same', async () => {
      file = running = without('b', 'stop', 'ab');
      await open();
      let looks = 0;
      globalThis.fetch = (async (path: string, init: RequestInit) => {
        if (!writes.length && path.includes('/snapshot')) {
          looks++;
          throw new TypeError('Failed to fetch');
        }
        return answer(path, init);
      }) as typeof fetch;
      store.change(turnOn(world(), is(), 'acc_b', NOW));
      await told('done');
      expect([looks, writes.length, accounts()]).toEqual([1, 1, undefined]);
    });

    test('a change that starts nobody is written without a look for one', async () => {
      file = running = without('b', 'stop', 'ab');
      await open();
      let looks = 0;
      globalThis.fetch = (async (path: string, init: RequestInit) => {
        if (!writes.length && path.includes('/snapshot')) looks++;
        return answer(path, init);
      }) as typeof fetch;
      store.change(poll(20));
      await told('done');
      expect([looks, writes.length]).toEqual([0, 1]);
    });

    test('stays in use with "Try again" when another page has turned it on', async () => {
      names = ['a', 'b', 'c'];
      await open();
      fates = ['failing'];
      store.change(off('b'));
      await told('not_saved');
      names = ['a', 'b', 'c', 'd'];
      elsewhere(without('c', 'stop', 'abcd'));
      await look();
      await until(() => uses(is()) === 'c');
      store.retry();
      await told('done');
      expect(accounts()).toEqual({ acc_a: on, acc_b: not, acc_c: not, acc_d: on });
    });

    test('does not start with a press that waited behind a slow write', async () => {
      file = running = without('b', 'stop', 'ab');
      lag = null;
      await open();
      store.change(poll(20));
      await until(() => writes.length === 1);
      store.change(turnOn(world(), is(), 'acc_b', NOW));
      names = ['a', 'b', 'd'];
      await look();
      lag = 5;
      deliver();
      await told('done');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      expect(writes).toHaveLength(2);
    });

    test('is off again when it appears while the last one is being turned on', async () => {
      file = running = without('b', 'stop', 'ab');
      lag = null;
      await open();
      store.change(turnOn(world(), is(), 'acc_b', NOW));
      await until(() => writes.length === 1);
      names = ['a', 'b', 'd'];
      await look();
      lag = 5;
      deliver();
      await told('done');
      expect(writes).toHaveLength(2);
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
      expect(words()).toContain('d••• is not used until you turn it on.');
    });

    test('does not start with a conflict after it appeared', async () => {
      file = running = without('b', 'stop', 'ab');
      lag = null;
      await open([10, 10, 10]);
      store.change(turnOn(world(), is(), 'acc_b', NOW));
      await told('unconfirmed');
      names = ['a', 'b', 'd'];
      await look();
      elsewhere({ ...without('b', 'stop', 'ab'), min_five_hour_left_percent: 5 });
      lag = 5;
      store.recheck();
      await told('elsewhere');
      expect(running.min_five_hour_left_percent).toBe(5);
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
    });

    test('starts with "use all" pressed after it appeared, whatever the snapshots say', async () => {
      file = running = without('b', 'stop', 'ab');
      await open();
      await signsIn();
      fates = ['failing'];
      store.change(everyOne(is(), 'claude'));
      await look();
      await told('not_saved');
      names = ['a', 'b'];
      await look();
      // Another one appears with it, and that one he has not seen at the press.
      names = ['a', 'b', 'd', 'e'];
      await look();
      store.retry();
      await told('done');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: on, acc_e: not });

      lag = null;
      store.change(everyOne(is(), 'claude'));
      await until(() => writes.length === 3);
      names = ['a', 'b', 'e'];
      await look();
      names = ['a', 'b', 'd', 'e'];
      await look();
      deliver();
      await until(() => get().note?.kind === 'done' && !get().writing && !accounts());
      expect(writes).toHaveLength(3);
    });

    test('in use at first, then waiting after an undo: the next undo does not start it', async () => {
      await open();
      store.change(off('b'));
      await told('done');
      store.change(everyOne(is(), 'claude'));
      await until(() => !get().writing && !accounts());
      names = ['a', 'b', 'd'];
      await look();
      expect(standing(is(), world().accounts[2], NOW)).toBe('on');
      store.undo();
      await until(() => !get().writing && uses(running) === 'b');
      expect(standing(is(), world().accounts[2], NOW)).toBe('new');
      store.undo();
      await until(() => !get().writing && uses(running) === 'd');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
    });

    const signsOut = async () => {
      names = ['a', 'b'];
      await look();
    };

    test('does not start with a press made while it was gone', async () => {
      file = running = without('b', 'stop', 'ab');
      await open();
      await signsIn();
      await signsOut();
      names = ['a', 'b', 'd'];
      store.change(turnOn(world(), is(), 'acc_b', NOW));
      await told('done');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
    });

    test('does not start with "Try again" for a press made while it was gone', async () => {
      file = running = without('b', 'stop', 'ab');
      await open();
      await signsIn();
      await signsOut();
      fates = ['failing'];
      store.change(turnOn(world(), is(), 'acc_b', NOW));
      await told('not_saved');
      await signsIn();
      store.retry();
      await told('done');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
    });

    test('does not start with a yes to paying when it was gone at the undo', async () => {
      file = running = allowed;
      await open();
      store.change({ ...off('b'), claude_extra_usage: [] });
      await told('done');
      store.change(everyOne(is(), 'claude'));
      await until(() => !get().writing && !accounts());
      names = ['a', 'b', 'd'];
      await look();
      store.undo();
      await told('undone');
      await signsOut();
      store.undo();
      expect(get().consent).toEqual([rule('a')]);
      await signsIn();
      store.paid(true);
      await until(() => !get().writing && uses(running) !== 'b');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
    });

    /** a••• pays; with one in use that cannot be read, nobody pays any more. */
    const aPays = () => {
      const extra = { enabled: 'on', left: 'some', reason_code: 'extra_usage_some_left' };
      more = {
        a: { extra_usage: { ...extra, reason: '', stale: false } },
        b: { read_failure: 'refused', read_status: 401 },
      };
    };

    test('does not start with a yes to a question put on top of another page', async () => {
      names = ['a', 'b', 'c'];
      spent = ['a', 'c'];
      aPays();
      file = running = { ...without('b'), claude_extra_usage: [rule('a')] };
      await open();
      expect(store.change(turnOn(world(), is(), 'acc_b', NOW))).toBe('asks');
      names = ['a', 'b', 'c', 'd'];
      await look();
      elsewhere({ ...without('bc'), claude_extra_usage: [rule('a')] });
      await look();
      await until(() => uses(is()) === 'bc');
      store.answer(true);
      await told('done');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_c: not });
      expect(standing(running, world().accounts[3], NOW)).toBe('new');
    });

    test('does not start with a yes to a question that was open before', async () => {
      spent = ['a'];
      aPays();
      file = running = { ...without('b', 'stop', 'ab'), claude_extra_usage: [rule('a')] };
      await open();
      expect(store.change(turnOn(world(), is(), 'acc_b', NOW))).toBe('asks');
      await signsIn();
      store.answer(true);
      await told('done');
      expect(accounts()).toEqual({ acc_a: on, acc_b: on, acc_d: not });
    });
  });

  test('a question about paying goes when another page changes the settings', async () => {
    file = running = allowed;
    await open();
    store.change({ ...is(), claude_extra_usage: [] });
    await told('done');
    store.undo();
    expect(get().consent).not.toBeNull();
    elsewhere({ ...running, min_five_hour_left_percent: 5 });
    await look();
    await until(() => is().min_five_hour_left_percent === 5);
    expect(get().consent).toBeNull();
    store.paid(true);
    store.undo();
    expect(is().claude_extra_usage ?? []).toEqual([]);
  });
});

describe('opening', () => {
  test('a refused file is shown with its reason, and only a change that repairs it is saved', async () => {
    file = { ...PLAIN, idle_poll_minutes: 0, min_five_hour_left_percent: 7 };
    rejection = problem;
    await open();
    expect([is().min_five_hour_left_percent, get().note!.kind]).toEqual([7, 'rejected']);
    store.change(off('b'));
    await told('rejected');
    expect([uses(is()), writes.length]).toEqual(['', 0]);
    store.change(poll(15));
    await told('done');
    expect([running.idle_poll_minutes, running.min_five_hour_left_percent]).toEqual([15, 7]);
  });

  test('a file the plugin has not taken yet is waited for', async () => {
    file = { ...PLAIN, idle_poll_minutes: 20 };
    store = createSettingsStore({ now: () => NOW, checks: Array<number>(12).fill(20) });
    setTimeout(deliver, 50);
    await store.load();
    expect([get().status, is().idle_poll_minutes]).toEqual(['ready', 20]);
  });

  test('no answer: unavailable, and a second look helps', async () => {
    dead = true;
    store = createSettingsStore({ now: () => NOW });
    await store.load();
    expect([get().status, get().failure?.kind]).toEqual(['unavailable', 'unreachable']);
    expect(store.change(PLAIN)).toBe('locked');
    dead = false;
    await store.load();
    expect(get().status).toBe('ready');
  });

  test('an account whose time has come says so once', async () => {
    const back = new Date(NOW + 2500).toISOString();
    file = running = {
      ...without('b'),
      accounts_in_use: {
        claude: {
          accounts: { acc_a: { in_use: true }, acc_b: { in_use: false, back_at: back } },
          when_used_up: 'stop',
        },
      },
    };
    await open();
    await look();
    expect(get().note).toBeNull();
    await look();
    expect(get().note).toMatchObject({
      kind: 'back',
      back: { reference: 'acc_b', at: NOW + 2500 },
    });
    store.hush(get().note!.id);
    await look();
    expect(get().note).toBeNull();
  });

  /** b••• and c••• are both off until the same moment, which the third snapshot is past. */
  const bothComeBack = async () => {
    const back_at = new Date(NOW + 2500).toISOString();
    const waits = { in_use: false, back_at };
    const accounts = { acc_a: { in_use: true }, acc_b: waits, acc_c: waits };
    file = running = {
      ...PLAIN,
      accounts_in_use: { claude: { accounts, when_used_up: 'stop' } },
    };
    await open();
    await look();
    await look();
  };

  test('an account gone from the proxy is not said to be in use again', async () => {
    names = ['a'];
    await bothComeBack();
    expect(get().note).toBeNull();
  });

  test('a disabled one is not either, and does not hide the one that is', async () => {
    more = { b: { reason: 'disabled' } };
    await bothComeBack();
    expect(world().accounts[1].cannot?.why).toBe('disabled');
    expect(get().note).toMatchObject({ kind: 'back', back: { reference: 'acc_c' } });
  });

  test('a closed store writes no more', async () => {
    await open();
    store.change(onlyThis(world(), is(), 'acc_a', NOW));
    store.close();
    await Bun.sleep(60);
    expect(writes).toEqual([]);
    expect(store.change(orderBy(PLAIN, 'claude', 'most_left', []))).toBe('locked');
  });
});
