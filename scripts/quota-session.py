#!/usr/bin/env python3
"""quota-session: the one session this key owns, read from quota-pilot's /session resource, with
the C3 stop reason its next request meets, and a switch of the account its next request goes to,
which a person confirms at a terminal. It changes no provider and asks nothing of the pool. Its
statusline command shows the same session, read only, in Codex's footer.
Run quota-session --help for the details."""
import datetime
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

USAGE = """\
Usage: quota-session [show] [--session <id>]
       quota-session watch [--session <id>]
       quota-session switch <account id> [--session <id>]
       quota-session statusline
       quota-session --version

  show      the session: its model, its account, the stop reason its next request meets, and the
            accounts of its provider, each with its id
  watch     show, again whenever it changes (every 10 s), until Ctrl-C
  switch    the account the session's next request goes to, by the id show prints beside it (not
            a number or a label). It asks you first, at a terminal, and never from a pipe or a
            script. The proxy checks the account when the switch arrives; a request already
            running stays where it is.
  statusline
            Codex's custom status line: a stdio MCP server whose one resource shows, for the
            thread the footer displays, its account, how old that account's reading is and its
            model. It only reads: no switch, no other command. Register it with Codex, then pick it
            under /statusline (Custom status line in /experimental).
  --version the installed version, read from the copy itself (nothing is asked of the proxy)
  --session the session's canonical id: claude: and Claude Code's session id, or codex: and the
            Codex thread id; else QUOTA_SESSION

QUOTA_SESSION_PROJECT=1 has show, watch and switch also tell the proxy the project of the folder
they run in, for the session this key owns: the git repository's name (a worktree's main
repository) and its origin remote as host/owner/name, without credentials. No path, title or
prompt is sent, nothing outside a git repository, and nothing by default or from statusline.

The proxy and its client key, as a pair, never mixed:
  QUOTA_POOL_URL with QUOTA_POOL_KEY, else
  ANTHROPIC_BASE_URL with ANTHROPIC_AUTH_TOKEN, else with ANTHROPIC_API_KEY.
Over http:// an address other than 127.0.0.1 or localhost is refused, unless ALLOW_HTTP=1.

Only the key that owns the session reads it or switches it. With quota-pilot 0.4.1 or older,
which has no session resource, it shows the accounts alone and cannot switch.
Exit 0: done. 1: the switch was not made (refused or cancelled). 2: a usage error. 3: the proxy
could not be asked, or has no session resource for a switch.
"""

RESOURCE = '/v0/resource/plugins/quota-pilot/'
SESSION_ID = re.compile(r'^(claude|codex):[A-Za-z0-9._:-]{1,240}$')
ACCOUNT_ID = re.compile(r'^[0-9a-f]{16}$')  # the plugin's opaque account id
LOOPBACK = re.compile(r'^(127\.0\.0\.1|localhost)(:[0-9]+)?$')
WATCH_SECONDS = 10  # the band's own read cadence
DAY = 86400

# Why a read shows no session (the plugin's OwnedDoc reason codes), and why a switch was refused
# (its ack reasons); a code this command does not know is shown as it came.
READ_REASONS = {
    'no_session': 'no session was named',
    'no_caller_scope': 'the proxy gives this key no caller scope (a proxy without api-keys)',
    'not_owned': 'this key owns no session by that id',
    'not_verified': 'the session has had no successful turn through this key since the proxy started',
    'ambiguous': 'another key, or a request without a key, was served under this session too',
    'unattributed': "the session's record cannot say whose it is",
}
ACK_REASONS = {
    'stale_generation': 'the session changed after it was read; read it again and choose again',
    'unknown_account': 'the proxy no longer holds that account',
    'other_provider': "that account is another provider's; this command changes no provider",
    'account_unavailable': 'that account cannot serve the model now',
}


class Fail(Exception):
    """A failure to say on stderr, with the exit code it ends with."""

    def __init__(self, text, code=3):
        super().__init__(text)
        self.code = code


def usage_error(text):
    raise Fail(f'{text} (see quota-session --help)', 2)


def instant(value):
    """An RFC 3339 instant as Go writes it (up to nine fraction digits), in seconds; None if not one."""
    m = re.match(r'^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)$', value or '')
    if not m:
        return None
    zone = '+00:00' if m.group(3) == 'Z' else m.group(3)
    try:
        at = datetime.datetime.fromisoformat(m.group(1) + zone).timestamp()
    except ValueError:
        return None
    return None if at <= 0 else at + float('0' + (m.group(2) or '.0'))


def retry_when(value, now, clock=True):
    """When a stop's retry comes, as the band says it: within a day the local clock and about how
    long until then, later the day and time; '' when not known or past."""
    at = instant(value)
    if at is None or at <= now:
        return ''
    local = datetime.datetime.fromtimestamp(at)
    if at - now >= DAY:
        return f"on {local.strftime('%b')} {local.day} at {local.strftime('%H:%M')}"
    minutes = max(1, math.ceil((at - now) / 60))
    about = f'about {minutes} min' if minutes < 90 else f'about {round(minutes / 60)} h'
    return f"at {local.strftime('%H:%M')}, in {about}" if clock else f'in {about}'


def short_model(model):
    return re.sub(r'^claude-', '', model or '')


def stop_line(stop, now):
    """The C3 stop reason, as the band words it; on an unqualified path every account resting gives
    the original order's notice instead. 'nothing was sent' only on a stop proven before dispatch."""
    model = short_model(stop.get('model'))
    provider = (stop.get('provider') or '').capitalize()
    unknown = 'not known yet when to try again · wait until an account succeeds once or a reading updates'
    code = stop.get('code')
    if code == 'all_resting':
        if not stop.get('qualified'):
            return 'Quota Pilot · keeps the original account order, so it may still pick a resting account'
        when = retry_when(stop.get('retry_at'), now)
        text = f"every {provider + ' ' if provider else ''}account is resting · {'try again ' + when if when else unknown}"
    elif code == 'retry_unknown':
        text = unknown
    elif code == 'rate_limited':
        when = retry_when(stop.get('retry_at'), now, clock=False)
        text = f"too many requests · try again {when or 'now'}; the quota is not used up"
    elif code == 'unserved':
        text = f'no account can serve {model} · pick another model'
    elif code == 'cooling':
        when = retry_when(stop.get('retry_at'), now, clock=False)
        text = f"the proxy holds back {model} on every account · wait for its cooldown to end{', ' + when if when else ''}"
    else:
        text = stop.get('reason') or code or 'a stop this command does not know'
    return f"Quota Pilot · {text}{' · nothing was sent' if stop.get('qualified') else ''}"


# A repository as its git remote names it, the band's rule (repoOf in mod/hooks/logic.ts):
# "host/owner/name" without credentials or ".git"; none for a remote on a path of this machine.
REMOTE_URL = re.compile(r'^([a-z][a-z0-9+.-]*)://(?:[^@/]+@)?([^/:]+)(?::\d+)?/(.+?)(?:\.git)?/?$', re.I)
REMOTE_SCP = re.compile(r'^(?:([^@/:]+)@)?([^@/:\\]+):(?!//)(.+?)(?:\.git)?/?$')


def repo_of(remote):
    r = (remote or '').strip()
    url = REMOTE_URL.match(r)
    scp = None if url else REMOTE_SCP.match(r)
    if url and url[1].lower() != 'file':
        host, path = url[2], url[3]
    elif scp and not (not scp[1] and len(scp[2]) == 1):  # a one-letter host is a drive (C:\repos)
        host, path = scp[2], scp[3]
    else:
        return ''
    name = re.sub(r'^(?:\.?/)+', '', path)
    return f'{host.lower()}/{name}' if host and name else ''


def project_headers(env):
    """What QUOTA_SESSION_PROJECT=1 has a read tell of its session's project: the name of the git
    repository the current folder is in (a worktree's main repository, as the band names it) and its
    origin remote. Nothing without the opt-in or outside a repository, and never a path."""
    if env.get('QUOTA_SESSION_PROJECT') != '1':
        return {}

    def git(*args):
        try:
            r = subprocess.run(['git', *args], capture_output=True, text=True, timeout=5, stdin=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError):
            return ''
        return r.stdout.strip() if r.returncode == 0 else ''

    # The repository's own git folder, shared by its worktrees: <repo>/.git, <repo>/.bare or <repo>.git.
    # Relative to this folder or absolute, as every git since 2.13 prints it.
    common = git('rev-parse', '--git-common-dir')
    if not common:
        return {}
    common = os.path.abspath(common)
    base = os.path.basename(common)
    root = os.path.dirname(common) if base.startswith('.') else common.removesuffix('.git')
    headers = {'X-Quota-Project': os.path.basename(root)}
    repo = repo_of(git('remote', 'get-url', 'origin'))
    if repo:
        headers['X-Quota-Repo'] = repo
    return {k: urllib.parse.quote(v, safe='') for k, v in headers.items() if v}


class Proxy:
    """The proxy's client resources, asked with the key over the address the environment pairs it with."""

    def __init__(self, env):
        self.project = {}  # what a session read also tells of its project (project_headers)
        if env.get('QUOTA_POOL_URL'):
            raw, self.key = env['QUOTA_POOL_URL'], env.get('QUOTA_POOL_KEY', '')
        elif env.get('ANTHROPIC_BASE_URL'):
            raw, self.key = env['ANTHROPIC_BASE_URL'], env.get('ANTHROPIC_AUTH_TOKEN') or env.get('ANTHROPIC_API_KEY', '')
        else:
            raise Fail('no proxy address: set QUOTA_POOL_URL and QUOTA_POOL_KEY, or ANTHROPIC_BASE_URL with its token')
        raw = raw.rstrip('/')
        parts = urllib.parse.urlsplit(raw)
        if '://' not in raw or parts.scheme.lower() not in ('http', 'https') or not parts.hostname:
            raise Fail("the proxy address must start with http:// or https://: set QUOTA_POOL_URL or ANTHROPIC_BASE_URL to the proxy's http(s) address")
        host = parts.hostname + (f':{parts.port}' if parts.port else '')
        # The address shown never carries userinfo.
        self.shown = f'{parts.scheme.lower()}://{host}{parts.path}'
        self.base = f'{parts.scheme.lower()}://{parts.netloc}{parts.path}'
        loopback = bool(LOOPBACK.match(host.lower()))
        if parts.scheme.lower() == 'http' and not loopback and env.get('ALLOW_HTTP') != '1':
            raise Fail(f'the key would cross the network unencrypted to {self.shown}: use an https address, or set ALLOW_HTTP=1 if the network already encrypts it (a VPN)')
        # A request to this machine goes straight there, never through http_proxy; no redirect is
        # followed, so the key goes nowhere else.
        handlers = [NoRedirect()]
        if loopback:
            handlers.append(urllib.request.ProxyHandler({}))
        self.opener = urllib.request.build_opener(*handlers)

    def get(self, resource, headers):
        request = urllib.request.Request(self.base + RESOURCE + resource, headers=headers)
        if self.key:
            request.add_header('Authorization', f'Bearer {self.key}')
        try:
            with self.opener.open(request, timeout=20) as answer:
                status, body = answer.status, answer.read(4194305)
        except urllib.error.HTTPError as e:
            status, body = e.code, e.read(4194305)
        except (urllib.error.URLError, OSError):
            raise Fail(f'the proxy did not answer at {self.shown}: start CLIProxyAPI, or set QUOTA_POOL_URL and QUOTA_POOL_KEY')
        if status == 401:
            raise Fail(f'the proxy at {self.shown} did not accept the key: use a client key the proxy accepted for a request in the last week')
        if status not in (200, 404):
            raise Fail(f'the proxy at {self.shown} answered HTTP {status}: check that the address is the proxy itself; a redirect is not followed')
        if status == 404:
            return None
        try:
            doc = json.loads(body)
        except ValueError:
            doc = None
        if not isinstance(doc, dict) or doc.get('schema_version') != 1:
            raise Fail(f'the proxy at {self.shown} answered with a document this command does not read: check that the address is the proxy itself')
        return doc

    def session(self, session, command=None):
        """The session document, None when the proxy has no session resource (0.4.1 or older)."""
        headers = {'X-Quota-Session': session, **self.project}
        if command is not None:
            headers['X-Quota-Session-Command'] = urllib.parse.quote(json.dumps(command, separators=(',', ':')), safe='')
        doc = self.get('session', headers)
        if doc is not None and not isinstance(doc.get('pool'), dict):
            raise Fail(f'the proxy at {self.shown} answered with a document this command does not read: check that the address is the proxy itself')
        return doc


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def accounts(doc, provider):
    """The provider's accounts in the pool's order."""
    creds = ((doc.get('pool') or {}).get(provider) or {}).get('credentials') or []
    return sorted((c for c in creds if isinstance(c, dict) and c.get('id')), key=lambda c: c.get('order') or 0)


def render(doc, now):
    """What show prints of a session document."""
    session = doc.get('session')
    if not isinstance(session, dict):
        why = READ_REASONS.get(doc.get('reason'), doc.get('reason') or 'no reason given')
        lines = [f'No session to show: {why}.', 'Switch is not available. The accounts the proxy holds:']
        for provider in sorted(doc['pool']):
            for c in accounts(doc, provider):
                lines.append(f"  {provider:<7}{c.get('label', ''):<8}{c.get('reason', '')}")
        return '\n'.join(lines)
    provider, model = session.get('provider', ''), session.get('model', '')
    listed = accounts(doc, provider)
    label = {c['id']: c.get('label', '') for c in listed}
    on = session.get('auth_id', '')
    # An account gone from the proxy's list has no label: the next request is a new pick.
    where = label.get(on) or session.get('auth_label') or ('an account the proxy no longer lists' if on else 'no account yet')
    lines = [f"{session.get('id')} · {short_model(model)} · on {where}  (generation {session.get('generation', 0)})"]
    route = session.get('route')
    if isinstance(route, dict) and route.get('model'):
        lines.append(f"  routed to {short_model(route['model'])}{' from ' + short_model(route['from']) if route.get('from') else ''}")
        if session.get('route_note'):
            lines.append(f"  {session['route_note']}")
    if session.get('takeover'):
        lines.append(f"  if {label.get(on, 'its account')} cannot serve, {label.get(session['takeover'], 'another account')} takes over")
    if isinstance(doc.get('stop'), dict):
        lines.append(stop_line(doc['stop'], now))
    lines.append('Accounts:')
    for c in listed:
        mark = 'this session · ' if c['id'] == on else ''
        lines.append(f"  {c['id']}  {c.get('label', ''):<8}{mark}{c.get('reason', '')}")
    if len(listed) > 1:
        lines.append('Switch its next request: quota-session switch <id>')
    return '\n'.join(lines)


def render_old(proxy):
    """With quota-pilot 0.4.1 or older: the accounts from the pool, read only."""
    pool = proxy.get('pool', {})
    lines = [f'The proxy at {proxy.shown} has no session resource (quota-pilot 0.4.1 or older): nothing is known of this session, and switch is not available. Update quota-pilot on the proxy.']
    if pool is not None and isinstance(pool.get('accounts'), list):
        lines.append('The accounts the proxy holds:')
        for a in pool['accounts']:
            if isinstance(a, dict):
                lines.append(f"  {a.get('provider', ''):<7}{a.get('label') or '':<8}{'disabled' if a.get('disabled') else ''}")
    return '\n'.join(lines)


def show(proxy, session):
    doc = proxy.session(session)
    return render_old(proxy) if doc is None else render(doc, time.time())


def watch(proxy, session):
    last = None
    while True:
        try:
            text = show(proxy, session)
        except Fail as e:
            text = f'quota-session: {e}'
        if text != last:
            print(f"[{time.strftime('%H:%M:%S')}]\n{text}\n", flush=True)
            last = text
        time.sleep(WATCH_SECONDS)


def switch(proxy, session, want):
    # A switch is a person's choice, made at a terminal: never from a pipe, a script or an agent's tool.
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise Fail('switch asks you first, at a terminal; nothing was sent', 2)
    doc = proxy.session(session)
    if doc is None:
        raise Fail(render_old(proxy))
    current = doc.get('session')
    if not isinstance(current, dict):
        raise Fail(f"cannot switch: {READ_REASONS.get(doc.get('reason'), doc.get('reason') or 'no session')}; nothing was sent", 1)
    provider, model = current.get('provider', ''), short_model(current.get('model'))
    listed = accounts(doc, provider)
    target = next((c for c in listed if c['id'] == want), None)
    if target is None:
        others = [p for p in doc['pool'] if p != provider and any(c['id'] == want for c in accounts(doc, p))]
        if others:
            raise Fail(f"{want} is a {others[0].capitalize()} account; this command changes no provider. Nothing was sent.", 1)
        raise Fail(f'no {provider.capitalize()} account has the id {want}: pass the id quota-session show prints beside the account. Nothing was sent.', 1)
    labels = {c['id']: c.get('label', '') for c in listed}
    on = labels.get(current.get('auth_id', ''), 'its account')
    if target['id'] == current.get('auth_id'):
        print(f"{session} is already on {target.get('label', '')}.")
        return 0
    question = (f"Switch {session} to {target.get('label', '')} ({target['id']})? Its next request goes there and starts "
                f"with a cold cache; a request already running stays on {on}. [y/N] ")
    try:
        answer = input(question)
    except (EOFError, KeyboardInterrupt):
        print()
        answer = ''
    if answer.strip().lower() not in ('y', 'yes'):
        print(f'Cancelled. Nothing was sent; {session} stays on {on}.')
        return 1
    command = {'command_id': uuid.uuid4().hex, 'action': 'switch', 'account': target['id'],
               'generation': current.get('generation', 0)}
    after = proxy.session(session, command)
    ack = (after or {}).get('ack')
    if not isinstance(ack, dict):
        raise Fail(f'the proxy did not acknowledge the switch: run quota-session show to see where {session} is')
    if ack.get('status') == 'applied':
        note_switch()
        print(f"Switched: the next request of {session} goes to {target.get('label', '')} (generation {ack.get('generation')}).")
        return 0
    why = ACK_REASONS.get(ack.get('reason'))
    if ack.get('reason') == 'account_unavailable':
        why = f"{target.get('label', '')} cannot serve {model} now"
    why = why or READ_REASONS.get(ack.get('reason')) or f"the proxy refused it ({ack.get('reason')})"
    print(f'Not switched: {why}. {session} stays on {on}.')
    return 1


def switch_stamp():
    """The file an applied switch touches, so a status line reads its session again at once."""
    return os.path.join(os.path.expanduser('~'), '.cache', 'cliproxy-kit', 'session-switched')


def note_switch():
    path = switch_stamp()
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'a'):
            pass
        os.utime(path)
    except OSError:
        pass  # a status line then shows the switch at its next read, within WATCH_SECONDS


def switched_at():
    try:
        return os.stat(switch_stamp()).st_mtime
    except OSError:
        return 0.0


# Codex CLI 0.177.3's custom status line (codex-rs/skills/src/assets/samples/create-statusline):
# one tool advertises the footer's resource, and Codex reads it with resources/read about once a
# second, the displayed thread's snapshot in _meta[STATE_KEY]. A read that takes 5 s, or a reply
# that is not one JSON UI tree, stops the footer until the provider is picked again.
STATUSLINE_URI = 'ui://quota-pilot/statusline'
STATE_KEY = 'com.openai/codex-statusline-state'
STATUSLINE_TOOL = {
    'name': 'statusline',
    'title': 'Quota Pilot',
    'description': "Quota Pilot's status line for Codex's footer, which reads it from this tool's resource. "
                   'Calling the tool reads nothing and changes nothing.',
    'inputSchema': {'type': 'object', 'properties': {}},
    'annotations': {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True, 'openWorldHint': False},
    '_meta': {'openai/ui': {'entrypoints': [{'type': 'statusline', 'resourceUri': STATUSLINE_URI}]}},
}
READ_WAIT = 2.5  # how long a footer read waits for the proxy before it shows what it has
LATE_SECONDS = 5  # a read running this long is drawn as not answered
KEPT_THREADS = 32  # answers kept; the thread read longest ago goes first


def brief(failure):
    """A failure as the footer says it: what failed, without the address or the fix."""
    return re.sub(r' (at|to) https?://\S+', '', str(failure).split(': ', 1)[0])


# Why the footer has no session, short enough for one row (READ_REASONS says it in full).
FOOTER_REASONS = {
    'no_session': 'no session named',
    'no_caller_scope': 'the proxy takes no client keys',
    'not_owned': 'this key owns no session here',
    'not_verified': 'no turn here has succeeded through this key yet',
    'ambiguous': 'another key was served in this thread too',
    'unattributed': 'its record cannot say whose it is',
}


class Reading:
    """What the status line read last for one host, principal and thread."""

    def __init__(self):
        self.kind = None  # 'session', or 'pool' from a quota-pilot without /session
        self.doc = None
        self.at = 0.0  # when doc was read
        self.error = None  # why the last read failed, until one works
        self.tried = 0.0  # when the last read started
        self.busy = None  # an Event while a read runs
        self.marks = None  # the thread's model and run state when last drawn
        self.stamp = None  # the switch stamp when last drawn
        self.changed = False  # something changed since the last read started


class Statusline:
    """The footer's reads: one cached answer per host, principal and thread. A read of the proxy
    runs in the background at most every WATCH_SECONDS, sooner after a switch, a model change or
    the end of a turn; Codex's reads, every second, draw what is cached."""

    def __init__(self, env, clock=time.time):
        self.clock = clock
        self.lock = threading.Lock()
        self.readings = {}
        try:
            self.proxy, self.problem = Proxy(env), None
        except Fail as e:
            self.proxy, self.problem = None, brief(e)

    def tree(self, state):
        thread = state.get('thread') if isinstance(state, dict) else None
        thread = thread if isinstance(thread, dict) else {}
        model = thread.get('model') if isinstance(thread.get('model'), dict) else {}
        asked = short_model(model.get('id') or model.get('display_name') or '')
        if self.proxy is None:
            return footer(ui_text('error', 'red', bold=True), ui_text(self.problem))
        tid = thread.get('id')
        if not isinstance(tid, str) or not SESSION_ID.match('codex:' + tid):
            return footer(ui_text('no Codex thread named: pick Quota Pilot under /statusline', 'status-metadata'))
        key = (self.proxy.base, hashlib.sha256(self.proxy.key.encode()).hexdigest(), tid)
        run = thread['agent'].get('state') if isinstance(thread.get('agent'), dict) else None
        with self.lock:
            if key not in self.readings and len(self.readings) >= KEPT_THREADS:
                idle = [k for k, v in self.readings.items() if v.busy is None]
                if idle:
                    del self.readings[min(idle, key=lambda k: self.readings[k].tried)]
            r = self.readings.setdefault(key, Reading())
            now = self.clock()
            # A turn that ended can have moved the session; a new model is a new question.
            if r.marks and (r.marks[0] != asked or (run == 'ready' and r.marks[1] in ('working', 'thinking'))):
                r.changed = True
            r.marks = (asked, run)
            stamp = switched_at()
            if r.stamp is not None and stamp != r.stamp:
                r.changed = True
            r.stamp = stamp
            if r.busy is None and (r.changed or now - r.tried >= WATCH_SECONDS):
                r.busy, r.tried, r.changed = threading.Event(), now, False
                threading.Thread(target=self.read, args=(r, 'codex:' + tid, r.busy), daemon=True).start()
            busy, since = r.busy, r.tried
        if busy is not None:
            busy.wait(max(0, min(READ_WAIT, since + LATE_SECONDS - self.clock())))
        with self.lock:
            return draw(r.kind, r.doc, r.error, r.at, asked, self.clock(), r.tried if r.busy is not None else None)

    def read(self, r, session, done):
        try:
            kind, doc = 'session', self.proxy.session(session)
            if doc is None:
                kind, doc = 'pool', self.proxy.get('pool', {})
                if doc is None:
                    raise Fail(f'the proxy at {self.proxy.shown} has no quota-pilot: check that the address is the proxy itself')
            with self.lock:
                r.kind, r.doc, r.at, r.error = kind, doc, self.clock(), None
        except Fail as e:
            with self.lock:
                r.error = brief(e)
        except Exception as e:  # the footer stays up whatever the answer was
            with self.lock:
                r.error = f'the answer could not be read ({type(e).__name__})'
        finally:
            with self.lock:
                r.busy = None
            done.set()


def ui_text(value, color=None, bold=False):
    node = {'type': 'text', 'children': [value]}
    props = {k: v for k, v in {'color': color, 'weight': 'bold' if bold else None}.items() if v}
    if props:
        node['props'] = props
    return node


def footer(*parts):
    """The UI tree: one line of text, the name and then each part two columns apart. Codex 0.177.3
    gives the footer one row, or up to three in a tall terminal, and cuts the rest with an
    ellipsis: the parts come most important first."""
    children = [{'type': 'bold', 'children': ['Quota Pilot']}]
    for part in parts:
        if part and part.get('children') != ['']:
            children += ['  ', part]
    return {'type': 'text', 'props': {'preserveWhitespace': True}, 'children': children}


def ago(seconds):
    minutes = int(max(0, seconds) // 60)
    if minutes < 1:
        return 'just now'
    if minutes < 90:
        return f'{minutes} min ago'
    hours = round(minutes / 60)
    return f'{hours} h ago' if hours < 48 else f'{round(hours / 24)} d ago'


def labels(creds):
    return ', '.join(c.get('label') or '?' for c in creds) or 'none'


def draw(kind, doc, error, at, asked, now, since):
    """The footer for what was read: the session's account, its model and how old the account's
    reading is, or the stop reason in its place; without a session its Codex accounts and why;
    against 0.4.1 the accounts alone. A failed read, or one running since `since` that is overdue,
    keeps the last answer marked stale, or is an error without one."""
    model = ui_text(asked, 'status-model')
    late = since is not None and now - since >= LATE_SECONDS
    if doc is None:
        if error or late:
            return footer(ui_text('error', 'red', bold=True), ui_text(error or 'the proxy has not answered yet'))
        return footer(model, ui_text('reading the proxy…', 'status-metadata'))
    pool_only = ui_text('pool only', 'yellow', bold=True)
    if kind == 'pool':
        codex = [a for a in doc.get('accounts') or [] if isinstance(a, dict) and a.get('provider') == 'codex' and not a.get('disabled')]
        version = doc.get('quota_pilot') if isinstance(doc.get('quota_pilot'), str) else '0.4.1 or older'
        parts = [pool_only, ui_text(f'Codex {labels(codex)}', 'status-thread'), model,
                 ui_text(f"update quota-pilot {version} to see this thread's account", 'status-metadata')]
    elif not isinstance(doc.get('session'), dict):
        why = FOOTER_REASONS.get(doc.get('reason'), doc.get('reason') or 'no reason given')
        parts = [pool_only, ui_text(f"Codex {labels(accounts(doc, 'codex'))}", 'status-thread'), model,
                 ui_text(why, 'status-metadata')]
    else:
        s = doc['session']
        listed = accounts(doc, s.get('provider', ''))
        on = next((c for c in listed if c['id'] == s.get('auth_id')), {})
        label = on.get('label') or s.get('auth_label') or ('an account the proxy no longer lists' if s.get('auth_id') else 'no account yet')
        served, requested = short_model(s.get('model')), short_model(s.get('requested_model'))
        seen = [instant(w.get('observed_at')) for w in on.get('windows') or [] if isinstance(w, dict)]
        seen = [t for t in seen if t]
        parts = [ui_text(label, 'status-thread'),
                 ui_text(f'{served} for {requested}' if requested and requested != served else served or asked, 'status-model')]
        # A stop reason matters more than the reading's age, and takes its place on the one row.
        if isinstance(doc.get('stop'), dict):
            parts.append(ui_text(stop_line(doc['stop'], now).removeprefix('Quota Pilot · '), 'status-limit'))
        else:
            parts.append(ui_text(f'read {ago(now - max(seen))}' if seen else 'no reading yet', 'status-metadata'))
    if error or late or (since is not None and now - at > 3 * WATCH_SECONDS):
        parts = [ui_text('stale', 'yellow', bold=True), *parts, ui_text(error or 'the proxy has not answered yet', 'status-metadata')]
    return footer(*parts)


def statusline_answer(line, method, params):
    if method == 'initialize':
        return {'protocolVersion': '2025-06-18', 'capabilities': {'tools': {}, 'resources': {}},
                'serverInfo': {'name': 'quota-pilot', 'version': '1'}}
    if method == 'ping':
        return {}
    if method == 'tools/list':
        return {'tools': [STATUSLINE_TOOL]}
    if method == 'tools/call':
        if params.get('name') != STATUSLINE_TOOL['name']:
            raise ValueError('unknown tool')
        return {'content': [{'type': 'text', 'text': f"Quota Pilot's status line is the resource {STATUSLINE_URI}, "
                                                     'for the Codex footer. Nothing was read or changed.'}]}
    if method == 'resources/list':
        return {'resources': [{'name': 'statusline', 'uri': STATUSLINE_URI, 'mimeType': 'application/json'}]}
    if method == 'resources/templates/list':
        return {'resourceTemplates': []}
    if method == 'resources/read':
        if params.get('uri') != STATUSLINE_URI:
            raise ValueError('unknown resource')
        try:
            tree = line.tree((params.get('_meta') or {}).get(STATE_KEY))
        except Exception as e:  # never an error: one stops the footer until it is picked again
            tree = footer(ui_text('error', 'red', bold=True), ui_text(f'the status line failed ({type(e).__name__})'))
        return {'contents': [{'uri': STATUSLINE_URI, 'mimeType': 'application/json',
                              'text': json.dumps(tree, ensure_ascii=False)}]}
    raise KeyError(method)


def serve_statusline(env, stdin=None, stdout=None):
    """The stdio MCP server, one JSON-RPC message a line, until Codex closes stdin."""
    line = Statusline(env)
    stdout = stdout or sys.stdout
    for raw in stdin or sys.stdin.buffer:
        reply = {'jsonrpc': '2.0', 'id': None}
        try:
            request = json.loads(raw)
            if not isinstance(request, dict) or not isinstance(request.get('method'), str):
                reply['error'] = {'code': -32600, 'message': 'Invalid request'}
            elif 'id' not in request:
                continue  # a notification
            else:
                reply['id'] = request['id']
                reply['result'] = statusline_answer(line, request['method'], request.get('params') or {})
        except json.JSONDecodeError:
            reply['error'] = {'code': -32700, 'message': 'Parse error'}
        except KeyError:
            reply['error'] = {'code': -32601, 'message': 'Method not found'}
        except (TypeError, ValueError, AttributeError):
            reply['error'] = {'code': -32602, 'message': 'Invalid parameters'}
        print(json.dumps(reply), file=stdout, flush=True)
    return 0


def version():
    """The bundle's version, from the manifest an installed copy sits beside (<version>/bin/..)."""
    root = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
    try:
        with open(os.path.join(root, 'manifest.json'), encoding='utf-8') as f:
            found = json.load(f).get('version')
    except (OSError, ValueError, AttributeError):
        found = None
    return found if isinstance(found, str) and found else 'dev (not an installed copy)'


def main(argv, env):
    args = list(argv)
    if '--help' in args or '-h' in args:
        print(USAGE, end='')
        return 0
    if args == ['--version']:
        print(f'quota-session {version()}')
        return 0
    session = env.get('QUOTA_SESSION', '')
    named = '--session' in args
    if named:
        at = args.index('--session')
        if at + 1 >= len(args) or args.count('--session') > 1:
            usage_error('--session is given once, with an id')
        session = args[at + 1]
        del args[at:at + 2]
    verb = args.pop(0) if args else 'show'
    if verb == 'statusline':
        if args or named:
            usage_error('statusline takes no argument: Codex names the thread with each read')
        return serve_statusline(env)
    if verb not in ('show', 'watch', 'switch'):
        usage_error(f'{verb}: the commands are show, watch, switch and statusline')
    want = args.pop(0) if verb == 'switch' and args else ''
    if args or (verb == 'switch' and not want):
        usage_error('switch takes one account' if verb == 'switch' else f'{verb} takes no argument')
    if session.startswith('gemini:'):
        usage_error('gemini: quota-session takes Claude Code and Codex sessions only; a Gemini request shows in the Usage page and the proxy picks its sign-in')
    if not SESSION_ID.match(session):
        usage_error('the session is --session claude:<session id> or codex:<thread id>, or QUOTA_SESSION')
    if verb == 'switch' and not ACCOUNT_ID.match(want):
        raise Fail(f'{want} is not an account id, and a number or a label is not taken: pass the id quota-session show prints beside the account. Nothing was sent.', 2)
    proxy = Proxy(env)
    proxy.project = project_headers(env)
    if verb == 'watch':
        try:
            watch(proxy, session)
        except KeyboardInterrupt:
            return 0
    if verb == 'switch':
        return switch(proxy, session, want)
    print(show(proxy, session))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:], os.environ))
    except Fail as e:
        print(f'quota-session: {e}', file=sys.stderr)
        sys.exit(e.code)
