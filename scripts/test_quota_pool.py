"""Checks quota-pool against a local stub of the proxy: the key never shows, the address and key
are taken as a pair, the query arrives encoded, no redirect is followed, each answer comes out
as the contract says, schema 2 asks only its own resource and checks the answer before it
prints it, and --session reads its own resource alone and commands nothing:
python3 scripts/test_quota_pool.py

Nothing of this machine is read and no proxy is reached: each run has an environment of its own,
with a made-up key, and a curl on PATH that notes its arguments before running the real one."""
import json
import os
import shutil
import socket
import stat
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'quota-pool.sh')
KEY = 'made-up-pool-key-' + 'Q' * 12
OTHER = 'made-up-other-key-' + 'W' * 12
DOC = '{"schema_version":1,"models":[]}\n'
POOL = '/v0/resource/plugins/quota-pilot/pool'
POOL_V2 = POOL + '-v2'
SESSION = '/v0/resource/plugins/quota-pilot/session'

# On Windows the script runs in the bash of Git for Windows; a plain bash can be WSL's there. The one
# in usr\\bin leaves PATH as it is, with the curl below first.
WINDOWS = os.name == 'nt'
GIT_TOOLS = os.path.join(os.path.dirname(os.path.dirname(shutil.which('git'))), 'usr', 'bin') if WINDOWS else ''
BASH = os.path.join(GIT_TOOLS, 'bash.exe') if WINDOWS else shutil.which('bash')
SYSTEM = {k: os.environ[k] for k in ('SYSTEMROOT', 'TEMP', 'PATHEXT') if WINDOWS and k in os.environ}

seen = []  # (path, raw query, Authorization) of each request the stub got
named = []  # (X-Quota-Session, X-Quota-Session-Command) of each request the stub got
reply = {'status': 200, 'headers': {}, 'body': DOC.encode()}


class Stub(BaseHTTPRequestHandler):
    def do_GET(self):
        parts = urlsplit(self.path)
        seen.append((parts.path, parts.query, self.headers.get('Authorization')))
        named.append((self.headers.get('X-Quota-Session'), self.headers.get('X-Quota-Session-Command')))
        self.send_response(reply['status'])
        for name, value in reply['headers'].items():
            self.send_header(name, value)
        self.send_header('Content-Length', str(len(reply['body'])))
        self.end_headers()
        self.wfile.write(reply['body'])

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), Stub)
threading.Thread(target=server.serve_forever, daemon=True).start()
port = server.server_address[1]
url = f'http://127.0.0.1:{port}'

tmp = tempfile.mkdtemp()
home = os.path.join(tmp, 'home')
os.makedirs(home)
# A curl that notes its arguments, one per line, then runs the real one; with CURL_STOP set it stops
# there, as a curl that could not connect does.
real_curl = shutil.which('curl').replace('\\', '/')
bin_dir = os.path.join(tmp, 'bin')
os.makedirs(bin_dir)
argv_log = os.path.join(tmp, 'curl-argv').replace('\\', '/')
with open(os.path.join(bin_dir, 'curl'), 'w', newline='\n') as f:
    f.write(f'#!/bin/sh\nprintf "%s\\n" "$@" >> "{argv_log}"\n[ -z "${{CURL_STOP:-}}" ] || exit 7\nexec "{real_curl}" "$@"\n')
os.chmod(os.path.join(bin_dir, 'curl'), stat.S_IRWXU)


def run(*args, env=None, shell=(BASH,), path=None):
    """Runs quota-pool with only the environment given (and PATH, HOME): never the caller's."""
    seen.clear()
    named.clear()
    if os.path.exists(argv_log):
        os.remove(argv_log)
    full = {'PATH': path or os.pathsep.join(filter(None, (bin_dir, GIT_TOOLS, os.environ['PATH']))), 'HOME': home, **SYSTEM}
    full.update(env or {})
    p = subprocess.run([*shell, SCRIPT, *args], env=full, capture_output=True, timeout=30)
    argv = open(argv_log).read() if os.path.exists(argv_log) else ''
    return p.returncode, p.stdout, p.stderr.decode(), argv


def failed(code, got):
    status, out, err, _ = got
    assert status == 3, (status, out, err)
    doc = json.loads(out)
    assert set(doc) == {'error', 'code', 'help'} and doc['code'] == code, doc
    return doc


pair = {'QUOTA_POOL_URL': url, 'QUOTA_POOL_KEY': KEY}

# A reading: the body exactly as served, the key in the header and nowhere else.
status, out, err, argv = run('--model', 'claude-opus-5-5', env=pair)
assert (status, out) == (0, DOC.encode()), (status, out, err)
assert seen == [(POOL, 'model=claude-opus-5-5', 'Bearer ' + KEY)], seen
assert KEY not in argv and KEY not in err and argv.startswith('-q\n'), argv

# Not under an inherited trace either, nor with a .curlrc that prints headers, writes a trace or
# follows redirects, in CURL_HOME or in HOME.
curl_home = os.path.join(tmp, 'curl-home')
os.makedirs(curl_home)
trace = os.path.join(tmp, 'trace.txt')
for folder in (curl_home, home):
    with open(os.path.join(folder, '.curlrc'), 'w') as f:
        f.write(f'verbose\ntrace-ascii = "{trace}"\nlocation\n')
for shell, extra in (((BASH, '-x'), {}), ((BASH,), {'SHELLOPTS': 'xtrace'}), ((BASH,), {'CURL_HOME': curl_home})):
    status, out, err, argv = run('--model', 'm', env={**pair, **extra}, shell=shell)
    assert status == 0 and KEY not in err and KEY.encode() not in out and KEY not in argv, (shell, extra, err)
    assert 'Authorization' not in err and not os.path.exists(trace), (shell, extra, err)

# The pairs are never mixed: a QUOTA_POOL_URL without its key sends none, and a QUOTA_POOL_KEY
# without its address is not sent to the other one.
run(env={'QUOTA_POOL_URL': url, 'ANTHROPIC_AUTH_TOKEN': OTHER, 'ANTHROPIC_API_KEY': OTHER})
assert seen == [(POOL, '', None)], seen
run(env={'QUOTA_POOL_KEY': KEY, 'ANTHROPIC_BASE_URL': url + '/', 'ANTHROPIC_AUTH_TOKEN': OTHER})
assert seen == [(POOL, '', 'Bearer ' + OTHER)], seen
run(env={'ANTHROPIC_BASE_URL': url, 'ANTHROPIC_AUTH_TOKEN': '', 'ANTHROPIC_API_KEY': KEY})
assert seen == [(POOL, '', 'Bearer ' + KEY)], seen

# The query arrives encoded, whatever the model id holds.
odd = 'claude-opus-5-5[1m] & x=1'
run('--model', odd, '--model', 'gpt-6-sol', '--floor', '15.5', env=pair)
assert parse_qs(seen[0][1]) == {'model': [odd, 'gpt-6-sol'], 'floor': ['15.5']}, seen
assert '&' not in seen[0][1].split('&')[0][len('model='):], seen

# An address is http(s), and over http only the loopback names go without ALLOW_HTTP=1.
failed('NO_PROXY_URL', run(env={}))
failed('NO_PROXY_URL', run(env={'QUOTA_POOL_URL': 'ftp://127.0.0.1', 'QUOTA_POOL_KEY': KEY}))
failed('NO_PROXY_URL', run(env={'QUOTA_POOL_URL': '127.0.0.1:8317', 'QUOTA_POOL_KEY': KEY}))
for prefix in ('', 'ftp://', 'made-up-scheme://'):
    address = prefix + 'operator:made-up-secret@proxy.example:8317/made-up-path'
    for url_var, key_var in (('QUOTA_POOL_URL', 'QUOTA_POOL_KEY'),
                             ('ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'),
                             ('ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY')):
        got = run(env={url_var: address, key_var: KEY})
        doc = failed('NO_PROXY_URL', got)
        assert doc == {
            'error': 'the proxy address must start with http:// or https://',
            'code': 'NO_PROXY_URL',
            'help': "set QUOTA_POOL_URL or ANTHROPIC_BASE_URL to the proxy's http(s) address",
        }, doc
        assert got[2] == '' and got[3] == '' and seen == [], got
        for part in (address, 'operator', 'made-up-secret', 'proxy.example', '8317', 'made-up-path', 'made-up-scheme', 'ftp'):
            assert part.encode() not in got[1] and part not in got[2], (part, got)
for address in ('http://127.0.0.2:9', 'http://localhost.example:9', 'http://localhost@remote.example:9',
                'http://user:hunter2@127.0.0.1:9', 'http://192.168.0.9:9/'):
    got = run(env={'QUOTA_POOL_URL': address, 'QUOTA_POOL_KEY': KEY})
    doc = failed('KEY_OVER_HTTP', got)
    assert got[3] == '' and '@' not in doc['error'] and 'hunter2' not in doc['error'], (address, doc)
    got = run(env={'QUOTA_POOL_URL': address, 'QUOTA_POOL_KEY': KEY, 'ALLOW_HTTP': '1', 'CURL_STOP': '1'})
    assert got[3] != '' and json.loads(got[1])['code'] != 'KEY_OVER_HTTP', (address, got)
status, out, err, argv = run(env={'QUOTA_POOL_URL': f'HTTP://LocalHost:{port}', 'QUOTA_POOL_KEY': KEY})
assert status == 0 and seen == [(POOL, '', 'Bearer ' + KEY)], (status, err, seen)
got = run(env={'QUOTA_POOL_URL': 'https://remote.example:9', 'QUOTA_POOL_KEY': KEY, 'CURL_STOP': '1'})
assert got[3] != '' and json.loads(got[1])['code'] == 'PROXY_UNREACHABLE', got

# A proxy named in the environment never sees a loopback request, key and all: curl would send it
# there in clear text.
forwarded = []


class Forward(BaseHTTPRequestHandler):
    def do_GET(self):
        forwarded.append((self.path, self.headers.get('Authorization')))
        self.send_response(502)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def log_message(self, *args):
        pass


forward = ThreadingHTTPServer(('127.0.0.1', 0), Forward)
threading.Thread(target=forward.serve_forever, daemon=True).start()
for name in ('http_proxy', 'ALL_PROXY', 'all_proxy'):
    for address in (url, f'http://localhost:{port}'):
        status, out, err, _ = run(env={'QUOTA_POOL_URL': address, 'QUOTA_POOL_KEY': KEY, name: f'http://127.0.0.1:{forward.server_address[1]}'})
        assert (status, out) == (0, DOC.encode()) and forwarded == [], (name, address, status, err, forwarded)
        assert seen == [(POOL, '', 'Bearer ' + KEY)], (name, address, seen)
forward.shutdown()

# A body that is no reading still comes out as it was, with exit 0: the reader's parse fails.
for body in (b'<!doctype html><title>Sign in</title>\n', b'{"schema_version":1,"mod', b''):
    reply['body'] = body
    status, out, err, _ = run(env=pair)
    assert (status, out) == (0, body), (body, status, out, err)
reply['body'] = DOC.encode()

reply.update(status=401, headers={})
for language, short, help_ in [
        ('en_US.UTF-8', 'Send a message, or check sign-in', "Quota appears after this key's first accepted request. If it still does not appear after a message, check the client sign-in."),
        ('zh_TW.UTF-8', '先傳一則訊息，或檢查登入', '這把金鑰的第一個請求獲接受後，就會顯示額度。傳送訊息後若仍未顯示，請檢查用戶端登入。'),
        ('zh_CN', '先发一条消息，或检查登录', '此密钥的首个请求被接受后，就会显示额度。发送消息后若仍未显示，请检查客户端登录。'),
        ('ru_RU', 'Отправьте сообщение или проверьте вход', 'Квота появится после первого принятого запроса с этим ключом. Если после сообщения её всё ещё нет, проверьте вход в клиент.')]:
    doc = failed('KEY_NOT_ACCEPTED', run(env=dict(pair, LANG=language)))
    assert doc['error'].endswith(' · ' + short) and doc['help'] == help_ and KEY not in str(doc), doc

# Each other answer is exit 3 with its code; a redirect is not followed.
for answer, code in ((401, 'KEY_NOT_ACCEPTED'), (404, 'POOL_NOT_SUPPORTED'), (500, 'PROXY_ERROR'), (302, 'PROXY_ERROR')):
    reply.update(status=answer, headers={'Location': url + '/elsewhere'} if answer == 302 else {})
    doc = failed(code, run(env=pair))
    assert len(seen) == 1 and str(port) in doc['error'], (answer, seen, doc)
reply.update(status=200, headers={})
with socket.socket() as s:
    s.bind(('127.0.0.1', 0))
    closed = s.getsockname()[1]
doc = failed('PROXY_UNREACHABLE', run(env={'QUOTA_POOL_URL': f'http://127.0.0.1:{closed}', 'QUOTA_POOL_KEY': KEY}))
assert doc['error'] == f'the proxy did not answer at http://127.0.0.1:{closed}', doc

for url_var, key_var in (('QUOTA_POOL_URL', 'QUOTA_POOL_KEY'),
                         ('ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'),
                         ('ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY')):
    address = f'http://operator:made-up-secret@127.0.0.1:{port}/['
    status, out, err, _ = run(env={url_var: address, key_var: KEY, 'ALLOW_HTTP': '1'})
    assert (status, out, err) == (0, DOC.encode(), ''), (status, out, err)
    assert seen == [('/[' + POOL, '', 'Bearer ' + KEY)], seen
    for part in ('operator', 'made-up-secret'):
        assert part.encode() not in out and part not in err, (out, err)
    address = f'http://operator:made-up-secret@127.0.0.1:{closed}/['
    got = run(env={url_var: address, key_var: KEY, 'ALLOW_HTTP': '1'})
    doc = failed('PROXY_UNREACHABLE', got)
    assert got[2] == '' and seen == [], got
    assert doc['error'] == f'the proxy did not answer at http://127.0.0.1:{closed}/[', doc
    for part in ('operator', 'made-up-secret'):
        assert part.encode() not in got[1] and part not in got[2], got

# A usage error is exit 2, said on stderr, and sends nothing.
for args in (('--floor', '15'), ('--model',), ('--floor',), ('--bogus',), ('-h',), ('--model=m',),
             ('--floor=15',), ('--model', 'm', '--floor=15'), ('--model', 'm', '--floor', '15', '--floor', '20'),
             *(('--model', 'm', '--floor', bad) for bad in ('', '-1', '+5', '1e1', 'NaN', '100.5', '101',
               '0100.1', '100.000000000000001', '0100.000000000000001', '000101', '9' * 400, '.5', '5.'))):
    status, out, err, argv = run(*args, env=pair)
    assert status == 2 and out == b'' and err.startswith('quota-pool: ') and seen == [] and argv == '', (args, status, out, err)
for good in ('0', '100', '100.00', '0100.00', '000100.000', '007', '15.25', '99.99', '0' * 400 + '100.00'):
    status, _, err, _ = run('--model', 'm', '--floor', good, env=pair)
    assert status == 0, (good, err)
    assert parse_qs(seen[0][1]) == {'model': ['m'], 'floor': [good]}, seen
status, out, err, _ = run('--help', env=pair)
assert status == 0 and out.startswith(b'Usage: quota-pool') and seen == [], (status, err)
for said in ('only accounts in use count', 'not_in_use', 'accounts_off'):
    assert said in ' '.join(out.decode().split()), (said, out)


# Schema 2: its own resource, never /pool, and an answer printed only when it answers this call.


def v2doc(models, window=None, floor=None, verdict=None, status='known'):
    reading = dict(window='30d', duration_seconds=2592000, scope='seat', slot='primary', metric='share',
                   status='measured', left=10, read_at='2026-01-10T12:00:00Z', reset_at=None)
    choice = dict(account='x', scope='seat', slot='primary', metric='share', duration_seconds=2592000)
    ambiguous = status == 'ambiguous_window'
    known = window and status == 'known'
    row = dict(account='x', provider='codex', counts=True, reading=reading if known else None, order=1,
               back_at=None, why_not=None, counted_under=None, reason=None, reason_code=None, reason_params=None)
    account = dict(id='x', provider='codex', registered_models=1, disabled=False, same_as=None, absent=[],
                   windows=[reading], label='x•••', plan=None, credits=None, rest=None, read_failure=None)
    if status == 'unknown_window':
        account['windows'] = []
    if ambiguous:
        account['windows'].append(dict(reading, slot='secondary'))
    return {'schema_version': 2, 'quota_pilot': 'made-up', 'generated_at': '2026-01-10T12:00:00Z',
            'stale_after_seconds': 1500, 'window': window, 'floor': floor, 'accounts': [account], 'errors': [],
            'models': [{'model': m, 'providers': ['codex'], 'windows': ['30d'] if status != 'unknown_window' else [],
                        'window_status': status if window else None, 'stop': None, 'verdict': verdict,
                        'choices': [choice, dict(choice, slot='secondary')] if ambiguous else [],
                        'accounts': int(bool(known)), 'read': int(bool(known)), 'best_left': 10 if known else None,
                        'at_or_above_floor': 0 if known and floor else None, 'uncertain': [],
                        'unmeasured_because': None, 'rows': [row]} for m in models]}


def serve(doc, status=200):
    reply.update(status=status, headers={}, body=(doc if isinstance(doc, bytes) else json.dumps(doc).encode()))


asked = ('--schema-version', '2', '--model', 'gpt-6.3-astra', '--window', '30d', '--floor', '25')
good = json.dumps(v2doc(['gpt-6.3-astra'], '30d', 25, 'short')).encode()
serve(good)
status, out, err, argv = run(*asked, env=pair)
assert (status, out, err) == (0, good, ''), (status, out, err)
assert [(p, parse_qs(q), a) for p, q, a in seen] == [
    (POOL_V2, {'model': ['gpt-6.3-astra'], 'window': ['30d'], 'floor': ['25']}, 'Bearer ' + KEY)], seen
assert KEY not in argv and KEY not in err, argv

# An answer that is no schema 2 document refuses with exit 3 and no verdict, and asks nothing else.
weekly = json.dumps({'schema_version': 1, 'floor': 25, 'models': [{'model': 'gpt-6.3-astra', 'verdict': 'enough', 'rows': []}]}).encode()
for body, answer in ((weekly, 200), (b'{"models":[]}', 200), (b'{"schema_version":3,"models":[]}', 200),
                     (b'{"error":"not found"}', 404), (b'', 404)):
    serve(body, answer)
    got = run(*asked, env=pair)
    doc = failed('POOL_SCHEMA_UNSUPPORTED', got)
    assert b'enough' not in got[1] and [p for p, _, _ in seen] == [POOL_V2], (body, got, seen)
    assert 'weekly pool instead' in doc['help'], doc
contradictions = [
    good.replace(b'"best_left": 10', b'"best_left": 99'),
    good.replace(b'"at_or_above_floor": 0', b'"at_or_above_floor": 1'),
    good.replace(b'"left": 10', b'"left": true'),
    good.replace(b'"left": 10', b'"left": 101'),
    good.replace(b'"counts": true', b'"counts": 1'),
    good.replace(b'"read": 1', b'"read": 0'),
    good.replace(b'"status": "measured"', b'"status": "stale"'),
    good.replace(b'"reading": {', b'"reading": {"bad": 1}, "irrelevant": {'),
    good.replace(b'"schema_version": 2,', b'"schema_version": 2, "schema_version": 2,'),
    json.dumps(v2doc(['gpt-6-sol'], '30d', 25, 'short')).encode(),
    json.dumps(v2doc(['gpt-6.3-astra'], '7d', 25, 'enough')).encode(),
    json.dumps(v2doc(['gpt-6.3-astra'], '30d', 15, 'short')).encode(),
    json.dumps(v2doc(['gpt-6.3-astra'], '30d', 25, 'enough', 'unknown_window')).encode(),
    json.dumps(v2doc(['gpt-6.3-astra'], '30d', 25, 'enough', 'ambiguous_window')).encode(),
    json.dumps(v2doc(['gpt-6.3-astra'], '30d', 25, 'plenty')).encode(),
    json.dumps(v2doc(['gpt-6.3-astra', 'gpt-6.3-astra'], '30d', 25, 'short')).encode(),
    json.dumps(v2doc([], '30d', 25)).encode(),
    good.replace(b'"schema_version": 2', b'"schema_version": "2"'),
    good.replace(b'"schema_version": 2', b'"schema_version": 2.0'),
    good.replace(b'"schema_version": 2', b'"schema_version": true'),
    good.replace(b'"errors": []', b'"errors": [], "spare": NaN'),
    good.replace(b'"errors": []', b'"error": {"code": "x", "message": "y"}'),
    good[:-5], b'<!doctype html><title>Sign in</title>', b'[]',
    good[:-1] + b',"pad":"' + b'x' * (4 << 20) + b'"}',
]
for bad in ('unknown_window', 'ambiguous_window', 'known'):
    for verdict in ('unmeasured', 'not_pooled'):
        doc = v2doc(['gpt-6.3-astra'], '30d', 25, verdict, bad)
        doc['models'][0].update(unmeasured_because='inventory' if verdict == 'unmeasured' else None,
                                at_or_above_floor=None)
        contradictions.append(json.dumps(doc).encode())
for changes in (dict(why_not='disabled'), dict(counted_under='x'), dict(provider='claude'), dict(account='missing'),
                dict(why_not='same_account', counts=False, counted_under='missing', reading=None)):
    doc = json.loads(good)
    doc['models'][0]['rows'][0].update(changes)
    contradictions.append(json.dumps(doc).encode())
doc = v2doc(['gpt-6.3-astra'], '30d', 25, None, 'ambiguous_window')
doc['models'][0]['choices'][1]['account'] = 'missing'
contradictions.append(json.dumps(doc).encode())
for body in contradictions:
    serve(body)
    got = run(*asked, env=pair)
    failed('POOL_RESPONSE_INVALID', got)
    assert b'short' not in got[1] and len(seen) == 1, (body[:120], got)

# Two sign-ins of one provider account are read as the plugin combines them, which no window of either
# has to repeat: x holds 58% left from a response at 12:00, and y's usage check a minute later, which
# can trail, says 59%. The account keeps the lower figure under the later time. Likewise a later
# response that names no reset time keeps the one known. The command takes the row as it is.
def group(row, *windows):
    doc = v2doc(['gpt-6.3-astra'], '30d', 25, 'enough')
    model = doc['models'][0]
    held = model['rows'][0]['reading']
    doc['accounts'] = [dict(doc['accounts'][0], id=id_, same_as=under, windows=[dict(held, **w)])
                       for id_, under, w in zip('xy', (None, 'x'), windows)]
    model['rows'] = [dict(model['rows'][0], reading=dict(held, **row)),
                     dict(model['rows'][0], account='y', counts=False, counted_under='x', why_not='same_account', reading=None)]
    model.update(best_left=row['left'], at_or_above_floor=1)
    return doc


FIRST, LATER, RESET = '2026-01-10T12:00:00.123456789Z', '2026-01-10T12:01:00Z', '2026-01-12T12:00:00Z'
trailing = group(dict(left=58, read_at=LATER, reset_at=RESET),
                 dict(left=58, read_at=FIRST, reset_at=RESET), dict(left=59, read_at=LATER, reset_at=RESET))
unreset = group(dict(left=40, read_at=LATER, reset_at=RESET),
                dict(left=58, read_at=FIRST, reset_at=RESET), dict(left=40, read_at=LATER, reset_at=None))
# The verdict must still follow from the rows: the group's own figure counts, once.
for changes in (dict(verdict='short', at_or_above_floor=0), dict(best_left=59), dict(read=2), dict(accounts=2)):
    doc = json.loads(json.dumps(trailing))
    doc['models'][0].update(changes)
    serve(doc)
    failed('POOL_RESPONSE_INVALID', run(*asked, env=pair))

# Only accounts in use count. With one off the verdict is the other's; with every one off it is short
# with nothing read. A reason this command does not know yet leaves a row out like any other.
one_off = v2doc(['gpt-6.3-astra'], '30d', 25, 'short')
one_off['accounts'].append(dict(one_off['accounts'][0], id='y', use='off', use_until=None))
row = dict(one_off['models'][0]['rows'][0], account='y', counts=False, why_not='not_in_use', reading=None)
one_off['models'][0]['rows'].append(row)
later = json.loads(json.dumps(one_off))
later['models'][0]['rows'][1]['why_not'] = 'a_later_reason'
all_off = v2doc(['gpt-6.3-astra'], '30d', 25, 'short')
all_off['models'][0].update(rows=[dict(row, account='x')], accounts=0, read=0, best_left=None)
no_reason = json.loads(json.dumps(all_off))
no_reason['models'][0]['rows'][0]['why_not'] = 'disabled'
for doc, changes in ((one_off, dict(verdict='enough', at_or_above_floor=1)), (all_off, dict(verdict='unmeasured', unmeasured_because='unread')),
                     (all_off, dict(verdict='enough')), (no_reason, {})):
    doc = json.loads(json.dumps(doc))
    doc['models'][0].update(changes)
    serve(doc)
    failed('POOL_RESPONSE_INVALID', run(*asked, env=pair))
for why in ('', 7):
    doc = json.loads(json.dumps(one_off))
    doc['models'][0]['rows'][1]['why_not'] = why
    serve(doc)
    failed('POOL_RESPONSE_INVALID', run(*asked, env=pair))

# A known window without a floor, an unknown one, or none at all, answer with no verdict.
confirming = json.loads(good)
model = confirming['models'][0]
model['rows'][0]['reading'].update(status='confirming', left=None)
model.update(verdict='unmeasured', read=0, best_left=None, unmeasured_because='unread')
for bad in (dict(verdict='short', read=1, best_left=10, unmeasured_because=None),
            dict(verdict='enough', read=1, best_left=90, at_or_above_floor=1, unmeasured_because=None)):
    serve(dict(confirming, models=[dict(model, **bad)]))
    failed('POOL_RESPONSE_INVALID', run(*asked, env=pair))
membership = json.loads(good)
membership.update(errors=['registry'])
membership['models'][0].update(rows=[], windows=[], providers=[], window_status=None, accounts=0,
    read=0, best_left=None, at_or_above_floor=None, unmeasured_because='registry', verdict='unmeasured')
for args, doc in ((asked, one_off), (asked, later), (asked, all_off), (asked, trailing), (asked, unreset), (asked, confirming), (asked, membership), (asked[:-2], v2doc(['gpt-6.3-astra'], '30d')),
                  (asked, v2doc(['gpt-6.3-astra'], '30d', 25, None, 'unknown_window')),
                  (asked, v2doc(['gpt-6.3-astra'], '30d', 25, None, 'ambiguous_window')),
                  (('--schema-version', '2'), v2doc([])),
                  (('--schema-version', '2', '--model', 'm', '--model', 'm'), v2doc(['m', 'm']))):
    serve(doc)
    status, out, err, _ = run(*args, env=pair)
    assert (status, out) == (0, json.dumps(doc).encode()), (args, status, out, err)

# A typed schema 2 error is a usage error with the proxy's words; any other refusal is not.
serve({'schema_version': 2, 'error': {'code': 'invalid_window', 'message': 'window is \x1b[31mbad'}}, 400)
status, out, err, _ = run(*asked, env=pair)
assert status == 2 and out == b'' and 'invalid_window' in err and '\x1b' not in err, (status, out, err)
serve({'error': 'floor is given once'}, 400)
failed('POOL_RESPONSE_INVALID', run(*asked, env=pair))
for answer, code in ((401, 'KEY_NOT_ACCEPTED'), (500, 'PROXY_ERROR')):
    serve(good, answer)
    failed(code, run(*asked, env=pair))

# Windows are checked before anything is sent; a canonical name goes as written.
for args in (('--window', '7d'), ('--schema-version', '1', '--window', '7d'), ('--schema-version', '3'),
             ('--schema-version', ''), ('--schema-version',), ('--schema-version', '2', '--schema-version', '2'),
             ('--schema-version', '2', '--model', 'm', '--window', '7d', '--window', '7d'),
             ('--schema-version', '2', '--window', '7d'), ('--schema-version', '2', '--model', 'm', '--floor', '25'),
             ('--schema-version', '2', '--model', 'm', '--window', '30d', '--floor', '101'),
             *(('--schema-version', '2', '--model', 'm', '--window', bad) for bad in (
                 'secondary', '168h', '24h', '60m', '120s', '07d', '0d', '7D', '', '7 d', 'day', 'day@other',
                 '7d@Fable', '7d@', '1234567890d', '7d@' + 'a' * 49, 'primary'))):
    status, out, err, argv = run(*args, env=pair)
    assert status == 2 and out == b'' and err.startswith('quota-pool: ') and seen == [] and argv == '', (args, status, out, err)
for name in ('5h', '7d', '30d', '7d@fable', 'day@pacific', '90m', '25h', '30d@unknown'):
    serve(v2doc(['m'], name, status='unknown_window'))
    status, _, err, _ = run('--schema-version', '2', '--model', 'm', '--window', name, env=pair)
    assert status == 0 and parse_qs(seen[0][1]) == {'model': ['m'], 'window': [name]}, (name, err, seen)

# Without python3 schema 2 refuses before it asks; schema 1 still needs only Bash and curl. A
# python3 that does not run, as the one that opens the Microsoft Store, is none.
bare = os.path.join(tmp, 'bare')
os.makedirs(bare)
if not WINDOWS:  # where bash puts its own tools on PATH itself
    os.symlink(os.path.join(bin_dir, 'curl'), os.path.join(bare, 'curl'))
    os.symlink(shutil.which('tr'), os.path.join(bare, 'tr'))
for store in (False, True) if not WINDOWS else ():
    if store:
        with open(os.path.join(bare, 'python3'), 'w') as f:
            f.write('#!/bin/sh\nexit 9\n')
        os.chmod(os.path.join(bare, 'python3'), stat.S_IRWXU)
    serve(good)
    got = run(*asked, env=pair, path=bare)
    failed('POOL_V2_UNAVAILABLE', got)
    assert seen == [], seen
    serve(DOC.encode())
    status, out, err, _ = run('--model', 'm', env=pair, path=bare)
    assert (status, out) == (0, DOC.encode()), (status, out, err)
    # python is Python where python3 is not.
    os.symlink(shutil.which('python3'), os.path.join(bare, 'python'))
    serve(good)
    assert run(*asked, env=pair, path=bare)[0] == 0, store
    os.unlink(os.path.join(bare, 'python'))

# --session reads the session resource alone, names the session in a header and sends no command;
# against a proxy without it it says so, and never reads the band instead.
doc = {'schema_version': 1, 'reason': 'not_owned', 'session': None, 'pool': {}}
serve(doc)
status, out, err, argv = run('--session', 'claude:0b5e-made-up', env=pair)
assert (status, out, err) == (0, json.dumps(doc).encode(), ''), (status, out, err)
assert seen == [(SESSION, '', 'Bearer ' + KEY)] and named == [('claude:0b5e-made-up', None)], (seen, named)
assert KEY not in argv and KEY not in err, argv
serve(b'404 page not found', 404)
got = run('--session', 'codex:made-up.thread_1', env=pair)
doc = failed('SESSION_NOT_SUPPORTED', got)
assert [p for p, _, _ in seen] == [SESSION] and "enable Quota Pilot" in doc['help'], (seen, doc)
for answer, code in ((401, 'KEY_NOT_ACCEPTED'), (500, 'PROXY_ERROR')):
    serve(b'{}', answer)
    failed(code, run('--session', 'claude:x', env=pair))
for args in (('--session',), ('--session', 'same'), ('--session', 'claude:'), ('--session', 'pck:x'),
             ('--session', 'claude:a b'), ('--session', 'claude:a\r\nX-Quota-Session-Command: {}'),
             ('--session', 'codex:%41'), ('--session', 'claude:' + 'a' * 241), ('--session', 'claude:x', '--session', 'claude:x'),
             ('--session', 'claude:x', '--model', 'm'), ('--session', 'claude:x', '--schema-version', '1')):
    status, out, err, argv = run(*args, env=pair)
    assert status == 2 and out == b'' and err.startswith('quota-pool: ') and seen == [] and argv == '', (args, status, out, err)

server.shutdown()
shutil.rmtree(tmp)
print('quota-pool: all checks passed')
