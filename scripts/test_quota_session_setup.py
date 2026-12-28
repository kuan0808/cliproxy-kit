"""Checks quota-session's client archives and their setup in throwaway homes: reproducible archives
with a manifest, install with the link only when asked, PATH and name checks, a version switch
that an interruption leaves on the old version, rollback, the Codex entry added and taken out only
while it is setup's (checked by a stand-in codex that reads config.toml as Codex does), no key
written anywhere, removal of setup's files alone, and a bundle without transfer, confirmation or
dismissal commands:
python3 scripts/test_quota_session_setup.py

Nothing of this machine is read or changed: HOME, XDG_DATA_HOME and CODEX_HOME are temporary
directories, PATH names only them and the system's own tools, and the proxy is a local stub."""
import importlib.util
import json
import os
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
BUILD = os.path.join(HERE, 'build-client.py')
WORK = tempfile.mkdtemp(prefix='quota-session-setup-')
KEY = 'made-up-setup-key-' + 'S' * 10
failures = []
checked = [0]


def check(cond, what):
    checked[0] += 1
    if not cond:
        failures.append(what)
        print('FAIL', what)


spec = importlib.util.spec_from_file_location('qs_setup', os.path.join(HERE, 'quota-session-setup.py'))
qs_setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qs_setup)
PLATFORM = qs_setup.this_platform()


def archive(version):
    """The archive of `version` for this machine, unpacked; its folder."""
    out = os.path.join(WORK, 'dist', version)
    if not os.path.isdir(out):
        subprocess.run([sys.executable, BUILD, version, out], check=True, capture_output=True)
        with tarfile.open(os.path.join(out, f"quota-session_{PLATFORM.replace('-', '_')}.tar.gz")) as tar:
            tar.extractall(os.path.join(out, 'x'), **({'filter': 'data'} if hasattr(tarfile, 'data_filter') else {}))
    return os.path.join(out, 'x', 'quota-session')


def home(name):
    """A throwaway home with the system's tools and this Python on PATH, after ~/.local/bin."""
    h = os.path.join(WORK, name)
    os.makedirs(os.path.join(h, 'tools'))
    os.symlink(sys.executable, os.path.join(h, 'tools', 'python3'))
    env = {'HOME': h, 'XDG_DATA_HOME': os.path.join(h, 'data'), 'CODEX_HOME': os.path.join(h, 'codex'),
           'PATH': os.pathsep.join([os.path.join(h, '.local', 'bin'), os.path.join(h, 'tools'), '/usr/bin', '/bin'])}
    return h, env


def run(exe, *args, env):
    for k in ('HOME', 'XDG_DATA_HOME', 'CODEX_HOME'):
        assert env[k].startswith(WORK), f'{k} is not a throwaway directory'
    out = subprocess.run([exe, *args], capture_output=True, text=True, env=env, timeout=60)
    return out.returncode, ' '.join((out.stdout + out.stderr).split())  # setup wraps its lines at 78 columns


def setup_in(h):
    return os.path.join(h, 'data', 'cliproxy-kit', 'quota-session', 'current', 'setup')


# A stand-in for codex mcp get: it reads config.toml with Python's TOML reader and answers in the
# shape Codex CLI 0.177.3 does (codex-rs/cli/src/mcp_cmd.rs, run_get and transport_json).
FAKE_CODEX = r'''#!PYTHON
import json, os, sys, tomllib
if sys.argv[1:3] != ['mcp', 'get'] or sys.argv[4:] != ['--json']:
    sys.exit(2)
if not os.path.isdir(os.environ['CODEX_HOME']):  # as Codex refuses a CODEX_HOME that does not exist
    sys.exit('Error: failed to resolve CODEX_HOME')
path = os.path.join(os.environ['CODEX_HOME'], 'config.toml')
try:
    with open(path, 'rb') as f:
        config = tomllib.load(f)
except FileNotFoundError:
    config = {}
except tomllib.TOMLDecodeError as e:
    sys.exit(f'Error: failed to load configuration: {e}')
server = config.get('mcp_servers', {}).get(sys.argv[3])
if server is None:
    sys.exit(f"Error: No MCP server named '{sys.argv[3]}' found.")
print(json.dumps({'name': sys.argv[3], 'transport': {'type': 'stdio', 'command': server.get('command'),
      'args': server.get('args', []), 'env': server.get('env'), 'env_vars': server.get('env_vars', []),
      'cwd': server.get('cwd')}}))
'''
try:
    import tomllib
    HAVE_TOML = True
except ImportError:
    HAVE_TOML = False


def with_codex(h):
    path = os.path.join(h, 'tools', 'codex')
    with open(path, 'w') as f:
        f.write(FAKE_CODEX.replace('PYTHON', sys.executable))
    os.chmod(path, 0o755)


# Archives: one per platform, the same bytes from the same input, and a manifest naming each file.
d1, d2 = os.path.join(WORK, 'r1'), os.path.join(WORK, 'r2')
lines = subprocess.run([sys.executable, BUILD, '0.5.0', d1], check=True, capture_output=True, text=True).stdout.split('\n')
subprocess.run([sys.executable, BUILD, '0.5.0', d2], check=True, capture_output=True)
names = sorted(os.listdir(d1))
check(names == [f'quota-session_{p}.tar.gz' for p in ('darwin_amd64', 'darwin_arm64', 'linux_amd64', 'linux_arm64', 'windows_amd64', 'windows_arm64')], f'archives: {names}')
check(all(open(os.path.join(d1, n), 'rb').read() == open(os.path.join(d2, n), 'rb').read() for n in names), 'the build is not reproducible')
check(len([ln for ln in lines if ln.strip()]) == 6 and all(ln.split()[1] in names for ln in lines if ln.strip()), f'checksum lines: {lines}')
for name in names:
    with tarfile.open(os.path.join(d1, name)) as tar:
        inside = {m.name.removeprefix('quota-session/') for m in tar if m.isfile()}
        check(inside == {'bin/quota-session', 'setup', 'manifest.json'} | ({'setup.cmd'} if 'windows' in name else set()), f'{name} holds {inside}')
        if 'windows' in name:  # cmd.exe needs its own line ends, whatever this checkout has
            starter = tar.extractfile('quota-session/setup.cmd').read()
            check(0 < starter.count(b'\n') == starter.count(b'\r\n'), f'line ends of setup.cmd in {name}')
tree = archive('0.5.0')
manifest = json.load(open(os.path.join(tree, 'manifest.json')))
check(manifest['platform'] == PLATFORM and manifest['version'] == '0.5.0' and set(manifest['files']) == {'bin/quota-session', 'setup'}, f'manifest: {manifest}')
check(manifest['commands'] == ['show', 'watch', 'switch', 'identify', 'prefer', 'cancel-preference', 'statusline'], f'commands: {manifest["commands"]}')

# A manifest names the archive's files, and for Windows setup.cmd beside them: no other name with a dot.
for plat, extra, fits in (('windows-amd64', ['setup.cmd'], True), ('windows-arm64', ['setup.cmd'], True),
                          ('windows-amd64', [], False), ('windows-amd64', ['setup.cmd', 'setup.bat'], False),
                          ('windows-amd64', ['setup.cmd', 'quota-session.cmd'], False), ('windows-amd64', ['setup.cmd', '..'], False),
                          ('darwin-arm64', [], True), ('darwin-arm64', ['setup.cmd'], False), ('linux-amd64', ['setup.cmd'], False)):
    named = tempfile.mkdtemp(dir=WORK)
    with open(os.path.join(named, 'manifest.json'), 'w') as f:
        json.dump(dict(manifest, platform=plat, files=dict(manifest['files'], **{name: '0' * 64 for name in extra})), f)
    try:
        taken = qs_setup.read_manifest(named)['platform'] == plat
    except qs_setup.Fail:
        taken = False
    check(taken == fits, f'a manifest for {plat} with {extra} was {"taken" if taken else "refused"}')

# The bundle: no transfer, confirmation or dismissal command, and its status line only reads.
h, env = home('bundle')
exe = os.path.join(tree, 'bin', 'quota-session')
code, out = run(exe, '--help', env=env)
for verb in ('use', 'back', 'dismiss', 'transfer', 'approve', 'confirm'):
    check(f'quota-session {verb}' not in out, f'help offers {verb}')
    c, o = run(exe, verb, '--session', 'codex:t1', env=env)
    check(c == 2 and 'show, watch, switch, identify, prefer, cancel-preference and statusline' in o, f'{verb} is not refused: {c} {o!r}')
code, out = run(exe, '--version', env=env)
check(code == 0 and out.strip() == 'quota-session 0.5.0', f'version from the archive: {out!r}')
listing = subprocess.run([exe, 'statusline'], input='{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n', capture_output=True, text=True, env=env, timeout=30)
tools = json.loads(listing.stdout)['result']['tools']
check([t['name'] for t in tools] == ['statusline'] and tools[0]['annotations']['readOnlyHint'], f'statusline tools: {tools}')

for locale, label, footer, undo in [
        ('en', 'Check', 'Remove the status line', 'Remove quota-session'),
        ('zh_TW.UTF-8', '檢查', '移除狀態列', '移除 quota-session'),
        ('zh_CN', '检查', '移除状态栏', '移除 quota-session'),
        ('ru_RU', 'Проверить', 'Удалить строку состояния', 'Удалить quota-session')]:
    h, env = home('local ' + locale)
    env['LANG'] = locale
    args = [os.path.join(tree, 'setup'), 'install']
    if HAVE_TOML:
        with_codex(h)
        args.append('--codex')
    lines = subprocess.run(args, env=env, capture_output=True, text=True, check=True, timeout=60).stdout.splitlines()
    labels = [label, *([footer] if HAVE_TOML else []), undo]
    commands = [lines[lines.index(said)+1] for said in labels]
    expected = [['doctor'], *([['remove', '--codex']] if HAVE_TOML else []), ['remove']]
    assert [shlex.split(line) for line in commands] == [[setup_in(h), *args] for args in expected], lines
    for line, args in zip(commands, expected):
        result = subprocess.run(['sh', '-c', line], env=env, capture_output=True, text=True, timeout=60)
        check(result.returncode == 0, f'{line}: {result.stdout} {result.stderr}')
        if args == ['remove', '--codex']:
            config = os.path.join(env['CODEX_HOME'], 'config.toml')
            if os.path.exists(config):
                with open(config, 'rb') as f:
                    check('quota-pilot' not in tomllib.load(f).get('mcp_servers', {}), 'footer still registered')
    check(not os.path.exists(setup_in(h)), f'installed setup still present after {undo}')

# A damaged archive or another platform's changes nothing.
h, env = home('damaged')
bad = os.path.join(WORK, 'bad')
shutil.copytree(tree, bad)
with open(os.path.join(bad, 'bin', 'quota-session'), 'a') as f:
    f.write('# changed\n')
code, out = run(os.path.join(bad, 'setup'), 'install', env=env)
check(code == 3 and 'bin/quota-session differ' in out and not os.path.exists(os.path.join(h, 'data')), f'damaged: {code} {out!r}')
other = os.path.join(WORK, 'other')
shutil.copytree(tree, other)
m = dict(manifest, platform='plan9-mips')
json.dump(m, open(os.path.join(other, 'manifest.json'), 'w'))
code, out = run(os.path.join(other, 'setup'), 'install', env=env)
check(code == 3 and 'this archive is for plan9-mips' in out and not os.path.exists(os.path.join(h, 'data')), f'platform: {code} {out!r}')

# Install: the versioned tree and its current link; ~/.local/bin only with --link.
h, env = home('install')
code, out = run(os.path.join(tree, 'setup'), 'install', env=env)
root = os.path.join(h, 'data', 'cliproxy-kit', 'quota-session')
check(code == 0 and os.readlink(os.path.join(root, 'current')) == 'versions/0.5.0', f'install: {code} {out!r}')
check(not os.path.lexists(os.path.join(h, '.local', 'bin', 'quota-session')) and 'install --link' not in out, f'linked without --link: {out!r}')
check('doctor' in out and 'remove' in out and '<thread' not in out and 'install --codex' not in out, f'no status line steps: {out!r}')
code, out = run(setup_in(h), 'install', '--link', env=env)
link = os.path.join(h, '.local', 'bin', 'quota-session')
check(code == 0 and os.readlink(link) == os.path.join(root, 'current', 'bin', 'quota-session'), f'link: {code} {out!r}')
code, out = run('quota-session', '--version', env=env)
check(code == 0 and out.strip() == 'quota-session 0.5.0', f'found on PATH: {code} {out!r}')
code, out = run(setup_in(h), 'doctor', env=env)
check(code == 0 and out.rstrip().endswith('Healthy.') and 'found first on PATH' in out, f'doctor: {code} {out!r}')

# PATH without ~/.local/bin, and another quota-session first on PATH: said, with the fix.
lean = dict(env, PATH=os.pathsep.join([os.path.join(h, 'tools'), '/usr/bin', '/bin']))
code, out = run(setup_in(h), 'install', '--link', env=lean)
check(code == 0 and 'is not on your PATH: add export PATH="$HOME/.local/bin:$PATH"' in out, f'PATH: {out!r}')
code, out = run(setup_in(h), 'doctor', env=lean)
check(code == 1 and 'not on your PATH' in out, f'doctor PATH: {code} {out!r}')
shadow = os.path.join(h, 'shadow')
os.makedirs(shadow)
with open(os.path.join(shadow, 'quota-session'), 'w') as f:
    f.write('#!/bin/sh\necho other\n')
os.chmod(os.path.join(shadow, 'quota-session'), 0o755)
code, out = run(setup_in(h), 'install', '--link', env=dict(env, PATH=shadow + os.pathsep + env['PATH']))
check('Another quota-session comes first on your PATH: ~/shadow/quota-session' in out, f'shadow: {out!r}')

# A name taken by something setup did not add stays, whether a file or another link.
for kind in ('file', 'link'):
    h, env = home(f'taken-{kind}')
    os.makedirs(os.path.join(h, '.local', 'bin'))
    link = os.path.join(h, '.local', 'bin', 'quota-session')
    if kind == 'file':
        with open(link, 'w') as f:
            f.write('mine\n')
    else:
        os.symlink('/usr/bin/true', link)
    code, out = run(os.path.join(tree, 'setup'), 'install', '--link', env=env)
    check(code == 1 and "is not setup's" in out and 'so it is left as it is' in out, f'{kind} taken: {code} {out!r}')
    check((open(link).read() == 'mine\n') if kind == 'file' else os.readlink(link) == '/usr/bin/true', f'{kind} replaced')
    code, out = run(setup_in(h), 'remove', env=env)
    check(code == 0 and os.path.lexists(link) and 'is not setup\'s, so it stays' in out, f'{kind} removed: {code} {out!r}')

# Upgrade, an interrupted upgrade, rollback, a downgrade by an older archive, and pruning.
h, env = home('versions')
places = qs_setup.Places(env)
run(os.path.join(archive('0.5.0'), 'setup'), 'install', '--link', env=env)
real_copy = shutil.copyfile
calls = {'n': 0}


def interrupted_copy(src, dst):
    calls['n'] += 1
    if calls['n'] == 2:
        raise KeyboardInterrupt  # as a Ctrl-C between the archive's two files
    return real_copy(src, dst)


qs_setup.shutil.copyfile = interrupted_copy
try:
    qs_setup.install(archive('0.5.1'), places, False, False)
    check(False, 'the interrupted install went on')
except KeyboardInterrupt:
    pass
qs_setup.shutil.copyfile = real_copy
code, out = run('quota-session', '--version', env=env)
check(out.strip() == 'quota-session 0.5.0' and not os.path.isdir(os.path.join(places.versions, '0.5.1')), f'interrupted copy changed the version: {out!r}')
real_runs = qs_setup.runs
qs_setup.runs = lambda *a: (_ for _ in ()).throw(KeyboardInterrupt())  # after the copy, before the switch
try:
    qs_setup.install(archive('0.5.1'), places, False, False)
except KeyboardInterrupt:
    pass
qs_setup.runs = real_runs
code, out = run('quota-session', '--version', env=env)
check(out.strip() == 'quota-session 0.5.0', f'interrupted switch changed the version: {out!r}')
code, out = run(setup_in(h), 'doctor', env=env)
check(code == 0 and '0.5.0' in out, f'doctor after interruption: {code} {out!r}')
code, out = run(os.path.join(archive('0.5.1'), 'setup'), 'install', env=env)
check(code == 0 and 'Previous version · 0.5.0' in out, f'upgrade: {code} {out!r}')
check(sorted(n for n in os.listdir(places.versions)) == ['0.5.0', '0.5.1'], f'left behind: {os.listdir(places.versions)}')
check(run('quota-session', '--version', env=env)[1].strip() == 'quota-session 0.5.1', 'upgrade not in use')
code, out = run(setup_in(h), 'rollback', env=env)
check(code == 0 and run('quota-session', '--version', env=env)[1].strip() == 'quota-session 0.5.0', f'rollback: {code} {out!r}')
check(os.readlink(places.previous) == 'versions/0.5.1', 'rollback lost the version before')
code, out = run(os.path.join(archive('0.5.2'), 'setup'), 'install', env=env)
check(sorted(os.listdir(places.versions)) == ['0.5.0', '0.5.2'], f'pruning: {os.listdir(places.versions)}')
code, out = run(os.path.join(archive('0.4.9'), 'setup'), 'install', env=env)
check(code == 0 and run('quota-session', '--version', env=env)[1].strip() == 'quota-session 0.4.9'
      and os.readlink(places.previous) == 'versions/0.5.2', f'downgrade: {code} {out!r}')
with open(os.path.join(places.versions, '0.4.9', 'bin', 'quota-session'), 'a') as f:
    f.write('# changed\n')
code, out = run(setup_in(h), 'doctor', env=env)
check(code == 1 and 'changed: bin/quota-session' in out, f'doctor misses a damaged copy: {code} {out!r}')
code, out = run(os.path.join(archive('0.4.9'), 'setup'), 'install', env=env)
check(code == 0 and run(setup_in(h), 'doctor', env=env)[0] == 0, f'reinstall repairs: {code} {out!r}')

# The Codex entry: added beside other settings, read back by codex, no key; refused on a name
# taken; a stale one repaired; taken out leaving the file as it was.
if not HAVE_TOML:
    print('skip: the Codex entry checks need Python 3.11 or newer (tomllib)')
else:
    def server_entry(path):
        with open(path, 'rb') as file:
            return tomllib.load(file)['mcp_servers']['quota-pilot']

    def expected_entry(home):
        return {'command': os.path.join(home, 'data', 'cliproxy-kit', 'quota-session', 'current', 'bin', 'quota-session'),
                'args': ['statusline'], 'env_vars': ['QUOTA_POOL_URL', 'QUOTA_POOL_KEY', 'ALLOW_HTTP']}

    h, env = home('codex')
    os.makedirs(env['CODEX_HOME'])
    config = os.path.join(env['CODEX_HOME'], 'config.toml')
    mine = 'model = "made-up"\n\n[mcp_servers.other]\ncommand = "echo"\n# my comment\n'
    with open(config, 'w') as f:
        f.write(mine)
    os.chmod(config, 0o640)
    code, out = run(os.path.join(tree, 'setup'), 'install', '--codex', env=dict(env, QUOTA_POOL_KEY=KEY))
    check(code == 1 and 'Codex is not on PATH' in out and open(config).read() == mine, f'no codex: {code} {out!r}')
    with_codex(h)
    code, out = run(setup_in(h), 'install', '--codex', env=dict(env, QUOTA_POOL_KEY=KEY))
    text = open(config).read()
    exe = os.path.join(h, 'data', 'cliproxy-kit', 'quota-session', 'current', 'bin', 'quota-session')
    check(code == 0 and text.startswith(mine) and server_entry(config) == expected_entry(h)
          and KEY not in text, f'register: {code} {out!r} {text!r}')
    check(os.stat(config).st_mode & 0o777 == 0o640, 'config mode changed')
    check('/experimental' in out and '/statusline' in out and 'QUOTA_POOL_KEY' in out and
          'show --session' in out and KEY not in out, f'Codex steps after register: {out!r}')
    with open(config, 'a') as f:
        f.write('\n[tui]\nstatus_line_provider = { server = "quota-pilot", tool = "statusline" }\n')
    code, out = run(setup_in(h), 'install', env=env)
    check('/statusline' not in out, f'Codex steps once picked: {out!r}')
    with open(config, 'w') as f:
        f.write(text)
    code, out = run(setup_in(h), 'install', '--codex', env=env)
    check(code == 0 and 'already in' in out and open(config).read() == text, f'register twice: {code} {out!r}')
    code, out = run(setup_in(h), 'doctor', env=env)
    check(code == 0 and 'codex registered' in out, f'doctor codex: {code} {out!r}')
    # Stale: the entry names a copy that is gone.
    with open(config, 'w') as f:
        f.write(text.replace(exe, '/gone/bin/quota-session'))
    code, out = run(setup_in(h), 'doctor', env=env)
    check(code == 1 and 'stale: it names /gone/bin/quota-session' in out, f'stale: {code} {out!r}')
    code, out = run(setup_in(h), 'install', '--codex', env=env)
    check(code == 0 and open(config).read() == text, f'stale repaired: {code} {open(config).read()!r}')
    # Changed after setup added it: a key added to the entry keeps it in place.
    with open(config, 'a') as f:
        f.write('startup_timeout_sec = 20\n')
    code, out = run(setup_in(h), 'remove', '--codex', env=env)
    check(server_entry(config) == dict(expected_entry(h), startup_timeout_sec=20) and 'stays' in out, f'changed entry removed: {code} {out!r}')
    with open(config, 'w') as f:
        f.write(text)
    code, out = run(setup_in(h), 'remove', '--codex', env=env)
    check(code == 0 and open(config).read() == mine, f'unregister: {code} {open(config).read()!r}')
    # Codex failing to read the file once the entry is out puts the file back as it was.
    with open(config, 'w') as f:
        f.write(text)
    codex = os.path.join(h, 'tools', 'codex')
    os.rename(codex, codex + '-real')
    with open(codex, 'w') as f:
        f.write(f'#!/bin/sh\ngrep -q "^\\[mcp_servers.quota-pilot\\]" "$CODEX_HOME/config.toml" || '
                f'{{ echo "Error: failed to load configuration" >&2; exit 1; }}\nexec {codex}-real "$@"\n')
    os.chmod(codex, 0o755)
    code, out = run(setup_in(h), 'remove', '--codex', env=env)
    check(code == 1 and open(config).read() == text and 'put back as it was' in out, f'unreadable after cut: {code} {out!r}')
    os.replace(codex + '-real', codex)
    # An entry changed by hand that still runs the installed copy keeps that copy, with Codex or without,
    # whether the change is a key or a subtable.
    for yours in (text + 'env = { QUOTA_POOL_URL = "http://127.0.0.1:8317" }\n',
                  text + '\n[mcp_servers.quota-pilot.env]\nQUOTA_POOL_URL = "http://127.0.0.1:8317"\n'):
        with open(config, 'w') as f:
            f.write(yours)
        code, out = run(setup_in(h), 'doctor', env=env)
        check("not setup's, and it runs" in out, f'doctor on a changed entry: {code} {out!r}')
        for with_tool in (True, False):
            if not with_tool:
                os.rename(codex, codex + '-off')
            code, out = run(setup_in(h), 'remove', env=env)
            check(code == 1 and open(config).read() == yours and os.path.exists(exe) and 'codex mcp remove quota-pilot' in out,
                  f'remove under a changed entry (codex on PATH: {with_tool}): {code} {out!r}')
        os.rename(codex + '-off', codex)
    # A name taken by an entry setup did not add stays, and so does the file.
    theirs = mine + '\n[mcp_servers.quota-pilot]\ncommand = "python3"\nargs = ["-u", "/clone/scripts/quota-session.py", "statusline"]\n'
    with open(config, 'w') as f:
        f.write(theirs)
    code, out = run(setup_in(h), 'install', '--codex', env=env)
    check(code == 1 and "that is not setup's" in out and open(config).read() == theirs, f'taken name: {code} {out!r}')
    code, out = run(setup_in(h), 'remove', env=env)
    check(code == 0 and open(config).read() == theirs and 'not the one setup added' in out, f'remove keeps theirs: {code} {out!r}')
    # A config.toml that is a link (a dotfiles copy) stays a link; an unreadable one is not touched.
    h, env = home('codex-link')
    with_codex(h)
    os.makedirs(env['CODEX_HOME'])
    real = os.path.join(h, 'dotfiles.toml')
    with open(real, 'w') as f:
        f.write(mine)
    os.symlink(real, os.path.join(env['CODEX_HOME'], 'config.toml'))
    code, out = run(os.path.join(tree, 'setup'), 'install', '--codex', env=env)
    check(code == 0 and os.path.islink(os.path.join(env['CODEX_HOME'], 'config.toml')) and server_entry(real) == expected_entry(h), f'linked config: {code} {out!r}')
    code, out = run(setup_in(h), 'remove', env=env)
    check(code == 0 and open(real).read() == mine and not os.path.exists(os.path.join(h, 'data', 'cliproxy-kit')), f'remove all: {code} {out!r}')
    h, env = home('codex-broken')
    with_codex(h)
    os.makedirs(env['CODEX_HOME'])
    broken = f'model = "x"\nmcp_servers = {{ k = "{KEY}" }}\n['
    with open(os.path.join(env['CODEX_HOME'], 'config.toml'), 'w') as f:
        f.write(broken)
    code, out = run(os.path.join(tree, 'setup'), 'install', '--codex', env=env)
    check(code == 1 and KEY not in out and 'No status line entry was added: Codex cannot read' in out and open(os.path.join(env['CODEX_HOME'], 'config.toml')).read() == broken, f'broken config: {code} {out!r}')
    # A config Codex cannot read stops removal only while it names the installed copy.
    exe = os.path.join(h, 'data', 'cliproxy-kit', 'quota-session', 'current', 'bin', 'quota-session')
    naming = f'[mcp_servers.quota-pilot]\ncommand = "{exe}"\n' + broken
    with open(os.path.join(env['CODEX_HOME'], 'config.toml'), 'w') as f:
        f.write(naming)
    code, out = run(setup_in(h), 'remove', env=env)
    check(code == 1 and os.path.exists(exe) and 'codex mcp remove quota-pilot' in out, f'unreadable config naming the copy: {code} {out!r}')
    with open(os.path.join(env['CODEX_HOME'], 'config.toml'), 'w') as f:
        f.write(broken)
    code, out = run(setup_in(h), 'remove', env=env)
    check(code == 0 and not os.path.exists(os.path.join(h, 'data', 'cliproxy-kit')) and open(os.path.join(env['CODEX_HOME'], 'config.toml')).read() == broken,
          f'remove beside an unreadable config: {code} {out!r}')
    # No config yet: one with the entry alone, removed again entirely.
    h, env = home('codex-new')
    with_codex(h)
    code, out = run(os.path.join(tree, 'setup'), 'install', '--codex', '--link', env=env)
    config = os.path.join(env['CODEX_HOME'], 'config.toml')
    check(run('quota-session', '--version', env=env) == (0, 'quota-session 0.5.0'), f'new command: {out!r}')
    check(code == 0 and server_entry(config) == expected_entry(h) and os.stat(config).st_mode & 0o777 == 0o600, f'new config: {code} {out!r}')
    code, out = run(setup_in(h), 'remove', '--codex', env=env)
    check(code == 0 and open(config).read() == '', f'new config removed: {open(config).read()!r}')


# Removal takes setup's link, tree and the switch stamp, and nothing else.
h, env = home('remove')
os.makedirs(os.path.join(h, '.local', 'bin'))
with open(os.path.join(h, '.local', 'bin', 'neighbour'), 'w') as f:
    f.write('stays\n')
os.makedirs(os.path.join(h, '.cache', 'cliproxy-kit'))
for name in ('session-switched', 'band-file'):
    open(os.path.join(h, '.cache', 'cliproxy-kit', name), 'w').close()
run(os.path.join(tree, 'setup'), 'install', '--link', env=env)
code, out = run(setup_in(h), 'remove', env=env)
check(code == 0 and not os.path.lexists(os.path.join(h, '.local', 'bin', 'quota-session'))
      and not os.path.exists(os.path.join(h, 'data', 'cliproxy-kit')), f'remove: {code} {out!r}')
check(os.listdir(os.path.join(h, '.local', 'bin')) == ['neighbour'] and os.listdir(os.path.join(h, '.cache', 'cliproxy-kit')) == ['band-file'], 'removed too much')
code, out = run(os.path.join(tree, 'setup'), 'doctor', env=env)
check(code == 1 and 'not installed here' in out, f'doctor after removal: {code} {out!r}')

# doctor asks the proxy nothing.
seen = []


class SessionFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        seen.append((self.path, self.headers.get('X-Quota-Session'), self.headers.get('X-Quota-Session-Command')))
        body = json.dumps({'schema_version': 1, 'boot_id': 'test', 'session': {
            'id': 'codex:demo', 'provider': 'codex', 'model': 'gpt-demo', 'generation': 1, 'auth_id': 'seat'},
            'pool': {'codex': {'credentials': [{'id': 'seat', 'label': 'demo seat', 'windows': []}]}}}).encode()
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), SessionFixture)
threading.Thread(target=server.serve_forever, daemon=True).start()
proxy = dict(env, QUOTA_POOL_URL=f'http://127.0.0.1:{server.server_address[1]}', QUOTA_POOL_KEY=KEY)
run(os.path.join(tree, 'setup'), 'install', '--link', env=proxy)
code, out = run(setup_in(h), 'doctor', env=proxy)
check(code == 0 and seen == [], f'doctor asked the proxy: {seen}')
code, out = run('quota-session', 'show', '--session', 'codex:demo', env=proxy)
check(code == 0 and 'demo seat' in out and 'gpt-demo' in out and
      seen == [('/v0/resource/plugins/quota-pilot/session', 'codex:demo', None)], f'linked live read: {code} {out!r} {seen}')
server.shutdown()

shutil.rmtree(WORK, ignore_errors=True)
if failures:
    sys.exit(f'{len(failures)} failed')
print(f'ok: {checked[0]} checks')
