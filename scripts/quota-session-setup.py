#!/usr/bin/env python3
"""setup: installs, checks and removes quota-session from its release archive, as the file `setup`
at the archive's root. It owns one versioned tree in the user's data folder; the link in
~/.local/bin and the Codex status line entry are added only when asked, and taken out only while
they are still the ones it added. Run setup --help for the details."""
import contextlib
import hashlib
import json
import os
import platform
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time

WINDOWS = os.name == 'nt'
if WINDOWS:
    import ctypes
    import locale
    import msvcrt
else:
    import fcntl
TEXT = {'encoding': 'utf-8', 'errors': 'replace'} if WINDOWS else {'text': True}  # what another program prints

USAGE = """\
Usage: setup install [--link] [--codex]   install the quota-session of this archive and use it
       setup rollback                     use the version used before again
       setup doctor                       check the installed copy, its link and its Codex entry
       setup remove [--link] [--codex]    remove what setup added: everything, or only the link
                                          or only the Codex entry
       setup --version

  install   copies this archive's files, checked against its manifest, into
            $XDG_DATA_HOME/cliproxy-kit/quota-session/<version> (else ~/.local/share/..), then
            switches the current version to it in one step. The version used before stays, for
            rollback; older ones are removed. Installing the current version again repairs it.
  --link    also link ~/.local/bin/quota-session to the current version, unless that name is
            taken by something setup did not add
  --codex   also add the Quota Pilot status line server to Codex's config.toml as
            [mcp_servers.quota-pilot], at this copy's absolute path, passing QUOTA_POOL_URL,
            QUOTA_POOL_KEY and ALLOW_HTTP by name: no value is written. Needs codex on PATH,
            which checks the entry.
  Windows   the tree is ~/.local/share/cliproxy-kit/quota-session, the link is the small file
            ~/.local/bin/quota-session.cmd, and both start with the Python 3.9 or newer they find.
  doctor    reads only files on this machine and asks the proxy nothing.
  remove    takes out the link and the Codex entry only while they are the ones setup added,
            then the versioned tree. Your other Codex settings and files stay as they are.

Exit 0: done. 1: done, but something was left for you (setup says what). 2: a usage error.
3: nothing was changed (a damaged archive, another platform, a file that could not be written).
"""

NAME = 'quota-session'
SERVER = 'quota-pilot'  # the MCP server name Codex lists, and the name /statusline shows
ENV_VARS = ('QUOTA_POOL_URL', 'QUOTA_POOL_KEY', 'ALLOW_HTTP')
VERSION = re.compile(r'^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$')
FILE = re.compile(r'^[A-Za-z0-9_-]+(/[A-Za-z0-9_.-]+)*$')
EXECUTABLES = ('setup', 'bin/quota-session')
# Windows runs no file by its #! line and gives symlinks to administrators alone. There a starter
# finds Python and the version in use: this file of the archive, installed under the name of each
# program it starts. The first line of current names the active folder, the second the way back. The link
# is a file that runs the installed starter.
STARTER = 'setup.cmd'
LINK = ('@rem Added by quota-session setup, which takes it out: setup remove --link\n'
        '@"%~dp0..\\share\\cliproxy-kit\\quota-session\\quota-session.cmd" %*\n')
MARK = '# Added by quota-session setup, which takes it out: setup remove --codex'
ENTRY = re.compile((r'(?m)^' + re.escape(MARK) + r'\n\[mcp_servers\.quota-pilot\]\ncommand = "((?:[^"\\]|\\.)*)"\n'
                    r'args = \["statusline"\]\nenv_vars = \["QUOTA_POOL_URL", "QUOTA_POOL_KEY", "ALLOW_HTTP"\]\n')
                   .replace(r'\n', r'\r?\n'))  # an editor may have given the file Windows line ends
NO_SERVER = f"No MCP server named '{SERVER}' found."


class Fail(Exception):
    """A failure to say on stderr, with the exit code it ends with."""

    def __init__(self, text, code=3):
        super().__init__(text)
        self.code = code


class Raw(str):
    """A command or a path to copy whole: printed as it is, never wrapped."""


def say(lines, file=None):
    """Print lines, the words wrapped at spaces within the terminal's width (78 columns at most), a
    continuation under the line's own text (after its indent, a row's label or a step's number)."""
    width = max(40, min(78, shutil.get_terminal_size((80, 24)).columns - 1))
    out = []
    for item in lines:
        for line in [item] if isinstance(item, Raw) else str(item).split('\n'):
            m = re.match(r'^(\s*)(\d+\. |[a-z ]*?\S\s{2,}(?=\S))?', line) if line.startswith(' ') else None
            indent = len(m.group(0)) if m else 0
            out.append(line if isinstance(item, Raw) or not line else textwrap.fill(
                line, width, subsequent_indent=' ' * indent, break_long_words=False, break_on_hyphens=False))
    print('\n'.join(out), file=file or sys.stdout)


def tilde(path, home):
    return '~' + path[len(home):] if path == home or path.startswith(home + os.sep) else path


class Places:
    """Where setup keeps its files, from HOME, XDG_DATA_HOME and CODEX_HOME; on Windows from the
    user's folder and CODEX_HOME."""

    def __init__(self, env):
        self.home = os.path.abspath(env.get('USERPROFILE' if WINDOWS else 'HOME') or os.path.expanduser('~'))
        data = '' if WINDOWS else env.get('XDG_DATA_HOME', '')
        data = data if os.path.isabs(data) else os.path.join(self.home, '.local', 'share')
        self.root = os.path.join(data, 'cliproxy-kit', NAME)
        self.versions = os.path.join(self.root, 'versions')
        self.current = os.path.join(self.root, 'current')
        self.previous = os.path.join(self.root, 'previous')
        # Windows deletes no file that is open, so there the lock is beside the folders remove deletes.
        self.lock = os.path.join(data, f'cliproxy-kit-{NAME}.lock') if WINDOWS else os.path.join(self.root, '.lock')
        # The one path every link and the Codex entry name: a version switch never touches them.
        self.exe = os.path.join(self.root, NAME + '.cmd') if WINDOWS else os.path.join(self.current, 'bin', NAME)
        self.setup = os.path.join(self.root, STARTER) if WINDOWS else os.path.join(self.current, 'setup')
        self.bin_dir = os.path.join(self.home, '.local', 'bin')
        self.link = os.path.join(self.bin_dir, NAME + ('.cmd' if WINDOWS else ''))
        codex_home = env.get('CODEX_HOME', '')
        self.codex_home = codex_home if os.path.isabs(codex_home) else os.path.join(self.home, '.codex')
        self.codex_config = os.path.join(self.codex_home, 'config.toml')
        self.stamp = os.path.join(self.home, '.cache', 'cliproxy-kit', 'session-switched')
        self.env = env

    def show(self, path):
        return tilde(path, self.home)


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def read_manifest(tree):
    """The manifest of a tree: its version, platform and each file's SHA-256."""
    try:
        with open(os.path.join(tree, 'manifest.json'), encoding='utf-8') as f:
            m = json.load(f)
    except (OSError, ValueError):
        raise Fail(f'{tree} has no readable manifest.json: download the archive again')
    if not isinstance(m, dict):
        raise Fail(f'{tree}/manifest.json is not a quota-session manifest: download the archive again')
    files = m.get('files')
    needed = EXECUTABLES + ((STARTER,) if m.get('platform') in ('windows-amd64', 'windows-arm64') else ())
    if (m.get('name') != NAME or not VERSION.match(str(m.get('version'))) or not isinstance(m.get('platform'), str)
            or not isinstance(files, dict) or not all((FILE.match(p) or p in needed) and re.match(r'^[0-9a-f]{64}$', str(h))
                                                      for p, h in files.items())
            or not all(p in files for p in needed)):
        raise Fail(f'{tree}/manifest.json is not a quota-session manifest: download the archive again')
    return m


def mismatched(tree, manifest):
    """The files of a tree that are missing or differ from its manifest."""
    bad = []
    for rel, want in sorted(manifest['files'].items()):
        path = os.path.join(tree, rel)
        try:
            if os.path.islink(path) or sha256(path) != want:
                bad.append(rel)
        except OSError:
            bad.append(rel)
    return bad


def this_platform():
    system = {'darwin': 'darwin', 'linux': 'linux', 'win': 'windows'}.get(sys.platform.rstrip('0123456789'), sys.platform)
    machine = platform.machine().lower()
    return f"{system}-{ {'aarch64': 'arm64', 'arm64': 'arm64', 'x86_64': 'amd64', 'amd64': 'amd64'}.get(machine, machine)}"


def runs(exe, env):
    """What exe --version prints, run as Codex and a shell run it: by its own #! line, or by the
    starter; a version's own file has none on Windows, so there this Python runs it."""
    argv = [sys.executable, exe] if WINDOWS and not exe.endswith('.cmd') else [exe]
    try:
        out = subprocess.run([*argv, '--version'], capture_output=True, **TEXT, timeout=30, env=env,
                             stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError) as e:
        return None, f'it did not start ({type(e).__name__}): it needs python3 3.9 or newer on PATH'
    if out.returncode != 0 or not out.stdout.startswith(NAME + ' '):
        return None, f'it exited {out.returncode}: it needs python3 3.9 or newer on PATH'
    return out.stdout.strip(), None


def target(link):
    try:
        return os.readlink(link)
    except OSError:
        return None


def linked(places):
    """Where the link in ~/.local/bin points; on Windows only setup's own file points anywhere."""
    if not WINDOWS:
        return target(places.link)
    try:
        with open(places.link, encoding='utf-8') as f:
            return places.exe if f.read() == LINK else None
    except (FileNotFoundError, UnicodeDecodeError):
        return None
    except OSError as error:
        raise Fail(f'Cannot read {places.show(places.link)}. Check access and close programs using it.') from error


def denied(error):
    if not WINDOWS:
        raise error
    path = error.filename2 or error.filename or str(error)
    return f'Windows denied access to {path}. Close programs using it and check whether it is read-only.'


def replace(new, old):
    """os.replace, which on Windows waits for a program that has the old file open to let it go."""
    for left in range(20 if WINDOWS else 0, -1, -1):
        try:
            return os.replace(new, old)
        except PermissionError as error:
            if not left:
                raise Fail(denied(error)) from error
            time.sleep(0.05)


def write_cmd(path, text, mode='w'):
    with open(path, mode, encoding='ascii', newline='\r\n') as f:
        f.write(text)


def selected(places):
    """The active and rollback versions. On Windows the starter reads just the first line."""
    if WINDOWS:
        try:
            with open(places.current, encoding='utf-8') as f:
                lines = f.read().splitlines()
        except FileNotFoundError:
            return None, None
        except (OSError, UnicodeDecodeError) as error:
            raise Fail(f'Cannot read {places.show(places.current)}. The installed versions were left in place.') from error
        if (not lines or not lines[0] or len(lines) > 2 or
                any(line and (os.path.dirname(line) != 'versions' or not VERSION.fullmatch(os.path.basename(line)))
                    for line in lines)):
            raise Fail(f'Invalid version in {places.show(places.current)}. The installed versions were left in place.')
        return os.path.basename(lines[0]), os.path.basename(lines[1]) if len(lines) == 2 and lines[1] else None
    return tuple(os.path.basename(t) if t else None for t in (target(places.current), target(places.previous)))


def on_path(places, name):
    """A program by its whole path from PATH, the one cmd starts by that name. Python on Windows would
    look in the current folder first."""
    path = places.env.get('PATH', '')
    if not WINDOWS:
        return shutil.which(name, path=path)
    dirs = [d for d in path.split(os.pathsep) if os.path.isabs(d)]
    exts = [ext.lower() for ext in (places.env.get('PATHEXT') or '.COM;.EXE;.BAT;.CMD').split(';') if ext]
    if os.path.splitext(name)[1]:
        exts = ['']
    return next(filter(os.path.isfile, (os.path.join(d, name + ext) for d in dirs for ext in exts)), None)


def swap_link(link, to):
    """Point link at `to` in one step: a reader sees the old target or the new, never neither."""
    tmp = f'{link}.new-{os.getpid()}'
    with contextlib.suppress(FileNotFoundError):
        os.unlink(tmp)
    try:
        if WINDOWS:
            with open(tmp, 'w', encoding='utf-8') as f:
                f.write(to)
        else:
            os.symlink(to, tmp)
        replace(tmp, link)
    except (OSError, Fail) as error:
        if not WINDOWS:
            raise
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise Fail(f'could not switch versions ({error}): the active and previous versions are unchanged')


def activate(places, version, previous):
    """Commit both Windows pointers together, even if another program has current open."""
    current = os.path.join('versions', version)
    if WINDOWS:
        back = os.path.join('versions', previous) if previous else ''
        swap_link(places.current, f'{current}\n{back}\n')
    else:
        if previous:
            swap_link(places.previous, os.path.join('versions', previous))
        swap_link(places.current, current)


def install_starters(places, tree):
    """On Windows: the files that start the version in use, one for quota-session and one for setup."""
    for path in (places.exe, places.setup) if WINDOWS else ():
        tmp = f'{path}.new-{os.getpid()}'
        try:
            shutil.copyfile(os.path.join(tree, STARTER), tmp)
            replace(tmp, path)
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
            raise


@contextlib.contextmanager
def taking_turns(places):
    """On Windows: the lock, held for the whole of a command, its link and its Codex entry included."""
    if not WINDOWS:
        yield
        return
    try:
        os.makedirs(os.path.dirname(places.lock), exist_ok=True)
        with open(places.lock, 'a') as f:
            while True:
                try:
                    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except PermissionError:  # another setup holds it
                    time.sleep(0.1)
            yield
    except PermissionError as error:
        raise Fail(denied(error)) from error
    finally:
        if not os.path.isdir(places.root):
            with contextlib.suppress(OSError):  # one that another setup has open stays
                os.unlink(places.lock)


@contextlib.contextmanager
def locked(places):
    os.makedirs(places.versions, exist_ok=True)
    if WINDOWS:  # taking_turns holds the lock there
        yield
        return
    with open(places.lock, 'a') as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def clean(places, keep):
    """Remove versions other than `keep` and what an interrupted install left."""
    for name in os.listdir(places.versions):
        if name not in keep:
            shutil.rmtree(os.path.join(places.versions, name), ignore_errors=True)
    for name in os.listdir(places.root):
        if '.new-' in name:
            with contextlib.suppress(OSError):
                os.unlink(os.path.join(places.root, name))


def copy_version(source, manifest, places):
    """The archive's files as versions/<version>, checked, or the copy already there when intact."""
    dest = os.path.join(places.versions, manifest['version'])
    if os.path.realpath(source) == os.path.realpath(dest):
        return dest
    if os.path.isdir(dest) and not os.path.islink(dest):
        try:
            if read_manifest(dest) == manifest and not mismatched(dest, manifest):
                return dest
        except Fail:
            pass
    partial = os.path.join(places.versions, f".{manifest['version']}.partial-{os.getpid()}")
    shutil.rmtree(partial, ignore_errors=True)
    for rel in [*manifest['files'], 'manifest.json']:
        os.makedirs(os.path.dirname(os.path.join(partial, rel)), exist_ok=True)
        shutil.copyfile(os.path.join(source, rel), os.path.join(partial, rel))
        os.chmod(os.path.join(partial, rel), 0o755 if rel in EXECUTABLES else 0o644)
    if mismatched(partial, manifest):
        shutil.rmtree(partial, ignore_errors=True)
        raise Fail('the copy did not match the manifest: nothing was changed; try again')
    # Only now does a version of that name change: the old copy goes aside, the new one comes in.
    move = replace if WINDOWS else os.rename
    aside = None
    try:
        if os.path.lexists(dest):
            aside = os.path.join(places.versions, f".{manifest['version']}.old-{os.getpid()}")
            move(dest, aside)
        move(partial, dest)
    except (Fail, OSError, KeyboardInterrupt) as error:
        if not WINDOWS:
            raise
        if aside and not os.path.exists(dest) and os.path.lexists(aside):
            try:
                replace(aside, dest)
            except (Fail, OSError) as restore:
                raise Fail(f'Could not restore {dest}. The previous copy is in {aside}. {restore}', 1) from restore
        shutil.rmtree(partial, ignore_errors=True)
        if isinstance(error, (Fail, KeyboardInterrupt)):
            raise
        raise Fail(f'Could not install {dest}: {error}') from error
    if aside:
        shutil.rmtree(aside, ignore_errors=True)
    return dest


def localized(en, tw, cn, ru):
    spoken = os.environ.get('LC_ALL') or os.environ.get('LC_MESSAGES') or os.environ.get('LANG', '')
    if WINDOWS and not spoken:  # no terminal names it there: the language of Windows itself
        spoken = locale.windows_locale.get(ctypes.windll.kernel32.GetUserDefaultUILanguage(), '')
    lang = spoken.lower().replace('_', '-')
    if lang.startswith(('zh-tw', 'zh-hant')):
        return tw
    if lang.startswith('zh'):
        return cn
    return ru if lang.startswith('ru') else en


def install(source, places, link, codex):
    manifest = read_manifest(source)
    version = manifest['version']
    here = this_platform()
    if manifest['platform'] != here:
        raise Fail(f"this archive is for {manifest['platform']} and this machine is {here}: download "
                   f"quota-session_{here.replace('-', '_')}.tar.gz")
    bad = mismatched(source, manifest)
    if bad:
        raise Fail(f"{', '.join(bad)} differ from the archive's manifest: nothing was changed; download it again")
    with locked(places):
        was, previous = selected(places)
        dest = copy_version(source, manifest, places)
        ran, why = runs(os.path.join(dest, 'bin', NAME), places.env)
        if ran is None:
            raise Fail(f'{places.show(dest)}/bin/{NAME} does not run, {why}; the version in use did not change')
        install_starters(places, dest)
        back = was if was and was != version and os.path.isdir(os.path.join(places.versions, was)) else None
        activate(places, version, back or (previous if WINDOWS else None))
        previous = back or previous
        clean(places, {version, previous} - {None})
    active = localized('installed', '已安裝', '已安装', 'установлен')
    lines = [f'{NAME} {version} · {active}', Raw(f'  {places.show(places.exe)}')]
    if previous and previous != version:
        lines.append(localized('Previous version', '上一版', '上一版', 'Предыдущая версия') + f' · {previous}')
    left = False
    if previous and previous != version or link or codex:
        lines.insert(2, '')
    if link:
        try:
            text, ok = add_link(places)
        except (Fail, PermissionError) as error:
            text = denied(error) if isinstance(error, PermissionError) else str(error)
            ok = False
        lines.append(text)
        left |= not ok
    footer = False
    if codex:
        try:
            text, footer = register(places)
        except PermissionError as error:
            text = denied(error)
        except Fail as e:  # the version is in use all the same
            text = f'Codex setup incomplete. {e}' if WINDOWS else f'No status line entry was added: {e}.'
        lines.append(text)
        left |= not footer
    lines += next_steps(places, footer)
    say(lines)
    return 1 if left else 0


def add_link(places):
    """Link ~/.local/bin/quota-session to the current version, unless the name is someone else's."""
    have = linked(places)
    if have == places.exe:
        return localized('Already linked', '已連結', '已链接', 'Ссылка уже есть') + f' · {places.show(places.link)}' + path_note(places), True
    if have is not None or os.path.lexists(places.link):
        what = f'a link to {places.show(have)}' if have is not None else 'a file'
        return (f"{places.show(places.link)} is not setup's ({what}), so it is left as it is: rename or remove it, "
                f'then run setup install --link again.'), False
    os.makedirs(places.bin_dir, exist_ok=True)
    try:  # never replaces: a name taken meanwhile fails here
        if WINDOWS:
            write_cmd(places.link, LINK, 'x')
        else:
            os.symlink(places.exe, places.link)
    except FileExistsError:
        return f'{places.show(places.link)} appeared meanwhile and is left as it is.', False
    return localized('Linked', '已連結', '已链接', 'Ссылка создана') + f' · {places.show(places.link)}' + path_note(places), True


def path_note(places):
    """Whether a shell finds the link: ~/.local/bin on PATH, and no other quota-session before it."""
    def real(path):
        return os.path.normcase(os.path.realpath(path))

    dirs = [real(d) for d in places.env.get('PATH', '').split(os.pathsep) if d]
    if WINDOWS and real(places.bin_dir) not in dirs:
        return (f'\n{places.show(places.bin_dir)} is not on your PATH: add it to Path in "Edit environment variables '
                'for your account", and open a new terminal.')
    if real(places.bin_dir) not in dirs:
        return (f'\n{places.show(places.bin_dir)} is not on your PATH: add export PATH="$HOME/.local/bin:$PATH" '
                f'to ~/.zshrc or ~/.bashrc, and open a new terminal.')
    found = on_path(places, NAME)
    if found and real(found) != real(places.link):
        return (f'\nAnother {NAME} comes first on your PATH: {places.show(found)}. Remove it, or put '
                f'{places.show(places.bin_dir)} before its folder.')
    return ''


def toml_string(value):
    if any(ord(c) < 0x20 or c == '\x7f' for c in value):
        raise Fail('the install path has a control character, which a Codex entry cannot name')
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


def entry_text(exe):
    return (f'{MARK}\n[mcp_servers.{SERVER}]\ncommand = {toml_string(exe)}\nargs = ["statusline"]\n'
            f'env_vars = [{", ".join(chr(34) + v + chr(34) for v in ENV_VARS)}]\n')


def codex_get(places, codex):
    """Codex's own reading of the entry: its transport, or None when there is none."""
    try:
        out = subprocess.run([codex, 'mcp', 'get', SERVER, '--json'], capture_output=True, **TEXT, timeout=60,
                             env=places.env, cwd=places.home, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError) as e:
        raise Fail(f'codex mcp get did not run ({type(e).__name__}): nothing was changed in Codex')
    if out.returncode != 0:
        if NO_SERVER in out.stderr:
            return None
        # Its message can quote the file, and the file can hold a key: it is not repeated here.
        raise Fail(f'Codex cannot read {places.show(places.codex_config)} (codex mcp get exited {out.returncode}): '
                   'run codex mcp list to see why; nothing was changed in Codex')
    try:
        transport = json.loads(out.stdout).get('transport')
    except (ValueError, AttributeError):
        transport = None
    if not isinstance(transport, dict):
        raise Fail('codex mcp get answered with something setup does not read; nothing was changed in Codex')
    return transport


def is_ours(transport, exe):
    return (transport.get('type') == 'stdio' and transport.get('command') == exe and transport.get('args') == ['statusline']
            and transport.get('env_vars') == list(ENV_VARS) and not transport.get('env') and not transport.get('cwd'))


def read_config(places):
    try:
        with open(places.codex_config, encoding='utf-8', newline='' if WINDOWS else None) as f:  # there its line ends stay
            return f.read()
    except FileNotFoundError:
        return None
    except (OSError, UnicodeDecodeError):
        raise Fail(f'{places.show(places.codex_config)} could not be read: nothing was changed in Codex')


def private_file(folder):
    """On Windows: a new file beside config.toml, open for writing, as (descriptor, path). From its
    first moment only this user, the system and the administrators can open it."""
    class Attributes(ctypes.Structure):  # SECURITY_ATTRIBUTES
        _fields_ = [('size', ctypes.c_ulong), ('descriptor', ctypes.c_void_p), ('inherited', ctypes.c_int)]

    kernel, security = (ctypes.WinDLL(name, use_last_error=True) for name in ('kernel32', 'advapi32'))
    kernel.CreateFileW.restype = ctypes.c_void_p
    user, size, sid, descriptor = ctypes.create_string_buffer(256), ctypes.c_ulong(), ctypes.c_wchar_p(), ctypes.c_void_p()
    path, handle = os.path.join(folder, f'.config.toml.{os.urandom(8).hex()}'), None
    if (security.GetTokenInformation(ctypes.c_void_p(-4), 1, user, len(user), ctypes.byref(size))  # this process's TokenUser
            and security.ConvertSidToStringSidW(ctypes.c_void_p.from_buffer(user), ctypes.byref(sid))
            and security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                f'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{sid.value})', 1, ctypes.byref(descriptor), None)):
        only = Attributes(ctypes.sizeof(Attributes), descriptor, 0)
        handle = kernel.CreateFileW(path, 0x40000000, 7, ctypes.byref(only), 1, 0x80, None)  # GENERIC_WRITE, CREATE_NEW
    if handle in (None, ctypes.c_void_p(-1).value):
        raise Fail(f'no private file could be made in {folder} ({ctypes.FormatError(ctypes.get_last_error()).strip()}), '
                   'so config.toml is left as it is')
    return msvcrt.open_osfhandle(handle, 0), path


def same_access(path, tmp):
    """On Windows: gives tmp the access list of path, as it is, and tells whether it could."""
    security, access_list, size = ctypes.WinDLL('advapi32'), 4, ctypes.c_ulong()  # DACL_SECURITY_INFORMATION
    security.GetFileSecurityW(path, access_list, None, 0, ctypes.byref(size))
    held = ctypes.create_string_buffer(size.value)
    return bool(security.GetFileSecurityW(path, access_list, held, size, ctypes.byref(size))
                and security.SetFileSecurityW(tmp, access_list, held))


def write_config(places, text):
    """Replace config.toml in one step, where it really is (a link to a dotfiles copy stays a link)."""
    path = os.path.realpath(places.codex_config)
    if text is None:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
        return
    folder = os.path.dirname(path)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    if WINDOWS:
        fd, tmp = private_file(folder)
    else:
        try:
            mode = os.stat(path).st_mode & 0o7777
        except FileNotFoundError:
            mode = 0o600
        fd, tmp = tempfile.mkstemp(dir=folder, prefix='.config.toml.')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='') as f:
            if WINDOWS and os.path.exists(path) and not same_access(path, tmp):
                raise Fail(f'{places.show(places.codex_config)} is left as it is: who may read it could not be kept')
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        if not WINDOWS:
            os.chmod(tmp, mode)
        replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def restore_config(places, before):
    try:
        write_config(places, before)
    except (Fail, PermissionError) as error:
        if not WINDOWS:
            raise
        why = denied(error) if isinstance(error, PermissionError) else str(error)
        raise Fail(f'Could not restore {places.show(places.codex_config)}. Check the {SERVER} entry. {why}', 1) from error


def owned_block(text, places):
    """The entry setup wrote, as (match, command), when the file still has it unchanged."""
    m = ENTRY.search(text or '')
    if not m or (WINDOWS and m.group(1) != toml_string(places.exe)[1:-1]):
        return None
    rest = text[m.end():]
    # A key written after the entry, before any other table, would belong to it in TOML.
    following = next((ln.strip() for ln in rest.splitlines() if ln.strip() and not ln.strip().startswith('#')), '')
    if following and not following.startswith('['):
        return None
    # So would a subtable of it, such as [mcp_servers.quota-pilot.env].
    if re.match(r'\[\s*mcp_servers\s*\.\s*("?)quota-pilot\1\s*\.', following):
        return None
    return m


def cut(text, m):
    start = m.start()
    # The blank line setup put before the entry goes with it.
    if text[:start].endswith('\n\n'):
        start -= 1
    out = text[:start] + text[m.end():]
    return out if out.strip() else ''


def register(places):
    """Add [mcp_servers.quota-pilot] for the current version, checked by Codex itself."""
    codex = on_path(places, 'codex')
    shown = places.show(places.codex_config)
    if not codex:
        return 'Codex is not on PATH, so no status line entry was added: install Codex, then run setup install --codex.', False
    before = read_config(places)
    # Codex refuses a CODEX_HOME that does not exist; the entry goes there all the same.
    os.makedirs(places.codex_home, mode=0o700, exist_ok=True)
    have = codex_get(places, codex)
    block = owned_block(before, places)
    if have is not None and block is None:
        return (f"{shown} already has a server named {SERVER} that is not setup's (command "
                f"{places.show(str(have.get('command')))}), so it is left as it is. To use this one, take that "
                f'entry out (codex mcp remove {SERVER}), then run setup install --codex again.'), False
    if have is not None and is_ours(have, places.exe):
        return localized('Codex footer already in', '已設定 Codex 狀態列', '已设置 Codex 状态栏',
                         'Строка состояния Codex уже настроена') + f' {shown}', True
    base = cut(before, block) if block else (before or '')
    text = base + ('\n' if base and not base.endswith('\n') else '') + ('\n' if base else '') + entry_text(places.exe)
    write_config(places, text)
    try:
        now = codex_get(places, codex)
    except Fail:
        now = None
    if now is None or not is_ours(now, places.exe):
        restore_config(places, before)
        return f'Codex did not read the new entry as written, so {shown} was put back as it was.', False
    return localized('Added Codex footer to', '已新增 Codex 狀態列', '已添加 Codex 状态栏',
                     'Строка состояния Codex добавлена') + f' {shown}', True


def entry_command(places, text, codex):
    """The command of the quota-pilot entry: as Codex reads it when it can, else from its table."""
    if codex:
        with contextlib.suppress(Fail):
            have = codex_get(places, codex)
            return None if have is None else str(have.get('command') or '')
    m = re.search(r'(?m)^\s*\[mcp_servers\.("?)quota-pilot\1\][^\n]*((?:\n(?!\s*\[).*)*)', text or '')
    if not m:
        return None
    c = re.search(r'''(?m)^\s*command\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')''', m.group(2))
    if not c:
        return ''
    if c.group(2) is not None:
        return c.group(2)
    try:
        return json.loads('"' + c.group(1) + '"')
    except ValueError:
        return c.group(1)


def runs_link(places, command):
    if not command:
        return False
    if os.path.normcase(command) in (NAME, NAME + '.cmd'):
        command = on_path(places, command)
    return bool(command) and os.path.normcase(os.path.normpath(command)) == os.path.normcase(places.link)


def runs_installed(places, command):
    if WINDOWS and runs_link(places, command):
        return linked(places) == places.exe
    if not os.path.isabs(command):
        return False
    path = os.path.normcase(os.path.normpath(command))
    return path.startswith(os.path.normcase(os.path.join(places.root, '')))


def unregister(places):
    """Take out the entry setup added; any other entry of that name stays."""
    before = read_config(places)
    block = owned_block(before, places)
    shown = places.show(places.codex_config)
    codex = on_path(places, 'codex')
    if block is None:
        if SERVER not in (before or ''):
            return None, True
        command = entry_command(places, before, codex)
        if command is None:
            return None, True
        if runs_installed(places, command):
            return (f'The {SERVER} entry in {shown} is not the one setup added but runs {places.show(command)}, so '
                    f'it stays and so does that copy: take the entry out (codex mcp remove {SERVER}) first.'), False
        return f'The {SERVER} entry in {shown} is not the one setup added, so it stays.', True
    if codex:
        have = codex_get(places, codex)
        if have is not None and not (have.get('type') == 'stdio' and have.get('args') == ['statusline']
                                     and have.get('env_vars') == list(ENV_VARS) and not have.get('env')):
            return f'The {SERVER} entry in {shown} was changed after setup added it, so it stays.', False
    write_config(places, cut(before, block))
    try:
        left = codex and codex_get(places, codex) is not None
    except Fail as e:
        restore_config(places, before)
        return f'Codex could not answer once the entry was out, so {shown} was put back as it was. {e}', False
    if left:
        restore_config(places, before)
        return f'Codex still lists {SERVER} after the entry was taken out, so {shown} was put back as it was.', False
    return (f'Took the Quota Pilot status line server out of {shown}. If /statusline in Codex still names Quota Pilot, '
            'pick another provider there.'), True


def typed(path):
    """A path as the command of a line to copy: into a shell, or on Windows into PowerShell."""
    if not WINDOWS:
        return shlex.quote(path)
    return path if re.match(r'^[\w.:\\~-]+$', path) else "& '" + path.replace("'", "''") + "'"


def next_steps(places, footer):
    """Only offer actions on the installation that just succeeded."""
    setup = typed(places.setup)
    check = localized('Check', '檢查', '检查', 'Проверить')
    steps = [check, Raw(f'{setup} doctor')]
    if footer:
        steps.append(localized(
            'Export QUOTA_POOL_URL and QUOTA_POOL_KEY before starting Codex. Enable Custom status line in /experimental, restart and select Quota Pilot in /statusline.',
            '啟動 Codex 前請匯出 QUOTA_POOL_URL 和 QUOTA_POOL_KEY。在 /experimental 開啟自訂狀態列，重新啟動後在 /statusline 選擇 Quota Pilot。',
            '启动 Codex 前请导出 QUOTA_POOL_URL 和 QUOTA_POOL_KEY。在 /experimental 启用自定义状态栏，重启后在 /statusline 选择 Quota Pilot。',
            'Экспортируйте QUOTA_POOL_URL и QUOTA_POOL_KEY перед запуском Codex. Включите Custom status line в /experimental, перезапустите и выберите Quota Pilot в /statusline.'))
        steps.append(localized('Set THREAD_ID to the thread ID after a proxy reply.',
                               '收到 proxy 的回覆後，請將 THREAD_ID 設為對話 ID。',
                               '收到代理回复后，请将 THREAD_ID 设为对话 ID。',
                               'После ответа прокси задайте THREAD_ID равным ID диалога.'))
        steps.append(Raw(f'{typed(places.exe)} show --session "codex:{"$env:" if WINDOWS else "$"}THREAD_ID"'))
        steps.extend([localized('Remove the status line', '移除狀態列', '移除状态栏', 'Удалить строку состояния'), Raw(f'{setup} remove --codex')])
    steps.extend([localized('Remove quota-session', '移除 quota-session', '移除 quota-session', 'Удалить quota-session'), Raw(f'{setup} remove')])
    return steps


def rollback(places):
    with locked(places):
        was, back = selected(places)
        if not back or back == was or not os.path.isdir(os.path.join(places.versions, back)):
            raise Fail('there is no version before this one to go back to: install the archive of the one you want', 1)
        tree = os.path.join(places.versions, back)
        bad = mismatched(tree, read_manifest(tree))
        if bad:
            raise Fail(f"{back}'s {', '.join(bad)} differ from its manifest: install its archive again")
        activate(places, back, was)
    say([f'{NAME} {back} is in use again; {was} stays as the version before.'])
    return 0


def doctor(places):
    """Offline: the installed trees against their manifests, the copy running, the link and the entry."""
    problems, lines = [], []
    current, previous = selected(places)
    if not current:
        say([f'{NAME} is not installed here ({places.show(places.root)}): run setup install from its archive.'])
        return 1
    for label, v in (('in use', current), ('before', previous)):
        if not v:
            continue
        tree = os.path.join(places.versions, v)
        try:
            bad = mismatched(tree, read_manifest(tree))
        except Fail:
            bad = ['manifest.json']
        lines.append(f"  {label:<9}{v}  {'its files match its manifest' if not bad else 'changed: ' + ', '.join(bad)}")
        if bad:
            problems.append(f'{v} is damaged: install its archive again')
    ran, why = runs(places.exe, places.env)
    lines.append(f"  runs     {ran or 'no: ' + why}")
    if not ran:
        problems.append(f'{places.show(places.exe)} does not run: {why}')
    have = linked(places)
    if have == places.exe:
        note = path_note(places).strip()
        lines.append(f"  link     {places.show(places.link)}{', ' + note if note else ', found first on PATH'}")
        if note:
            problems.append(note)
    elif have is not None or os.path.lexists(places.link):
        lines.append(f'  link     {places.show(places.link)} is not setup\'s; {NAME} runs as {places.show(places.exe)}')
    else:
        lines.append(f'  link     none (setup install --link adds {places.show(places.link)})')
    text = read_config(places)
    block = owned_block(text, places)
    codex = on_path(places, 'codex')
    if block:
        command = json.loads('"' + block.group(1) + '"')
        state = 'registered'
        if command != places.exe or not os.path.exists(command):
            state = f'stale: it names {places.show(command)}'
            problems.append(f'the Codex entry is stale: run setup install --codex to point it at {places.show(places.exe)}')
        elif codex:
            try:
                ok = is_ours(codex_get(places, codex) or {}, places.exe)
            except Fail as e:
                ok, state = False, str(e)
            if not ok:
                state = state if state != 'registered' else 'Codex reads it differently from what setup wrote'
                problems.append(f'the Codex entry: {state}')
        lines.append(f'  codex    {state} in {places.show(places.codex_config)}')
    elif (command := entry_command(places, text, None)) is not None:
        uses = f', and it runs {places.show(command)}' if runs_installed(places, command) else ''
        lines.append(f"  codex    {places.show(places.codex_config)} has a {SERVER} entry that is not setup's{uses}")
    else:
        lines.append('  codex    no status line entry (setup install --codex adds it)')
    say([f'{NAME} {current} in {places.show(places.root)}', *lines,
         *([localized('Healthy.', '運作正常。', '运行正常。', 'Всё исправно.')] if not problems else ['To fix:', *(f'  {p}' for p in problems)])])
    return 0 if not problems else 1


def remove(places, link, codex):
    both = not link and not codex
    lines, left = [], False
    if WINDOWS and (both or link and codex):
        linked(places)
    if both or codex:
        text, ok = unregister(places)
        if text:
            lines.append(text)
        left |= not ok
        if not ok and (both or WINDOWS and link):
            say(lines + ['Nothing else was removed, so the entry still names an installed copy.'])
            return 1
    if both or link:
        try:
            have = linked(places)
            if have == places.exe:
                if WINDOWS and link and not codex and runs_link(places, entry_command(places, read_config(places), None)):
                    say([f'The {SERVER} entry uses {places.show(places.link)}, so the link stays.'])
                    return 1
                os.unlink(places.link)
                lines.append(localized('Removed link', '已移除連結', '已移除链接', 'Ссылка удалена')
                             + f' · {places.show(places.link)}')
            elif have is not None or os.path.lexists(places.link):
                lines.append(f'{places.show(places.link)} is not setup\'s, so it stays.')
        except (Fail, PermissionError) as error:
            why = denied(error) if isinstance(error, PermissionError) else str(error)
            if lines:
                say(lines)
            raise Fail(why, 1 if lines else 3) from error
    if both:
        if os.path.isdir(places.root):
            with locked(places):
                try:
                    shutil.rmtree(places.root)
                except PermissionError as error:
                    why = denied(error)
                    if lines:
                        say(lines)
                    raise Fail(f'Removal incomplete. {why} Run setup remove again from the archive.', 1) from error
            lines.append(localized('Removed', '已移除', '已移除', 'Удалено') + f' · {places.show(places.root)}')
        with contextlib.suppress(OSError):
            os.rmdir(os.path.dirname(places.root))
        with contextlib.suppress(OSError):
            os.unlink(places.stamp)
    say(lines or ['Nothing of setup\'s was there to remove.'])
    return 1 if left else 0


def main(argv, env):
    args = list(argv)
    if not args or '--help' in args or '-h' in args:
        print(USAGE, end='')
        return 0 if args else 2
    here = os.path.dirname(os.path.realpath(__file__))
    if args == ['--version']:
        print(f"setup {read_manifest(here)['version']}")
        return 0
    verb, flags = args[0], set(args[1:])
    if len(flags) != len(args) - 1 or not flags <= {'--link', '--codex'} or (flags and verb not in ('install', 'remove')):
        raise Fail('unknown option (see setup --help)', 2)
    places = Places(env)
    if verb == 'doctor':
        return doctor(places)
    if verb in ('install', 'rollback', 'remove'):
        with taking_turns(places):
            if verb == 'install':
                return install(here, places, '--link' in flags, '--codex' in flags)
            return rollback(places) if verb == 'rollback' else remove(places, '--link' in flags, '--codex' in flags)
    raise Fail(f'{verb}: the commands are install, rollback, doctor and remove (see setup --help)', 2)


if __name__ == '__main__':
    if WINDOWS:  # into a pipe or a file Python would write the code page of the machine there
        for stream in (sys.stdout, sys.stderr):
            stream.reconfigure(encoding='utf-8')
    try:
        sys.exit(main(sys.argv[1:], os.environ))
    except KeyboardInterrupt:
        if not WINDOWS:
            raise
        sys.exit(130)
    except Fail as e:
        say([f'setup: {e}'], file=sys.stderr)
        sys.exit(e.code)
