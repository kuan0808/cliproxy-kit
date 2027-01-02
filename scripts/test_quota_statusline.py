"""Checks quota-session statusline, the Codex footer, against a local stub of the proxy: the MCP
messages Codex CLI 0.177.3 sends, one cached read per host, key and thread at most every 10 s
however often Codex asks, a fresh read after a switch, a model change or a turn's end, an answer
within Codex's 5 s even from a proxy that hangs, stale and error states,
and no command or band request ever:
python3 scripts/test_quota_statusline.py

Nothing of this machine is read and no proxy is reached: the keys, threads and accounts are made
up, and HOME is a temporary directory."""
import datetime
import importlib.util
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from unittest import mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, 'quota-session.py')
HOME = tempfile.mkdtemp(prefix='quota-statusline-')
os.environ['HOME'] = os.environ['USERPROFILE'] = HOME  # the switch stamp lives under it
spec = importlib.util.spec_from_file_location('quota_session', SCRIPT)
qs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qs)

KEY, OTHER = 'made-up-footer-key-' + 'F' * 8, 'made-up-other-key-' + 'G' * 8
BASE = '/v0/resource/plugins/quota-pilot/'
T1, T2 = '0199aaaa-0000-7000-8000-000000000001', '0199aaaa-0000-7000-8000-000000000002'
X, Y = '0123456789abcdef', 'fedcba9876543210'

MACHINE = {k: v for k, v in os.environ.items() if k.upper() in ('PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT')}

seen = []  # (path, key, X-Quota-Session, X-Quota-Session-Command) of each request
answers = {}  # path -> (status, body, or a function of (key, session))
delay = {'seconds': 0}


class Stub(BaseHTTPRequestHandler):
    def do_GET(self):
        key = (self.headers.get('Authorization') or '').removeprefix('Bearer ')
        seen.append((self.path, key, self.headers.get('X-Quota-Session'), self.headers.get('X-Quota-Session-Command')))
        time.sleep(delay['seconds'])
        status, body = answers.get(self.path, (404, {'error': 'not found'}))
        if callable(body):
            status, body = body(key, self.headers.get('X-Quota-Session'))
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        seen.append((self.path, 'POST', None, None))
        self.send_response(405)
        self.end_headers()

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), Stub)
threading.Thread(target=server.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{server.server_address[1]}'
ENV = {'QUOTA_POOL_URL': URL, 'QUOTA_POOL_KEY': KEY}


def iso(seconds):
    return datetime.datetime.fromtimestamp(time.time() + seconds, datetime.timezone.utc).isoformat().replace('+00:00', 'Z')


def cred(id_, label, observed=None):
    if observed is not None:
        observed -= 1  # past the full minute, on a coarse clock too
    windows = [] if observed is None else [{'kind': '7d', 'remaining': .5, 'observed_at': iso(observed)},
                                           {'kind': '30d', 'remaining': .2, 'observed_at': iso(observed - 600)}]
    return {'id': id_, 'auth_index': '', 'label': label, 'order': 1, 'tier': 1, 'reason': 'ready', 'sessions': 0, 'windows': windows, 'limiting_window': '30d'}


def pool():
    """The accounts, read the same while before each answer however long these checks take."""
    return {'codex': {'health': 'healthy', 'credentials': [cred(X, 'x•••', observed=-180), cred(Y, 'y•••')]},
            'claude': {'health': 'healthy', 'credentials': [cred('a' * 16, 'a•••')]}}


def owned(session, on=X, model='gpt-6.3-astra', requested='', stop=None):
    s = {'id': session, 'generation': 2, 'provider': 'codex', 'model': model, 'auth_id': on, 'auth_label': 'x•••',
         'binding_reason': '', 'switch_imminent': False, 'totals': {}, 'last': {}, 'last_seen': iso(-30)}
    if requested:
        s['requested_model'] = requested
    d = {'schema_version': 1, 'boot_id': 'b', 'generated_at': iso(0), 'session': s, 'pool': pool()}
    if stop:
        d['stop'] = stop
    return d


def unowned(reason):
    return {'schema_version': 1, 'boot_id': 'b', 'generated_at': iso(0), 'reason': reason, 'session': None, 'pool': pool()}


def snapshot(thread=T1, model='gpt-6.3-astra', state='ready'):
    """A Codex 0.177.3 statusline snapshot (statusline.d.ts StatuslineState), made up."""
    return {'account': {'rate_limits': []}, 'app': {'cli_version': '0.177.3', 'display_mode': 'standard'},
            'config': {'statusline_items': []},
            'thread': {'id': thread, 'name': None, 'agent': {'state': state},
                       'model': {'display_name': model, 'id': model, 'provider': 'cliproxyapi'},
                       'workspace': {'cwd': '/made/up'}, 'usage': {'context': {}}}}


class Clock:
    def __init__(self):
        self.now = time.time()

    def __call__(self):
        return self.now


failures = []


def check(cond, what):
    if not cond:
        failures.append(what)
        print('FAIL', what)


def strings(node):
    """The tree's text, its leaves in order joined by a space."""
    if isinstance(node, str):
        return [node]
    if not isinstance(node, dict):
        return []
    return [s for child in node.get('children') or [] for s in strings(child)]


def flat(tree):
    """The tree's words, its parts one space apart."""
    return ' '.join(''.join(strings(tree)).split())


def bounded(tree):
    """The limits Codex 0.177.3 puts on a tree (SKILL.md, statusline.d.ts UiTree)."""
    text = json.dumps(tree, ensure_ascii=False)
    nodes, depth = 0, 0

    def walk(node, level):
        nonlocal nodes, depth
        if node is None:
            return
        nodes, depth = nodes + 1, max(depth, level)
        if isinstance(node, dict):
            for child in node.get('children') or []:
                walk(child, level + 1)
    walk(tree, 0)
    return len(text.encode()) <= 65536 and nodes <= 256 and depth <= 16 and sum(len(s.encode()) for s in strings(tree)) <= 16384


def reads(path='session'):
    return [s for s in seen if s[0] == BASE + path]


def no_writes():
    return all(cmd is None for *_, cmd in seen) and not [s for s in seen if s[0].endswith('/band') or s[1] == 'POST']


# A session this key owns: its account, how old its reading is, its model; one read for many draws.
answers[BASE + 'session'] = (200, lambda key, session: (200, owned(session)))
clock = Clock()
line = qs.Statusline(ENV, clock)
tree = line.tree(snapshot())
check(flat(tree) == 'Quota Pilot x••• gpt-6.3-astra 30-day ━─── 20% left 13m ago', f'owned: {flat(tree)!r}')
check(tree['type'] == 'text' and ''.join(strings(tree)) == 'Quota Pilot  x••• gpt-6.3-astra  30-day ━─── 20% left  13m ago' and bounded(tree), f'one line, a compact account and model: {tree}')
check(tree['children'][2] == qs.ui_text('x••• gpt-6.3-astra'),
      'account and model inherit the terminal foreground')
check(reads() == [(BASE + 'session', KEY, f'codex:{T1}', None)], f'one read with the key and the thread: {seen}')
with open(os.path.join(os.path.dirname(HERE), 'mod', 'tests', 'window-names.ts'), encoding='utf-8') as f:
    window_names = json.loads('{' + f.read().split('= {', 1)[1])
for lang, names in window_names.items():
    for kind, name in names.items():
        named = json.loads(json.dumps(owned(f'codex:{T1}')))
        named['pool']['codex']['credentials'][0].update(limiting_window=kind, windows=[
            {'kind': kind, 'remaining': .2, 'observed_at': iso(-60)}])
        with mock.patch.dict(os.environ, {'LC_ALL': lang}):
            answers[BASE + 'session'] = (200, named)
            shown = flat(qs.Statusline(ENV, Clock()).tree(snapshot()))
        check(f' gpt-6.3-astra {name} ' in shown and '20%' in shown, f'{lang} {kind} in the footer: {shown!r}')
answers[BASE + 'session'] = (200, lambda key, session: (200, owned(session)))
seen[:] = [(BASE + 'session', KEY, f'codex:{T1}', None)]
# Exercise the actual UI tree, including the amber boundary and the unknown reading.
for fraction, figure, colour in [(0, '0%', 'status-metadata'), (.001, '<1%', 'red'),
                                 (.299, '30%', 'red'), (.699, '70%', 'yellow'), (.3, '30%', 'yellow'), (.59, '59%', 'yellow'),
                                 (.7, '70%', 'green')]:
    doc = json.loads(json.dumps(owned('codex:' + T1)))
    doc['pool']['codex']['credentials'][0]['windows'][1].update(remaining=fraction, reset_at=iso(2025))
    now = time.time()
    with mock.patch.dict(os.environ, {'LC_ALL': 'zh_TW.UTF-8'}):
        trial = qs.draw(doc, None, now, 'gpt-6.3-astra', now, None)
        deadline = doc['pool']['codex']['credentials'][0]['windows'][1]['reset_at']
        reset = qs.reset_label(deadline, now)
    meter = trial['children'][-1]
    check(f'剩 {figure} 13 分鐘前 {reset}' in flat(trial) and bounded(trial)
          and len(''.join(strings(meter))[len('30 天 '):].split(' ')[0]) == 4
          and meter['children'][4]['props'].get('color') == ('status-metadata' if not fraction else None)
          and 'color' not in meter['children'][-1].get('props', {})
          and meter['children'][1]['props']['color'] == colour and '\x1b' not in ''.join(strings(trial)),
          f'{fraction} balance, clock and native colour: {trial}')
for _ in range(30):
    clock.now += 0.3  # Codex reads about once a second, debounced at 300 ms
    line.tree(snapshot())
check(len(reads()) == 1, f'no read within 10 s however often Codex asks: {len(reads())}')
clock.now += 1.1
line.tree(snapshot())
check(len(reads()) == 2, f'a read once 10 s have passed: {len(reads())}')

# Another thread has its own reading; the first one's stays cached.
seen.clear()
check(flat(line.tree(snapshot(T2))).startswith('Quota Pilot x•••'), 'second thread')
line.tree(snapshot(T1))
check([s[2] for s in reads()] == [f'codex:{T2}'], f'each thread read once: {seen}')

# At most 32 threads are kept: a 33rd drops the one read longest ago, which is read again.
seen.clear()
many = qs.Statusline(ENV, Clock())
threads = [f'0199bbbb-0000-7000-8000-{n:012d}' for n in range(33)]
for t in threads:
    many.tree(snapshot(t))
many.tree(snapshot(threads[-1]))
many.tree(snapshot(threads[0]))
check(len(many.readings) == 32 and [s[2] for s in reads()].count(f'codex:{threads[0]}') == 2
      and [s[2] for s in reads()].count(f'codex:{threads[-1]}') == 1, f'32 kept: {len(many.readings)}')

# The end of a turn and a model change read again at once; a turn running does not.
seen.clear()
line.tree(snapshot(state='working'))
line.tree(snapshot(state='thinking'))
check(reads() == [], f'no read while the turn runs: {seen}')
line.tree(snapshot(state='ready'))
check(len(reads()) == 1, f'one read at the end of a turn: {seen}')
line.tree(snapshot(model='gpt-6.2-sol'))
check(len(reads()) == 2, f'one read on a model change: {seen}')

# A switch at a terminal reads again at once.
seen.clear()
line.tree(snapshot(model='gpt-6.2-sol'))
check(reads() == [], 'cached before the switch')
time.sleep(0.01)
qs.note_switch()
check(os.path.exists(os.path.join(HOME, '.cache', 'cliproxy-kit', 'session-switched')), 'the switch stamp')
answers[BASE + 'session'] = (200, lambda key, session: (200, owned(session, on=Y, model='gpt-6.2-sol')))
check(flat(line.tree(snapshot(model='gpt-6.2-sol'))).startswith('Quota Pilot y••• gpt-6.2-sol No reading yet'), f'the switched account: {seen}')
check(len(reads()) == 1, f'one read after the switch: {seen}')
line.tree(snapshot(model='gpt-6.2-sol'))
check(len(reads()) == 1, f'and only one: {seen}')

# A routed session shows both models, and a stop reason a second row, in the band's words.
answers[BASE + 'session'] = (200, lambda key, session: (200, owned(session, model='claude-opus-5-5', requested='gpt-6.3-astra',
                                                                      stop={'code': 'all_resting', 'qualified': False, 'provider': 'codex'})))
line = qs.Statusline(ENV, Clock())
tree = line.tree(snapshot())
check(flat(tree) == 'Quota Pilot All resting · may still start x••• Opus 5.5', f'routed, with the stop in place of the age: {flat(tree)!r}')

warning = owned('codex:' + T1)
warning['session'].update(next_auth_id=Y, reminder=dict(episode='low', window='30d', model='gpt-6.3-astra',
    provider='codex', remaining=.12, observed_at=iso(-780), valid_until=iso(60), reset_at=iso(300)))
answers[BASE + 'session'] = (200, warning)
low_tree = qs.Statusline(ENV, Clock()).tree(snapshot())
alert, times = low_tree['children'][2]['children']
check(alert.get('props') == {'weight': 'bold'}, 'fresh reminder uses the terminal foreground')
cached = qs.draw(warning, 'Connection failed', time.time() - 20, 'gpt-6.3-astra', time.time(), None)
cached_alert = cached['children'][4]['children'][0]
check(cached_alert.get('props') == {'color': 'status-metadata'}, 'cached reminder is muted')
check(isinstance(times, str) and '13m ago' in times and 'resets' in times,
      'reminder age and reset use the default foreground')
words = flat(low_tree)
reset = qs.reset_label(warning['session']['reminder']['reset_at'], time.time())
check(words.startswith(f'Quota Pilot Low quota · 30-day · 12% left · 13m ago · {reset}'), f'low before prediction: {words}')
# The proxy ranks a still usable account below the five-hour floor at tier 3.
low = dict(limiting_window='5h', tier=3, unavailable=False,
           windows=[dict(kind='5h', remaining=.08, observed_at=iso(-30))])
check(qs.reading(low, time.time(), footer=True)['children'][1]['props']['color'] == 'red',
      'a low but available account still has a red gauge')
# Blocked by the session model even when this account has a positive balance.
blocked = json.loads(json.dumps(owned('codex:' + T1)))
blocked['session']['blocked'] = [X]
meter = qs.draw(blocked, None, time.time(), 'gpt-6.3-astra', time.time(), None)['children'][-1]
check(all(meter['children'][n]['props']['color'] == 'status-metadata' for n in (1, 4)),
      'a blocked account keeps its reading without a level colour')
# A certain move off a resting account outranks low quota, as in the band, and says why and until when.
warning['session'].update(switch_imminent=True, switch_reason='resting after 2 failures')
warning['pool'] = pool()
warning['pool']['codex']['credentials'][0]['rest'] = dict(until=iso(245), moments=2)
words = flat(qs.Statusline(ENV, Clock()).tree(snapshot()))
check(words == 'Quota Pilot x••• · resting · back in 4m · Likely next y••• x••• gpt-6.3-astra', f'resting: {words}')
warning['session']['switch_imminent'] = False
warning['session'].update(served_auth_id=Y, served_model='gpt-6.3-astra', route_note='private reason')
words = flat(qs.Statusline(ENV, Clock()).tree(snapshot()))
check(words.startswith('Quota Pilot No replacement available'), f'no paused route: {words}')

# What the choice of accounts says here: why nothing is sent, that this account is left out, and that
# the choice could not be read. How many are in use stands in show and watch.
LATER = datetime.datetime(2099, 12, 25, 15, 59, 30).astimezone().isoformat()  # never today
BACK = '2099-12-25 16:00'
chosen = owned('codex:' + T1)
chosen['pool'] = pool()
chosen['pool']['codex']['choice'] = dict(limited=True, when_used_up='stop', in_use=1, total=2)
for account, use in zip(chosen['pool']['codex']['credentials'], ('on', 'off')):
    account['use'] = use
chosen['session']['blocked'] = [Y]


def footer_of(d):
    answers[BASE + 'session'] = (200, d)
    return flat(qs.Statusline(ENV, Clock()).tree(snapshot()))


plain = footer_of(owned('codex:' + T1))
check(footer_of(chosen) == plain, f'no count here: {footer_of(chosen)}')
for stop, words in [
    (dict(code='used_up', account=X, retry_at=LATER), f'Stopped: x••• · Quota used up · {BACK}'),
    (dict(code='signed_out', account=X), 'Stopped: x••• · Signed out · Sign in again on the proxy'),
    (dict(code='accounts_off', account=Y, retry_at=LATER), 'Stopped: All accounts are off · y••• back 12/25 16:00'),
]:
    said = footer_of({**chosen, 'stop': dict(stop, qualified=True, provider='codex', model='gpt-6.3-astra')})
    check(said == f'Quota Pilot {words} x••• gpt-6.3-astra', f'stopped: {said}')
unread = 'Your choice of accounts could not be read. Every account is used.'
said = footer_of({**owned('codex:' + T1), 'accounts_unread': True})
check(said == plain.replace('Quota Pilot ', f'Quota Pilot {unread} ', 1), f'could not be read, the limit behind it: {said}')
said = footer_of({**warning, 'accounts_unread': True})
check(unread not in said and 'No replacement available' in said, f'any other warning comes first: {said}')
for account, use in zip(chosen['pool']['codex']['credentials'], ('off', 'on')):
    account['use'] = use
chosen['session'].update(blocked=[X], switch_imminent=True, switch_reason='not in use', next_auth_id=Y)
said = footer_of(chosen)
check(said == 'Quota Pilot x••• · not used for now · Likely next y••• x••• gpt-6.3-astra', f'left out: {said}')

answers[BASE + 'session'] = (200, warning)
changed_tree = qs.Statusline(ENV, Clock()).tree(snapshot(model='gpt-6.2-sol'))
check(all('color' not in child.get('props', {}) for child in changed_tree['children'] if isinstance(child, dict)),
      'a model change keeps both account and model names readable')
changed = flat(changed_tree)
check(changed == 'Quota Pilot Last y••• gpt-6.3-astra · Next gpt-6.2-sol', f'changed model: {changed}')
warning['session']['route'] = dict(model='claude-opus-5-5')
words = flat(qs.Statusline(ENV, Clock()).tree(snapshot()))
check(words.startswith('Quota Pilot Route paused · Opus 5.5'), f'held route: {words}')
for field in ('route', 'route_note', 'served_auth_id', 'served_model'):
    del warning['session'][field]
warning['session'].pop('next_auth_id')
warning['session']['reminder']['valid_until'] = iso(-1)
warning['pool'] = {'codex': {'credentials': [dict(cred(X, 'x•••', -180), incomplete=True, stale_coverage=True)]}}
words = flat(qs.Statusline(ENV, Clock()).tree(snapshot()))
check('20% left incomplete · stale 13m ago Reset time unknown' in words and 'Low quota' not in words, f'partial quota: {words}')

warning['pool']['codex']['credentials'][0]['windows'][1]['coverage'] = 'confirming'
words = flat(qs.Statusline(ENV, Clock()).tree(snapshot()))
check(' · confirming 13m ago Reset time unknown' in words, f'reading waiting for a second one: {words}')

# A reading without a time (the proxy no longer trusts it) keeps the footer, on another account or this one.
undated = json.loads(json.dumps(owned(f'codex:{T1}')))
undated['pool']['codex']['credentials'][1]['windows'] = [{'kind': '7d', 'remaining': .5, 'stale': True}]
answers[BASE + 'session'] = (200, undated)
words = flat(qs.Statusline(ENV, Clock()).tree(snapshot()))
check(words == 'Quota Pilot x••• gpt-6.3-astra 30-day ━─── 20% left 13m ago', f'another account undated: {words}')
undated['pool']['codex']['credentials'][0]['windows'] = [{'kind': '30d', 'remaining': .2, 'stale': True}]
words = flat(qs.Statusline(ENV, Clock()).tree(snapshot()))
check(words.endswith('30-day ━─── 20% left stale Reading and reset times unknown'), f'undated reading: {words}')

# Different keys: each reads with its own and sees only what the proxy gives that key.
seen.clear()
answers[BASE + 'session'] = (200, lambda key, session: (200, owned(session) if key == KEY else unowned('not_owned')))
mine, theirs = qs.Statusline(ENV, Clock()), qs.Statusline({'QUOTA_POOL_URL': URL, 'QUOTA_POOL_KEY': OTHER}, Clock())
check(flat(mine.tree(snapshot())).startswith('Quota Pilot x•••'), 'my key')
tree = theirs.tree(snapshot())
check(flat(tree) == 'Quota Pilot No linked reply yet', f'another key: {flat(tree)!r}')
check(sorted(s[1] for s in reads()) == sorted([KEY, OTHER]), f'each with its key: {seen}')
check(KEY not in json.dumps(tree) and OTHER not in json.dumps(tree), 'no key in a tree')
for reason, said in [('not_verified', 'No linked reply yet'),
                     ('ambiguous', 'Thread not linked'),
                     ('later_code', 'Thread not linked')]:
    answers[BASE + 'session'] = (200, unowned(reason))
    check(said in flat(qs.Statusline(ENV, Clock()).tree(snapshot())), f'{reason}')

# A new response may revoke the current thread. Do not keep its account even as stale.
for status, reply in [(401, {}), (200, owned('codex:different')), (200, unowned('not_owned')),
                      (200, {'schema_version': True, 'pool': {}})]:
    answers[BASE+'session'] = (200, owned(f'codex:{T1}'))
    timer = Clock()
    client = qs.Statusline(ENV, timer)
    check('30-day ━─── 20% left 13m ago' in flat(client.tree(snapshot())), 'older limiting window')
    timer.now += 11
    answers[BASE+'session'] = (status, reply)
    cleared = flat(client.tree(snapshot()))
    check('x•••' not in cleared and '30-day' not in cleared, f'cleared after {status}: {cleared}')

for status in (200, 401, 403):
    client = qs.Statusline(ENV, Clock())
    answers[BASE+'session'] = (200, owned('codex:' + T1))
    check('x•••' in flat(client.tree(snapshot())), 'initial thread linked')
    answers[BASE+'session'] = (status, unowned('not_owned'))
    client.tree(snapshot(T2))
    check(('x•••' in flat(client.tree(snapshot()))) == (status == 200), f'thread vs principal loss: {status}')

# A refused key is asked again no more often than an accepted one, and the footer keeps saying why;
# once the key is accepted, the next read shows the account again.
for status in (401, 403):
    answers[BASE+'session'] = (200, owned('codex:' + T1))
    timer = Clock()
    client = qs.Statusline(ENV, timer)
    client.tree(snapshot())
    answers[BASE+'session'] = (status, {})
    seen.clear()
    said = []
    for _ in range(30):
        timer.now += 1
        said.append(flat(client.tree(snapshot())))
    check(len(reads()) == 3, f'one read per 10 s after a {status}: {len(reads())} in 30 s')
    check(set(said[9:]) == {'Quota Pilot error Send a message, or check sign-in'}, f'said from the {status} on: {said}')
    answers[BASE+'session'] = (200, owned('codex:' + T1))
    timer.now += 10
    check('x•••' in flat(client.tree(snapshot())), f'the account once the key is accepted after a {status}')

# A key with no accepted request yet is told what to do, not that something is wrong; its first
# accepted request brings the account, and a refusal after that is an error.
for language, said in (('en_US.UTF-8', 'Send a message, or check sign-in'), ('zh_TW.UTF-8', '先傳一則訊息，或檢查登入'),
                       ('zh_CN.UTF-8', '先发一条消息，或检查登录'), ('ru_RU.UTF-8', 'Отправьте сообщение или проверьте вход')):
    with mock.patch.dict(os.environ, {'LC_ALL': language}):
        answers[BASE+'session'] = (401, {})
        timer = Clock()
        client = qs.Statusline(ENV, timer)
        tree = client.tree(snapshot())
        check(flat(tree) == 'Quota Pilot ' + said, f'an unused key: {flat(tree)}')
        check('red' not in json.dumps(tree) and 'yellow' not in json.dumps(tree), f'an unused key is no warning: {tree}')
        answers[BASE+'session'] = (200, owned('codex:' + T1))
        timer.now += 10
        check('x•••' in flat(client.tree(snapshot())) and said not in flat(client.tree(snapshot())), 'the first accepted request')
        answers[BASE+'session'] = (401, {})
        for _ in range(2):
            timer.now += 10
            tree = client.tree(snapshot())
            check(said in flat(tree) and 'red' in json.dumps(tree), f'a refusal after data: {flat(tree)}')

started_read, release_read = threading.Event(), threading.Event()


def delayed(key, session):
    if session == 'codex:' + T1:
        started_read.set()
        release_read.wait(5)
        return 200, owned(session)
    return 401, {}


answers[BASE+'session'] = (200, delayed)
client = qs.Statusline(ENV, Clock())
late_result = []
worker = threading.Thread(target=lambda: late_result.append(flat(client.tree(snapshot()))))
worker.start()
assert started_read.wait(5)
check('Send a message, or check sign-in' in flat(client.tree(snapshot(T2))), 'credential rejection')
release_read.set()
worker.join(5)
answers[BASE+'session'] = (403, {})
check(late_result and 'x•••' not in late_result[0] and 'x•••' not in flat(client.tree(snapshot())),
      f'late answer after credential rejection: {late_result}')

# A proxy that hangs: a read answers within Codex's 5 s, never more than one read runs.
seen.clear()
answers[BASE + 'session'] = (200, lambda key, session: (200, owned(session)))
delay['seconds'] = 1.5
clock = Clock()
line = qs.Statusline(ENV, clock)
started = time.time()
tree = line.tree(snapshot())
took = time.time() - started
check(took < 3 and flat(tree) == 'Quota Pilot gpt-6.3-astra Reading…', f'first read while the proxy hangs: {took:.1f}s {flat(tree)!r}')
line.tree(snapshot())
check(len(reads()) == 1, f'one read in flight: {seen}')
time.sleep(2)
check(flat(line.tree(snapshot())).startswith('Quota Pilot x•••'), 'the answer once it came')
# Refreshing from a proxy that hangs shows the reading it has, within the 5 s.
clock.now += 11
started = time.time()
tree = line.tree(snapshot())
check(time.time() - started < 3 and flat(tree).startswith('Quota Pilot x••• gpt-6.3-astra') and 'stale' not in flat(tree), f'cached while refreshing: {flat(tree)!r}')
time.sleep(2)
delay['seconds'] = 0
# A read that just started after a pause is stale at once when the last answer is over 30 s old.
paused = json.loads(json.dumps(owned('codex:' + T1)))
paused['pool']['codex']['credentials'][0]['windows'][1]['observed_at'] = datetime.datetime.fromtimestamp(
    clock.now - 780, datetime.timezone.utc).isoformat()
tree = qs.draw(paused, None, clock.now, 'gpt-6.3-astra', clock.now + 31, clock.now + 30)
check(flat(tree) == 'Quota Pilot stale · Timed out x••• gpt-6.3-astra 30-day ━─── 20% left 14m ago', f'stale after a pause: {flat(tree)!r}')
tree = qs.draw(owned(f'codex:{T1}'), None, clock.now, 'gpt-6.3-astra', clock.now + 29, clock.now + 28)
check('stale' not in flat(tree), f'not stale before: {flat(tree)!r}')

# A proxy that takes the connection and never answers: within 5 s of the read's start the footer
# says so, an error with no answer cached and the cached answer marked stale with one.
mute = socket.socket()
mute.bind(('127.0.0.1', 0))
mute.listen(8)
quick = Clock()
quiet = qs.Statusline({'QUOTA_POOL_URL': f'http://127.0.0.1:{mute.getsockname()[1]}', 'QUOTA_POOL_KEY': KEY}, quick)
started = time.time()
tree = quiet.tree(snapshot())
check(time.time() - started < 3 and flat(tree) == 'Quota Pilot gpt-6.3-astra Reading…', f'first read, mute proxy: {flat(tree)!r}')
quick.now += 4.8
check(flat(quiet.tree(snapshot())) == 'Quota Pilot gpt-6.3-astra Reading…', 'still reading at 4.8 s')
quick.now += 0.3
tree = quiet.tree(snapshot())
check(flat(tree) == 'Quota Pilot error Timed out', f'an error past 5 s: {flat(tree)!r}')
sclock = Clock()
slow = qs.Statusline(ENV, sclock)
slow.tree(snapshot())
gate = threading.Event()
answers[BASE + 'session'] = (200, lambda key, session: (gate.wait(20), (200, owned(session)))[1])
sclock.now += 10
started = time.time()
tree = slow.tree(snapshot())
check(time.time() - started < 3 and flat(tree) == 'Quota Pilot x••• gpt-6.3-astra 30-day ━─── 20% left 13m ago', f'cached while the refresh hangs: {flat(tree)!r}')
sclock.now += 4.8
check(flat(slow.tree(snapshot())) == 'Quota Pilot x••• gpt-6.3-astra 30-day ━─── 20% left 13m ago', 'unmarked at 4.8 s')
sclock.now += 0.3
tree = slow.tree(snapshot())
check(flat(tree) == 'Quota Pilot stale · Timed out x••• gpt-6.3-astra 30-day ━─── 20% left 13m ago', f'stale past 5 s: {flat(tree)!r}')
gate.set()

# A proxy that fails: the last reading marked stale with why; with none, the error alone.
answers[BASE + 'session'] = (500, {})
clock.now += 11
line.tree(snapshot())
time.sleep(0.2)
tree = line.tree(snapshot())
check(flat(tree) == 'Quota Pilot stale · Connection failed x••• gpt-6.3-astra 30-day ━─── 20% left 13m ago', f'stale first, with why last: {flat(tree)!r}')
tree = qs.Statusline(ENV, Clock()).tree(snapshot())
check(flat(tree) == 'Quota Pilot error Connection failed', f'error alone: {flat(tree)!r}')
seen.clear()
dead = qs.Statusline({'QUOTA_POOL_URL': 'http://127.0.0.1:9', 'QUOTA_POOL_KEY': KEY}, Clock())
started = time.time()
tree = dead.tree(snapshot())
answered = time.time() - started
while os.name == 'nt' and 'Reading' in flat(tree) and time.time() - started < 10:
    time.sleep(0.2)  # Windows takes 2 s to say that nothing listens there; the footer reads on meanwhile
    tree = dead.tree(snapshot())
check(answered < 3 and flat(tree) == 'Quota Pilot error Connection failed', f'no proxy: {flat(tree)!r}')
tree = qs.Statusline({}, Clock()).tree(snapshot())
check(flat(tree).startswith('Quota Pilot error Check proxy address'), f'no address: {flat(tree)!r}')
tree = qs.Statusline(ENV, Clock()).tree({'thread': {}})
check(flat(tree) == 'Quota Pilot Thread not linked' and seen == [], f'no thread: {flat(tree)!r}')

check(no_writes(), f'no command, band or write ever: {seen}')

# Over stdio, as Codex speaks to it: one tool advertising the footer, read only; the resource.
answers[BASE + 'session'] = (200, lambda key, session: (200, owned(session)))
seen.clear()
messages = [
    {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'codex', 'version': '0.177.3'}}},
    {'jsonrpc': '2.0', 'method': 'notifications/initialized'},
    {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list', 'params': {}},
    {'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {'name': 'statusline', 'arguments': {'switch': Y}}},
    {'jsonrpc': '2.0', 'id': 4, 'method': 'resources/list', 'params': {}},
    {'jsonrpc': '2.0', 'id': 5, 'method': 'resources/templates/list', 'params': {}},
    {'jsonrpc': '2.0', 'id': 6, 'method': 'resources/read', 'params': {'uri': 'ui://quota-pilot/statusline', '_meta': {'com.openai/codex-statusline-state': snapshot()}}},
    {'jsonrpc': '2.0', 'id': 7, 'method': 'resources/read', 'params': {'uri': 'ui://quota-pilot/other'}},
    {'jsonrpc': '2.0', 'id': 8, 'method': 'tools/call', 'params': {'name': 'switch', 'arguments': {}}},
    {'jsonrpc': '2.0', 'id': 9, 'method': 'prompts/list', 'params': {}},
    {'jsonrpc': '2.0', 'id': 10, 'method': 'resources/read', 'params': {'uri': 'ui://quota-pilot/statusline'}},
]
p = subprocess.run([sys.executable, SCRIPT, 'statusline'], input=''.join(json.dumps(m) + '\n' for m in messages) + 'not json\n',
                   env={**MACHINE, **ENV}, capture_output=True, encoding='utf-8', timeout=30)
replies = [json.loads(line) for line in p.stdout.splitlines()]
by_id = {r['id']: r for r in replies}
check(p.returncode == 0 and p.stderr == '' and len(replies) == 11, f'one reply a request, none to a notification: {p.returncode} {p.stderr!r} {replies}')
check(by_id[1]['result']['serverInfo']['name'] == 'quota-pilot' and by_id[1]['result']['capabilities'] == {'tools': {}, 'resources': {}}, f'initialize: {by_id[1]}')
tools = by_id[2]['result']['tools']
check(len(tools) == 1 and tools[0]['name'] == 'statusline' and tools[0]['title'] == 'Quota Pilot'
      and tools[0]['_meta'] == {'openai/ui': {'entrypoints': [{'type': 'statusline', 'resourceUri': 'ui://quota-pilot/statusline'}]}}
      and tools[0]['annotations']['readOnlyHint'] is True and tools[0]['annotations']['destructiveHint'] is False, f'one read-only tool: {tools}')
check('Nothing was read or changed' in by_id[3]['result']['content'][0]['text'], f'calling the tool does nothing: {by_id[3]}')
check(by_id[4]['result']['resources'] == [{'name': 'statusline', 'uri': 'ui://quota-pilot/statusline', 'mimeType': 'application/json'}], f'resources: {by_id[4]}')
check(by_id[5]['result'] == {'resourceTemplates': []}, 'no templates')
contents = by_id[6]['result']['contents']
check(len(contents) == 1 and contents[0]['uri'] == 'ui://quota-pilot/statusline' and contents[0]['mimeType'] == 'application/json'
      and flat(json.loads(contents[0]['text'])) == 'Quota Pilot x••• gpt-6.3-astra 30-day ━─── 20% left 13m ago', f'one JSON tree: {contents}')
check(by_id[7]['error']['code'] == -32602 and by_id[8]['error']['code'] == -32602 and by_id[9]['error']['code'] == -32601, 'unknown uri, tool, method')
check(flat(json.loads(by_id[10]['result']['contents'][0]['text'])).startswith('Quota Pilot Thread not linked'), 'a read without a snapshot (the model\'s) names no session')
check(by_id[None]['error']['code'] == -32700, 'a line that is not JSON')
check(reads() == [(BASE + 'session', KEY, f'codex:{T1}', None)] and no_writes(), f'the one read, no command: {seen}')

# statusline takes nothing else, and help names it.
for args in (['statusline', 'x'], ['statusline', '--session', f'codex:{T1}'], ['--session', f'codex:{T1}', 'statusline']):
    p = subprocess.run([sys.executable, SCRIPT, *args], env={**MACHINE, **ENV}, capture_output=True, encoding='utf-8', timeout=10, stdin=subprocess.DEVNULL)
    check(p.returncode == 2 and 'statusline takes no argument' in p.stderr, f'{args}: {p.returncode} {p.stderr!r}')
p = subprocess.run([sys.executable, SCRIPT, '--help'], capture_output=True, encoding='utf-8', timeout=10)
check('quota-session statusline' in p.stdout, 'help')

server.shutdown()
if failures:
    sys.exit(f'{len(failures)} failed')
print('quota-session statusline: all checks passed')
