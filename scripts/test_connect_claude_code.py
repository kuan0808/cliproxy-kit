"""Checks connect-claude-code against a local stub of the proxy: the client key goes to the proxy on
this machine and never to a proxy named in the environment: python3 scripts/test_connect_claude_code.py

Nothing of this machine is changed and no proxy is reached: Claude Code's settings are written in a
folder of the run's own, the key is made up, and claude on PATH is a stand-in."""
import os
import shutil
import stat
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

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
with open(os.path.join(bin_dir, 'claude'), 'w') as f:
    f.write('#!/bin/sh\n[ "$1" != --version ] || echo "2.1.330 (Claude Code)"\n')
os.chmod(os.path.join(bin_dir, 'claude'), stat.S_IRWXU)

for name in ('http_proxy', 'ALL_PROXY', 'all_proxy'):
    for address in (f'http://127.0.0.1:{port}', f'http://localhost:{port}'):
        seen.clear()
        forwarded.clear()
        home = tempfile.mkdtemp(dir=tmp)
        env = {'PATH': bin_dir + os.pathsep + os.environ['PATH'], 'HOME': home, name: f'http://127.0.0.1:{forward_port}'}
        p = subprocess.run(['bash', SCRIPT, address], env=env, input=(KEY + '\n').encode(), capture_output=True, timeout=60)
        out, err = p.stdout.decode(), p.stderr.decode()
        assert p.returncode == 0 and 'answers to the key' in out, (name, address, p.returncode, out, err)
        assert forwarded == [], (name, address, forwarded)
        assert [auth for _, auth in seen] == ['Bearer ' + KEY] * 2, (name, address, seen)
        assert KEY not in out and KEY not in err, (out, err)

# A .curlrc that prints headers or writes a trace is not read: the key shows nowhere.
home = tempfile.mkdtemp(dir=tmp)
trace = os.path.join(tmp, 'trace.txt')
with open(os.path.join(home, '.curlrc'), 'w') as f:
    f.write(f'verbose\ntrace-ascii = "{trace}"\n')
seen.clear()
env = {'PATH': bin_dir + os.pathsep + os.environ['PATH'], 'HOME': home}
p = subprocess.run(['bash', SCRIPT, f'http://127.0.0.1:{port}'], env=env, input=(KEY + '\n').encode(), capture_output=True, timeout=60)
out, err = p.stdout.decode(), p.stderr.decode()
assert p.returncode == 0 and 'answers to the key' in out, (p.returncode, out, err)
assert KEY not in out and KEY not in err and 'Authorization' not in err and not os.path.exists(trace), (out, err)

for server in servers:
    server.shutdown()
shutil.rmtree(tmp)
print('connect-claude-code: all checks passed')
