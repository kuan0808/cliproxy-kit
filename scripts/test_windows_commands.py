"""Checks the commands on Windows as a person types them there: the client archive unpacked with the
system's own tar, setup from PowerShell and cmd into a home whose name has a space and an accent,
the link, the Codex entry, a version switch, rollback, doctor and removal; quota-session and
quota-pool through their .cmd starters, their exit codes and text; that no program of the current
folder is run; and in a real console a confirmation, a watch and Ctrl+C:
python scripts/test_windows_commands.py

Nothing of this machine is read or changed: the home is a temporary folder, the keys and accounts
are made up, and the proxy is a local stub. The console needs pywinpty (pip install pywinpty)."""
import contextlib
import ctypes
import hashlib
import importlib.util
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import unix_shell
import windows_access

if os.name != 'nt':
    sys.exit('This checks the commands on Windows.')
HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.realpath(tempfile.mkdtemp(prefix='quota-windows-'))
HOME = os.path.join(WORK, 'Dana Dvořák')
KEY = 'made-up-windows-key-' + 'W' * 10
SYSTEM32 = os.path.join(os.environ['SYSTEMROOT'], 'System32')
POWERSHELL = windows_access.POWERSHELL
RELEASE = os.path.join(HOME, 'Downloads', '0.0.1')
ROOT = os.path.join(HOME, '.local', 'share', 'cliproxy-kit', 'quota-session')
LINK = os.path.join(HOME, '.local', 'bin', 'quota-session.cmd')
CONFIG = os.path.join(HOME, '.codex', 'config.toml')
seen = []
asked = []  # the path and query of each request


class Stub(BaseHTTPRequestHandler):
    on = 'seat-one'
    pool = {'schema_version': 1, 'models': []}  # what a proxy without schema 2 says

    def do_GET(self):
        if self.path.startswith('/release/'):  # the files of a release
            with open(os.path.join(RELEASE, os.path.basename(self.path)), 'rb') as f:
                body = f.read()
            self.send_response(200)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        asked.append(self.path)
        command = self.headers.get('X-Quota-Session-Command')
        seen.append((self.path.split('?')[0].rsplit('/', 1)[1], self.headers.get('Authorization'), self.headers.get('X-Quota-Session'), command))
        body = Stub.pool if self.path.startswith('/v0/resource/plugins/quota-pilot/pool-v2') else {'schema_version': 1, 'models': []}
        if self.path.endswith('/session'):
            now, later = (time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() + s)) for s in (0, 300))
            name = self.headers['X-Quota-Session']
            provider = name.split(':')[0]
            session = {'id': name, 'provider': provider, 'model': 'gpt-demo', 'generation': 1, 'auth_id': Stub.on}
            if provider == 'claude':  # with an account to prefer, or one preferred already
                session['extra_offer'] = {'reason_code': 'conditional', 'targets': ['bbbbbbbbbbbbbbbb']}
            if name == 'claude:preferred':
                session['extra_choice'] = {'status': 'pending', 'account': 'bbbbbbbbbbbbbbbb', 'model': 'gpt-demo', 'expires_at': later}
            body = {'schema_version': 1, 'boot_id': 'boot', 'generated_at': now, 'session': session,
                'pool': {provider: {'credentials': [{'id': 'aaaaaaaaaaaaaaaa', 'label': 'd•••', 'windows': []},
                                                   {'id': 'bbbbbbbbbbbbbbbb', 'label': 'k•••', 'windows': []}]}}}
        body = json.dumps(body).encode()
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


Stub.on = 'aaaaaaaaaaaaaaaa'
server = ThreadingHTTPServer(('127.0.0.1', 0), Stub)
threading.Thread(target=server.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{server.server_address[1]}'
GIT = os.path.dirname(shutil.which('git'))
PYTHON = os.path.dirname(sys.executable)
ENV = {k: v for k, v in os.environ.items() if not re.match(r'(?i)^(HOME|CODEX_|QUOTA_|ANTHROPIC_|XDG_|LANG|LC_|PYTHON|PY_|.*_PROXY$|PATH$|PSMODULEPATH$)', k)}
ENV.update(USERPROFILE=HOME, LANG='en_US.UTF-8', QUOTA_POOL_URL=URL, QUOTA_POOL_KEY=KEY, PATH=os.pathsep.join(
    [os.path.join(HOME, '.local', 'bin'), os.path.join(HOME, 'tools'), PYTHON, GIT, SYSTEM32]))


def run(argv, cwd=None, env=None, **more):
    p = subprocess.run(argv, cwd=cwd or HOME, env={**ENV, **(env or {})}, capture_output=True, encoding='utf-8',
                       errors='replace', timeout=90, stdin=None if 'input' in more else subprocess.DEVNULL, **more)
    return p.returncode, p.stdout, p.stderr


def powershell(line, **more):
    return run([POWERSHELL, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', f'{line}; exit $LASTEXITCODE'], **more)


def cmd(line, **more):
    # cmd /s /c "<line>": exactly the line as typed.
    return run(f'"{SYSTEM32}\\cmd.exe" /d /s /c "{line}"', **more)


def git_bash(line, **more):
    line = 'PATH=$HOME/.local/bin:$PATH; ' + line
    return run([os.path.join(unix_shell.GIT, 'bin', 'bash.exe'), '-lc', line], env={'HOME': HOME, **more.pop('env', {})}, **more)


def guide(has):
    """The PowerShell lines of docs/clients.md that hold this, for the release of this test."""
    with open(os.path.join(HERE, '..', 'docs', 'clients.md'), encoding='utf-8') as f:
        found = [b for b in re.findall(r'```powershell\n(.*?)\n *```', f.read(), re.S) if has in b]
    assert len(found) == 1, (has, found)
    lines = found[0].replace("'windows_amd64'", f"'windows_{arch}'")
    return lines.replace('https://github.com/kuan0808/cliproxy-kit/releases/latest/download', URL + '/release')


def step(what):
    print(what, flush=True)


@contextlib.contextmanager
def deny_reads(path):
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateFileW.restype = ctypes.c_void_p
    handle = kernel.CreateFileW(path, 0x80000000, 6, None, 3, 0, None)
    assert handle not in (None, ctypes.c_void_p(-1).value), ctypes.get_last_error()
    try:
        yield
    finally:
        kernel.CloseHandle(ctypes.c_void_p(handle))


os.makedirs(os.path.join(HOME, 'tools'))
arch = {'arm64': 'arm64'}.get(platform.machine().lower(), 'amd64')
trees = {}
for version in ('0.0.1', '0.0.2'):
    out = os.path.join(HOME, 'Downloads', version)
    subprocess.run([sys.executable, os.path.join(HERE, 'build-client.py'), version, out], check=True, capture_output=True)
    code, said, err = powershell(f'tar -xzf quota-session_windows_{arch}.tar.gz', cwd=out)
    assert code == 0, (said, err)
    trees[version] = os.path.join(out, 'quota-session')

for name in ('quota-pool.sh', 'quota-pool.cmd'):
    shutil.copy(os.path.join(HERE, name), os.path.join(RELEASE, name.removesuffix('.sh')))
with open(os.path.join(RELEASE, 'checksums.txt'), 'w', newline='\n') as f:
    for name in os.listdir(RELEASE):
        if name.endswith('.tar.gz'):
            with open(os.path.join(RELEASE, name), 'rb') as g:
                f.write(f'{hashlib.sha256(g.read()).hexdigest()}  {name}\n')

step('setup installs from PowerShell as docs/clients.md says, with the link and the Codex entry')
with open(os.path.join(HOME, 'tools', 'codex.py'), 'w', encoding='utf-8') as f:
    with open(os.path.join(HERE, 'test_quota_session_setup.py'), encoding='utf-8') as g:
        f.write(re.search(r"FAKE_CODEX = r'''#!PYTHON\n(.*?)'''", g.read(), re.S).group(1))
with open(os.path.join(HOME, 'tools', 'codex.cmd'), 'w') as f:
    f.write('@python "%~dp0codex.py" %*\n')
os.makedirs(os.path.dirname(CONFIG))
mine = b'model = "gpt-demo"\r\n\r\n[tui]\r\ntheme = "dark"\r\n'
with open(CONFIG, 'wb') as f:
    f.write(mine)
ENV['CODEX_HOME'] = os.path.dirname(CONFIG)
working = os.path.join(HOME, 'Downloads', 'a folder with an earlier download')
old = os.path.join(working, 'quota-session')
os.makedirs(old)
with open(os.path.join(old, 'current'), 'w') as f:
    f.write('versions\\0.0.0\n')
with open(os.path.join(working, 'checksums.txt'), 'w') as f:
    f.write('keep this file')
install = guide('install --link')
sums = os.path.join(RELEASE, 'checksums.txt')
with open(sums, 'rb') as f:
    original = f.read()
for wrong in ('0' * 64 + f'  quota-session_windows_{arch}.tar.gz\n', '',
              original.decode().replace('.tar.gz', '-tar-gz')):
    with open(sums, 'w', newline='\n') as f:
        f.write(wrong)
    code, said, err = powershell(install, cwd=working)
    assert code != 0 and 'does not match its checksum' in err and not os.path.exists(ROOT), (code, said, err)
with open(sums, 'wb') as f:
    f.write(original)
code, said, err = powershell(install, cwd=working)
assert code == 0 and 'quota-session 0.0.1 · installed' in said, (code, said, err)
assert os.listdir(old) == ['current'] and open(os.path.join(working, 'checksums.txt')).read() == 'keep this file'
# A folder that others may read, with a config.toml in it that only this user may: so it stays, in what
# setup writes too, before a word is in it.
GUESTS = 'S-1-5-32-546'
user = windows_access.outsiders([CONFIG])[0]
for args in ([os.path.dirname(CONFIG), '/grant', f'*{GUESTS}:(OI)(CI)R'], [CONFIG, '/inheritance:r', '/grant:r', f'*{user}:F']):
    code, said, err = run([os.path.join(SYSTEM32, 'icacls.exe'), *args])
    assert code == 0, (code, said, err)
beside = os.path.join(os.path.dirname(CONFIG), 'beside.txt')
open(beside, 'w').close()
assert windows_access.outsiders([beside, CONFIG])[1] == {beside: {GUESTS}, CONFIG: set()}
code, said, err = run([os.path.join(SYSTEM32, 'icacls.exe'), beside, '/inheritance:r', '/grant:r', f'*{user}:F', '/deny', f'*{GUESTS}:R'])
assert code == 0 and windows_access.outsiders([beside])[1] == {beside: set()}, (code, said, err)
os.remove(beside)
codex_line = guide('install --codex').strip()
code, said, err = powershell(codex_line)
assert code == 0 and 'Added Codex footer to' in said, (code, said, err)
assert windows_access.outsiders([CONFIG])[1][CONFIG] == set(), 'the entry opened config.toml to others'
code, said, err = powershell(codex_line.replace('install', 'remove'))
assert code == 0 and open(CONFIG, 'rb').read() == mine and os.path.exists(ROOT), (code, said, err)
assert windows_access.outsiders([CONFIG])[1][CONFIG] == set(), 'the removal opened config.toml to others'
spec = importlib.util.spec_from_file_location('qs_setup', os.path.join(HERE, 'quota-session-setup.py'))
qs_setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qs_setup)
places, real_fdopen, real_access, looks = qs_setup.Places(ENV), os.fdopen, qs_setup.same_access, []


def look():
    copies = [os.path.join(places.codex_home, n) for n in os.listdir(places.codex_home) if n.startswith('.config.toml.')]
    looks.extend(windows_access.outsiders(copies)[1].values())


def watched(*args, **more):
    look()  # the copy as it was made
    f = real_fdopen(*args, **more)
    write = f.write

    def first_words(text):
        look()
        return write(text)
    f.write = first_words
    return f


with mock.patch.object(os, 'fdopen', watched):
    qs_setup.write_config(places, mine.decode())
assert looks == [set(), set()] and open(CONFIG, 'rb').read() == mine, looks
# Whom the user let read config.toml may read the new one; and one that was not there is the user's alone.
code, said, err = run([os.path.join(SYSTEM32, 'icacls.exe'), CONFIG, '/grant', f'*{GUESTS}:R'])
qs_setup.write_config(places, mine.decode())
assert code == 0 and windows_access.outsiders([CONFIG])[1][CONFIG] == {GUESTS}, (code, said, err)
qs_setup.write_config(places, None)
qs_setup.write_config(places, mine.decode())
assert windows_access.outsiders([CONFIG])[1][CONFIG] == set() and open(CONFIG, 'rb').read() == mine
with mock.patch.object(qs_setup, 'same_access', lambda path, tmp: False):
    try:
        qs_setup.write_config(places, 'model = "other"\n')
        raise AssertionError('a config.toml whose access list could not be kept was replaced')
    except qs_setup.Fail:
        pass
assert open(CONFIG, 'rb').read() == mine and os.listdir(places.codex_home) == ['config.toml'], os.listdir(places.codex_home)

step('setup keeps the selected version when a starter is busy')
upgrade = os.path.join(trees['0.0.2'], 'setup.cmd')
for starter in (places.exe, places.setup):
    with open(starter, 'rb'):
        code, said, err = run([upgrade, 'install'])
    assert code == 3 and os.path.basename(starter) in err and 'Traceback' not in err, (code, said, err)
    assert run([places.exe, '--version'])[1].strip() == 'quota-session 0.0.1'
    assert not any('.new-' in name for name in os.listdir(ROOT)), os.listdir(ROOT)

step('a busy or read-only config.toml leaves the upgrade in use and no copy beside the original')
for version in ('0.0.2', '0.0.1'):
    setup = os.path.join(trees[version], 'setup.cmd')
    if version == '0.0.2':
        with open(CONFIG, 'rb'):
            code, said, err = run([setup, 'install', '--codex'])
    else:
        os.chmod(CONFIG, 0o400)
        try:
            code, said, err = run([setup, 'install', '--codex'])
            assert not os.stat(CONFIG).st_mode & 0o200
        finally:
            os.chmod(CONFIG, 0o600)
    assert code == 1 and 'Traceback' not in err and 'config.toml' in said and 'doctor' in said, (code, said, err)
    assert f'quota-session {version} · installed' in said and 'remove --codex' not in said, said
    assert run([places.exe, '--version'])[1].strip() == f'quota-session {version}'
    assert open(CONFIG, 'rb').read() == mine and os.listdir(places.codex_home) == ['config.toml']

code, said, err = powershell(codex_line)
assert code == 0 and 'Added Codex footer to' in said, (code, said, err)
assert os.path.exists(LINK) and KEY not in open(CONFIG, encoding='utf-8').read()
command = json.loads('"' + re.search(r'command = "(.*)"', open(CONFIG, encoding='utf-8').read()).group(1) + '"')
assert command == os.path.join(ROOT, 'quota-session.cmd') and os.path.exists(command), command
shown = [line for line in said.splitlines() if line.startswith("& '") and line.endswith('doctor')]
assert shown, said  # the line it gives to copy runs as it is
code, said, err = powershell(shown[0])
assert code == 0 and 'Healthy.' in said, (code, said, err)

step('a download or an archive that fails stops the lines of docs/clients.md')
archive = os.path.join(RELEASE, f'quota-session_windows_{arch}.tar.gz')
kept = {name: open(name, 'rb').read() for name in (archive, sums)}
for gone in (archive, sums):
    os.remove(gone)
    code, said, err = powershell(install, cwd=working)
    assert code != 0 and 'was not downloaded' in err and 'installed' not in said, (gone, code, said, err)
    with open(gone, 'wb') as f:
        f.write(kept[gone])
with open(archive, 'wb') as f:
    f.write(kept[archive][:200])
with open(sums, 'w', newline='\n') as f:
    f.write(f'{hashlib.sha256(kept[archive][:200]).hexdigest()}  {os.path.basename(archive)}\n')
code, said, err = powershell(install, cwd=working)
assert code != 0 and 'was not unpacked' in err and 'installed' not in said, (code, said, err)
for name, body in kept.items():
    with open(name, 'wb') as f:
        f.write(body)


def check_starters(env):
    for starter, program in ((os.path.join(trees['0.0.1'], 'setup.cmd'), 'setup'), (places.setup, 'setup'),
                             (places.exe, 'quota-session'), (LINK, 'quota-session')):
        code, said, err = run([starter, '--version'], env=env)
        assert (code, said.strip()) == (0, f'{program} 0.0.1'), (starter, code, said, err)


step('both starters run their archive programs with only a forwarding python.bat on PATH')
shims = os.path.join(WORK, 'Python shims')
os.makedirs(shims)
with open(os.path.join(shims, 'python.bat'), 'w') as f:
    f.write('@"%REAL_PYTHON%" %*\n')
check_starters({'PATH': shims, 'REAL_PYTHON': sys.executable})

launcher = shutil.which('py.exe')
if launcher:
    step('both starters keep the Python checked by py.exe despite a decoy python3.exe on PATH')
    decoy = os.path.join(WORK, 'Python decoy')
    os.makedirs(decoy)
    shutil.copy(os.path.join(SYSTEM32, 'where.exe'), os.path.join(decoy, 'python3.exe'))
    check_starters({'PATH': os.pathsep.join([decoy, os.path.dirname(launcher)])})
else:
    step('NOT CHECKED: py.exe is missing from PATH')

step('quota-session runs from PowerShell, cmd and as Codex starts it')
for shell in (powershell, cmd):
    code, said, err = shell('quota-session --version')
    assert (code, said.strip()) == (0, 'quota-session 0.0.1'), (shell, code, said, err)
    code, said, err = shell('quota-session show --session codex:demo')
    assert code == 0 and 'd•••' in said and 'gpt-demo' in said and seen[-1] == ('session', f'Bearer {KEY}', 'codex:demo', None), (code, said, err, seen[-1:])
    code, said, err = shell('quota-session show --session nonsense')
    assert code == 2 and not said and 'claude:<session id>' in err, (shell, code, said, err)
    code, said, err = shell('quota-session switch bbbbbbbbbbbbbbbb --session codex:demo')
    assert code == 2 and seen[-1][3] is None, (code, said, err)  # not at a terminal: nothing is asked or sent
# Each command it shows, copied as it is, is read whole: it stops only as this is no terminal.
for name, verb in (('codex:demo', 'switch'), ('claude:demo', 'prefer'), ('claude:preferred', 'cancel-preference')):
    code, said, err = run([command, 'show', '--session', name])
    copied = re.findall(rf'quota-session\S* {verb} .*', said)
    assert code == 0 and len(copied) == 1, (name, code, said, err)
    for shell in (powershell, cmd, git_bash):
        code, said, err = shell(copied[0])
        assert code == 2 and 'Confirmation requires a terminal' in err, (shell, copied, code, said, err)
code, said, err = run([command, 'statusline'], input='{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n')
assert code == 0 and json.loads(said)['result']['tools'][0]['name'] == 'statusline' and '\r' not in said, (code, said, err)

step('only the archive programs run, with no fallback to a namesake in another folder')
active = os.path.join(ROOT, 'versions', '0.0.1')
for rel, other, starter in [('setup', 'bin/setup', 'setup.cmd'), ('bin/quota-session', 'quota-session', 'quota-session.cmd')]:
    program, decoy = os.path.join(active, rel), os.path.join(active, other)
    with open(decoy, 'w') as f:
        f.write('print("decoy")\n')
    os.rename(program, program + '.away')
    try:
        code, said, err = run([os.path.join(ROOT, starter), '--version'])
        assert code != 0 and 'decoy' not in said, (starter, code, said, err)
    finally:
        os.rename(program + '.away', program)
        os.remove(decoy)

step('another quota-session first on PATH, and Codex as a .bat, are found as cmd finds them')
other = os.path.join(WORK, 'other')
os.makedirs(other)
first = {'PATH': other + os.pathsep + ENV['PATH']}
for ext in ('.bat', '.exe'):  # cmd takes .exe before .bat, and .bat before .cmd
    name = os.path.join(other, 'quota-session' + ext)
    if ext == '.exe':
        shutil.copy(os.path.join(SYSTEM32, 'whoami.exe'), name)
    else:
        with open(name, 'w') as f:
            f.write('@echo the other one\n')
        with open(os.path.join(other, 'quota-session.cmd'), 'w') as f:
            f.write('@echo not this one\n')
        assert cmd('quota-session', env=first)[1].strip() == 'the other one'
    code, said, err = run([os.path.join(ROOT, 'setup.cmd'), 'doctor'], env=first)
    said = ' '.join(said.split())  # it wraps its lines
    assert code == 1 and 'Another quota-session comes first' in said and f'quota-session{ext}. Remove it' in said, (ext, code, said, err)
shutil.rmtree(other)
os.makedirs(other)
shutil.copy(os.path.join(HOME, 'tools', 'codex.py'), other)
shutil.copy(os.path.join(HOME, 'tools', 'codex.cmd'), os.path.join(other, 'codex.bat'))
bat = {'PATH': os.pathsep.join([other, os.path.dirname(LINK), PYTHON, GIT, SYSTEM32])}
with open(CONFIG, encoding='utf-8', newline='') as f:
    entry = f.read()
for verb, want in (('remove', mine.decode()), ('install', entry)):
    code, said, err = run([os.path.join(ROOT, 'setup.cmd'), verb, '--codex'], env=bat)
    with open(CONFIG, encoding='utf-8', newline='') as f:
        assert code == 0 and f.read() == want, (verb, code, said, err)

step('an edited Codex command stays even with the marker intact and no Codex on PATH')
edited = entry.replace(json.dumps(command, ensure_ascii=False), json.dumps(r'D:\Tools\custom.cmd'))
assert edited != entry
with open(CONFIG, 'wb') as f:
    f.write(edited.encode())
without_codex = {'PATH': os.pathsep.join([os.path.dirname(LINK), PYTHON, SYSTEM32])}
for args, env, expected in [(['remove', '--codex'], without_codex, 0), (['install', '--codex'], {}, 1)]:
    code, said, err = run([places.setup, *args], env=env)
    assert code == expected and open(CONFIG, 'rb').read() == edited.encode(), (args, code, said, err)
with open(os.path.join(other, 'quota-session.cmd'), 'w') as f:
    f.write('@echo another copy\n')
for name in (LINK, 'quota-session.cmd', 'quota-session'):
    via_link = entry.replace(json.dumps(command, ensure_ascii=False), json.dumps(name, ensure_ascii=False))
    with open(CONFIG, 'wb') as f:
        f.write(via_link.encode())
    for env in (without_codex, {}):
        for flags in ([], ['--link'], ['--link', '--codex']):
            code, said, err = run([places.setup, 'remove', *flags], env=env)
            assert code == 1 and open(CONFIG, 'rb').read() == via_link.encode(), (name, flags, code, said, err)
            assert os.path.isfile(LINK) and os.path.isfile(command)
    if name != LINK:
        code, said, err = run([places.setup, 'remove', '--codex'], env=first)
        assert code == 0 and open(CONFIG, 'rb').read() == via_link.encode(), (name, code, said, err)

step('a link open for deletion but not reading stops removal before any Codex edit')
using_link = entry.replace(json.dumps(command, ensure_ascii=False), json.dumps(LINK, ensure_ascii=False)).encode()
assert using_link != entry.encode()
for config, version in ((mine, '0.0.2'), (using_link, '0.0.1'), (entry.encode(), '0.0.1')):
    with open(CONFIG, 'wb') as f:
        f.write(config)
    with deny_reads(LINK):
        code, said, err = run([os.path.join(trees[version], 'setup.cmd'), 'install', '--link'])
        assert code == 1 and 'Cannot read' in said and 'quota-session.cmd' in said and 'doctor' in said, (code, said, err)
        assert f'quota-session {version} · installed' in said and 'Traceback' not in err, (said, err)
        checks = [['doctor'], ['remove'], ['remove', '--link'], ['remove', '--link', '--codex']]
        if config == using_link:
            checks.append(['remove', '--codex'])
        for args in checks:
            code, said, err = run([places.setup, *args])
            assert code == 3 and 'Cannot read' in err and 'quota-session.cmd' in err and 'Traceback' not in err, (args, code, said, err)
            assert open(CONFIG, 'rb').read() == config, args
    assert run([LINK, '--version'])[1].strip() == f'quota-session {version}'

step('a sharing violation during repair leaves the active version usable')
active_program = os.path.join(active, 'bin', 'quota-session')
with open(active_program, 'rb') as f:
    original_program = f.read()
damaged = original_program + b'\n# repair marker\n'
with open(active_program, 'wb') as f:
    f.write(damaged)
repair = r'''
import os, runpy, sys

script, active, mode = sys.argv[1:]
original = os.stat(active)
blocked = False

def sharing_violation(event, args):
    global blocked
    if event != 'os.rename' or (mode == 'brief' and blocked):
        return
    if mode == 'aside' and args[0] == active:
        raise PermissionError(13, 'simulated sharing violation', active)
    if args[1] != active:
        return
    if os.path.samestat(original, os.stat(args[0])):
        return
    if blocked and mode == 'interrupt':
        raise KeyboardInterrupt
    blocked = True
    raise PermissionError(13, 'simulated sharing violation', active)

sys.addaudithook(sharing_violation)
sys.argv[:] = [script, 'install']
runpy.run_path(script, run_name='__main__')
'''
for mode, want in [('aside', 3), ('lasting', 3), ('interrupt', 130), ('brief', 0)]:
    code, said, err = run([sys.executable, '-c', repair, os.path.join(trees['0.0.1'], 'setup'), active, mode])
    assert code == want and 'Traceback' not in err, (mode, code, said, err)
    assert run([command, '--version'])[1].strip() == 'quota-session 0.0.1'
    with open(active_program, 'rb') as f:
        assert f.read() == (original_program if mode == 'brief' else damaged), mode

step('a second version, the way back and a repair')
code, said, err = cmd('quota-session\\setup.cmd install', cwd=os.path.dirname(trees['0.0.2']))
assert code == 0 and 'Previous version · 0.0.1' in said, (code, said, err)
assert run([command, '--version'])[1].strip() == 'quota-session 0.0.2'
with deny_reads(places.current):
    code, said, err = run([os.path.join(trees['0.0.1'], 'setup.cmd'), 'install'])
    assert code == 3 and 'current' in err and 'Traceback' not in err, (code, said, err)
assert run([command, '--version'])[1].strip() == 'quota-session 0.0.2'
# Holding current without delete sharing defeats every replacement attempt. Both
# rollback and an upgrade must leave the pair intact, including the way back.
with open(os.path.join(ROOT, 'current'), 'rb') as held:
    for path, verb in ((ROOT, 'rollback'), (trees['0.0.1'], 'install')):
        code, said, err = run([os.path.join(path, 'setup.cmd'), verb])
        assert code == 3 and 'Traceback' not in err, (verb, code, said, err)
assert run([command, '--version'])[1].strip() == 'quota-session 0.0.2'
code, said, err = run([os.path.join(ROOT, 'setup.cmd'), 'rollback'])
assert code == 0 and run([command, '--version'])[1].strip() == 'quota-session 0.0.1', (code, said, err)
with open(os.path.join(ROOT, 'versions', '0.0.2', 'bin', 'quota-session'), 'a') as f:
    f.write('# changed\n')
code, said, err = run([os.path.join(ROOT, 'setup.cmd'), 'rollback'])
assert code == 3 and 'differ' in err and run([command, '--version'])[1].strip() == 'quota-session 0.0.1', (code, said, err)
both = [subprocess.Popen([os.path.join(trees[v], 'setup.cmd'), 'install'], env=ENV, cwd=HOME, stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT) for v in trees]
ended = [(p.communicate(timeout=90)[0], p.returncode) for p in both]
assert [c for _, c in ended] == [0, 0], ended  # two at once take turns
code, said, err = run([os.path.join(ROOT, 'setup.cmd'), 'doctor'])
assert code == 0, (code, said, err)

step('quota-pool runs from PowerShell and cmd through its starter, and in Git Bash by itself')
tools = os.path.join(HOME, '.local', 'bin')
code, said, err = powershell(guide('quota-pool.cmd') + '\nquota-pool --help')
assert code == 0 and 'Usage' in said and sorted(os.listdir(tools)) == ['quota-pool', 'quota-pool.cmd', 'quota-session.cmd'], (code, said, err, os.listdir(tools))
was = {name: open(os.path.join(tools, name), 'rb').read() for name in ('quota-pool', 'quota-pool.cmd')}
for gone in was:  # a file that does not come leaves both as they were
    for name in was:
        with open(os.path.join(RELEASE, name), 'ab') as f:
            f.write(b'\n')
    os.rename(os.path.join(RELEASE, gone), os.path.join(RELEASE, 'away'))
    code, said, err = powershell(guide('quota-pool.cmd'))
    os.rename(os.path.join(RELEASE, 'away'), os.path.join(RELEASE, gone))
    assert code != 0 and f'{gone} was not downloaded' in err, (gone, code, said, err)
    assert {name: open(os.path.join(tools, name), 'rb').read() for name in was} == was, gone
    for name in os.listdir(tools):
        if name.endswith('.new'):
            os.remove(os.path.join(tools, name))
gits = [os.path.join(unix_shell.GIT, *at, 'git.exe') for at in (('cmd',), ('bin',), ('mingw64', 'bin'), ('clangarm64', 'bin'))]
gits = [git for git in gits if os.path.exists(git)]
assert len(gits) > 1 and all(unix_shell.git_folder(git) == unix_shell.GIT for git in gits), gits
with open(os.path.join(HERE, '..', 'skills', 'quota-pool', 'SKILL.md'), encoding='utf-8') as f:
    examples = dict.fromkeys(re.findall(r'`(quota-pool --(?!help)[^`]+)`', f.read()))
# The skill asks about the weekly floor, the 30-day floor and one owned session.
expected = {
    ('pool', ('claude-opus-5-5',), (), ('25',), None),
    ('pool-v2', ('gpt-6.3-astra',), ('30d',), ('25',), None),
    ('session', (), (), (), 'claude:example-id'),
}
for shell in (powershell, cmd, git_bash):
    code, said, err = shell('quota-pool --model claude-opus-5-5')
    assert code == 0 and json.loads(said) == {'schema_version': 1, 'models': []}, (code, said, err)
    assert seen[-1][:2] == ('pool', f'Bearer {KEY}'), seen[-1]
    requests = set()
    for line in examples:
        start = len(asked)
        code, said, err = shell(line)
        assert code in (0, 3) and 'schema' in said.lower() and len(asked) == start + 1, (line, code, said, err)
        url = urllib.parse.urlsplit(asked[-1])
        query = urllib.parse.parse_qs(url.query, keep_blank_values=True)
        route = url.path.removeprefix('/v0/resource/plugins/quota-pilot/')
        requests.add((route, *(tuple(query.get(k, ())) for k in ('model', 'window', 'floor')), seen[-1][2]))
    assert requests == expected, (shell, requests)
    code, said, err = shell('quota-pool --floor 15')
    assert code == 2 and not said and err.startswith('quota-pool: '), (code, said, err)
    # The stub's answer is of schema 1: Python was found and read it.
    code, said, err = shell('quota-pool --schema-version 2 --model m --window 7d')
    assert code == 3 and json.loads(said)['code'] == 'POOL_SCHEMA_UNSUPPORTED', (code, said, err)
# A python3 that only opens the Microsoft Store is passed over.
store = os.path.join(WORK, 'store')
os.makedirs(store)
unix_shell.script(os.path.join(store, 'python3'), '#!/bin/sh\nexit 9\n')
code, said, err = cmd('quota-pool --schema-version 2 --model m --window 7d', env={'PATH': store + os.pathsep + ENV['PATH']})
assert code == 3 and json.loads(said)['code'] == 'POOL_SCHEMA_UNSUPPORTED', (code, said, err)
assert json.loads(said)['help'].endswith('7d · No valid reading for this window. Do not use the weekly pool instead.'), said
Stub.pool = {'schema_version': 2, 'window': '7d', 'floor': None, 'accounts': [], 'errors': [], 'models': [
    {'model': 'm', 'providers': [], 'windows': [], 'choices': [], 'rows': [], 'window_status': None, 'verdict': None,
     'unmeasured_because': None, 'at_or_above_floor': None, 'read': 0, 'accounts': 0, 'best_left': None}]}
for shell in (powershell, cmd, git_bash):
    for first in ('', store + os.pathsep):
        code, said, err = shell('quota-pool --schema-version 2 --model m --window 7d', env={'PATH': first + ENV['PATH']})
        assert code == 0 and json.loads(said) == Stub.pool, (shell, first, code, said, err)
# Windows gives a new process its ProgramFiles out of ProgramW6432.
none = {'PATH': SYSTEM32, 'PROGRAMFILES': WORK, 'PROGRAMW6432': WORK, 'LOCALAPPDATA': WORK, 'CLAUDE_CODE_GIT_BASH_PATH': ''}
code, said, err = run([os.path.join(tools, 'quota-pool.cmd')], env=none)
assert code == 3 and json.loads(said)['code'] == 'NO_GIT_BASH', (code, said, err, cmd('set P', env=none))
code, said, err = run([command, '--version'], env=none)
assert code == 3 and 'needs Python 3.9 or newer' in err, (code, said, err)

step('no program of the current folder is run')
trap = os.path.join(WORK, 'a cloned repository')
os.makedirs(trap)
for name in ('py', 'python', 'python3', 'git', 'bash', 'where', 'codex', 'curl', 'cls'):
    for ext in ('.bat', '.cmd'):
        with open(os.path.join(trap, name + ext), 'w') as f:
            f.write(f'@echo {name} >> "%~dp0ran.txt"\n')
    shutil.copy(os.path.join(SYSTEM32, 'whoami.exe'), os.path.join(trap, name + '.exe'))
assert run([command, '--version'], cwd=trap)[1].startswith('quota-session 0.0.')  # of the last to install
code, said, err = run([command, 'show', '--session', 'codex:demo'], cwd=trap, env={'QUOTA_SESSION_PROJECT': '1'})
assert code == 0 and 'd•••' in said, (code, said, err)
code, said, err = run([os.path.join(ROOT, 'setup.cmd'), 'doctor'], cwd=trap)
assert code == 0 and 'Healthy.' in said, (code, said, err)
code, said, err = run([os.path.join(tools, 'quota-pool.cmd')], cwd=trap)
assert code == 0 and json.loads(said)['models'] == [], (code, said, err)
assert not os.path.exists(os.path.join(trap, 'ran.txt')), open(os.path.join(trap, 'ran.txt')).read()

try:
    import winpty
except ImportError as e:
    winpty = None
    print(f'NOT CHECKED in a console: {e}')
if winpty:
    step('in a console: a confirmation, a watch, and Ctrl+C')
    console = winpty.PtyProcess.spawn([POWERSHELL, '-NoProfile', '-NoLogo'], cwd=HOME, env=ENV, dimensions=(40, 120))
    screen = []

    def reader():
        while True:
            try:
                screen.append(console.read(4096))
            except (EOFError, OSError):
                return
    threading.Thread(target=reader, daemon=True).start()

    def text(start=0):
        return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07', '', ''.join(screen)[start:])

    def wait_for(pattern, start=0):
        end = time.time() + 40
        while time.time() < end:
            if re.search(pattern, text(start)):
                return
            time.sleep(0.1)
        raise AssertionError((pattern, text(start)))

    def typed(line):
        at = len(''.join(screen))
        console.write(line + '\r\n')
        return at
    wait_for(r'PS .*>')
    shown = run([command, 'show', '--session', 'codex:demo'])[1]
    at = typed(re.search(r'quota-session\S* switch .*', shown).group())
    wait_for(r'k•••.*\[y/N\]', at)
    typed('n')
    wait_for(r'\[y/N\][\s\S]*PS .*>', at)
    assert not any(s[3] for s in seen), seen
    for program in ('quota-session watch --session codex:demo',):
        at = typed(program)
        wait_for(r'gpt-demo', at)
        console.write('\x03')
        wait_for(r'gpt-demo[\s\S]*PS .*>', at)
        assert 'Terminate batch job' not in text(at) and 'Traceback' not in text(at), text(at)
    typed('exit')

step('setup takes out what is its own and nothing else')
with open(CONFIG, 'rb') as held:
    code, said, err = run([places.setup, 'remove'])
    assert code == 3 and 'config.toml' in err and 'Traceback' not in err, (code, said, err)
    assert held.read() == entry.encode() and os.listdir(places.codex_home) == ['config.toml']
assert os.path.exists(LINK) and os.path.exists(command)
with open(LINK, 'rb'):
    code, said, err = run([places.setup, 'remove', '--link'])
    assert code == 3 and 'quota-session.cmd' in err and 'Traceback' not in err, (code, said, err)
code, said, err = powershell("& '" + os.path.join(ROOT, 'setup.cmd') + "' remove")
assert code == 0, (code, said, err)
assert not os.path.exists(ROOT) and not os.path.exists(LINK) and open(CONFIG, 'rb').read() == mine, (os.listdir(tools), open(CONFIG, 'rb').read())
assert sorted(os.listdir(tools)) == ['quota-pool', 'quota-pool.cmd'], os.listdir(tools)
with open(LINK, 'w') as f:
    f.write('mine\n')
code, said, err = run([os.path.join(trees['0.0.1'], 'setup.cmd'), 'install', '--link'])
assert code == 1 and open(LINK).read() == 'mine\n', (code, said, err)

step('an install and a removal at once take turns, link and Codex entry included: the end is one or the other, whole')
os.remove(LINK)
whole = ['install', '--link', '--codex']
for _ in range(5):
    both = [subprocess.Popen([os.path.join(trees['0.0.1'], 'setup.cmd'), *args], env=ENV, cwd=HOME, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT) for args in (['remove'], whole, ['remove'], whole)]
    ended = [(p.communicate(timeout=90)[0], p.returncode) for p in both]
    assert [c for _, c in ended] == [0] * 4, ended
    code, said, err = run([os.path.join(trees['0.0.1'], 'setup.cmd'), 'doctor'])
    there = os.path.exists(ROOT), os.path.exists(LINK), open(CONFIG, 'rb').read() != mine
    assert (code == 0 and 'Healthy.' in said and there == (True,) * 3) or \
        (code == 1 and 'is not installed here' in said and there == (False,) * 3), (code, said, err, there)
code, said, err = run([os.path.join(trees['0.0.1'], 'setup.cmd'), 'remove'])
data = os.path.join(HOME, '.local', 'share')
assert code == 0 and os.listdir(data) == [], (code, said, err, os.listdir(data))

step('setup reports partial removal and the archive can finish it once the file is closed')
assert run([upgrade, *whole])[0] == 0
with open(places.exe, 'rb'):
    code, said, err = run([upgrade, 'remove'])
    assert code == 1 and 'Removal incomplete' in err and 'Traceback' not in err, (code, said, err)
    assert os.path.exists(places.exe) and not os.path.exists(LINK) and open(CONFIG, 'rb').read() == mine
assert run([upgrade, 'remove'])[0] == 0 and os.listdir(data) == []

server.shutdown()
shutil.rmtree(WORK, ignore_errors=True)
print('the commands on Windows: all checks passed')
