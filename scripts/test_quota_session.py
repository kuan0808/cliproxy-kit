"""Checks quota-session against a local stub of the proxy: it reads the session resource with the
key and the session id, words each C3 stop reason as the band does, and switches only after a person says yes at a terminal, sending
the generation it read and saying what the proxy answered:
python3 scripts/test_quota_session.py

Nothing of this machine is read and no proxy is reached: each run has an environment of its own,
with a made-up key and session."""
import datetime
import importlib.util
import json
import os
import pty
import select
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote
from unittest import mock

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'quota-session.py')
KEY = 'made-up-session-key-' + 'Q' * 12
SESSION = 'claude:made-up-session'
BASE = '/v0/resource/plugins/quota-pilot/'

modes = []
seen = []  # (path, Authorization, X-Quota-Session, the command it carried) of each request
told = []  # (path, X-Quota-Project, X-Quota-Repo) of each request, unescaped
answers = {}  # path -> (status, body or a function of the command)


class Stub(BaseHTTPRequestHandler):
    def do_GET(self):
        modes.append(self.headers.get('X-Quota-Preference'))
        raw = self.headers.get('X-Quota-Session-Command')
        command = json.loads(unquote(raw)) if raw else None
        seen.append((self.path, self.headers.get('Authorization'), self.headers.get('X-Quota-Session'), command))
        told.append((self.path, *(unquote(self.headers.get(h) or '') for h in ('X-Quota-Project', 'X-Quota-Repo'))))
        status, body = answers.get(self.path, (404, '{}'))
        if callable(body):
            body = body(command)
        data = (body if isinstance(body, str) else json.dumps(body)).encode()
        self.send_response(status)
        if status == 302:
            self.send_header('Location', BASE + 'elsewhere')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), Stub)
threading.Thread(target=server.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{server.server_address[1]}'
ENV = {'QUOTA_POOL_URL': URL, 'QUOTA_POOL_KEY': KEY}
HOME = tempfile.mkdtemp(prefix='quota-session-')
STAMP = os.path.join(HOME, '.cache', 'cliproxy-kit', 'session-switched')  # what a Codex status line watches


def iso(seconds):
    return datetime.datetime.fromtimestamp(time.time() + seconds, datetime.timezone.utc).isoformat().replace('+00:00', 'Z')


def cred(id_, label, order, reason='weekly quota resets soonest'):
    return {'id': id_, 'auth_index': '', 'label': label, 'order': order, 'tier': 1, 'reason': reason, 'sessions': 0, 'windows': []}


A, B, C, D, X = ('a' * 16, 'b' * 16, 'c' * 16, 'd' * 16, '0123456789abcdef')
POOL = {'claude': {'health': 'healthy', 'credentials': [cred(A, 'a•••', 1), cred(B, 'b•••', 2), cred(C, 'c•••', 3)]},
        'codex': {'health': 'healthy', 'credentials': [cred(X, 'x•••', 1)]}}


def doc(generation=0, on=A, stop=None, ack=None, pool=None):
    d = {'schema_version': 1, 'boot_id': 'b', 'generated_at': iso(0), 'pool': pool or POOL,
         'session': {'id': SESSION, 'generation': generation, 'provider': 'claude', 'model': 'claude-opus-5-5',
                     'auth_id': on, 'auth_label': 'a•••', 'binding_reason': '', 'switch_imminent': False,
                     'totals': {}, 'last': {}, 'last_seen': iso(-10)}}
    if stop:
        d['stop'] = stop
    if ack:
        d['ack'] = ack
    return d


def run(*args, env=None, tty_answer=None, cwd=None):
    """Runs quota-session with only the environment given (and PATH, HOME), in cwd when given; at a
    terminal when tty_answer is given, typing it at the question."""
    modes.clear()
    seen.clear()
    told.clear()
    full = {'PATH': os.environ['PATH'], 'HOME': HOME}
    full.update(ENV if env is None else env)
    if tty_answer is None:
        p = subprocess.run([sys.executable, SCRIPT, *args], env=full, capture_output=True, timeout=30, stdin=subprocess.DEVNULL, cwd=cwd)
        return p.returncode, p.stdout.decode(), p.stderr.decode()
    m, s = pty.openpty()
    p = subprocess.Popen([sys.executable, SCRIPT, *args], env=full, stdin=s, stdout=s, stderr=s, close_fds=True, cwd=cwd)
    os.close(s)
    out, typed = b'', False
    while True:
        ready, _, _ = select.select([m], [], [], 20)
        if not ready:
            break
        try:
            chunk = os.read(m, 4096)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
        if not typed and b'[y/N]' in out:
            os.write(m, tty_answer)
            typed = True
    os.close(m)
    return p.wait(timeout=30), out.decode(errors='replace').replace('\r\n', '\n'), ''


failures = []


def check(cond, what):
    if not cond:
        failures.append(what)
        print('FAIL', what)


def stop(code, **more):
    return {'code': code, 'reason': 'the plugin sentence', 'provider': 'claude', 'model': 'claude-opus-5-5', 'qualified': False, **more}


# The previous turn ran on a different seat. Only B is eligible for a switch.
changed = json.loads(json.dumps(doc()))
changed['session'].update(served_auth_id=C, blocked=[C])
changed['pool']['claude']['credentials'][0].update(limiting_window='30d', windows=[
    dict(kind='30d', remaining=.04, observed_at=iso(-2430), stale=True),
    dict(kind='7d', remaining=.9, observed_at=iso(-10))])
answers[BASE+'session'] = (200, changed)
code, out, err = run('show', '--session', SESSION)
check(code == 0 and 'Last c•••' in out and 'Next a•••' in out and '30-day' in out and '4% left' in out
      and 'stale' in out and '41m ago' in out and 'generation' not in out
      and f"switch {B} --session '{SESSION}'" in out and C not in out, f'limiting month and target: {out!r}')
code, out, err = run('switch', C, '--session', SESSION, tty_answer=b'y\n')
check(code == 1 and len(seen) == 1 and '[y/N]' not in out, 'no blocked switch')

# A window and a stale reading are named as the Ledger names them, in its own catalogs.
for lang in ('en', 'zh-TW', 'zh-CN', 'ru'):
    with open(os.path.join(os.path.dirname(os.path.dirname(SCRIPT)), 'ui', 'src', 'i18n', 'locales', lang + '.json')) as f:
        ledger = json.load(f)['quota_ledger']
    for kind, name in (('5h', ledger['kind_5h']), ('7d', ledger['kind_7d']), ('30d', ledger['kind_30d']),
                       ('7d_fable', ledger['kind_model'].replace('{{model}}', 'Fable')),
                       ('30d#secondary', f"{ledger['kind_30d']} · {ledger['secondary']}")):
        named = json.loads(json.dumps(doc()))
        named['pool']['claude']['credentials'][0].update(limiting_window=kind, windows=[
            dict(kind=kind, remaining=.04, observed_at=iso(-2430), stale=True)])
        answers[BASE+'session'] = (200, named)
        code, out, _ = run('show', '--session', SESSION, env={**ENV, 'LANG': lang})
        line = out.splitlines()[1]
        check(code == 0 and line.startswith(name + ' · ') and f" · {ledger['stale']} · " in line, f'{lang} {kind}: {line!r}')

# Every surface names a window alike: the band's tests hold it to the same names.
with open(os.path.join(os.path.dirname(os.path.dirname(SCRIPT)), 'mod', 'tests', 'window-names.ts')) as f:
    window_names = json.loads('{' + f.read().split('= {', 1)[1])
for lang, names in window_names.items():
    for kind, name in names.items():
        named = json.loads(json.dumps(doc()))
        named['pool']['claude']['credentials'][0].update(limiting_window=kind, windows=[
            dict(kind=kind, remaining=.04, observed_at=iso(-60))])
        answers[BASE+'session'] = (200, named)
        code, out, _ = run('show', '--session', SESSION, env={**ENV, 'LANG': lang})
        check(code == 0 and out.splitlines()[1].startswith(name + ' · '), f'{lang} {kind}: {out!r}')

# A reading that waits for a second one is worded as the band words it (mod/hooks/copy.ts).
for lang, word in (('en', 'confirming'), ('zh-TW', '確認中'), ('zh-CN', '确认中'), ('ru', 'подтверждается')):
    waiting = json.loads(json.dumps(doc()))
    waiting['pool']['claude']['credentials'][0].update(limiting_window='7d', windows=[
        dict(kind='7d', remaining=.04, observed_at=iso(-10), coverage='confirming')])
    answers[BASE+'session'] = (200, waiting)
    code, out, _ = run('show', '--session', SESSION, env={**ENV, 'LANG': lang})
    check(code == 0 and f' · {word} · ' in out.splitlines()[1], f'{lang} confirming: {out!r}')

# A saved reading whose time the proxy no longer trusts comes without observed_at (WindowView.ObservedAt
# is omitzero). On another account it changes nothing; on this one the age is unknown, as on the band.
dated = json.loads(json.dumps(doc()))
a, b, c = dated['pool']['claude']['credentials'][:3]
a.update(limiting_window='5h', windows=[dict(kind='5h', remaining=.6, observed_at=iso(-2))])
b.update(limiting_window='7d', windows=[dict(kind='7d', remaining=.5, stale=True)])
answers[BASE + 'session'] = (200, dated)
code, out, err = run('show', '--session', SESSION)
check(code == 0 and '60% left · just now' in out.splitlines()[1], f'another account undated: {code} {out!r} {err!r}')
code, out, _ = run('switch', C, '--session', SESSION, tty_answer=b'n\n')
check(code == 1 and '[y/N]' in out and 'Check proxy address' not in out, f'switch beside an undated reading: {out!r}')
a['windows'] = [dict(kind='5h', remaining=.6, stale=True)]
for lang, said in (('en_US.UTF-8', '60% left · stale · Reading and reset times unknown'), ('zh_TW.UTF-8', '剩 60% · 資料過時 · 讀取與重設時間未知')):
    code, out, err = run('show', '--session', SESSION, env={**ENV, 'LANG': lang})
    check(code == 0 and out.splitlines()[1].endswith(said), f'{lang} undated: {code} {out!r} {err!r}')
for bad in ('yesterday', None, 5):
    b['windows'][0]['observed_at'] = bad
    code, out, err = run('show', '--session', SESSION)
    check(code == 3 and not out and 'Traceback' not in err, f'malformed observed_at {bad!r}: {code} {out!r} {err!r}')

grouped = json.loads(json.dumps(doc(on=B)))
grouped['pool']['claude']['credentials'][1].update(same_as=A, incomplete=True, stale_coverage=True,
    limiting_window='5h', windows=[dict(kind='5h', remaining=.625, observed_at=iso(-2))])
answers[BASE+'session'] = (200, grouped)
code, out, err = run('show', '--session', SESSION)
check(code == 0 and '63% left' in out and 'incomplete' in out and 'stale' in out and
      [line.split(' · ')[-1] for line in out.splitlines() if 'quota-session switch' in line] ==
      [f"quota-session switch {C} --session '{SESSION}'"], f'only the other reporting group: {out!r}')
code, out, err = run('switch', A, '--session', SESSION, tty_answer=b'y\n')
check(code == 1 and len(seen) == 1 and '[y/N]' not in out, f'same account offered: {out!r}')

bad_window = json.loads(json.dumps(changed))
bad_window['pool']['claude']['credentials'][0]['windows'][0]['remaining'] = True
answers[BASE + 'session'] = (200, bad_window)
code, out, err = run('show', '--session', SESSION)
check(code == 3 and not out and 'a•••' not in err, 'an invalid reading cannot name an account')

# Show the current account, eligible commands and each stop reason in the band's words.
cases = [
    (None, None),
    (stop('rate_limited', retry_at=iso(59)), 'Rate limited · Earliest retry'),
    (stop('cooling', retry_at=iso(170)), 'Proxy cooldown · Earliest retry'),
    (stop('unserved'), 'Model unavailable · choose another'),
    (stop('disabled'), 'Check account settings'),
    (stop('no_offer'), 'No account ready · Check again before starting'),
    (stop('used_up', retry_at=iso(170)), 'Quota used up · Earliest retry'),
    (stop('retry_unknown'), 'Quota used up · Reset time unknown · Check again before starting'),
    (stop('all_resting', retry_at=iso(480)), 'All resting · may still start'),
    (stop('all_resting', retry_at=iso(-1)), 'All resting · may still start · Check again before starting'),
    (stop('mixed', counts={'resting': 1, 'cooling': 1, 'used_up': 1}), 'None ready · may still start · resting × 1 · Proxy cooldown × 1 · Quota used up × 1 · Check again before starting'),
    (stop('mixed', counts={'rate_limited': 2, 'reset_unknown': 1}), 'No account ready · Rate limited × 2 · Reset time unknown × 1 · Check again before starting\n'),
    (stop('later'), None),
]
for s, line in cases:
    answers[BASE + 'session'] = (200, doc(stop=s))
    code, out, err = run('show', '--session', SESSION)
    check(code == 0 and out.startswith('a••• · Opus 5.5\n'), f'show heading: {code} {out!r} {err!r}')
    check((line in out) if line else not any(w in out for w in ('the plugin sentence', 'Check again', 'unknown')), f'stop {s and s["code"]}: {out!r}')
    check(A not in out and B in out and 'x•••' not in out, f'accounts listed: {out!r}')
    check(f"quota-session switch {C} --session '{SESSION}'" in out, f'switch hint: {out!r}')
    check(seen == [(BASE + 'session', f'Bearer {KEY}', SESSION, None)], f'one read, no command: {seen}')
    check(KEY not in out + err, 'the key never shows')


# The choice of accounts (docs/band.md): which are in use, which are left out and until when, and why
# nothing is sent. Every line of it is the band's.
LATER = datetime.datetime(2099, 12, 25, 15, 59, 30).astimezone().isoformat()  # never today
BACK = '2099-12-25 16:00'


def chosen(uses=('on', 'on', 'off'), in_use=2, blocked=(C,), until=None, on=A, stop=None, limited=True, **session):
    d = json.loads(json.dumps(doc(on=on, stop=stop)))
    d['pool']['claude']['choice'] = {'limited': limited, 'when_used_up': 'stop', 'in_use': in_use, 'total': 3}
    for c, use in zip(d['pool']['claude']['credentials'], uses):
        c['use'] = use
        if until and use == 'off':
            c['use_until'] = until
    d['session'].update(blocked=list(blocked), **session)
    return d


def shown(d, **env):
    answers[BASE + 'session'] = (200, d)
    code, out, err = run('show', '--session', SESSION, env={**ENV, **env})
    check(code == 0 and not err, f'show: {code} {err!r}')
    return out.splitlines()


before = shown(doc())
check(shown(chosen(('on', 'on', 'on'), 3, (), limited=False)) == before, 'nobody left out reads as before')
lines = shown(chosen())
check(lines[:2] == before[:2] and lines[2] == '2 of 3 accounts in use' and lines[3:] == [l for l in before[2:] if C not in l],
      f'one left out: {lines}')
check(shown(chosen(('on', 'off', 'new'), 1, (B, C)))[2] == 'Only a••• is used', 'the only one')
check(shown(chosen(('off', 'off', 'new'), 0, (A, B, C)))[2] == '0 of 3 accounts in use', 'nobody')
gone = chosen(('on', 'off', 'off'), 0, (A, B, C))
gone['pool']['claude']['choice']['total'] = 0
for c in gone['pool']['claude']['credentials']:
    c['disabled'] = True
check('accounts in use' not in str(shown(gone)), 'every account disabled leaves none to count')
leaving = dict(on=C, switch_imminent=True, switch_reason='not in use', next_auth_id=A)
check('c••• · not used for now, back 12/25 16:00 · Likely next a•••' in shown(chosen(until=LATER, **leaving)), 'on the one left out until then')
check('c••• · not used for now · Likely next a•••' in shown(chosen(**leaving)), 'on the one left out')
check('c••• · new, not used yet · Likely next a•••' in shown(chosen(('on', 'on', 'new'), **leaving)), 'on a new one')
# One that is off and rests says that it is off, also while the plugin lets it serve one model for the others.
resting = chosen(**leaving)
resting['pool']['claude']['credentials'][2]['rest'] = {'until': iso(245), 'moments': 2}
check('c••• · not used for now · Likely next a•••' in shown(resting), 'off before resting')
resting['session']['blocked'] = []
check('c••• · not used for now · Likely next a•••' in shown(resting), 'off before resting while it serves')
# Who can be switched to is the plugin's answer; one that fills in says so.
targets = [l.strip().split(' · quota-session switch ')[0] for l in shown(chosen(('on', 'lent', 'filling'), 3, ())) if 'quota-session switch' in l]
check(targets == ['b••• · taking over for now', 'c••• · taking over for now'], f'taking over: {targets}')
# One that is off and serves this model alone is on offer, and the count stays the plugin's: a••• is on with this
# model used up, b••• is off, c••• is off and serves. The band and the Ledger say the same of them.
for lang, only in (('en', 'Only a••• is used'), ('zh-TW', '只用 a•••'), ('zh-CN', '只用 a•••'), ('ru', 'Используется только a•••')):
    lines = shown(chosen(('on', 'off', 'off'), 1, (B,)), LANG=lang)
    check(lines[2] == only and [l for l in lines if 'quota-session switch' in l] ==
          [f"  c••• · quota-session switch {C} --session '{SESSION}'"], f'off, and serving this model, in {lang}: {lines}')
check(shown(chosen(('off', 'off', 'new'), 0, (A, C)))[2] == '0 of 3 accounts in use', 'nobody, though one serves this model')
off = chosen(('on', 'on', 'off'), 2, (), **leaving)
off['pool']['claude']['credentials'][2]['disabled'] = True
lines = shown(off)
check(lines[2] == '2 of 3 accounts in use' and 'c••• · disabled · Likely next a•••' in lines, f'disabled comes first: {lines}')
code, out, _ = (answers.update({BASE + 'session': (200, chosen())}), run('switch', C, '--session', SESSION, tty_answer=b'y\n'))[1]
check(code == 1 and len(seen) == 1 and '[y/N]' not in out, f'no switch to one left out: {out!r}')

# Two users of one account hold one line: the one they count under, or the one in use where that one is off.
def two_users(uses, in_use, blocked):
    d = chosen(('on', *uses), in_use, blocked)
    d['pool']['claude']['choice']['total'] = 2
    d['pool']['claude']['credentials'][2]['same_as'] = B
    return d


for uses, in_use, blocked, offered in ((('off', 'on'), 2, (B,), [C]), (('on', 'on'), 2, (), [B]), (('off', 'off'), 1, (B, C), [])):
    lines = [l for l in shown(two_users(uses, in_use, blocked)) if 'quota-session switch' in l]
    check([l.split('quota-session switch ')[1].split()[0] for l in lines] == offered, f'two users {uses}: {lines}')
answers[BASE + 'session'] = (200, lambda c: two_users(('off', 'on'), 2, (B,)) if not c else {
    **doc(generation=1, on=C), 'ack': {'command_id': c['command_id'], 'action': 'switch', 'account': c['account'], 'generation': 1,
                                       'model': c['model'], 'status': 'applied', 'at': iso(0)}})
code, out, _ = run('switch', C, '--session', SESSION, tty_answer=b'y\n')
check(code == 0 and seen[-1][3]['account'] == C, f'a switch to the user in use: {code} {out!r}')

CHANGE = ' · Change it in Quota Pilot, Settings'
for s, line in [
    (stop('used_up', qualified=True, account=A, retry_at=LATER), f'a••• · Quota used up · Earliest retry {BACK}'),
    (stop('used_up', qualified=True), 'Quota used up'),
    (stop('retry_unknown', qualified=True, account=A), 'a••• · Quota used up · Reset time unknown'),
    (stop('cooling', qualified=True, account=A, retry_at=LATER), f'a••• · Proxy cooldown · Earliest retry {BACK}'),
    (stop('rate_limited', qualified=True, account=A, retry_at=iso(-5)), 'a••• · Rate limited'),
    (stop('disabled', qualified=True, account=A), 'a••• · Check account settings'),
    (stop('signed_out', qualified=True, account=A), 'a••• · Signed out · Sign in again on the proxy'),
    (stop('unserved', qualified=True), 'Model unavailable · choose another'),
    (stop('accounts_off', qualified=True, account=C, retry_at=LATER), 'All accounts are off · c••• back 12/25 16:00'),
    (stop('accounts_off', qualified=True), 'All accounts are off'),
    (stop('accounts_off', qualified=True, retry_at=LATER), f'All accounts are off · Earliest retry {BACK}'),
    (stop('later', qualified=True, account=A), ''),
]:
    lines = shown(chosen(('on', 'off', 'off'), 1, (B, C), stop=s))
    expected = ('Stopped: ' + line if line else 'Stopped') + CHANGE
    check(expected in lines, f'{expected!r} not in {lines}')
    check('may still start' not in str(lines) and 'Check again' not in str(lines), f'nothing is sent: {lines}')

unread = doc()
unread['accounts_unread'] = True
said = 'Your choice of accounts could not be read. Every account is used.'
check([l for l in shown(unread) if l not in before] == [said], 'the choice could not be read')

# A field of the choice of the wrong type is refused, as every other.
for where, key, wrong in [
    *(('account', 'use', v) for v in (1, None, [])), *(('account', 'use_until', v) for v in ('Friday', 5, None)),
    *(('choice', None, v) for v in ('two', None, [])), *(('choice', 'limited', v) for v in (1, None)),
    *(('choice', 'in_use', v) for v in ('2', True, -1, 4)), ('choice', 'total', None),
    ('doc', 'accounts_unread', 'yes'), ('stop', 'account', 5), ('stop', 'qualified', 'true'),
]:
    bad = chosen(stop=stop('used_up', qualified=True, account=A))
    provider = bad['pool']['claude']
    if key is None:
        provider['choice'] = wrong
    else:
        {'account': provider['credentials'][2], 'choice': provider['choice'], 'doc': bad, 'stop': bad['stop']}[where][key] = wrong
    answers[BASE + 'session'] = (200, bad)
    code, out, err = run('show', '--session', SESSION)
    check(code == 3 and not out and 'Traceback' not in err, f'{where} {key} {wrong!r}: {code} {out!r} {err!r}')

# The words said here and in the band are the approved ones: the band's tests hold it to the same table.
spec = importlib.util.spec_from_file_location('quota_session', SCRIPT)
qs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qs)
with open(os.path.join(os.path.dirname(os.path.dirname(SCRIPT)), 'mod', 'tests', 'shared-words.ts')) as f:
    shared_words = json.loads('{' + f.read().split('= {', 1)[1])
for en, others in shared_words.items():
    said = [row[1:] for row in qs.COPY.values() if row[0] == en]
    check(said == [tuple(others)], f'{en}: {said}, not {others}')

# A time on the local clock, up to the minute, with the day when it is another.
noon = datetime.datetime(2026, 12, 23, 12, 0).timestamp()
for at, said in [((2026, 12, 23, 14, 29, 30), '14:30'), ((2026, 12, 25, 15, 59, 30), '2026-12-25 16:00'),
                 ((2026, 12, 23, 23, 59, 30), '2026-12-24 00:00'), ((2026, 12, 23, 11, 59), '')]:
    said_here = qs.clock(datetime.datetime(*at).astimezone().isoformat(), noon)
    check(said_here == said, f'{at}: {said_here!r}, not {said!r}')

# Glance, show and the switch question must agree, including sub-percent and undated readings.
for value, label in [(0, '0% left'), (.005, '<1% left'), (.29, '29% left'), (.625, '63% left'), (1, '100% left')]:
    check(qs.left_label(value) == label, f'left at {value}')
for seconds, text in [(59, 'just now'), (90, '2m ago'), (3900, '1h 5m ago'), (90000, '1d 1h ago')]:
    check(qs.ago(seconds) == text, f'age for {seconds}')
for seconds, text in [(-1, 'Reset time unknown'), (31, 'resets today 12:01'), (3599, 'resets today 13:00'),
                      (3601, 'resets today 13:00'), (86400, 'resets 12/24 12:00'),
                      (259200, 'resets 12/26 12:00'), (604800, 'resets 12/30 12:00')]:
    value = datetime.datetime.fromtimestamp(noon + seconds).astimezone().isoformat()
    check(qs.reset_label(value, noon) == text, f'reset at {value}')
reopens = datetime.datetime(2026, 12, 24, 8, 46, 20).astimezone().isoformat()
check(qs.not_used(dict(use='off', use_until=reopens), noon) == 'not used for now, back 12/24 08:46',
      'account recovery uses the local calendar and nearest minute')
with mock.patch.dict(os.environ, {'LC_ALL': 'zh_TW.UTF-8'}):
    value = datetime.datetime(2027, 1, 3, 21, 0).astimezone().isoformat()
    check(qs.reset_label(value, noon) == '1/3 週日 21:00 重設', 'dated reset matches the Ledger')
check(qs.reset_label(None, noon) == '' and qs.reset_label('bad', noon) == 'Reset time unknown', 'missing and invalid reset')
targets = json.loads(json.dumps(doc()))
targets['pool']['claude']['credentials'][1].update(limiting_window='5h', windows=[
    dict(kind='5h', remaining=.259, observed_at=iso(-3), reset_at=iso(2030))])
answers[BASE+'session'] = (200, targets)
for lang, prefix in [('en', '26% left · just now'), ('zh-TW', '剩 26% · 剛剛'),
                     ('zh-CN', '剩 26% · 刚刚'), ('ru', 'осталось 26% · только что')]:
    with mock.patch.dict(os.environ, {'LC_ALL': lang}):
        deadline = targets['pool']['claude']['credentials'][1]['windows'][0]['reset_at']
        phrase = prefix + ' · ' + qs.reset_label(deadline, time.time())
    env = {**ENV, 'LANG': lang, 'TERM': 'xterm-256color'}
    code, out, _ = run('show', '--session', SESSION, env=env)
    check(code == 0 and phrase in out and '\x1b' not in out, f'{lang} target, no escapes on a pipe: {out!r}')
    code, out, _ = run('switch', B, '--session', SESSION, env={**env, 'NO_COLOR': '1'}, tty_answer=b'\n')
    check(code == 1 and len(seen) == 1 and phrase in out.partition('[y/N]')[0], f'{lang} before consent: {out!r}')
code, out, _ = run('switch', B, '--session', SESSION, env={**ENV, 'TERM': 'xterm-256color'}, tty_answer=b'n\n')
check(code == 1 and '\x1b[31m━' in out and '\x1b[1m26% left\x1b[0m' in out and len(seen) == 1, 'low target at a colour terminal')

# The session resource already decided the limiting window. No account in
# the ordinary pool below supplies that figure. No client command is needed.
low = doc()
low['session']['reminder'] = {
    'episode': 'first', 'provider': 'claude', 'model': 'claude-opus-5-5',
    'window': '7d@opus', 'remaining': .12, 'below_percent': 20,
    'observed_at': iso(-75), 'valid_until': iso(300), 'reset_at': iso(3600),
}
answers[BASE + 'session'] = (200, low)
# The reminder and account use the same locale.
for language in ('en', 'zh-TW'):
    code, out, _ = run('show', '--session', SESSION, env={**ENV, 'LANG': language})
    check(code == 0 and out.count('Low quota · Weekly Opus · 12% left · 1m ago' if language == 'en' else '額度偏低 · 每週 Opus · 剩 12% · 1 分鐘前') == 1, f'reminder in {language}: {out!r}')
    check(seen == [(BASE + 'session', f'Bearer {KEY}', SESSION, None)], 'only a session read')
low['session']['reminder']['valid_until'] = iso(-1)
code, out, _ = run('show', '--session', SESSION)
check(code == 0 and 'Weekly Opus' not in out, 'stale reminder')

# A resting account says so and when it is tried again, in the words of the band's card and warning,
# where the session is on it and where it is offered; one whose rest ended does not.
def rested(on, until, imminent):
    d = json.loads(json.dumps(doc(on=on)))
    d['pool']['claude']['credentials'][1]['rest'] = dict(until=iso(until), moments=2, last_kind='overloaded')
    if imminent:
        d['session'].update(switch_imminent=True, switch_reason='resting after 2 failures', next_auth_id=A)
    d['session']['takeover'] = A
    return d


for lang, line in [('en', 'b••• · resting · back in 4m · Likely next a•••'),
                   ('zh-TW', 'b••• · 暫停中 · 4 分鐘後重試 · 下一輪可能使用 a•••'),
                   ('zh-CN', 'b••• · 暂停中 · 4 分钟后重试 · 下一轮可能使用 a•••'),
                   ('ru', 'b••• · на паузе · повтор через 4 мин · Вероятно далее a•••')]:
    answers[BASE + 'session'] = (200, rested(B, 245, True))
    code, out, _ = run('show', '--session', SESSION, env={**ENV, 'LANG': lang})
    check(code == 0 and line in out.splitlines(), f'resting in {lang}: {out!r}')
for until, said in [(20, '<1m'), (59 * 60 + 5, '59m'), (3600 + 5, '1h'), (3900 + 5, '1h 5m'), (11 * 3600 + 305, '11h')]:
    answers[BASE + 'session'] = (200, rested(B, until, False))
    code, out, _ = run('show', '--session', SESSION)
    check(f'b••• · resting · back in {said}' in out.splitlines() and 'If b••• is unavailable, this session switches to a•••' in out, f'rest of {until}s: {out!r}')
code, out, _ = run('show', '--session', SESSION, env={**ENV, 'LANG': 'zh-TW'})
check('b••• 無法使用時，改用 a•••' in out.splitlines(), f'named takeover: {out!r}')
for until, said in [(245, '  b••• · resting · back in 4m · quota-session'), (-5, '  b••• · quota-session')]:
    answers[BASE + 'session'] = (200, rested(A, until, False))
    code, out, _ = run('show', '--session', SESSION)
    check(f"{said} switch {B} --session '{SESSION}'" in out.splitlines() and out.count('resting') == (until > 0), f'resting target: {out!r}')
malformed = rested(B, 245, True)
malformed['pool']['claude']['credentials'][1]['rest'] = 'soon'
answers[BASE + 'session'] = (200, malformed)
code, out, err = run('show', '--session', SESSION)
check(code == 3 and not out and 'Traceback' not in err, f'malformed rest: {out!r} {err!r}')
answers[BASE + 'session'] = (200, low)

# Exercise the command over loopback, advancing only its sleep boundary.
# The second reading changes the number but belongs to the first episode.
watcher = """
import runpy, sys, os, time
from unittest.mock import patch
main = runpy.run_path(sys.argv[1])['main']
with patch.object(time, 'sleep', side_effect=[None, None, KeyboardInterrupt()]):
    sys.exit(main(['watch', '--session', sys.argv[2]], os.environ))
"""
low['session']['retry'] = dict(account=A, first_failure_at=iso(-80), try_started_at=iso(-20), give_up_at=iso(-5))
code, out, _ = run('show', '--session', SESSION)
check(code == 0 and out.startswith('Retry in progress\n'), f'running retry beyond start deadline: {out!r}')
seen.clear()


def watched(command):
    reading = low['session']['reminder']
    reading.update(valid_until=iso(300), remaining=[.12, .11, .09][len(seen) - 1],
                   episode='next' if len(seen) == 3 else 'first')
    return low


answers[BASE + 'session'] = (200, watched)
result = subprocess.run([sys.executable, '-c', watcher, SCRIPT, SESSION],
                        env={'PATH': os.environ['PATH'], 'HOME': HOME, **ENV},
                        capture_output=True, timeout=15)
check(result.returncode == 0 and result.stdout.count(b'Low quota') == 2
      and result.stdout.count(b'Retry in progress') == 2
      and b'12% left' in result.stdout and b'9% left' in result.stdout and b'11% left' not in result.stdout,
      f'one watch notice per episode: {result.stdout!r} {result.stderr!r}')
check(seen == [(BASE + 'session', f'Bearer {KEY}', SESSION, None)] * 3, 'watch only read the session')

# Even on a short deadline, use the local clock without promising eligibility. The minute is
# rounded up, as the plugin's reason, the page and the band say it: a retry 37 s past a minute is
# the next minute, never the one before an account can serve, and one on the minute stays.
minute = (int(time.time()) // 60 + 8) * 60
for past, shown in [(37, minute + 60), (0, minute)]:
    at = minute + past
    answers[BASE + 'session'] = (200, doc(stop=stop('all_resting', retry_at=datetime.datetime.fromtimestamp(at, datetime.timezone.utc).isoformat())))
    local = datetime.datetime.fromtimestamp(shown)
    clock = local.strftime('%H:%M') if local.date() == datetime.date.today() else local.strftime('%Y-%m-%d %H:%M')
    for lang, prefix in [('en_US', 'All resting · may still start · Earliest retry'),
                         ('zh_TW', '全部暫停，仍可能啟動 · 最早可於'),
                         ('zh_CN', '全部暂停，仍可能启动 · 最早可于'),
                         ('ru_RU', 'Все на паузе · запуск возможен · Повтор не раньше')]:
        code, out, _ = run('show', '--session', SESSION, env={**ENV, 'LANG': lang})
        want = f'{prefix} {clock}'
        check(want in out and 'nothing was sent' not in out.lower(), f'{lang} +{past}s: {out!r}')

# A route the proxy does not follow is shown with its note.
kept = doc()
kept['session']['route'] = {'provider': 'codex', 'model': 'gpt-6-sol', 'auto': False, 'at': iso(-60)}
kept['session']['route_note'] = 'Routes to another provider are off in the policy. Press “Back to requested model” in the band to leave the route.'
answers[BASE + 'session'] = (200, kept)
code, out, _ = run('show', '--session', SESSION)
check(code == 0 and 'Route paused · gpt-6-sol' in out and 'policy' not in out, f'route not in effect: {out!r}')

del kept['session']['route']
code, out, _ = run('show', '--session', SESSION)
check(code == 0 and 'No replacement available' in out and 'Route paused' not in out, f'no held route: {out!r}')
kept['stop'] = stop('used_up')
code, out, _ = run('show', '--session', SESSION)
check(code == 0 and 'Quota used up' in out and 'No replacement' not in out, f'live stop: {out!r}')

# The session's account gone from the proxy's list, and a session on no account yet.
gone = doc(stop=stop('all_resting'))
gone['session']['auth_label'] = ''
answers[BASE + 'session'] = (200, gone)
code, out, _ = run('show', '--session', SESSION)
check(out.startswith('a••• · Opus 5.5'), f'listed account: {out!r}')
gone['session']['auth_id'] = D
code, out, _ = run('show', '--session', SESSION)
check(out.startswith('Removed account · Opus 5.5'), f'account gone: {out!r}')
gone['session']['auth_id'] = ''
code, out, _ = run('show', '--session', SESSION)
check(out.startswith('No account yet · Opus 5.5'), f'no account yet: {out!r}')

# The session from QUOTA_SESSION, and show by default.
code, out, _ = run(env={**ENV, 'QUOTA_SESSION': SESSION})
check(code == 0 and seen and seen[0][2] == SESSION, 'QUOTA_SESSION and the default verb')

# Another key's session shows no account or switch.
answers[BASE + 'session'] = (200, {'schema_version': 1, 'reason': 'not_owned', 'session': None, 'pool': POOL})
code, out, _ = run('show', '--session', SESSION)
check(code == 0 and 'No linked reply yet' in out and 'x•••' not in out and 'switch' not in out, f'not owned: {out!r}')
code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
check(code == 1 and 'No linked reply yet' in out and all(c is None for *_, c in seen), f'not owned switch: {code} {out!r}')

# A conversation several clients share is named by switch as show names it, and nothing is sent.
answers[BASE + 'session'] = (200, {'schema_version': 1, 'reason': 'ambiguous', 'session': None, 'pool': POOL})
for lang, said in (('en_US.UTF-8', 'Shared session. Use a new one.'), ('zh_TW.UTF-8', '多個用戶端共用這段對話，請另開對話')):
    code, out, _ = run('show', '--session', SESSION, env={**ENV, 'LANG': lang})
    check(code == 0 and out.strip() == said, f'{lang} shared show: {out!r}')
    code, out, _ = run('switch', B, '--session', SESSION, env={**ENV, 'LANG': lang}, tty_answer=b'y\n')
    check(code == 1 and out.strip() == 'quota-session: ' + said and all(c is None for *_, c in seen), f'{lang} shared switch: {code} {out!r}')

# A switch is asked at a terminal only: from a pipe nothing is sent, not even a read.
answers[BASE + 'session'] = (200, doc())
code, out, err = run('switch', B, '--session', SESSION)
check(code == 2 and 'Confirmation requires a terminal.' in err and seen == [], f'no terminal: {code} {err!r} {seen}')

# No, Ctrl-D or Enter cancels: nothing is sent.
for typed in (b'n\n', b'\n', b'\x04'):
    code, out, _ = run('switch', B, '--session', SESSION, tty_answer=typed)
    check(code == 1 and 'Cancelled' in out and 'stays on' not in out and all(c is None for *_, c in seen), f'cancel {typed!r}: {code} {out!r} {seen}')

def switch_ack(command, target, generation, result):
    cid = command.get('command_id')
    expected = dict(command_id=cid, action='switch', session=SESSION, boot_id='b',
                    model='claude-opus-5-5', account=target, generation=generation)
    check(isinstance(cid, str) and cid and command == expected and type(command.get('generation')) is int,
          f'outbound switch for {target} at generation {generation}: {command}')
    return dict(command_id=cid, action='switch', model='claude-opus-5-5', account=target, at=iso(0), **result)


# Yes sends the account and the generation read, and says what the proxy answered.
for answer, code_want, said in [
    ({'status': 'applied', 'generation': 4}, 0, 'Switched to b•••'),
    ({'status': 'rejected', 'reason': 'stale_generation', 'generation': 3}, 1, 'Session changed. Check again.'),
    ({'status': 'rejected', 'reason': 'account_unavailable', 'generation': 3}, 1, 'Choose another account'),
    ({'status': 'rejected', 'reason': 'unknown_account', 'generation': 3}, 1, 'account not found'),
]:
    answers[BASE + 'session'] = (200, lambda c, a=answer: doc(generation=a['generation'], on=B if a['status']=='applied' else A, ack=switch_ack(c, B, 3, a)) if c else doc(generation=3))
    if os.path.exists(STAMP):
        os.remove(STAMP)
    code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
    sent = [c for *_, c in seen if c]
    check(code == code_want and said in out, f'{answer}: {code} {out!r}')
    check(os.path.exists(STAMP) == (code_want == 0), f'only an applied switch touches the status line stamp: {answer}')
    check(f'Switch account to b••• ({B})? ' in out, f'the question names the label and the id: {out!r}')
    check(len(sent) == 1, f'the command: {sent}')

# A refusal is definite even when the conversation moved on or is no longer this client's.
def refused(command, reason, wrong=None):
    d = doc(4, ack=switch_ack(command, B, 3, dict(generation=4, status='rejected', reason=reason)))
    if reason == 'stale_generation':
        d['session'].update(model='claude-sonnet-5-5', provider='claude')
    else:
        d['session'], d['reason'] = None, reason
    if wrong == 'boot':
        d['boot_id'] = 'other'
    elif wrong == 'missing':
        del d['ack']
    elif wrong:
        d['ack'][wrong] = 'other'
    return d


for reason, said in (('stale_generation', 'Session changed. Check again.'),
                     ('not_owned', 'this client does not own the session. Send one successful turn with it first.'),
                     ('not_verified', 'Not applied')):
    answers[BASE + 'session'] = (200, lambda c, r=reason: refused(c, r) if c else doc(3))
    code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
    check(code == 1 and said in out and 'Unconfirmed' not in out and not os.path.exists(STAMP), f'refused {reason}: {code} {out!r}')
    for wrong in ('boot', 'missing', 'command_id', 'action', 'account', 'model'):
        answers[BASE + 'session'] = (200, lambda c, r=reason, w=wrong: refused(c, r, w) if c else doc(3))
        code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
        check(code == 3 and 'Unconfirmed' in out and said not in out, f'{wrong} receipt of {reason}: {code} {out!r}')

for wrong in ['no_session', 'boot', 'command', 'generation', 'session', 'account', 'action', 'model', 'target_model', 'changed']:
    def stale_receipt(command):
        if not command:
            return doc(3)
        d = doc(4, on=B, ack=switch_ack(command, B, 3, dict(generation=4, status='applied')))
        if wrong == 'boot':
            d['boot_id'] = 'other'
        elif wrong == 'no_session':
            d['session'] = None
        elif wrong == 'session':
            d['session']['id'] = 'claude:another'
        elif wrong == 'target_model':
            d['session']['model'] = 'changed'
        elif wrong == 'changed':
            d['session']['auth_id'] = A
        else:
            d['ack'][{'command': 'command_id'}.get(wrong, wrong)] = 'other'
        return d
    answers[BASE + 'session'] = (200, stale_receipt)
    code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
    check(code == 3 and 'Unconfirmed' in out and 'stays on' not in out and len(seen) == 2
          and not os.path.exists(STAMP), f'{wrong} receipt: {out!r}')

# Only the id show prints: a number or a label is refused before any request, as is a malformed id.
answers[BASE + 'session'] = (200, lambda c: doc(ack={'command_id': c['command_id'], 'status': 'applied', 'generation': 1, 'at': iso(0)}) if c else doc())
for want in ('3', 'c•••', 'cccc', C.upper()):
    code, out, _ = run('switch', want, '--session', SESSION, tty_answer=b'y\n')
    check(code == 2 and 'Use the ID from show.' in out and '[y/N]' not in out and seen == [], f'{want}: {code} {out!r} {seen}')
# Another provider's account, or an id the proxy does not list, is refused before anything is sent.
for want, said in [(X, 'Choose the same provider.'),
                   (D, 'Use the ID from show.')]:
    code, out, _ = run('switch', want, '--session', SESSION, tty_answer=b'y\n')
    check(code == 1 and said in out and all(c is None for *_, c in seen), f'{want}: {out!r}')

# The inventory changes between show and switch (b leaves, d arrives ahead of c): an id still names
# the same account, and the one gone is refused, never another.
answers[BASE + 'session'] = (200, doc())
code, out, _ = run('show', '--session', SESSION)
check(f'c••• · quota-session switch {C}' in out, f'c shown: {out!r}')
moved = {**POOL, 'claude': {'health': 'healthy', 'credentials': [cred(A, 'a•••', 1), cred(D, 'd•••', 2), cred(C, 'c•••', 3)]}}
answers[BASE + 'session'] = (200, lambda c: doc(generation=1, on=C, pool=moved, ack=switch_ack(c, C, 0, dict(generation=1, status='applied'))) if c else doc(pool=moved))
code, out, _ = run('switch', C, '--session', SESSION, tty_answer=b'y\n')
check(code == 0 and f'Switch account to c••• ({C})? ' in out and [c['account'] for *_, c in seen if c] == [C], f'same account after the change: {out!r} {seen}')
code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
check(code == 1 and 'Use the ID from show.' in out and all(c is None for *_, c in seen), f'gone account: {out!r} {seen}')

answers[BASE + 'session'] = (200, doc())
code, out, _ = run('switch', A, '--session', SESSION, tty_answer=b'y\n')
check(code == 0 and 'Already selected a•••' in out and all(c is None for *_, c in seen), f'already: {out!r}')

# The address and key as a pair, never over plain http to another machine, no redirect followed.
code, _, err = run('show', '--session', SESSION, env={})
check(code == 3 and 'no proxy address' in err, f'no address: {err!r}')
code, _, err = run('show', '--session', SESSION, env={'QUOTA_POOL_URL': 'http://192.0.2.1:8317', 'QUOTA_POOL_KEY': KEY})
check(code == 3 and 'unencrypted' in err and KEY not in err, f'plain http: {err!r}')
code, _, err = run('show', '--session', SESSION, env={'ANTHROPIC_BASE_URL': URL + '/', 'ANTHROPIC_AUTH_TOKEN': KEY})
check(code == 0 and seen[0][1] == f'Bearer {KEY}', f'the Anthropic pair: {err!r}')
answers[BASE + 'session'] = (302, '{}')
code, _, err = run('show', '--session', SESSION)
check(code == 3 and 'Check proxy address' in err and [p for p, *_ in seen] == [BASE + 'session'], f'redirect: {err!r} {seen}')
answers[BASE + 'session'] = (401, '{}')
code, _, err = run('show', '--session', SESSION)
check(code == 3 and 'Send a message, or check sign-in' in err, f'401: {err!r}')

# Usage errors.
for args in [('show',), ('show', '--session', 'gemini:x'), ('stop', '--session', SESSION), ('switch', '--session', SESSION), ('show', 'x', '--session', SESSION)]:
    code, _, err = run(*args)
    check(code == 2 and seen == [], f'usage {args}: {code} {err!r}')
code, _, err = run('show', '--session', 'gemini:x')
check(code == 2 and 'gemini: quota-session takes Claude Code and Codex sessions only' in err and 'claude:<session id>' not in err, f'gemini: {err!r}')
for bad in ('claude:', 'claude:bad id', 'codex:' + 'x' * 241, 'kimi:x'):
    code, _, err = run('show', '--session', bad)
    check(code == 2 and 'claude:<session id> or codex:<thread id>' in err and 'Gemini' not in err, f'format hint for {bad!r}: {err!r}')

# The two commands share the session endpoint and its conditional receipt.
def preference_reply(command):
    d = doc(4)
    v = d['session']
    v['extra_offer'] = {'selector': 'sel-' + 'e' * 24, 'model': v['model'],
                        'reason_code': 'conditional', 'targets': [B]}
    issued = datetime.datetime.fromisoformat(d['generated_at'].replace('Z', '+00:00'))
    deadline = (issued + datetime.timedelta(minutes=10)).isoformat()
    choice = {'command_id': 'earlier', 'status': 'pending', 'expires_at': deadline,
              'account': B, 'model': v['model']}
    if cancelling:
        v['extra_choice'] = choice
    if command:
        ack = {**command, 'status': 'applied', 'at': d['generated_at']}
        d['ack'] = ack
        v['extra_choice'] = choice
        if cancelling:
            choice.update(status='closed', reason_code='cancelled')
        else:
            ack.update(reason='conditional', expires_at=choice['expires_at'])
            choice.update(command_id=command['command_id'])
        if mismatch == 'boot':
            d['boot_id'] = 'restarted'
        elif mismatch == 'expiry':
            choice['expires_at'] = ack['expires_at'] = iso(1800)
        elif mismatch == 'stale':
            ack.update(status='rejected', reason='stale_generation')
        elif mismatch.startswith('rejected:'):
            ack.update(status='rejected', reason=mismatch.split(':', 1)[1])
            ack.pop('expires_at', None)
            if ack['reason'] == 'not_owned':
                d.pop('session')
        elif mismatch:
            ack[mismatch] = 'different'
    return d


answers[BASE + 'session'] = (200, preference_reply)
for cancelling in (False, True):
    args = ['cancel-preference'] if cancelling else ['prefer', B]
    args += ['--session', SESSION]
    mismatch = ''
    code, out, err = run(*args)
    check(code == 2 and 'terminal' in err and not seen, 'pipe must not act')
    code, out, err = run(*args, tty_answer=b'\n')
    check(code == 1 and len(seen) == 1 and seen[0][-1] is None and '[y/N]' in out, 'default No')
    for mismatch in ['boot', 'command_id', 'account', 'action', 'generation', 'model', 'at', 'stale',
                     'choice_id' if cancelling else 'expiry', '']:
        code, out, err = run(*args, tty_answer=b'yes\n')
        check(modes == ['view', 'view'] and len(seen) == 2 and seen[-1][0] == BASE + 'session' and KEY not in out + err, 'one submission')
        if len(seen) != 2:
            continue
        sent = seen[-1][-1]
        check(sent['session'] == SESSION and sent['boot_id'] == 'b' and sent['generation'] == 4 and
              sent['model'] == 'claude-opus-5-5' and sent['account'] == B and
              (sent.get('choice_id') == 'earlier' if cancelling else sent['action'] == 'extra_usage'), 'wrong target')
        check('claude-opus-5-5' in out and 'b•••' in out and (cancelling or 'may charge' in out), 'uninformed prompt')
        check(code == (1 if mismatch == 'stale' else 3 if mismatch else 0), f'{mismatch} exit {code}: {out}')
        if not mismatch:
            check('Cancelled' in out if cancelling else 'Pending' in out and 'expires' in out, 'missing result')
    # A receipt the proxy rejected says it was not applied and why, never that it is unconfirmed,
    # and never the proxy's own code for a reason it has no words for.
    for reason, message in [('invalid_command', 'Not applied: the model changed. Check again.'),
                            ('not_owned', 'Not applied: this client does not own the session. Send one successful turn with it first.'),
                            ('unknown_account', 'Not applied: account not found'),
                            ('stale_generation', 'Session changed. Check again.'),
                            ('secret-canary', 'Not applied')]:
        mismatch = 'rejected:' + reason
        code, out, err = run(*args, tty_answer=b'yes\n')
        check(code == 1 and out.strip().endswith('quota-session: ' + message) and 'Unconfirmed' not in out and
              'secret-canary' not in out, f'rejected {reason}: {code} {out!r}')
    # What changed between the read and the yes, as the proxy names it.
    for reason, en, zh in [('extra_main_uncovered', 'Allow this model in Settings', '請先在設定中允許這個模型'),
                           ('extra_pick_unjoined', "Couldn't verify the last request", '無法確認上一輪請求'),
                           ('ambiguous', 'Shared session. Use a new one.', '多個用戶端共用這段對話，請另開對話'),
                           ('included_service', 'Included quota available', '尚有方案額度'),
                           ('extra_other_provider', 'This session is now routed to another provider', '這段對話目前改走其他供應商'),
                           ('invalid_command', 'Not applied: the model changed. Check again.', '未套用：模型已變更，請重新確認')]:
        mismatch = 'rejected:' + reason
        for lang, message in (('en_US.UTF-8', en), ('zh_TW.UTF-8', zh)):
            code, out, err = run(*args, env={**ENV, 'LANG': lang}, tty_answer=b'yes\n')
            check(code == 1 and out.strip().endswith('quota-session: ' + message) and reason not in out,
                  f'rejected {reason} in {lang}: {code} {out!r}')
    mismatch = ''
    code, out, err = run('identify', '--session', SESSION)
    check(modes == ['identify'] and code == 0 and 'sel-' + 'e' * 24 in out and seen[0][-1] is None, 'identify')
    code, out, err = run('show', '--session', SESSION)
    check(modes == ['view'] and 'sel-' not in out and ('Pending' in out if cancelling else f'prefer {B}' in out), 'passive result')

# A conversation on another provider's route, or on an unsupported Claude variant, says which.
for provider, reason, en, zh in [('codex', 'extra_other_provider', 'This session is now routed to another provider', '這段對話目前改走其他供應商'),
                                 ('claude', 'extra_model_variant', 'This variant is unsupported', '此模型版本不支援單次指定'),
                                 # No Allow once rule: the same reason a submit would be refused with.
                                 ('claude', None, 'Allow this model in Settings', '請先在設定中允許這個模型')]:
    offered = preference_reply(None)
    offered['session']['provider'] = provider
    offered['session']['extra_offer'] = {'selector': 'sel-' + 'e' * 24, **({'reason_code': reason} if reason else {})}
    answers[BASE + 'session'] = (200, offered)
    for lang, message in (('en_US.UTF-8', en), ('zh_TW.UTF-8', zh)):
        code, out, err = run('prefer', B, '--session', SESSION, env={**ENV, 'LANG': lang}, tty_answer=b'yes\n')
        check(code == 1 and out.strip().endswith('quota-session: ' + message) and len(seen) == 1 and seen[0][-1] is None,
              f'{reason} read in {lang}: {code} {out!r}')

# A conversation another client was also served under names no client reference.
contested = preference_reply(None)
contested['session']['extra_offer'] = {'reason_code': 'ambiguous'}
answers[BASE + 'session'] = (200, contested)
code, out, err = run('identify', '--session', SESSION)
check(code == 1 and 'Shared session. Use a new one.' in err and 'No linked reply yet' not in err and
      'sel-' not in out + err, f'contested identify: {err!r}')

# A linked conversation whose answer names no client reference is not called one without a reply.
contested['session']['extra_offer'] = {}
code, out, err = run('identify', '--session', SESSION)
check(code == 1 and err.strip() == 'quota-session: Unconfirmed. Check status.' and out == '', f'no reference: {err!r}')

closed = preference_reply(None)
closed['session']['extra_choice'].update(status='closed', reason_code='included_service')
answers[BASE + 'session'] = (200, closed)
for locale, message in [('en', 'Skipped · Included quota available'), ('zh_TW', '已略過 · 尚有方案額度'),
                        ('zh_CN', '已跳过 · 套餐仍有额度'), ('ru', 'Пропущено · Доступна квота тарифа')]:
    code, out, err = run('show', '--session', SESSION, env={**ENV, 'LANG': locale})
    check(code == 0 and message in out and 'sel-' not in out and 'included_service' not in out and
          modes == ['view'] and seen[0][-1] is None, f'closed result in {locale}: {out!r}')


# The project goes only when QUOTA_SESSION_PROJECT=1 asks, only to the session resource, and only
# as a repository's name (a worktree's main repository) and its remote without credentials: never a
# path, a title or a folder outside a repository. A made-up repository in this run's own folder.
def git(*args, cwd):
    subprocess.run(['git', *args], cwd=cwd, check=True, capture_output=True,
                   env={'PATH': os.environ['PATH'], 'HOME': HOME, 'GIT_CONFIG_NOSYSTEM': '1'})


REPOS = os.path.join(HOME, 'made-up-dev')
MAIN, TREE, LOOSE = os.path.join(REPOS, 'web-app'), os.path.join(REPOS, 'web-app-feature'), os.path.join(REPOS, 'notes')
os.makedirs(os.path.join(MAIN, 'src'))
os.makedirs(LOOSE)
git('init', '-q', '-b', 'main', cwd=MAIN)
git('-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x', cwd=MAIN)
git('remote', 'add', 'origin', 'https://made-up:secret@github.com/made-up/web-app.git', cwd=MAIN)
git('worktree', 'add', '--detach', TREE, 'HEAD', cwd=MAIN)
OPT_IN = {**ENV, 'QUOTA_SESSION_PROJECT': '1', 'GIT_CEILING_DIRECTORIES': REPOS, 'GIT_CONFIG_NOSYSTEM': '1'}
answers[BASE + 'session'] = (200, doc())
for where in (MAIN, os.path.join(MAIN, 'src'), TREE):
    code, out, _ = run('show', '--session', SESSION, env=OPT_IN, cwd=where)
    check(code == 0 and told == [(BASE + 'session', 'web-app', 'github.com/made-up/web-app')], f'project from {where}: {told}')
    check(not any(HOME in v or 'secret' in v for s in told for v in s), f'a path or a credential went: {told}')
# A git older than 2.31 echoes an option it does not know, here --path-format, before the folder,
# and exits 0.
OLD_GIT = os.path.join(HOME, 'old-git')
os.makedirs(OLD_GIT)
with open(os.path.join(OLD_GIT, 'git'), 'w') as f:
    f.write('#!/bin/sh\nif [ "$1" = rev-parse ]; then for a; do case "$a" in --path-format=*) echo "$a";; esac; done; echo .git; '
            'else echo https://github.com/made-up/web-app.git; fi\n')
os.chmod(os.path.join(OLD_GIT, 'git'), 0o755)
old_path = os.environ['PATH']
os.environ['PATH'] = OLD_GIT + os.pathsep + old_path
code, out, _ = run('show', '--session', SESSION, env=OPT_IN, cwd=MAIN)
os.environ['PATH'] = old_path
check(code == 0 and told == [(BASE + 'session', 'web-app', 'github.com/made-up/web-app')], f'from a git older than 2.31: {told}')
code, out, _ = run('show', '--session', SESSION, cwd=os.path.join(MAIN, 'src'))
check(code == 0 and told == [(BASE + 'session', '', '')], f'without the opt-in: {told}')
code, out, _ = run('show', '--session', SESSION, env=OPT_IN, cwd=LOOSE)
check(code == 0 and told == [(BASE + 'session', '', '')], f'outside a repository: {told}')
# watch prints the session, again only when it changes, and Ctrl-C ends it.
answers[BASE + 'session'] = (200, doc(stop=stop('retry_unknown')))
# A caught SIGINT resets to default across exec, so watch gets Ctrl-C even when this test inherited an ignore.
signal.signal(signal.SIGINT, signal.default_int_handler)
p = subprocess.Popen([sys.executable, SCRIPT, 'watch', '--session', SESSION], env={'PATH': os.environ['PATH'], 'HOME': HOME, **ENV}, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
first = p.stdout.readline() + p.stdout.readline()
p.send_signal(signal.SIGINT)
check(p.wait(timeout=10) == 0 and first.decode().endswith('a••• · Opus 5.5\n'), f'watch: {first!r}')

answers[BASE + 'session'] = (200, closed)
p = subprocess.Popen([sys.executable, SCRIPT, 'watch', '--session', SESSION],
                     env={'PATH': os.environ['PATH'], 'HOME': HOME, **ENV}, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
first = b''.join(p.stdout.readline() for _ in range(4))
p.send_signal(signal.SIGINT)
check(p.wait(timeout=10) == 0 and b'Skipped' in first and modes[-1] == 'view' and seen[-1][-1] is None,
      f'watch preference: {first!r}')
# The public TTY must erase the old account on loss of ownership. The second poll
# returns the same visible facts and must produce neither a redraw nor another command.
seen.clear()
answers[BASE + 'session'] = (200, lambda _: doc() if len(seen) < 3 else
                             {'schema_version': 1, 'reason': 'not_owned', 'session': None, 'pool': POOL})
master, slave = pty.openpty()
p = subprocess.Popen([sys.executable, SCRIPT, 'watch', '--session', SESSION],
                     env={'PATH': os.environ['PATH'], 'HOME': HOME, **ENV},
                     stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
output = b''
deadline = time.monotonic() + 35
try:
    while b'No linked reply yet' not in output and p.poll() is None:
        if not select.select([master], [], [], max(0, deadline - time.monotonic()))[0]:
            break
        output += os.read(master, 4096)
finally:
    p.send_signal(signal.SIGINT)
    p.wait(timeout=10)
    os.close(master)
before, clear, after = output.decode().partition('\033[2J\033[H')
check(p.returncode == 0 and len(seen) == 3 and all(row[-1] is None for row in seen)
      and before.count('a•••') == 1 and clear and 'No linked reply yet' in after
      and 'a•••' not in after and 'switch' not in after, f'watch lost ownership: {output!r}')
server.shutdown()
if failures:
    sys.exit(f'{len(failures)} failed')
print('quota-session: all checks passed')
