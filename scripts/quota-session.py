#!/usr/bin/env python3
"""quota-session: the one session this key owns, read from quota-pilot's /session resource, with
the C3 stop reason its next request meets, and a switch of the account its next request goes to,
which a person confirms at a terminal. It changes no provider and asks nothing of the pool.
Run quota-session --help for the details."""
import datetime
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

USAGE = """\
Usage: quota-session [show] [--session <id>]
       quota-session watch [--session <id>]
       quota-session switch <account id> [--session <id>]

  show      the session: its model, its account, the stop reason its next request meets, and the
            accounts of its provider, each with its id
  watch     show, again whenever it changes (every 10 s), until Ctrl-C
  switch    the account the session's next request goes to, by the id show prints beside it (not
            a number or a label). It asks you first, at a terminal, and never from a pipe or a
            script. The proxy checks the account when the switch arrives; a request already
            running stays where it is.
  --session the session's canonical id: claude: and Claude Code's session id, or codex: and the
            Codex thread id; else QUOTA_SESSION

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


class Proxy:
    """The proxy's client resources, asked with the key over the address the environment pairs it with."""

    def __init__(self, env):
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
        headers = {'X-Quota-Session': session}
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
        print(f"Switched: the next request of {session} goes to {target.get('label', '')} (generation {ack.get('generation')}).")
        return 0
    why = ACK_REASONS.get(ack.get('reason'))
    if ack.get('reason') == 'account_unavailable':
        why = f"{target.get('label', '')} cannot serve {model} now"
    why = why or READ_REASONS.get(ack.get('reason')) or f"the proxy refused it ({ack.get('reason')})"
    print(f'Not switched: {why}. {session} stays on {on}.')
    return 1


def main(argv, env):
    args = list(argv)
    if '--help' in args or '-h' in args:
        print(USAGE, end='')
        return 0
    session = env.get('QUOTA_SESSION', '')
    if '--session' in args:
        at = args.index('--session')
        if at + 1 >= len(args) or args.count('--session') > 1:
            usage_error('--session is given once, with an id')
        session = args[at + 1]
        del args[at:at + 2]
    verb = args.pop(0) if args else 'show'
    if verb not in ('show', 'watch', 'switch'):
        usage_error(f'{verb}: the commands are show, watch and switch')
    want = args.pop(0) if verb == 'switch' and args else ''
    if args or (verb == 'switch' and not want):
        usage_error('switch takes one account' if verb == 'switch' else f'{verb} takes no argument')
    if not SESSION_ID.match(session):
        usage_error('the session is --session claude:<session id> or codex:<thread id>, or QUOTA_SESSION')
    if verb == 'switch' and not ACCOUNT_ID.match(want):
        raise Fail(f'{want} is not an account id, and a number or a label is not taken: pass the id quota-session show prints beside the account. Nothing was sent.', 2)
    proxy = Proxy(env)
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
