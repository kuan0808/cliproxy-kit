"""Checks install-plugin against stand-ins: a failed copy stops before the proxy is touched, the
proxy is restarted only when asked to be, in place, and its management key never goes to a proxy
named in the environment: python3 scripts/test_install_plugin.py

Nothing of this machine is changed and no proxy is reached: the management API is a local stub
with a made-up key, and bun, go, gofmt, launchctl, brew and systemctl on PATH are stand-ins that
note what they were asked. The build is a stand-in file; the real build is the plugin's own CI."""
import json
import os
import shutil
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import unix_shell

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'install-plugin.sh')
KEY = 'made-up-management-key-' + 'M' * 12
LIBRARY = 'quota-pilot.dll' if unix_shell.WINDOWS else 'quota-pilot.dylib'

tmp = tempfile.mkdtemp()
home = os.path.join(tmp, 'home')
os.makedirs(home)
plugins = os.path.join(tmp, 'plugins')
stamp_file = unix_shell.spelled(os.path.join(tmp, 'stamp'))
calls = unix_shell.spelled(os.path.join(tmp, 'calls'))  # what the stand-ins were asked, one line each

seen = []  # (method, path, Authorization) of each management request
store = {}  # the plugin store's record of quota-pilot in the proxy's config, when it has one


class Management(BaseHTTPRequestHandler):
    def answer(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        seen.append(('GET', self.path, self.headers.get('Authorization')))
        if self.path == '/v8/management/config':
            self.answer({'plugins': {'dir': plugins, 'configs': {'quota-pilot': store}}})
        else:
            stamp = open(stamp_file).read() if os.path.exists(stamp_file) else ''
            self.answer({'plugins': [{'id': 'quota-pilot', 'metadata': {'version': stamp}, 'effective_enabled': True,
                                      'path': os.path.join(plugins, LIBRARY)}]})

    def do_PATCH(self):
        self.rfile.read(int(self.headers.get('Content-Length') or 0))
        seen.append(('PATCH', self.path, self.headers.get('Authorization')))
        self.answer({})

    def do_DELETE(self):
        seen.append(('DELETE', self.path, self.headers.get('Authorization')))
        self.answer({})

    def log_message(self, *args):
        pass


forwarded = []


class Forward(BaseHTTPRequestHandler):
    def forward(self):
        forwarded.append((self.command, self.path, self.headers.get('Authorization')))
        self.send_response(502)
        self.send_header('Content-Length', '0')
        self.end_headers()

    do_GET = do_PATCH = do_DELETE = do_PUT = forward

    def log_message(self, *args):
        pass


servers = [ThreadingHTTPServer(('127.0.0.1', 0), handler) for handler in (Management, Forward)]
for server in servers:
    threading.Thread(target=server.serve_forever, daemon=True).start()
url = f'http://127.0.0.1:{servers[0].server_address[1]}'
forward_url = f'http://127.0.0.1:{servers[1].server_address[1]}'

# The stand-ins. go names a platform and builds a file holding the version it was given.
bin_dir = os.path.join(tmp, 'bin')
os.makedirs(bin_dir)
stubs = {
    'bun': 'exit 0',
    'gofmt': 'exit 0',
    'go': f'''case $1 in
  env) [ "$2" = GOOS ] && echo {'windows' if unix_shell.WINDOWS else 'darwin'} || echo arm64 ;;
  build)
    for arg; do case $prev in -o) out=$arg ;; -ldflags) stamp=${{arg##*=}} ;; esac; prev=$arg; done
    printf 'library' > "$out" && printf '%s' "$stamp" > "{stamp_file}" ;;
esac''',
    # A Homebrew service, as launchctl lists it, running unless LAUNCHCTL_PID says "-"; restarting
    # it is only noted.
    'launchctl': f'''printf 'launchctl %s\\n' "$*" >> "{calls}"
[ "$1" != list ] || printf 'PID\\tStatus\\tLabel\\n%s\\t0\\tsh.brew.cliproxyapi\\n' "${{LAUNCHCTL_PID:-4242}}" ''',
    'brew': f'printf "brew %s\\n" "$*" >> "{calls}"',
    'systemctl': f'printf "systemctl %s\\n" "$*" >> "{calls}"; exit 3',
    'uname': 'echo ' + ('MINGW64_NT-10.0-26100' if unix_shell.WINDOWS else 'Darwin'),
}
for name, body in stubs.items():
    unix_shell.script(os.path.join(bin_dir, name), '#!/bin/sh\n' + body + '\n')


def run(*args, env=None):
    """Runs install-plugin with only the environment given (and PATH, HOME, the key and address)."""
    seen.clear()
    forwarded.clear()
    for path in (calls, stamp_file):
        if os.path.exists(path):
            os.remove(path)
    full = {'PATH': unix_shell.path(bin_dir), **unix_shell.SYSTEM, 'HOME': home, 'CPA_URL': url,
            'CPA_MANAGEMENT_KEY': KEY, 'CPA_PLUGINS_DIR': plugins}
    full.update(env or {})
    p = subprocess.run([unix_shell.BASH, SCRIPT, *args], env=full, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    asked = open(calls).read() if os.path.exists(calls) else ''
    return p.returncode, p.stdout.decode(), p.stderr.decode(), asked


restarted = unix_shell.spelled(os.path.join(tmp, 'restarted'))
restart = {'CPA_RESTART_CMD': f'printf restarted > "{restarted}"'}


def restarts():
    done = os.path.exists(restarted)
    if done:
        os.remove(restarted)
    return done


patched = ('PATCH', '/v8/management/config', 'Bearer ' + KEY)

# A copy that fails stops the install: the plugin is not enabled and the proxy not restarted.
in_the_way = os.path.join(plugins, '.quota-pilot.tmp', LIBRARY)
os.makedirs(in_the_way)
status, out, err, asked = run('--yes', env=restart)
shutil.rmtree(os.path.dirname(in_the_way))
assert status != 0 and 'Could not install' in err and 'Installed' not in out, (status, out, err)
assert patched not in seen and not restarts() and asked == '', (seen, asked)

# Asked with --yes, it installs, enables, restarts and checks; a proxy named in the environment gets
# none of the management calls, key and all.
for name in ('http_proxy', 'ALL_PROXY', 'all_proxy'):
    status, out, err, asked = run('--yes', env={**restart, name: forward_url})
    assert status == 0 and 'is loaded and enabled' in out, (name, status, out, err)
    assert patched in seen and restarts() and forwarded == [], (name, seen, forwarded)
    assert all(auth == 'Bearer ' + KEY for _, _, auth in seen), seen
    assert KEY not in out and KEY not in err, (out, err)

# Without --yes, and nobody at a terminal to ask, it installs and enables but does not restart.
status, out, err, asked = run(env=restart)
assert status == 0 and patched in seen and not restarts(), (status, out, err)
assert 'Restart CLIProxyAPI' in out and '--yes' in out, out

# A restart that fails says so, and how to go on.
status, out, err, asked = run('--yes', env={'CPA_RESTART_CMD': 'exit 3'})
assert status != 0 and 'restart' in err.lower(), (status, out, err)

if unix_shell.WINDOWS:
    # No service of Homebrew or systemd there: it says to restart the proxy.
    status, out, err, asked = run('--yes')
    assert status == 0 and 'Restart CLIProxyAPI now' in out and 'restart' not in asked, (status, out, err, asked)
else:
    # A Homebrew service is restarted in place by launchctl: brew services restart writes its launch
    # file anew.
    status, out, err, asked = run('--yes')
    uid = os.getuid()
    assert status == 0 and f'launchctl kickstart -k gui/{uid}/sh.brew.cliproxyapi' in asked, (status, out, err, asked)
    assert 'brew ' not in asked, asked

    # A Homebrew service launchd holds but that is not running is not started.
    status, out, err, asked = run('--yes', env={'LAUNCHCTL_PID': '-'})
    assert status == 0 and 'kickstart' not in asked and 'Restart CLIProxyAPI now' in out, (status, out, err, asked)

# Without CPA_PLUGINS_DIR it installs where the proxy's config says, C:\... on Windows.
shutil.rmtree(plugins)
status, out, err, asked = run('--yes', env={**restart, 'CPA_PLUGINS_DIR': ''})
assert status == 0 and restarts() and os.path.exists(os.path.join(plugins, LIBRARY)), (status, out, err)

if not unix_shell.WINDOWS:
    # A folder of a Windows computer is none here: refused before anything is written or changed.
    status, out, err, asked = run('--yes', env={**restart, 'CPA_PLUGINS_DIR': 'C:/plugins'})
    assert status == 1 and 'set CPA_PLUGINS_DIR to that folder' in err and 'Installed' not in out, (status, out, err)
    assert [s[:2] for s in seen] == [('GET', '/v8/management/config')] and not restarts() and asked == '', (seen, asked)
    assert not os.path.exists(stamp_file) and not os.path.exists(os.path.join(os.path.dirname(SCRIPT), '..', 'plugin', 'C:'))

# A .curlrc that prints headers or writes a trace is not read: the key shows nowhere.
trace = os.path.join(tmp, 'trace.txt')
with open(os.path.join(home, '.curlrc'), 'w') as f:
    f.write(f'verbose\ntrace-ascii = "{trace}"\n')
status, out, err, asked = run('--yes', env=restart)
os.remove(os.path.join(home, '.curlrc'))
assert status == 0 and restarts() and KEY not in out and KEY not in err, (status, out, err)
assert 'Authorization' not in err and not os.path.exists(trace), err

# When the plugin store's copy was moved aside and the install then fails, the way back it prints
# reaches this machine directly too.
store.update({'enabled': True, 'store': {'version': '0.2.2'}})
status, out, err, asked = run('--yes', env={'CPA_RESTART_CMD': 'exit 3'})
store.clear()
assert status != 0 and "\n  curl -q --noproxy '*' -X PUT -H 'Authorization: Bearer <management key>' --data @" in err, (status, out, err)
assert ('DELETE', '/v8/management/config/plugins/configs/quota-pilot/store', 'Bearer ' + KEY) in seen, seen

# Anything else is a usage error that changes nothing.
status, out, err, asked = run('--bogus', env=restart)
assert status == 2 and seen == [] and not restarts(), (status, out, err, seen)

for server in servers:
    server.shutdown()
shutil.rmtree(tmp)
print('install-plugin: all checks passed')
