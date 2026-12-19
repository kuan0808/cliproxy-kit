"""Checks quota-session against a local stub of the proxy: it reads the session resource with the
key and the session id, words each C3 stop reason as the band does, falls back to the accounts
alone against quota-pilot 0.4.1, and switches only after a person says yes at a terminal, sending
the generation it read and saying what the proxy answered:
python3 scripts/test_quota_session.py

Nothing of this machine is read and no proxy is reached: each run has an environment of its own,
with a made-up key and session."""
import datetime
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

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'quota-session.py')
KEY = 'made-up-session-key-' + 'Q' * 12
SESSION = 'claude:made-up-session'
BASE = '/v0/resource/plugins/quota-pilot/'

seen = []  # (path, Authorization, X-Quota-Session, the command it carried) of each request
told = []  # (path, X-Quota-Project, X-Quota-Repo) of each request, unescaped
answers = {}  # path -> (status, body or a function of the command)


class Stub(BaseHTTPRequestHandler):
    def do_GET(self):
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


# show: the session, its accounts with their ids, each C3 reason as the band words it.
cases = [
    (None, None),
    (stop('rate_limited', retry_at=iso(59)), 'Quota Pilot · too many requests · try again in about 1 min; the quota is not used up'),
    (stop('cooling', retry_at=iso(170)), 'Quota Pilot · the proxy holds back opus-5-5 on every account · wait for its cooldown to end, in about 3 min'),
    (stop('unserved', model='claude-fable-5-2'), 'Quota Pilot · no account can serve fable-5-2 · pick another model'),
    (stop('retry_unknown'), 'Quota Pilot · not known yet when to try again · wait until an account succeeds once or a reading updates'),
    (stop('all_resting', retry_at=iso(480)), 'Quota Pilot · keeps the original account order, so it may still pick a resting account'),
    (stop('retry_unknown', qualified=True), 'Quota Pilot · not known yet when to try again · wait until an account succeeds once or a reading updates · nothing was sent'),
    (stop('later'), 'Quota Pilot · the plugin sentence'),
]
for s, line in cases:
    answers[BASE + 'session'] = (200, doc(stop=s))
    code, out, err = run('show', '--session', SESSION)
    check(code == 0 and out.startswith(f'{SESSION} · opus-5-5 · on a•••  (generation 0)\n'), f'show heading: {code} {out!r} {err!r}')
    check((line in out) if line else 'Quota Pilot' not in out, f'stop {s and s["code"]}: {out!r}')
    check(f'  {A}  a•••    this session · ' in out and f'  {B}  b•••    ' in out and 'x•••' not in out, f'accounts listed: {out!r}')
    check('Switch its next request: quota-session switch <id>' in out, f'switch hint: {out!r}')
    check(seen == [(BASE + 'session', f'Bearer {KEY}', SESSION, None)], f'one read, no command: {seen}')
    check(KEY not in out + err, 'the key never shows')

# A qualified all-resting stop gives the local clock and about how long, as the band does.
at = time.time() + 8 * 60 + 30
answers[BASE + 'session'] = (200, doc(stop=stop('all_resting', qualified=True, retry_at=datetime.datetime.fromtimestamp(at, datetime.timezone.utc).isoformat())))
code, out, _ = run('show', '--session', SESSION)
clock = datetime.datetime.fromtimestamp(at).strftime('%H:%M')
check(f'Quota Pilot · every Claude account is resting · try again at {clock}, in about 9 min · nothing was sent' in out, f'qualified all resting: {out!r}')

# A route the proxy does not follow is shown with its note.
kept = doc()
kept['session']['route'] = {'provider': 'gemini', 'model': 'gemini-pro', 'auto': False, 'at': iso(-60)}
kept['session']['route_note'] = 'gemini shows usage only, so a route to it is not verified: the route an earlier version saved is not in effect. Use back in the band to clear it.'
answers[BASE + 'session'] = (200, kept)
code, out, _ = run('show', '--session', SESSION)
check(code == 0 and f"  routed to gemini-pro\n  {kept['session']['route_note']}\n" in out, f'route not in effect: {out!r}')

# The session's account gone from the proxy's list, and a session on no account yet.
gone = doc(stop=stop('all_resting'))
gone['session']['auth_label'] = ''
answers[BASE + 'session'] = (200, gone)
code, out, _ = run('show', '--session', SESSION)
check(out.startswith(f'{SESSION} · opus-5-5 · on a•••  (generation 0)'), f'listed account: {out!r}')
gone['session']['auth_id'] = D
code, out, _ = run('show', '--session', SESSION)
check(out.startswith(f'{SESSION} · opus-5-5 · on an account the proxy no longer lists  (generation 0)'), f'account gone: {out!r}')
gone['session']['auth_id'] = ''
code, out, _ = run('show', '--session', SESSION)
check(out.startswith(f'{SESSION} · opus-5-5 · on no account yet  (generation 0)'), f'no account yet: {out!r}')

# The session from QUOTA_SESSION, and show by default.
code, out, _ = run(env={**ENV, 'QUOTA_SESSION': SESSION})
check(code == 0 and seen and seen[0][2] == SESSION, 'QUOTA_SESSION and the default verb')

# Another key's session: the reason, the pool, and no switch.
answers[BASE + 'session'] = (200, {'schema_version': 1, 'reason': 'not_owned', 'session': None, 'pool': POOL})
code, out, _ = run('show', '--session', SESSION)
check(code == 0 and 'No session to show: this key owns no session by that id.' in out and 'Switch is not available' in out and 'codex  x•••' in out, f'not owned: {out!r}')
code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
check(code == 1 and 'cannot switch: this key owns no session by that id; nothing was sent' in out and all(c is None for *_, c in seen), f'not owned switch: {code} {out!r}')

# quota-pilot 0.4.1: no session resource; the accounts from the pool, read only, and no switch.
answers.pop(BASE + 'session')
answers[BASE + 'pool'] = (200, {'schema_version': 1, 'accounts': [{'id': 'p1', 'label': 'a•••', 'provider': 'claude', 'disabled': False}], 'models': []})
code, out, _ = run('show', '--session', SESSION)
check(code == 0 and 'has no session resource (quota-pilot 0.4.1 or older)' in out and 'switch is not available' in out and 'claude a•••' in out, f'0.4.1 show: {out!r}')
code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
check(code == 3 and '[y/N]' not in out and all(c is None for *_, c in seen), f'0.4.1 switch: {code} {out!r}')
answers.pop(BASE + 'pool')

# A switch is asked at a terminal only: from a pipe nothing is sent, not even a read.
answers[BASE + 'session'] = (200, doc())
code, out, err = run('switch', B, '--session', SESSION)
check(code == 2 and 'switch asks you first, at a terminal; nothing was sent' in err and seen == [], f'no terminal: {code} {err!r} {seen}')

# No, Ctrl-D or Enter cancels: nothing is sent.
for typed in (b'n\n', b'\n', b'\x04'):
    code, out, _ = run('switch', B, '--session', SESSION, tty_answer=typed)
    check(code == 1 and 'Cancelled. Nothing was sent; claude:made-up-session stays on a•••.' in out and all(c is None for *_, c in seen), f'cancel {typed!r}: {code} {out!r} {seen}')

# Yes sends the account and the generation read, and says what the proxy answered.
for answer, code_want, said in [
    ({'status': 'applied', 'generation': 4}, 0, 'Switched: the next request of claude:made-up-session goes to b••• (generation 4).'),
    ({'status': 'rejected', 'reason': 'stale_generation', 'generation': 3}, 1, 'Not switched: the session changed after it was read; read it again and choose again. claude:made-up-session stays on a•••.'),
    ({'status': 'rejected', 'reason': 'account_unavailable', 'generation': 3}, 1, 'Not switched: b••• cannot serve opus-5-5 now. claude:made-up-session stays on a•••.'),
    ({'status': 'rejected', 'reason': 'unknown_account', 'generation': 3}, 1, 'Not switched: the proxy no longer holds that account. claude:made-up-session stays on a•••.'),
]:
    answers[BASE + 'session'] = (200, lambda c, a=answer: doc(generation=3, ack={'command_id': c['command_id'], 'at': iso(0), **a}) if c else doc(generation=3))
    if os.path.exists(STAMP):
        os.remove(STAMP)
    code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
    sent = [c for *_, c in seen if c]
    check(code == code_want and said in out, f'{answer}: {code} {out!r}')
    check(os.path.exists(STAMP) == (code_want == 0), f'only an applied switch touches the status line stamp: {answer}')
    check(f'Switch {SESSION} to b••• ({B})? ' in out, f'the question names the label and the id: {out!r}')
    check(len(sent) == 1 and sent[0]['action'] == 'switch' and sent[0]['account'] == B and sent[0]['generation'] == 3 and sent[0]['command_id'], f'the command: {sent}')

# Only the id show prints: a number or a label is refused before any request, as is a malformed id.
answers[BASE + 'session'] = (200, lambda c: doc(ack={'command_id': c['command_id'], 'status': 'applied', 'generation': 1, 'at': iso(0)}) if c else doc())
for want in ('3', 'c•••', 'cccc', C.upper()):
    code, out, _ = run('switch', want, '--session', SESSION, tty_answer=b'y\n')
    check(code == 2 and 'pass the id quota-session show prints beside the account. Nothing was sent.' in out and '[y/N]' not in out and seen == [], f'{want}: {code} {out!r} {seen}')
# Another provider's account, or an id the proxy does not list, is refused before anything is sent.
for want, said in [(X, f'{X} is a Codex account; this command changes no provider. Nothing was sent.'),
                   (D, f'no Claude account has the id {D}: pass the id quota-session show prints beside the account. Nothing was sent.')]:
    code, out, _ = run('switch', want, '--session', SESSION, tty_answer=b'y\n')
    check(code == 1 and said in out and all(c is None for *_, c in seen), f'{want}: {out!r}')

# The inventory changes between show and switch (b leaves, d arrives ahead of c): an id still names
# the same account, and the one gone is refused, never another.
answers[BASE + 'session'] = (200, doc())
code, out, _ = run('show', '--session', SESSION)
check(f'  {C}  c•••' in out, f'c shown: {out!r}')
moved = {**POOL, 'claude': {'health': 'healthy', 'credentials': [cred(A, 'a•••', 1), cred(D, 'd•••', 2), cred(C, 'c•••', 3)]}}
answers[BASE + 'session'] = (200, lambda c: doc(pool=moved, ack={'command_id': c['command_id'], 'status': 'applied', 'generation': 1, 'at': iso(0)}) if c else doc(pool=moved))
code, out, _ = run('switch', C, '--session', SESSION, tty_answer=b'y\n')
check(code == 0 and f'Switch {SESSION} to c••• ({C})? ' in out and [c['account'] for *_, c in seen if c] == [C], f'same account after the change: {out!r} {seen}')
code, out, _ = run('switch', B, '--session', SESSION, tty_answer=b'y\n')
check(code == 1 and f'no Claude account has the id {B}' in out and all(c is None for *_, c in seen), f'gone account: {out!r} {seen}')

answers[BASE + 'session'] = (200, doc())
code, out, _ = run('switch', A, '--session', SESSION, tty_answer=b'y\n')
check(code == 0 and 'is already on a•••' in out and all(c is None for *_, c in seen), f'already: {out!r}')

# The address and key as a pair, never over plain http to another machine, no redirect followed.
code, _, err = run('show', '--session', SESSION, env={})
check(code == 3 and 'no proxy address' in err, f'no address: {err!r}')
code, _, err = run('show', '--session', SESSION, env={'QUOTA_POOL_URL': 'http://192.0.2.1:8317', 'QUOTA_POOL_KEY': KEY})
check(code == 3 and 'unencrypted' in err and KEY not in err, f'plain http: {err!r}')
code, _, err = run('show', '--session', SESSION, env={'ANTHROPIC_BASE_URL': URL + '/', 'ANTHROPIC_AUTH_TOKEN': KEY})
check(code == 0 and seen[0][1] == f'Bearer {KEY}', f'the Anthropic pair: {err!r}')
answers[BASE + 'session'] = (302, '{}')
code, _, err = run('show', '--session', SESSION)
check(code == 3 and 'a redirect is not followed' in err and [p for p, *_ in seen] == [BASE + 'session'], f'redirect: {err!r} {seen}')
answers[BASE + 'session'] = (401, '{}')
code, _, err = run('show', '--session', SESSION)
check(code == 3 and 'did not accept the key' in err, f'401: {err!r}')

# Usage errors.
for args in [('show',), ('show', '--session', 'gemini:x'), ('stop', '--session', SESSION), ('switch', '--session', SESSION), ('show', 'x', '--session', SESSION)]:
    code, _, err = run(*args)
    check(code == 2 and seen == [], f'usage {args}: {code} {err!r}')
code, _, err = run('show', '--session', 'gemini:x')
check(code == 2 and 'gemini: quota-session takes Claude Code and Codex sessions only' in err and 'claude:<session id>' not in err, f'gemini: {err!r}')
for bad in ('claude:', 'claude:bad id', 'codex:' + 'x' * 241, 'kimi:x'):
    code, _, err = run('show', '--session', bad)
    check(code == 2 and 'claude:<session id> or codex:<thread id>' in err and 'Gemini' not in err, f'format hint for {bad!r}: {err!r}')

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
git('worktree', 'add', '-q', TREE, cwd=MAIN)
OPT_IN = {**ENV, 'QUOTA_SESSION_PROJECT': '1'}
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
# Against quota-pilot 0.4.1 the pool is read without it.
answers[BASE + 'session'] = (404, '{}')
answers[BASE + 'pool'] = (200, {'schema_version': 1, 'accounts': [{'id': 'p1', 'label': 'a•••', 'provider': 'claude', 'disabled': False}], 'models': []})
code, out, _ = run('show', '--session', SESSION, env=OPT_IN, cwd=MAIN)
check(code == 0 and [s for s in told if s[0] != BASE + 'session'] == [(BASE + 'pool', '', '')], f'to an older plugin: {told}')

# watch prints the session, again only when it changes, and Ctrl-C ends it.
answers[BASE + 'session'] = (200, doc(stop=stop('retry_unknown')))
# Ctrl-C as a terminal sends it, even when this test runs as a background job that ignores SIGINT
# (the ignore is inherited, and Python then installs no handler for it).
p = subprocess.Popen([sys.executable, SCRIPT, 'watch', '--session', SESSION], env={'PATH': os.environ['PATH'], **ENV}, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                     preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
first = p.stdout.readline() + p.stdout.readline()
p.send_signal(signal.SIGINT)
check(p.wait(timeout=10) == 0 and first.decode().endswith(f'{SESSION} · opus-5-5 · on a•••  (generation 0)\n'), f'watch: {first!r}')

server.shutdown()
if failures:
    sys.exit(f'{len(failures)} failed')
print('quota-session: all checks passed')
