"""Checks connect-claude-code against a local stub of the proxy: the client key goes to the proxy on
this machine and never to a proxy named in the environment: python3 scripts/test_connect_claude_code.py

Nothing of this machine is changed and no proxy is reached: Claude Code's settings are written in a
folder of the run's own, the key is made up, and claude on PATH is a stand-in."""
import json
import os
import shutil
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import unix_shell

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'connect-claude-code.sh')
KEY = 'made-up-client-key-' + 'C' * 12

seen = []  # (path, Authorization) of each request the proxy stub got
forwarded = []  # the same, of each request the environment's proxy got


def stub(log, status):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            log.append((self.path, self.headers.get('Authorization')))
            self.send_response(status)
            self.send_header('Content-Length', '2')
            self.end_headers()
            self.wfile.write(b'{}')

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


servers = [stub(seen, 200), stub(forwarded, 502)]
port, forward_port = (s.server_address[1] for s in servers)

tmp = tempfile.mkdtemp()
bin_dir = os.path.join(tmp, 'bin')
os.makedirs(bin_dir)
unix_shell.script(os.path.join(bin_dir, 'claude'), '#!/bin/sh\n[ "$1" != --version ] || echo "2.1.330 (Claude Code)"\n')

for name in ('http_proxy', 'ALL_PROXY', 'all_proxy'):
    for address in (f'http://127.0.0.1:{port}', f'http://localhost:{port}'):
        seen.clear()
        forwarded.clear()
        home = tempfile.mkdtemp(dir=tmp)
        env = {'PATH': unix_shell.path(bin_dir), **unix_shell.SYSTEM, 'HOME': home, name: f'http://127.0.0.1:{forward_port}'}
        p = subprocess.run([unix_shell.BASH, SCRIPT, address], env=env, input=(KEY + '\n').encode(), capture_output=True, timeout=60)
        out, err = p.stdout.decode(), p.stderr.decode()
        assert p.returncode == 0 and 'answers to the key' in out, (name, address, p.returncode, out, err)
        assert forwarded == [], (name, address, forwarded)
        assert [auth for _, auth in seen] == ['Bearer ' + KEY] * 2, (name, address, seen)
        assert KEY not in out and KEY not in err, (out, err)
        with open(os.path.join(home, '.claude', 'settings.json'), encoding='utf-8') as f:
            settings = json.load(f)
        assert settings['env']['ANTHROPIC_BASE_URL'] == address and settings['env']['ANTHROPIC_AUTH_TOKEN'] == KEY, settings['env'].keys()
        assert settings['extraKnownMarketplaces']['cliproxy-kit']['autoUpdate'] is True, settings['extraKnownMarketplaces']

# A .curlrc that prints headers or writes a trace is not read: the key shows nowhere.
home = tempfile.mkdtemp(dir=tmp)
trace = os.path.join(tmp, 'trace.txt')
with open(os.path.join(home, '.curlrc'), 'w') as f:
    f.write(f'verbose\ntrace-ascii = "{trace}"\n')
seen.clear()
env = {'PATH': unix_shell.path(bin_dir), **unix_shell.SYSTEM, 'HOME': home}
p = subprocess.run([unix_shell.BASH, SCRIPT, f'http://127.0.0.1:{port}'], env=env, input=(KEY + '\n').encode(), capture_output=True, timeout=60)
out, err = p.stdout.decode(), p.stderr.decode()
assert p.returncode == 0 and 'answers to the key' in out, (p.returncode, out, err)
assert KEY not in out and KEY not in err and 'Authorization' not in err and not os.path.exists(trace), (out, err)

if unix_shell.WINDOWS:
    # A Git Bash noacl mount ignores umask. Even when the folder grants Guests read access,
    # settings and its backup must be private, including a first install and a key change.
    import windows_access

    home = tempfile.mkdtemp(dir=tmp)
    folder = os.path.join(home, '.claude')
    os.mkdir(folder)
    guests = 'S-1-5-32-546'
    subprocess.run([os.path.join(os.environ['SYSTEMROOT'], 'System32', 'icacls.exe'), folder,
                    '/grant', f'*{guests}:(OI)(CI)R'], check=True, capture_output=True)
    assert guests in windows_access.outsiders([folder])[1][folder]
    for key in (KEY, KEY + '2'):
        p = subprocess.run([unix_shell.BASH, SCRIPT, f'http://127.0.0.1:{port}'], env={**env, 'HOME': home},
                           input=(key + '\n').encode(), capture_output=True, timeout=60)
        assert p.returncode == 0, (p.returncode, p.stderr)
        paths = [os.path.join(folder, name) for name in os.listdir(folder)]
        assert not any(windows_access.outsiders(paths)[1].values()), paths
        with open(os.path.join(folder, 'settings.json'), encoding='utf-8') as f:
            assert json.load(f)['env']['ANTHROPIC_AUTH_TOKEN'] == key
    backup, = [path for path in paths if 'settings.json.bak-' in path]
    with open(backup, encoding='utf-8') as f:
        assert json.load(f)['env']['ANTHROPIC_AUTH_TOKEN'] == KEY

for server in servers:
    server.shutdown()
shutil.rmtree(tmp)
print('connect-claude-code: all checks passed')
