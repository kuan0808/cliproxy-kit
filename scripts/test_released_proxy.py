"""Checks quota-pilot in a real released CLIProxyAPI, on the machine it runs on: the store installs it,
the page opens, requests are routed and kept on their account, an update and the way back happen
while a request is under way, and the ledger names the project and keeps every request through a
kill and a normal stop:
python3 scripts/test_released_proxy.py <folder> <older version> <newer version>

<folder> holds the two builds, zipped as a release zips them:
quota-pilot_<version>_<goos>_<goarch>.zip. PROXY_VERSION picks another release of the proxy than the
one below.

It starts a proxy, so it runs only where CI=true, as on GitHub's machines: a second proxy on a
computer in use can delete plugin files the first one runs from. The home, accounts, keys and
sessions are made up, the accounts are API keys of a stand-in on this machine, and the plugin store
is one too."""
import hashlib
import http.client
import io
import json
import os
import platform
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import windows_access

if os.environ.get('CI') != 'true':
    sys.exit('This starts a proxy: it runs only on a CI machine (CI=true).')
if len(sys.argv) != 4:
    sys.exit(__doc__)

WINDOWS = os.name == 'nt'
DIST, OLDER, NEWER = os.path.abspath(sys.argv[1]), sys.argv[2], sys.argv[3]
PROXY = os.environ.get('PROXY_VERSION', '8.1.40')
RELEASES = f'https://github.com/router-for-me/CLIProxyAPI/releases/download/v{PROXY}/'
GOOS = {'win32': 'windows', 'darwin': 'darwin'}.get(sys.platform, 'linux')
GOARCH = {'arm64': 'arm64', 'aarch64': 'arm64'}.get(platform.machine().lower(), 'amd64')
CLIENT_KEY, MANAGEMENT_KEY = 'made-up-client-key-' + 'C' * 12, 'made-up-management-key-' + 'M' * 12
MODEL = 'claude-opus-5-5'
WORK = tempfile.mkdtemp(prefix='quota-pilot-released-')
HOME = os.path.join(WORK, 'home')
DATA = os.path.join(HOME, '.cache', 'cliproxy-kit')
PLUGINS = os.path.join(WORK, 'plugins')
GUESTS = 'S-1-5-32-546'


def step(what):
    print(f'{time.strftime("%H:%M:%S")} {what}', flush=True)


def until(what, seconds, ready):
    """Waits until ready() gives something, and returns it."""
    end, last = time.time() + seconds, None
    while time.time() < end:
        try:
            got = ready()
            if got:
                return got
        except (OSError, http.client.HTTPException, AssertionError, KeyError, ValueError) as e:
            last = e
        time.sleep(0.2)
    raise AssertionError(f'{what}: not within {seconds} s ({last!r})')


# ---- the stand-in: Claude's API for three accounts, and a plugin store ----

class StandIn(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    served = []  # the account of each request, in order
    hold = threading.Event()  # set while an answer may finish

    def do_GET(self):
        if self.path == '/registry.json':
            body = json.dumps(registry()).encode()
        elif self.path.startswith('/zips/'):
            with open(os.path.join(DIST, os.path.basename(self.path)), 'rb') as f:
                body = f.read()
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        asked = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)) or '{}')
        account = self.path.split('/')[1]
        self.served.append(account)
        said = json.dumps(asked.get('messages'))
        events = [
            {'type': 'message_start', 'message': {
                'id': f'msg_{account}_{len(self.served)}', 'type': 'message', 'role': 'assistant', 'model': MODEL,
                'content': [], 'usage': {'input_tokens': 1200, 'output_tokens': 1}}},
            {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}},
            {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': 'hi'}},
            {'type': 'content_block_stop', 'index': 0},
            {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn'}, 'usage': {'output_tokens': 340}},
            {'type': 'message_stop'}]
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Connection', 'close')
        self.end_headers()
        for i, e in enumerate(events):
            if i == 3 and 'take your time' in said:
                self.hold.wait(60)
            self.wfile.write(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n".encode())
            self.wfile.flush()
        self.close_connection = True

    def log_message(self, *args):
        pass


def zip_name(version):
    return f'quota-pilot_{version}_{GOOS}_{GOARCH}.zip'


def registry():
    """The repository's own registry, with this machine's two zips in place of the GitHub releases."""
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'registry.json'), encoding='utf-8') as f:
        doc = json.load(f)

    def plan(version):
        with open(os.path.join(DIST, zip_name(version)), 'rb') as f:
            digest = hashlib.sha256(f.read()).hexdigest()
        return {'type': 'direct', 'artifacts': [{'goos': GOOS, 'goarch': GOARCH, 'sha256': digest,
                                                 'url': f'{STAND_IN}/zips/{zip_name(version)}'}]}
    doc['schema_version'] = 2
    doc['plugins'][0].update(version=NEWER, install=plan(NEWER),
                             versions=[{'version': v, 'install': plan(v)} for v in (OLDER, NEWER)])
    return doc


stand_in = ThreadingHTTPServer(('127.0.0.1', 0), StandIn)
stand_in.daemon_threads = True
threading.Thread(target=stand_in.serve_forever, daemon=True).start()
STAND_IN = f'http://127.0.0.1:{stand_in.server_address[1]}'
DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


# ---- the proxy ----

def proxy_binary():
    """The released proxy for this machine, checked against the release's checksums."""
    name = f"CLIProxyAPI_{PROXY}_{GOOS}_{'aarch64' if GOARCH == 'arm64' else 'amd64'}.{'zip' if WINDOWS else 'tar.gz'}"
    with urllib.request.urlopen(RELEASES + 'checksums.txt', timeout=60) as r:
        sums = dict(reversed(line.split()) for line in r.read().decode().splitlines() if line.strip())
    with urllib.request.urlopen(RELEASES + name, timeout=300) as r:
        data = r.read()
    assert hashlib.sha256(data).hexdigest() == sums[name], f'{name} does not match its checksum'
    to = os.path.join(WORK, 'proxy')
    if WINDOWS:
        zipfile.ZipFile(io.BytesIO(data)).extractall(to)
    else:
        with tarfile.open(fileobj=io.BytesIO(data)) as tar:
            tar.extractall(to, **({'filter': 'data'} if hasattr(tarfile, 'data_filter') else {}))
    exe = os.path.join(to, 'cli-proxy-api' + ('.exe' if WINDOWS else ''))
    assert os.path.exists(exe), os.listdir(to)
    return exe


class Proxy:
    def __init__(self, exe):
        self.exe, self.process = exe, None
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            self.port = s.getsockname()[1]
        self.url = f'http://127.0.0.1:{self.port}'
        self.log = os.path.join(WORK, 'proxy.log')
        self.config = os.path.join(WORK, 'config.yaml')
        os.makedirs(os.path.dirname(DATA))
        let_others_in(os.path.dirname(DATA))
        with open(self.config, 'w', encoding='utf-8') as f:  # JSON is YAML
            json.dump({
                'host': '127.0.0.1', 'port': self.port, 'auth-dir': os.path.join(WORK, 'auths'),
                'api-keys': [CLIENT_KEY], 'request-retry': 1,
                'remote-management': {'disable-control-panel': True},
                'plugins': {'enabled': True, 'dir': PLUGINS, 'store-sources': [f'{STAND_IN}/registry.json'],
                            'store-auth': [{'match': STAND_IN, 'allow-insecure': True}]},  # it speaks http
                'claude-api-key': [{'api-key': f'sk-made-up-{a}', 'base-url': f'{STAND_IN}/{a}',
                                    'models': [{'name': MODEL, 'alias': MODEL}]} for a in 'ABC'],
            }, f, indent=1)

    def start(self):
        env = {k: v for k, v in os.environ.items() if not k.upper().endswith('_PROXY') and k != 'GITHUB_TOKEN'}
        env.update(HOME=HOME, USERPROFILE=HOME, MANAGEMENT_PASSWORD=MANAGEMENT_KEY)
        flags = {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP} if WINDOWS else {}
        with open(self.log, 'ab') as log:
            self.process = subprocess.Popen([self.exe, '--config', self.config, '--local-model'], cwd=WORK, env=env,
                                            stdin=subprocess.DEVNULL, stdout=log, stderr=log, **flags)
        until('the proxy answers', 60, lambda: self.ask('/v1/models')[0] == 200)

    def stop(self):
        """A normal stop, as Ctrl+C in its window or a service's stop."""
        self.process.send_signal(signal.CTRL_BREAK_EVENT if WINDOWS else signal.SIGTERM)
        code = self.process.wait(40)
        assert code == 0, f'asked to stop, the proxy ended with {code}'

    def kill(self):
        self.process.kill()
        self.process.wait(20)

    def ask(self, path, key=CLIENT_KEY, body=None, **headers):
        """The status and the text of an answer."""
        assert self.process.poll() is None, f'the proxy ended with {self.process.poll()}'
        request = urllib.request.Request(self.url + path, headers={'Authorization': f'Bearer {key}', **headers},
                                         data=None if body is None else json.dumps(body).encode())
        try:
            with DIRECT.open(request, timeout=90) as r:
                return r.status, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    def manage(self, path, body=None):
        status, text = self.ask(path, key=MANAGEMENT_KEY, body=body, **{'Content-Type': 'application/json'})
        assert status == 200, (path, status, text)
        return json.loads(text)

    def plugin(self):
        return next((p for p in self.manage('/v8/management/plugins')['plugins'] if p['id'] == 'quota-pilot'), {})

    def install(self, version):
        """Installs a version as the panel's Plugin Store does, and waits until the proxy runs it."""
        got = self.manage('/v8/management/plugins/store/quota-pilot/install', {'version': version})
        assert got['version'] == version and got['restart_required'] is False, got
        name = f'quota-pilot-v{version}.' + {'windows': 'dll', 'darwin': 'dylib', 'linux': 'so'}[GOOS]
        assert os.path.normcase(got['path']) == os.path.normcase(os.path.join(PLUGINS, GOOS, GOARCH, name)), got
        self.runs(version)

    def runs(self, version):
        def now():
            p = self.plugin()
            return p.get('effective_enabled') and (p.get('metadata') or {}).get('version') == version
        until(f'the proxy runs quota-pilot {version}', 30, now)

    def turn(self, session, folder, text='hi'):
        """One main turn of a Claude Code session in a folder; the account that served it."""
        before = len(StandIn.served)
        status, said = self.ask('/v1/messages', body={
            'model': MODEL, 'max_tokens': 16, 'stream': True,
            'system': [{'type': 'text', 'text': f'# Environment\n - Primary working directory: {folder}\n'}],
            'messages': [{'role': 'user', 'content': text}],
            'tools': [{'name': 'Read', 'description': 'Reads a file', 'input_schema': {'type': 'object'}}],
        }, **{'Content-Type': 'application/json', 'X-Claude-Code-Session-Id': session})
        assert status == 200 and 'message_stop' in said, (status, said)
        return StandIn.served[before]

    def band(self, session):
        status, text = self.ask('/v0/resource/plugins/quota-pilot/band', **{'X-Band-Session': session})
        assert status == 200, (status, text)
        return json.loads(text)

    def ledger(self):
        """The usage report's projects: name to its sessions' ids and requests."""
        doc = self.manage('/v0/management/quota-pilot/usage?range=week&tz=Asia/Taipei')
        return {p['name']: {s['id']: s['requests'] for s in p['sessions']} for p in doc['projects']}


def session(n):
    return f'00000000-0000-4000-8000-{n:012d}'


def lines():
    """Every line of the usage log on the disk."""
    out = []
    for name in sorted(os.listdir(os.path.join(DATA, 'usage'))):
        if name.endswith('.jsonl'):
            with open(os.path.join(DATA, 'usage', name), encoding='utf-8') as f:
                out += [json.loads(line) for line in f]
    return out


def kept_files():
    """Everything the plugin keeps, with its folders."""
    return [DATA] + [os.path.join(at, name) for at, folders, files in os.walk(DATA) for name in folders + files]


def let_others_in(folder):
    """Lets another user read a folder and, on Windows, all that takes its access list from it."""
    if WINDOWS:
        icacls = os.path.join(os.environ['SYSTEMROOT'], 'System32', 'icacls.exe')
        subprocess.run([icacls, folder, '/grant', f'*{GUESTS}:(OI)(CI)R'], check=True, capture_output=True)
        assert windows_access.outsiders([folder])[1][folder] == {GUESTS}
    else:
        os.chmod(folder, 0o755)


def check_private(*expected):
    """Nobody but this user, the system and the administrators may read what the plugin keeps
    (docs/maintenance.md, "Local"), these files among it."""
    paths = kept_files()
    for end in expected:
        assert any(p.replace(os.sep, '/').endswith(end) for p in paths), (end, paths)
    if WINDOWS:
        opened = {p: who for p, who in windows_access.outsiders(paths)[1].items() if who}
    else:
        opened = {p: oct(os.stat(p).st_mode & 0o777) for p in paths if os.stat(p).st_mode & 0o077}
    assert not opened, opened
    cache = os.path.dirname(DATA)  # not the plugin's: it stays as it was
    if WINDOWS:
        assert windows_access.outsiders([cache])[1][cache] == {GUESTS}
    else:
        assert os.stat(cache).st_mode & 0o777 == 0o755


proxy = None
try:
    step(f'CLIProxyAPI {PROXY} for {GOOS} {GOARCH}')
    proxy = Proxy(proxy_binary())
    proxy.start()

    step(f'installs {OLDER} as the store does')
    proxy.install(OLDER)

    step('opens the page')
    status, page = proxy.ask('/v0/resource/plugins/quota-pilot/ui', key='')
    assert status == 200 and '<title>' in page and len(page) > 100_000, (status, len(page))

    step('routes requests')
    git = os.path.join(HOME, 'dev', 'web-app')  # a repository, and a folder in none
    os.makedirs(os.path.join(git, '.git'))
    os.makedirs(os.path.join(git, 'src'))
    notes = os.path.join(HOME, 'notes')
    os.makedirs(notes)
    where = {session(1): os.path.join(git, 'src'), session(2): notes}
    on = {}
    for id_, folder in where.items():
        on[id_] = proxy.turn(id_, folder)
        for _ in range(3):
            assert proxy.turn(id_, folder) == on[id_], (id_, on, StandIn.served)
    count = {id_: 4 for id_ in where}
    names = {session(1): 'web-app', session(2): 'notes'}

    def kept():
        want = {names[i]: {i: n} for i, n in count.items()}
        got = proxy.ledger()
        assert got == want, (got, want)
        return True
    until('the ledger has every request under its project', 20, kept)
    until('the state is on the disk', 20, lambda: os.path.exists(os.path.join(DATA, 'state.json')))
    snapshot = proxy.band(session(1))
    assert snapshot['sessions'][session(1)]['auth_id'], snapshot['sessions']

    step(f'updates to {NEWER} while a request is under way, and goes back')
    now, ran = OLDER, {OLDER}
    for version in (NEWER, OLDER, NEWER):
        if version in ran and tuple(map(int, PROXY.split('.'))) <= (8, 1, 5):
            proxy.stop()  # as docs/maintenance.md asks: this proxy would go on with the library it stopped
            proxy.start()
            proxy.runs(now)
            ran = {now}
        now = version
        ran.add(now)
        StandIn.hold.clear()
        slow = {}
        busy = threading.Thread(target=lambda: slow.update(on=proxy.turn(session(1), where[session(1)], 'take your time')))
        sent = len(StandIn.served)
        busy.start()
        until('the request is under way', 20, lambda: len(StandIn.served) > sent)
        proxy.install(version)
        StandIn.hold.set()
        busy.join(60)
        assert slow.get('on') == on[session(1)], (version, slow, on)
        count[session(1)] += 1
        assert proxy.turn(session(2), notes) == on[session(2)], (version, StandIn.served, on)
        count[session(2)] += 1
        until(f'the ledger is whole under {version}', 20, kept)

    step('is killed, starts again and knows its sessions')
    time.sleep(6)  # one pass of the plugin's store loop
    for _ in range(5):  # a save that writes a file whole leaves no changes beside it: the next one does
        if any(p.endswith('.changes') for p in kept_files()):
            break
        assert proxy.turn(session(2), notes) == on[session(2)], (StandIn.served, on)
        count[session(2)] += 1
        time.sleep(3)
    until('the ledger is whole before a kill', 20, kept)
    proxy.kill()
    check_private('/state.json', '/usage/sessions.json', '.jsonl', '.changes')
    proxy.start()
    proxy.runs(NEWER)
    for id_, folder in where.items():
        assert proxy.turn(id_, folder) == on[id_], (id_, StandIn.served, on)
        count[id_] += 1
    until('the ledger is whole after a kill', 20, kept)

    step('stops as Ctrl+C or a service stops it, with everything written')
    proxy.stop()
    left = [n for n in os.listdir(DATA) + os.listdir(os.path.join(DATA, 'usage')) if n.endswith(('.changes', '.tmp'))]
    assert not left, left
    counted = [e for e in lines() if e.get('s')]
    assert len(counted) >= sum(count.values()), (len(counted), count)
    check_private('/state.json', '/usage/sessions.json', '.jsonl')

    if WINDOWS:  # as an earlier version left its folder: closed when the plugin starts
        for path in kept_files():  # explicit grants survive a change to the parent alone
            subprocess.run([os.path.join(os.environ['SYSTEMROOT'], 'System32', 'icacls.exe'),
                            path, '/inheritance:d', '/grant', f'*{GUESTS}:R'], check=True, capture_output=True)
        assert all(GUESTS in who for who in windows_access.outsiders(kept_files())[1].values())
    proxy.start()
    proxy.runs(NEWER)
    until('the ledger is whole after a stop', 20, kept)
    check_private('/state.json', '/usage/sessions.json', '.jsonl')
    print(f'quota-pilot in CLIProxyAPI {PROXY} for {GOOS} {GOARCH}: all checks passed')
except BaseException:
    if proxy and os.path.exists(proxy.log):
        with open(proxy.log, encoding='utf-8', errors='replace') as f:
            told = [line for line in f if '| GET ' not in line]  # the check asks some of them again and again
        print('---- the end of the proxy log\n' + ''.join(told[-60:]), file=sys.stderr)
    raise
finally:
    if proxy and proxy.process and proxy.process.poll() is None:
        proxy.kill()
    stand_in.shutdown()
    shutil.rmtree(WORK, ignore_errors=True)
