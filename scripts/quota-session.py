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

WINDOWS = os.name == 'nt'
if WINDOWS:
    import ctypes
    import locale
COMMAND = 'quota-session.cmd' if WINDOWS else 'quota-session'  # in a line to copy: Git Bash finds only the whole name
TEXT = {'encoding': 'utf-8', 'errors': 'replace'} if WINDOWS else {'text': True}  # what another program prints

USAGE = """\
Usage: quota-session [show] [--session <id>]
       quota-session watch [--session <id>]
       quota-session switch <account id> [--session <id>]
       quota-session identify --session claude:ID
       quota-session prefer ACCOUNT_ID --session claude:ID
       quota-session cancel-preference --session claude:ID
       quota-session statusline
       quota-session --version

  show      selected account, last service when different, quota left, reset, warnings and
            commands for eligible targets
  watch     show changes every 10 s until Ctrl-C
  switch    use the ID from show. Confirm at a terminal to change the next selection on
            the same provider. Active requests continue. If unconfirmed, check show again.
  identify  show the verified client reference for Settings after a successful main turn
  prefer    prefer one eligible account for the next main turn. Claude may charge.
  cancel-preference
            withdraw the pending choice. Both commands require terminal confirmation.
  statusline
            read-only Codex footer with the model, account and quota left or a warning.
            Register it with Codex and pick it under /statusline.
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

Only the key that owns the session reads it or switches it.
Exit 0: done. 1: command refused or cancelled. 2: a usage error. 3: the proxy
could not be asked, or has no session resource for a switch.
"""

RESOURCE = '/v0/resource/plugins/quota-pilot/'
SESSION_ID = re.compile(r'^(claude|codex):[A-Za-z0-9._:-]{1,240}$')
ACCOUNT_ID = re.compile(r'^[0-9a-f]{16}$')  # the plugin's opaque account id
LOOPBACK = re.compile(r'^(127\.0\.0\.1|localhost)(:[0-9]+)?$')
WATCH_SECONDS = 10  # the band's own read cadence

class Fail(Exception):
    """A failure to say on stderr, with the exit code it ends with."""

    def __init__(self, text, code=3):
        super().__init__(text)
        self.code = code


class InvalidSession(Fail):
    """The previous caller or thread can no longer be assumed."""


class RejectedKey(InvalidSession):
    pass


def usage_error(text):
    raise Fail(f'{text} (see quota-session --help)', 2)


def instant(value):
    """An RFC 3339 instant as Go writes it (up to nine fraction digits), in seconds; None if not one."""
    if not isinstance(value, str):
        return None
    m = re.match(r'^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)$', value or '')
    if not m:
        return None
    zone = '+00:00' if m.group(3) == 'Z' else m.group(3)
    try:
        at = datetime.datetime.fromisoformat(m.group(1) + zone).timestamp()
    except ValueError:
        return None
    return None if at <= 0 else at + float('0' + (m.group(2) or '.0'))


def short_model(model):
    return re.sub(r'^claude-', '', model or '')


def model_title(model):
    """Human label only. Match the requested model and send commands with the original IDs."""
    match = re.fullmatch(r'(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?', model, re.I)
    if not match:
        return model
    family, major, minor = match.groups()
    return f'{family.capitalize()} {major}' + (f'.{minor}' if minor else '')


def clock(value, now):
    """A time to come on the local clock, with the day when it is another; '' for none or one that has
    passed. Rounded up to the minute, as in the band, so it never says a time too early."""
    at = instant(value)
    if not at or at <= now:
        return ''
    local = datetime.datetime.fromtimestamp(math.ceil(at / 60) * 60)
    same_day = local.date() == datetime.datetime.fromtimestamp(now).date()
    return local.strftime('%H:%M' if same_day else '%Y-%m-%d %H:%M')


def counted_causes(stop):
    counts = stop.get('counts') or {}
    return [f"{words('rest_count' if key == 'resting' else key)} × {counts[key]}"
            for key in ('resting', 'cooling', 'rate_limited', 'used_up', 'reset_unknown') if counts.get(key)]


def stopped_line(stop, now, listed, compact=False):
    """A stop before anything is sent, as the band says it (stoppedWords in mod/hooks/wording.ts): the
    account, the cause and the time, each while it is known. Nothing here says that it may still start."""
    code = stop.get('code')
    label = next((c['label'] for c in listed if c['id'] == stop.get('account')), '')
    returning = code == 'accounts_off' and label
    at = (ledger_time if returning else clock)(stop.get('retry_at'), now)
    retry = at and (at if compact else words('retry_at').format(at))
    causes = {'used_up': ['used_up'], 'cooling': ['cooling'], 'rate_limited': ['rate_limited'],
              'retry_unknown': ['used_up', 'reset_unknown'], 'disabled': ['disabled'], 'unserved': ['unserved'],
              'signed_out': ['signed_out', 'sign_in_again'], 'no_offer': ['no_offer'],
              'all_resting': ['no_offer', 'rest_count'], 'mixed': ['no_offer']}
    if code == 'accounts_off':
        parts = [words('accounts_off'), words('back_at').format(label, at) if label and at else retry]
    elif isinstance(code, str) and code in causes:
        parts = [label, *map(words, causes[code]), *(counted_causes(stop) if code == 'mixed' and not compact else []), retry]
    else:
        parts = []
    said = ' · '.join(filter(None, parts))
    line = words('stopped_by').format(said) if said else words('stopped')
    return line if compact else f"{line} · {words('change_it')}"


# Match the band.
def stop_line(stop, now, compact=False, listed=()):
    if stop.get('qualified') is True:
        return stopped_line(stop, now, listed, compact)
    code = stop.get('code')
    if code in ('unserved', 'disabled'):
        return words(code)
    if code == 'mixed':
        parts = [words('mixed_rest' if (stop.get('counts') or {}).get('resting') else 'no_offer')]
        if not compact:
            parts += counted_causes(stop)
    elif code == 'retry_unknown':
        parts = [words('used_up'), words('reset_unknown')]
    elif code in ('rate_limited', 'cooling', 'used_up', 'all_resting', 'no_offer'):
        parts = [words(code)]
    else:
        return None
    at = clock(stop.get('retry_at'), now)
    if at:
        parts.append(at if compact else words('retry_at').format(at))
    elif not compact:
        parts.append(words('before_start'))
    return ' · '.join(parts)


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


def git_program():
    """git; on Windows by its whole path from PATH, or a git.exe in the current folder would run."""
    if not WINDOWS:
        return 'git'
    places = (os.path.join(d, 'git.exe') for d in os.environ.get('PATH', '').split(os.pathsep) if os.path.isabs(d))
    return next(filter(os.path.isfile, places), None)


def project_headers(env):
    """What QUOTA_SESSION_PROJECT=1 has a read tell of its session's project: the name of the git
    repository the current folder is in (a worktree's main repository, as the band names it) and its
    origin remote. Nothing without the opt-in or outside a repository, and never a path."""
    if env.get('QUOTA_SESSION_PROJECT') != '1':
        return {}

    program = git_program()
    if not program:
        return {}

    def git(*args):
        try:
            r = subprocess.run([program, *args], capture_output=True, **TEXT, timeout=5, stdin=subprocess.DEVNULL)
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
            raise Fail(words('down'))
        if status in (401, 403):
            raise RejectedKey(words('signin'))
        if status != 200 and status < 500 and status != 429:
            raise InvalidSession(words('invalid'))
        if status != 200:
            raise Fail(words('down'))
        try:
            doc = json.loads(body)
        except (ValueError, RecursionError):
            doc = None
        if not isinstance(doc, dict) or type(doc.get('schema_version')) is not int or doc['schema_version'] != 1:
            raise InvalidSession(words('invalid'))
        return doc

    def session(self, session, command=None, preference=None):
        headers = {'X-Quota-Session': session, **self.project}
        if preference:
            headers['X-Quota-Preference'] = preference
        if command is not None:
            headers['X-Quota-Session-Command'] = urllib.parse.quote(json.dumps(command, separators=(',', ':')), safe='')
        doc = self.get('session', headers)
        v = doc.get('session')
        if (not isinstance(doc.get('pool'), dict) or 'session' not in doc and not command or
                v is not None and (not isinstance(v, dict) or v.get('id') != session or
                not isinstance(doc.get('boot_id'), str) or not doc['boot_id'] or
                type(v.get('generation')) is not int or v['generation'] < 0)):
            raise InvalidSession(words('invalid'))
        if v is not None and not valid_reading(doc, v):
            raise InvalidSession(words('invalid'))
        return doc


def valid_reading(doc, session):
    # Fail closed before retaining any part of a malformed answer in a footer or watch.
    if not all(isinstance(session.get(k), str) for k in ('provider', 'model')):
        return False
    for key in ('auth_id', 'served_auth_id', 'served_model', 'next_auth_id', 'requested_model', 'takeover'):
        if key in session and not isinstance(session[key], str):
            return False
    if not isinstance(session.get('blocked', []), list) or not all(
            isinstance(value, str) for value in session.get('blocked', [])):
        return False
    stop = doc.get('stop') or {}
    if not isinstance(stop, dict) or not isinstance(stop.get('counts') or {}, dict):
        return False
    if (not all(isinstance(stop.get(k, ''), str) for k in ('account', 'provider'))
            or type(stop.get('qualified', False)) is not bool or type(doc.get('accounts_unread', False)) is not bool):
        return False
    for key in ('resting', 'cooling', 'rate_limited', 'used_up', 'reset_unknown'):
        n = (stop.get('counts') or {}).get(key, 0)
        if type(n) is not int or n < 0:
            return False
    for provider in doc['pool'].values():
        if not isinstance(provider, dict) or not isinstance(provider.get('credentials'), list):
            return False
        if 'choice' in provider and not valid_choice(provider['choice']):
            return False
        seen = set()
        for c in provider['credentials']:
            if (not isinstance(c, dict) or not isinstance(c.get('id'), str) or c['id'] in seen
                    or not isinstance(c.get('label'), str) or not isinstance(c.get('windows'), list)
                    or not all(type(c.get(k, False)) is bool for k in ('disabled', 'unavailable', 'incomplete', 'stale_coverage'))
                    or not isinstance(c.get('same_as', ''), str) or not isinstance(c.get('rest') or {}, dict)
                    or not isinstance(c.get('use', ''), str) or 'use_until' in c and not instant(c['use_until'])
                    or not all(type(c.get(k, 0)) is int for k in ('order', 'tier'))):
                return False
            seen.add(c['id'])
            windows = set()
            for w in c['windows']:
                if (not isinstance(w, dict) or not isinstance(w.get('kind'), str) or w['kind'] in windows
                        or type(w.get('remaining')) not in (int, float) or not 0 <= w['remaining'] <= 1
                        or type(w.get('stale', False)) is not bool
                        # Left out for a saved reading whose time the proxy no longer trusts.
                        or 'observed_at' in w and not instant(w['observed_at'])):
                    return False
                windows.add(w['kind'])
    return True


def valid_choice(choice):
    return (isinstance(choice, dict) and type(choice.get('limited')) is bool
            and all(type(choice.get(k)) is int for k in ('in_use', 'total')) and 0 <= choice['in_use'] <= choice['total'])


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def accounts(doc, provider):
    """The provider's accounts in the pool's order."""
    creds = ((doc.get('pool') or {}).get(provider) or {}).get('credentials') or []
    return sorted((c for c in creds if isinstance(c, dict) and c.get('id')), key=lambda c: c.get('order') or 0)


def reminder_line(doc, now, *, footer=False, muted=False):
    """One verified session reading. A cached or malformed fact cannot start a reminder."""
    session = doc.get('session')
    r = session.get('reminder') if isinstance(session, dict) else None
    if not isinstance(r, dict) or not isinstance(r.get('episode'), str) or not r['episode']:
        return None
    if not all(isinstance(r.get(k), str) for k in ('window', 'observed_at', 'valid_until', 'reset_at')):
        return None
    match = re.fullmatch(r'[1-9][0-9]{0,8}[dhms](?:@(?:opus|sonnet|fable))?', r['window'])
    at = instant(r['observed_at'])
    left = r.get('remaining')
    if not (match and at and at <= now < (instant(r['valid_until']) or 0) and now < (instant(r['reset_at']) or 0)
            and type(left) in (float, int) and 0 < left <= 1):
        return None
    alert = ' · '.join([words('low'), window_name(r['window']), left_label(left)])
    times = ' · '.join([ago(now-at), reset_label(r['reset_at'], now)])
    if footer:
        return {'type': 'text', 'children': [ui_text(alert, 'status-metadata' if muted else None, bold=not muted), ' · ' + times]}
    return alert + ' · ' + times


COPY = {
    'rate_limited': ('Rate limited', '請求頻率受限', '请求频率受限', 'Ограничена частота'),
    'cooling': ('Proxy cooldown', 'Proxy 冷卻中', '代理冷却中', 'Ограничение прокси'),
    'used_up': ('Quota used up', '額度已用完', '额度已用完', 'Квота исчерпана'),
    'reset_unknown': ('Reset time unknown', '重設時間未知', '重置时间未知', 'Срок сброса неизвестен'),
    'disabled': ('Check account settings', '請確認帳號設定', '请检查账号设置', 'Проверьте настройки аккаунтов'),
    'unserved': ('Model unavailable · choose another', '模型無法使用，請選擇其他模型', '模型不可用，请选择其他模型', 'Модель недоступна · выберите другую'),
    'no_offer': ('No account ready', '暫無可用帳號', '暂无可用账号', 'Нет готовых аккаунтов'),
    'all_resting': ('All resting · may still start', '全部暫停，仍可能啟動', '全部暂停，仍可能启动', 'Все на паузе · запуск возможен'),
    'mixed_rest': ('None ready · may still start', '暫無可用帳號，仍可能啟動', '暂无可用账号，仍可能启动', 'Нет готовых · запуск возможен'),
    'disabled_account': ('disabled', '已停用', '已停用', 'отключён'),
    'rest_count': ('resting', '暫停中', '暂停中', 'на паузе'),
    'back_in': ('back in {0}', '{0}後重試', '{0}后重试', 'повтор через {0}'),
    'before_start': ('Check again before starting', '開始前請重新確認', '开始前请重新确认', 'Проверьте перед запуском'),
    'retry_at': ('Earliest retry {0}', '最早可於 {0} 重試', '最早可于 {0} 重试', 'Повтор не раньше {0}'),
    'resting': ('Resting · may still start', '暫停中，仍可能啟動', '暂停中，仍可能启动', 'Пауза · запуск возможен'),
    'not_used': ('not used for now', '先不用', '先不用', 'пока не используется'),
    'not_used_until': ('not used for now, back {0}', '先不用，{0} 恢復', '先不用，{0} 恢复', 'пока не используется, вернётся {0}'),
    'new_account': ('new, not used yet', '新帳號，還沒使用', '新账号，还没使用', 'новый, не включён'),
    'taking_over': ('taking over for now', '暫時接手', '暂时接手', 'временно заменяет'),
    'in_use': ('{0} of {1} accounts in use', '用 {0} 個，共 {1} 個帳號', '用 {0} 个，共 {1} 个账号', 'Используется {0} из {1}'),
    'only_one': ('Only {0} is used', '只用 {0}', '只用 {0}', 'Используется только {0}'),
    'stopped': ('Stopped', '停下來了', '停下来了', 'Остановлено'),
    'stopped_by': ('Stopped: {0}', '停下來了：{0}', '停下来了：{0}', 'Остановлено: {0}'),
    'signed_out': ('Signed out', '登入失效', '登录失效', 'Вход истёк'),
    'sign_in_again': ('Sign in again on the proxy', '請在 proxy 重新登入', '请在代理重新登录', 'Войдите снова на прокси'),
    'accounts_off': ('All accounts are off', '帳號全部先不用了', '账号全部先不用了', 'Все аккаунты выключены'),
    'back_at': ('{0} back {1}', '{0} {1} 恢復', '{0} {1} 恢复', '{0} вернётся {1}'),
    'change_it': ('Change it in Quota Pilot, Settings', '到 Quota Pilot 的「設定」更改', '到 Quota Pilot 的“设置”更改', 'Изменить: Quota Pilot, «Настройки»'),
    'accounts_unread': ('Your choice of accounts could not be read. Every account is used.', '讀不到你選的帳號，現在每個帳號都會用。', '读不到你选的账号，现在每个账号都会用。', 'Не удалось прочитать ваш выбор аккаунтов. Сейчас используются все.'),
    'signin': ('Send a message, or check sign-in', '先傳一則訊息，或檢查登入', '先发一条消息，或检查登录', 'Отправьте сообщение или проверьте вход'),
    'invalid': ('Check proxy address and enable Quota Pilot', '請檢查 proxy 網址並啟用 Quota Pilot', '请检查代理地址并启用 Quota Pilot', 'Проверьте адрес прокси и включите Quota Pilot'),
    'last': ('Last', '上一輪', '上一轮', 'Последний'),
    'next': ('Next', '下一輪', '下一轮', 'Следующий'),
    'likely': ('Likely next', '下一輪可能使用', '下一轮可能使用', 'Вероятно далее'),
    'other': ('If {0} is unavailable, this session switches to {1}', '{0} 無法使用時，改用 {1}',
              '{0} 不可用时，改用 {1}', 'Если {0} недоступен, диалог перейдёт на {1}'),
    'removed': ('Removed account', '帳號已移除', '账号已移除', 'Аккаунт удалён'),
    # Before a reply, and after one the proxy cannot tie to its conversation: a read tells neither apart.
    'no_reply': ('No linked reply yet', '尚無已連結的回覆', '尚无已关联的回复', 'Связанных ответов пока нет'),
    'no_account': ('No account yet', '尚無帳號', '尚无账号', 'Аккаунта пока нет'),
    'unlinked': ('Thread not linked', '尚未連結對話', '尚未关联对话', 'Диалог не связан'),
    '5h': ('5-hour', '5 小時', '5 小时', '5 часов'),
    '7d': ('Weekly', '每週', '每周', 'Неделя'),
    '30d': ('30-day', '30 天', '30 天', '30 дней'),
    'span_d': ('{n}d', '{n} 天', '{n} 天', '{n} дн.'),
    'span_h': ('{n}h', '{n} 小時', '{n} 小时', '{n} ч'),
    'span_m': ('{n}m', '{n} 分鐘', '{n} 分钟', '{n} мин'),
    'span_s': ('{n}s', '{n} 秒', '{n} 秒', '{n} с'),
    'secondary': ('Secondary', '次要時段', '次要时段', 'Второй лимит'),
    'today': ('today {0}', '今天 {0}', '今天 {0}', 'сегодня в {0}'),
    'resets': ('resets {0}', '{0} 重設', '{0} 重置', 'сброс {0}'),
    'date': ('{0}/{1}', '{0}/{1} {2}', '{0}/{1} {2}', '{1:02}.{0:02}'),
    'days': ('Mon Tue Wed Thu Fri Sat Sun', '週一 週二 週三 週四 週五 週六 週日', '周一 周二 周三 周四 周五 周六 周日', 'пн вт ср чт пт сб вс'),
    'stale': ('stale', '資料過時', '数据过时', 'устарело'),
    'incomplete': ('incomplete', '讀數不完整', '读数不完整', 'неполные данные'),
    'confirming': ('confirming', '確認中', '确认中', 'подтверждается'),
    'age_unknown': ('unknown', '未知', '未知', 'нет данных'),
    'times_unknown': ('Reading and reset times unknown', '讀取與重設時間未知', '读取和重置时间未知', 'Время замера и сброса неизвестно'),
    'unread': ('No reading yet', '尚無讀數', '暂无读数', 'Нет данных'),
    'footer_now': ('now', '剛剛', '刚刚', 'только что'),
    'now': ('just now', '剛剛', '刚刚', 'только что'),
    'ago': ('{0} ago', '{0}前', '{0}前', '{0} назад'),
    'short_m': ('{n}m', '{n} 分', '{n} 分', '{n} мин'),
    'no_replacement': ('No replacement available', '沒有可用的替代模型', '没有可用的替代模型', 'Нет доступной замены'),
    'held': ('Route paused', '已暫停改用其他模型', '已暂停改用其他模型', 'Маршрут приостановлен'),
    'auto': ('Automatic replacement', '自動替代', '自动替代', 'Автозамена'),
    'manual': ('Chosen model', '指定模型', '指定模型', 'Выбранная модель'),
    'requested': ('Requested', '原模型', '原模型', 'Запрошена'),
    'switch': ('Switch account to', '切換帳號至', '切换账号至', 'Сменить аккаунт на'),
    'cold': ('Cache may be rebuilt. Active requests continue.', '可能重建快取。執行中的請求會繼續。', '可能重建缓存。进行中的请求会继续。', 'Кэш может обновиться. Активные запросы продолжатся.'),
    'selected': ('Switched to', '已切換至', '已切换到', 'Выбран аккаунт'),
    'already': ('Already selected', '已選取', '已选择', 'Уже выбран'),
    'id': ('Use the ID from show.', '請使用 show 列出的帳號 ID。', '请使用 show 列出的账号 ID。', 'Укажите ID из show.'),
    'other_provider': ('Choose the same provider.', '請選擇相同供應商。', '请选择相同供应商。', 'Выберите того же провайдера.'),
    'down': ('Connection failed', '連線失敗', '连接失败', 'Нет соединения'),
    'late': ('Timed out', '等候逾時', '等待超时', 'Время истекло'),
    'loading': ('Reading…', '讀取中…', '读取中…', 'Загрузка…'),
    'error': ('error', '錯誤', '错误', 'ошибка'),
    'low': ('Low quota', '額度偏低', '额度偏低', 'Мало квоты'),
    'left': ('{n} left', '剩 {n}', '剩 {n}', 'осталось {n}'),
    'extra_other_provider': ('This session is now routed to another provider', '這段對話目前改走其他供應商', '这段对话目前改走其他供应商', 'Этот диалог теперь идёт через другого провайдера'),
    'extra_model_variant': ('This variant is unsupported', '此模型版本不支援單次指定', '此模型版本不支持单次指定', 'Этот вариант модели не поддерживается'),
    'extra_model_uncovered': ('Another model in this turn lacks permission', '這一輪有其他模型尚未授權', '这一轮有其他模型尚未授权', 'Нет разрешения для другой модели этого запроса'),
    'extra_main_uncovered': ('Allow this model in Settings', '請先在設定中允許這個模型', '请先在设置中允许这个模型', 'Разрешите модель в настройках'),
    'extra_scope_inactive': ('This client lacks permission', '這個用戶端尚未獲得授權', '这个客户端尚未获得授权', 'У клиента нет разрешения'),
    'extra_pick_unjoined': ("Couldn't verify the last request", '無法確認上一輪請求', '无法确认上一轮请求', 'Не удалось проверить последний запрос'),
    'extra_request_unverified': ('Standard mode required', '請確認這一輪使用標準模式', '请确认这一轮使用标准模式', 'Нужен стандартный режим'),
    'included_service': ('Included quota available', '尚有方案額度', '套餐仍有额度', 'Доступна квота тарифа'),
    'included_unknown': ('Refresh included quota', '請更新方案額度', '请更新套餐额度', 'Обновите данные о квоте тарифа'),
    'extra_unavailable': ('No eligible account', '沒有可指定的帳號', '没有可指定的账号', 'Нет подходящего аккаунта'),
    'ambiguous': ('Shared session. Use a new one.', '多個用戶端共用這段對話，請另開對話', '多个客户端共用这段对话，请新建对话', 'Общий диалог. Начните новый.'),
    'expired': ('Preference expired', '單次指定已過期', '单次指定已过期', 'Срок выбора истёк'),
    'claimed': ('Used for one selection', '已用於這一次選擇', '已用于这一次选择', 'Учтено при одном выборе'),
    'not_offered': ('Account unavailable this turn', '這一輪無法選用此帳號', '这一轮无法选用此账号', 'Аккаунт недоступен для этого запроса'),
    'account_unavailable': ('Choose another account', '請選擇其他帳號', '请选择其他账号', 'Выберите другой аккаунт'),
    'stale_generation': ('Session changed. Check again.', '對話已變更，請重新確認', '对话已更改，请重新确认', 'Диалог изменился. Проверьте ещё раз.'),
    'unconfirmed': ('Unconfirmed. Check status.', '尚未確認，請查看狀態', '尚未确认，请查看状态', 'Нет подтверждения. Проверьте статус.'),
    'not_applied': ('Not applied', '未套用', '未应用', 'Не применено'),
    'invalid_command': ('Not applied: the model changed. Check again.', '未套用：模型已變更，請重新確認', '未应用：模型已更改，请重新确认', 'Не применено: модель изменилась. Проверьте ещё раз.'),
    'unknown_account': ('Not applied: account not found', '未套用：找不到這個帳號', '未应用：找不到这个账号', 'Не применено: аккаунт не найден'),
    'command_id_reused': ('Not applied: command already used', '未套用：這個指令編號已用過', '未应用：这个命令编号已用过', 'Не применено: команда уже использована'),
    'unsupported_action': ('Not applied: unsupported command', '未套用：不支援這個指令', '未应用：不支持这个命令', 'Не применено: команда не поддерживается'),
    'not_owned': ('Not applied: this client does not own the session. Send one successful turn with it first.', '未套用：這段對話不屬於這個用戶端。請先用它成功完成一輪對話。', '未应用：这段对话不属于这个客户端。请先用它成功完成一轮对话。', 'Не применено: диалог не принадлежит этому клиенту. Сначала получите в нём один успешный ответ.'),
    'superseded': ('Replaced', '已改選', '已改选', 'Выбор заменён'),
    'cancelled': ('Cancelled', '已取消', '已取消', 'Отменено'),
    'skipped': ('Skipped', '已略過', '已跳过', 'Пропущено'),
    'warning': ('One turn · Claude may charge', '只限下一輪，可能產生額外費用', '仅限下一轮，可能产生额外费用', 'Один запрос · Claude может списать средства'),
    'prefer': ('Prefer', '優先使用', '优先使用', 'Предпочесть'),
    'cancel': ('Cancel preference', '取消單次指定', '取消单次指定', 'Отменить выбор'),
    'pending': ('Pending', '等待下一輪', '等待下一轮', 'Ожидает запроса'),
    'retry_held': ('Retry in progress', '正在重試', '正在重试', 'Повтор запроса'),
    'expires': ('expires', '到期時間', '到期时间', 'до'),
    'tty': ('Confirmation requires a terminal.', '請在終端機確認。', '请在终端确认。', 'Подтвердите в терминале.'),
    'claude': ('Choose a Claude session.', '請選擇 Claude 對話。', '请选择 Claude 对话。', 'Выберите диалог Claude.'),
    'none': ('No pending preference.', '沒有待用的單次指定。', '没有待用的单次指定。', 'Нет ожидающего выбора.'),
    'choose': ('Use an eligible ID from show.', '請使用 show 列出的可指定帳號 ID。', '请使用 show 列出的可指定账号 ID。', 'Выберите доступный ID из show.'),
    'confirm': ('Confirm?', '確認嗎？', '确认吗？', 'Подтвердить?'),
    'unchanged': ('No command sent.', '未送出指令。', '未发送命令。', 'Команда не отправлена.'),
}

# What a receipt the proxy rejected says: the reason in words, never unconfirmed.
REJECTED = ('stale_generation', 'account_unavailable', 'ambiguous', 'invalid_command', 'unknown_account',
            'extra_other_provider', 'command_id_reused', 'unsupported_action', 'not_owned', 'extra_pick_unjoined',
            'extra_request_unverified', 'extra_model_variant', 'extra_scope_inactive', 'extra_model_uncovered',
            'extra_main_uncovered', 'included_service', 'included_unknown', 'extra_unavailable')


def words(key):
    spoken = os.environ.get('LC_ALL') or os.environ.get('LC_MESSAGES') or os.environ.get('LANG', '')
    if WINDOWS and not spoken:  # no terminal names it there: the language of Windows itself
        spoken = locale.windows_locale.get(ctypes.windll.kernel32.GetUserDefaultUILanguage(), '')
    lang = spoken.lower().replace('_', '-')
    index = 1 if lang.startswith(('zh-tw', 'zh-hant')) else 2 if lang.startswith('zh') else 3 if lang.startswith('ru') else 0
    return COPY.get(key if isinstance(key, str) else '', COPY['unconfirmed'])[index]


def preference_result(doc):
    v = doc['session']
    choice = v.get('extra_choice')
    if not isinstance(choice, dict):
        return ''
    code = choice.get('reason_code')
    if choice.get('status') == 'closed' and isinstance(code, str):
        if code in ('claimed', 'cancelled', 'expired', 'superseded'):
            return words(code)
        return f"{words('skipped')} · {words(code)}"
    if choice.get('status') != 'pending':
        return words('unconfirmed')
    stamp = choice.get('expires_at')
    deadline = instant(stamp) if isinstance(stamp, str) else None
    generated = instant(doc.get('generated_at'))
    if not deadline or not generated or deadline > generated + 600:
        return words('unconfirmed')
    if deadline <= generated:
        return words('expired')
    account = choice.get('account')
    label = next((c.get('label') for c in accounts(doc, 'claude') if c['id'] == account), '')
    expiry = time.strftime('%Y-%m-%d %H:%M:%S %Z', time.localtime(deadline))
    return f"{words('pending')} · {label or account} · {choice.get('model')} · {words('expires')} {expiry}"


def preference(proxy, session, verb, want):
    if not session.startswith('claude:'):
        raise Fail(words('claude'), 2)
    if verb != 'identify' and not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise Fail(words('tty'), 2)
    doc = proxy.session(session, preference='identify' if verb == 'identify' else 'view')
    v = doc.get('session')
    if not isinstance(v, dict) or v.get('id') != session:
        raise Fail(words('ambiguous' if doc.get('reason') == 'ambiguous' else 'no_reply'), 1)
    offer = v.get('extra_offer') or {}
    if not isinstance(offer, dict):
        raise Fail(words('unconfirmed'))
    if verb == 'identify':
        if offer.get('reason_code') == 'ambiguous':
            raise Fail(words('ambiguous'), 1)
        ref = offer.get('selector')
        if not isinstance(ref, str) or not re.fullmatch('sel-[a-f0-9]{24}', ref):
            raise Fail(words('unconfirmed'), 1)
        print(ref)
        return 0
    generation, boot = v.get('generation'), doc.get('boot_id')
    if type(generation) is not int or generation < 0 or not isinstance(boot, str) or not boot:
        raise Fail(words('unconfirmed'))
    cancel = verb == 'cancel-preference'
    command = {'command_id': uuid.uuid4().hex, 'generation': generation, 'session': session,
               'boot_id': boot, 'action': 'cancel_preference' if cancel else 'extra_usage'}
    if cancel:
        choice = v.get('extra_choice')
        if not isinstance(choice, dict) or choice.get('status') != 'pending' or not choice.get('command_id'):
            raise Fail(words('none'), 1)
        want, model = choice.get('account'), choice.get('model')
        command['choice_id'] = choice['command_id']
    else:
        targets = offer.get('targets')
        model = offer.get('model')
        if v.get('provider') != 'claude' or offer.get('reason_code') != 'conditional':
            raise Fail(words(offer.get('reason_code') or 'extra_main_uncovered'), 1)
        if not isinstance(targets, list) or want not in targets:
            raise Fail(words('choose'), 1)
    match = [c for c in accounts(doc, 'claude') if c['id'] == want]
    if (not isinstance(want, str) or not ACCOUNT_ID.fullmatch(want) or
            not isinstance(model, str) or not re.fullmatch('claude-[a-z0-9-]+', model) or
            (not cancel and (len(match) != 1 or model != (v.get('requested_model') or v.get('model'))))):
        raise Fail(words('unconfirmed'))
    label = match[0].get('label', '') if match else ''
    command.update(account=want, model=model)
    title = words('cancel' if cancel else 'prefer')
    print(f'{title} {label} ({want}) · {model}')
    if not cancel:
        print(words('warning'))
    try:
        yes = input(words('confirm') + ' [y/N] ').strip().lower() in ('y', 'yes')
    except (EOFError, KeyboardInterrupt):
        yes = False
    if not yes:
        print(words('unchanged'))
        return 1
    try:
        after = proxy.session(session, command, preference='view')
    except Fail:
        raise Fail(words('unconfirmed')) from None
    ack, current = after.get('ack'), after.get('session')
    if (after.get('boot_id') != boot or not isinstance(ack, dict) or any(ack.get(k) != command.get(k) for k in
            ('action', 'account', 'model', 'command_id', 'choice_id'))):
        raise Fail(words('unconfirmed'))
    if ack.get('status') == 'rejected':
        reason = ack.get('reason')
        raise Fail(words(reason if reason in REJECTED else 'not_applied'), 1)
    if not isinstance(current, dict) or current.get('id') != session:
        raise Fail(words('unconfirmed'))
    result = current.get('extra_choice')
    issued = instant(ack.get('at'))
    generated = instant(after.get('generated_at'))
    expires = instant(ack.get('expires_at'))
    if (not issued or not generated or issued > generated or type(current.get('generation')) is not int or
            ack.get('status') != 'applied' or type(ack.get('generation')) is not int or
            ack['generation'] != generation or current.get('generation') != generation or
            not isinstance(result, dict) or result.get('model') != model or result.get('account') != want or
            result.get('command_id') != command.get('choice_id', command['command_id'])):
        raise Fail(words('unconfirmed'))
    if cancel:
        if result.get('status') != 'closed' or result.get('reason_code') != 'cancelled':
            raise Fail(words('unconfirmed'))
    elif (ack.get('reason') != 'conditional' or result.get('status') != 'pending' or
          not expires or generated >= expires or abs(expires - issued - 600) > 0.001 or
          ack['expires_at'] != result.get('expires_at')):
        raise Fail(words('unconfirmed'))
    print(preference_result(after))
    return 0


def seats(listed):
    """Each account once, as the band has it (seats in mod/hooks/logic.ts): the sign-in it counts under, or its
    first in use where that one is off."""
    used = [c for c in listed if in_use(c) and not c.get('disabled')]
    chosen = [c if in_use(c) else next((u for u in used if u.get('same_as') == c['id']), c)
              for c in listed if not c.get('same_as')]
    return [c for c in listed if c in chosen]


def switch_targets(listed, session):
    current = session.get('auth_id')
    group = next((c.get('same_as') for c in listed if c['id'] == current), None) or current
    return [c for c in seats(listed) if ACCOUNT_ID.fullmatch(c['id']) and (c.get('same_as') or c['id']) != group
            and c.get('tier', 0) < 3 and not (c.get('disabled') or c.get('unavailable'))
            and c['id'] not in (session.get('blocked') or [])]


def window_name(kind):
    """A quota window as the Ledger names it: 7d_fable is "Weekly Fable"."""
    window, _, slot = kind.partition('#')
    span, *family = re.split('[_@]', window)
    if span in ('5h', '7d', '30d'):
        span = words(span)
    elif re.fullmatch('[0-9]+[dhms]', span):
        span = words(f'span_{span[-1]}').format(n=span[:-1])
    name = ' '.join([span, *(w.capitalize() for w in family)])
    return f"{name} · {words('secondary')}" if slot == 'secondary' else name


def left_label(left):
    """Match leftFigure in mod/hooks/phrases.ts, including positive fractions below 1%."""
    value = '<1%' if 0 < left < .01 else f'{math.floor(left * 100 + .5)}%'
    return words('left').format(n=value)


def reset_label(value, now, stale=False):
    when = ledger_time(value, now)
    return words('resets').format(when) if when else words('reset_unknown') if value or stale else ''


def ledger_time(value, now):
    """Match the Ledger's local date and minute, including a date across midnight."""
    at = instant(value)
    if not at or at <= now:
        return ''
    try:
        d = datetime.datetime.fromtimestamp(math.floor(at / 60 + .5) * 60)
    except (ValueError, OverflowError, OSError):
        return ''
    hour = d.strftime('%H:%M')
    if d.date() == datetime.datetime.fromtimestamp(now).date():
        when = words('today').format(hour)
    else:
        date = words('date').format(d.month, d.day, words('days').split()[d.weekday()])
        when = f'{date} {hour}'
    return when


def ago(seconds):
    """Same units and rounding as fmtDuration and meterOf in the band."""
    if seconds < 60:
        return words('now')
    hours, minutes = divmod(math.floor(seconds / 60 + .5), 60)
    if hours >= 24:
        span = [words('span_d').format(n=hours // 24), words('span_h').format(n=hours % 24)]
    elif hours:
        span = [words('span_h').format(n=hours)]
        if hours < 10 and minutes:
            span.append(words('short_m').format(n=minutes))
    else:
        span = [words('span_m').format(n=minutes)]
    return words('ago').format(' '.join(span))


def balance_color(left):
    """Match the Ledger and Settings levelOf thresholds on the original fraction."""
    return 'red' if left < .30 else 'yellow' if left < .70 else 'green'


def gauge(left):
    """Four cells for a colour display. A positive reading always has a visible tip."""
    halves = max(int(left > 0), math.floor(left * 8 + .5))
    fill = '━' * (halves // 2) + ('╸' if halves % 2 else '')
    return fill, '─' * (4 - len(fill))


def reading(c, now, *, footer=False, cached=False, blocked=False):
    """Render a single limiting window. Only a measured balance gets a warning colour."""
    kind = c.get('limiting_window')
    w = next((w for w in c.get('windows') or [] if w.get('kind') == kind), {})
    left = w.get('remaining')
    observed = instant(w.get('observed_at'))
    if not kind or type(left) not in (int, float) or not 0 <= left <= 1:
        return ui_text(words('unread'), 'status-metadata') if footer else words('unread')
    detail = []
    stale = c.get('stale_coverage') or w.get('stale') or w.get('coverage') == 'stale'
    if c.get('incomplete'):
        detail.append(words('incomplete'))
    if stale:
        detail.append(words('stale'))
    if w.get('confirming') or w.get('coverage') == 'confirming':
        detail.append(words('confirming'))
    muted = (cached or blocked or bool(detail) or left == 0 or c.get('disabled') or not in_use(c)
             or c.get('unavailable'))
    age = ago(now-observed) if observed else words('age_unknown')
    reset = reset_label(w.get('reset_at'), now, stale)
    if not observed and reset == words('reset_unknown'):
        age, reset = words('times_unknown'), ''
    name, value = window_name(kind), left_label(left)
    color = 'status-metadata' if muted else balance_color(left)
    fill, track = gauge(left)
    if footer:
        # Keep the reading and age together ahead of the longer calendar date.
        tail = '  ' + ' · '.join(detail) if detail else ''
        tail += '  ' + (words('footer_now') if age == words('now') else age)
        if reset:
            tail += '  ' + reset
        return {'type': 'text', 'children': [
            name + ' ', ui_text(fill, color), ui_text(track, 'status-metadata'), ' ',
            ui_text(value, 'status-metadata' if muted else None, bold=not muted),
            ui_text(tail)]}
    detail.append(age)
    if reset:
        detail.append(reset)
    if sys.stdout.isatty() and os.environ.get('TERM', 'dumb') != 'dumb' and not os.environ.get('NO_COLOR'):
        style = {'status-metadata': '2', 'red': '31', 'yellow': '33', 'green': '32'}[color]
        bar = f'\033[{style}m{fill}\033[0m\033[2m{track}\033[0m'
        return ' · '.join([f"{name} {bar} \033[{2 if muted else 1}m{value}\033[0m", *detail])
    return ' · '.join([name, value, *detail])


def summary(doc, asked=None):
    """Shared by show, watch and the read-only footer."""
    s = doc['session']
    labels = {c['id']: c['label'] for p in doc['pool'] for c in accounts(doc, p)}
    def seat(key):
        return labels.get(key, words('removed' if key else 'no_account'))
    on, last = s.get('auth_id'), s.get('served_auth_id')
    model, served = short_model(s.get('model')), short_model(s.get('served_model'))
    if asked and asked != (short_model(s.get('requested_model')) or model):
        previous = ' '.join(filter(None, (seat(last) if last else '', model_title(served))))
        heading = f"{words('last')} {previous} · " if previous else ''
        return heading + words('next'), asked, None
    current = next((c for c in accounts(doc, s['provider']) if c['id'] == on), {})
    if last and (last != on or served and served != model):
        previous = ' '.join(filter(None, (seat(last), model_title(served) if served != model else '')))
        heading = f"{words('last')} {previous} · {words('next')} {seat(on)}"
    else:
        heading = seat(on)
    return heading, model, current


def resting(c, now):
    """An account's rest and when it is tried again, as the band says it; '' when it does not rest."""
    left = (instant((c.get('rest') or {}).get('until')) or 0) - now
    if left <= 0:
        return ''
    # The band's rounding (fmtDuration in mod/hooks/wording.ts).
    hours, minutes = divmod(math.floor(left / 60 + .5), 60)
    span = [words('span_h').format(n=hours)] if hours else []
    if left <= 30 or minutes and hours < 10:
        span.append(words('span_m').format(n=minutes or '<1'))
    return f"{words('rest_count')} · {words('back_in').format(' '.join(span))}"


def in_use(c):
    """Whether the choice of accounts has it in use; a plugin older than the choice does not say, and uses all."""
    return not c.get('use') or c['use'] in ('on', 'lent', 'filling')


def not_used(c, now, compact=False):
    """What an account that is not used says, with when it comes back by itself."""
    if c.get('disabled'):
        return words('disabled_account')
    if c['use'] == 'new':
        return words('new_account')
    back = '' if compact else ledger_time(c.get('use_until'), now)
    return words('not_used_until').format(back) if back else words('not_used')


def choice_line(doc, provider):
    """How many of the provider's accounts are in use, or the only one; '' while none is left out or
    all are disabled."""
    choice = doc['pool'].get(provider, {}).get('choice') or {}
    if not choice.get('limited') or not choice['total']:
        return ''
    only = next((c for c in accounts(doc, provider) if in_use(c) and not c.get('disabled')), None)
    if choice['in_use'] == 1 and only:
        return words('only_one').format(only['label'])
    return words('in_use').format(choice['in_use'], choice['total'])


def next_line(doc, now, compact=False):
    """Why the selected account may not serve the next request, and the one likely to: the band's
    warning of a move, in its words."""
    session = doc['session']
    listed = {c['id']: c for c in accounts(doc, session['provider'])}
    current, likely = listed.get(session.get('auth_id'), {}), listed.get(session.get('next_auth_id'))
    if current and not in_use(current):
        why = not_used(current, now, compact)
    else:
        why = resting(current, now)
    parts = [current['label'], why] if why else []
    if likely and likely is not current:
        parts.append(f"{words('likely')} {likely['label']}")
    return ' · '.join(parts)


def route_warning(doc, now, compact=False):
    session = doc['session']
    route = session.get('route')
    if session.get('route_note') and isinstance(route, dict) and route.get('model'):
        return words('held') + ' · ' + model_title(short_model(route['model']))
    stop = doc.get('stop')
    said = stop_line(stop, now, compact, accounts(doc, stop.get('provider'))) if isinstance(stop, dict) else None
    return said or (words('no_replacement') if session.get('route_note') else None)


def on_session(name):
    """--session with an id in a command to copy; cmd passes single quotes on as part of the id."""
    return f'--session "{name}"' if WINDOWS else f"--session '{name}'"


def render(doc, now, reminder=None):
    session = doc.get('session')
    if not isinstance(session, dict):
        return words('ambiguous' if doc.get('reason') == 'ambiguous' else 'no_reply')
    provider = session['provider']
    listed = accounts(doc, provider)
    label = {c['id']: c.get('label', '') for c in listed}
    heading, model, current = summary(doc)
    lines = [f'{heading} · {model_title(model)}', reading(current, now, blocked=current.get('id') in session.get('blocked', []))]
    limited = choice_line(doc, provider)
    if limited:
        lines.append(limited)
    retry = session.get('retry')
    if session['id'].startswith('claude:') and isinstance(retry, dict) and instant(retry.get('try_started_at')):
        lines.insert(0, words('retry_held'))
    warning = route_warning(doc, now)
    if warning:
        lines.append(warning)
    if reminder:
        lines.append(reminder)
    requested = short_model(session.get('requested_model'))
    if requested and requested != model:
        lines.append(f"{words('requested')} {model_title(requested)}")
    route = session.get('route')
    if isinstance(route, dict) and route.get('model') and not session.get('route_note'):
        lines.append(words('auto' if route.get('auto') else 'manual'))
    coming = next_line(doc, now)
    if coming:
        lines.append(coming)
    if doc.get('accounts_unread'):
        lines.append(words('accounts_unread'))
    on, other = session.get('auth_id'), session.get('takeover')
    if session.get('next_auth_id') in (None, '', on) and on in label and other in label and other != on:
        lines.append(words('other').format(label[on], label[other]))
    if provider == 'claude' and isinstance(session.get('extra_offer'), dict):
        offer = session['extra_offer']
        result = preference_result(doc)
        if result:
            lines.append(result)
        name = session['id']
        choice = session.get('extra_choice')
        if isinstance(choice, dict) and choice.get('status') == 'pending' and result not in (words('expired'), words('unconfirmed')):
            lines.append(f'  {COMMAND} cancel-preference {on_session(name)}')
        elif offer.get('reason_code') == 'conditional' and isinstance(offer.get('targets'), list):
            for target in offer['targets']:
                if isinstance(target, str) and ACCOUNT_ID.fullmatch(target) and target in label:
                    lines.append(f'  {label[target]} · {COMMAND} prefer {target} {on_session(name)}')
        elif not result and offer.get('reason_code'):
            lines.append(words(offer['reason_code']))
    for c in switch_targets(listed, session):
        covers = limited and in_use(c) and c.get('use') not in (None, '', 'on')
        name = ' · '.join(filter(None, [c['label'], words('taking_over') if covers else '', resting(c, now)]))
        command = f"{COMMAND} switch {c['id']} {on_session(session['id'])}"
        if c.get('limiting_window'):
            lines.extend(['', f"{name} · {reading(c, now)}", command])
        else:
            lines.append(f"  {name} · {command}")
    return '\n'.join(lines)


def show(proxy, session):
    doc = proxy.session(session, preference='view')
    now = time.time()
    return render(doc, now, reminder_line(doc, now))


def watch(proxy, session):
    last = None
    shown = set()
    while True:
        line = None
        try:
            doc = proxy.session(session, preference='view')
            now = time.time()
            text = render(doc, now)
            reminder = reminder_line(doc, now)
            if reminder:
                episode = doc['session']['reminder']['episode']
                if episode not in shown:
                    shown.add(episode)
                    line = reminder
        except Fail as e:
            text = f'quota-session: {e}'
        if text != last or line:
            if last is not None and sys.stdout.isatty():
                if WINDOWS:  # whose older windows print the escapes instead of following them
                    os.system('cls')
                else:
                    print('\033[2J\033[H', end='')
            output = render(doc, now, line) if line else text
            print(f"[{time.strftime('%H:%M:%S')}]\n{output}\n", flush=True)
            last = text
        time.sleep(WATCH_SECONDS)


def switch(proxy, session, want):
    # A switch is a person's choice, made at a terminal: never from a pipe, a script or an agent's tool.
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise Fail(words('tty'), 2)
    doc = proxy.session(session)
    current = doc.get('session')
    if not current:
        raise Fail(words('ambiguous' if doc.get('reason') == 'ambiguous' else 'no_reply'), 1)
    provider = current['provider']
    listed = accounts(doc, provider)
    target = next((c for c in listed if c['id'] == want), None)
    if not target:
        other = any(c['id'] == want for p in doc['pool'] for c in accounts(doc, p))
        raise Fail(words('other_provider' if other else 'id'), 1)
    if want == current.get('auth_id'):
        print(words('already'), target['label'])
        return 0
    if target not in switch_targets(listed, current):
        raise Fail(words('account_unavailable'), 1)
    if target.get('limiting_window'):
        print(f"{target['label']} · {reading(target, time.time())}")
    print(words('cold'))
    question = f"{words('switch')} {target['label']} ({want})? [y/N] "
    try:
        answer = input(question)
    except (EOFError, KeyboardInterrupt):
        print()
        answer = ''
    if answer.strip().lower() not in ('y', 'yes'):
        print(words('cancelled'))
        return 1
    generation = current['generation']
    command = {'command_id': uuid.uuid4().hex, 'action': 'switch', 'account': want,
               'generation': generation, 'session': session, 'boot_id': doc['boot_id'], 'model': current['model']}
    try:
        after = proxy.session(session, command)
    except Fail:
        raise Fail(words('unconfirmed')) from None
    ack, state = after.get('ack'), after.get('session')
    if (after.get('boot_id') != doc['boot_id'] or not isinstance(ack, dict) or
            any(ack.get(k) != command[k] for k in ('command_id', 'action', 'account', 'model')) or
            type(ack.get('generation')) is not int or not instant(ack.get('at'))):
        raise Fail(words('unconfirmed'))
    if ack.get('status') == 'rejected':
        reason = ack.get('reason')
        raise Fail(words(reason if reason in REJECTED or reason == 'other_provider' else 'not_applied'), 1)
    if (ack.get('status') != 'applied' or not state or state['model'] != current['model'] or
            state['provider'] != provider or state.get('auth_id') != want or
            ack['generation'] != state['generation'] or ack['generation'] != generation + 1):
        raise Fail(words('unconfirmed'))
    note_switch()
    print(words('selected'), target['label'])
    return 0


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
READ_WAIT = 0.25  # how long a footer read waits for the proxy before it shows what it has
LATE_SECONDS = 5  # a read running this long is drawn as not answered
KEPT_THREADS = 32  # answers kept; the thread read longest ago goes first


class Reading:
    """What the status line read last for one host, principal and thread."""

    def __init__(self):
        self.doc = None
        self.at = 0.0  # when doc was read
        self.had = False  # whether the proxy ever gave one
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
        self.refusals = 0  # keys refused so far: an answer to a read begun before one is dropped
        try:
            self.proxy, self.problem = Proxy(env), None
        except Fail as e:
            self.proxy, self.problem = None, words('invalid')

    def tree(self, state):
        thread = state.get('thread') if isinstance(state, dict) else None
        thread = thread if isinstance(thread, dict) else {}
        model = thread.get('model') if isinstance(thread.get('model'), dict) else {}
        asked = short_model(model.get('id') or model.get('display_name') or '')
        if self.proxy is None:
            return footer(ui_text(words('error'), 'red', bold=True), ui_text(self.problem))
        tid = thread.get('id')
        if not isinstance(tid, str) or not SESSION_ID.match('codex:' + tid):
            return footer(ui_text(words('unlinked'), 'status-metadata'))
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
                threading.Thread(target=self.read, args=(key, r, r.busy, self.refusals), daemon=True).start()
            busy, since = r.busy, r.tried
        if busy is not None:
            busy.wait(max(0, min(READ_WAIT, since + LATE_SECONDS - self.clock())))
        with self.lock:
            return draw(r.doc, r.error, r.at, asked, self.clock(), r.tried if r.busy is not None else None, r.had)

    def read(self, key, r, done, refusals):
        try:
            doc = self.proxy.session('codex:' + key[2])
            error = None
        except Fail as e:
            error = e
        except Exception:
            error = InvalidSession(words('invalid'))
        with self.lock:
            if isinstance(error, RejectedKey):
                # The key is every thread's: none keeps its account. Each keeps when it last asked,
                # so a refused key is tried again no more often than an accepted one.
                self.refusals += 1
                for held in (r, *self.readings.values()):
                    held.doc, held.error = None, str(error)
            elif refusals == self.refusals:
                if error is None:
                    r.doc, r.at, r.error, r.had = doc, self.clock(), None, True
                elif isinstance(error, InvalidSession):
                    r.doc, r.error = None, str(error)
                else:
                    r.error = words('down')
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


def draw(doc, error, at, asked, now, since, had=False):
    late = since is not None and now - since >= LATE_SECONDS
    if not doc:
        if error == words('signin') and not had:
            return footer(ui_text(error, 'status-metadata'))
        if error or late:
            return footer(ui_text(words('error'), 'red', bold=True), ui_text(error or words('late')))
        return footer(ui_text(model_title(asked)), ui_text(words('loading'), 'status-metadata'))
    if not doc.get('session'):
        return footer(ui_text(words('no_reply' if doc.get('reason') in ('not_owned', 'not_verified') else 'unlinked')))
    heading, model, current = summary(doc, asked)
    stale = error or late or (since is not None and now - at > 3 * WATCH_SECONDS)
    parts = []
    if stale:
        parts.append(ui_text(words('stale') + ' · ' + (error or words('late')), 'yellow', bold=True))
    if current is None:
        return footer(*parts, ui_text(heading), ui_text(model_title(model)))
    session = doc['session']
    coming = next_line(doc, now, compact=True)
    # The band's order: a certain move outranks low quota, which outranks a likely one.
    urgent = route_warning(doc, now, compact=True) or (coming if session.get('switch_imminent') is True else None)
    blocked = current.get('id') in session.get('blocked', [])
    reminder = None if urgent else reminder_line(doc, now, footer=True, muted=bool(stale or blocked))
    warning = urgent or reminder or coming
    # A choice that could not be read holds until it is put right, so the limit stays behind it.
    if reminder:
        parts.append(reminder)
    elif warning or doc.get('accounts_unread'):
        parts.append(ui_text(warning or words('accounts_unread'), 'status-limit'))
    # Codex's thread, model and metadata colours lose contrast on light terminals.
    parts.append(ui_text(f'{heading} {model_title(model)}'))
    if not warning:
        parts.append(reading(current, now, footer=True, cached=bool(stale), blocked=blocked))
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
            tree = footer(ui_text(words('error'), 'red', bold=True), ui_text(words('invalid')))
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
    if verb not in ('show', 'watch', 'switch', 'prefer', 'cancel-preference', 'identify'):
        usage_error(f'{verb}: the commands are show, watch, switch, identify, prefer, cancel-preference and statusline')
    want = args.pop(0) if verb in ('switch', 'prefer') and args else ''
    if args or (verb in ('switch', 'prefer') and not want):
        usage_error(f'{verb} takes one account' if verb in ('switch', 'prefer') else f'{verb} takes no argument')
    if session.startswith('gemini:'):
        usage_error('gemini: quota-session takes Claude Code and Codex sessions only; a Gemini request shows in the Usage page and the proxy picks its sign-in')
    if not SESSION_ID.match(session):
        usage_error('the session is --session claude:<session id> or codex:<thread id>, or QUOTA_SESSION')
    if verb == 'switch' and not ACCOUNT_ID.match(want):
        raise Fail(words('id'), 2)
    if verb == 'prefer' and not ACCOUNT_ID.fullmatch(want):
        raise Fail(words('choose'), 2)
    proxy = Proxy(env)
    if verb in ('prefer', 'cancel-preference', 'identify'):
        return preference(proxy, session, verb, want)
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
    if WINDOWS:  # into a pipe or a file Python would write the code page of the machine there
        for stream in (sys.stdout, sys.stderr):
            stream.reconfigure(encoding='utf-8')
    try:
        sys.exit(main(sys.argv[1:], os.environ))
    except Fail as e:
        print(f'quota-session: {e}', file=sys.stderr)
        sys.exit(e.code)
