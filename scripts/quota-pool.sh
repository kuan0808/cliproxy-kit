#!/usr/bin/env bash
# quota-pool: model and account readings, read from quota-pilot's /pool
# resource with a client key of the proxy. Transport only: it sends the request and prints the
# answer unchanged; quota-pilot decides every figure. Run quota-pool --help for the details.
# An inherited trace would print the key with the line that hands it to curl.
set +x
set -uo pipefail

usage() {
  cat <<'EOF'
Usage: quota-pool [--model <id>]... [--floor <percent>] [--help]
       quota-pool --schema-version 2 [--model <id>]... [--window <name> [--floor <percent>]]
       quota-pool --session <id>

Checks the requested model against its weekly quota or a named window.
A missing, stale or ambiguous reading cannot establish a shortfall.

  --model <id>       a model, as the proxy lists it for clients (repeat for more than one)
  --floor <percent>  a percent from 0 to 100; gives each model a verdict, and needs --model
  --schema-version   1 (the default: the weekly document) or 2 (any window; needs python3)
  --window <name>    schema 2 only: the window to judge, needs --model; see "Schema 2" below
  --session <id>     instead of the pool: the one session this key owns; see "Session" below
  --help             this text

The proxy and its client key, as a pair, never mixed:
  QUOTA_POOL_URL with QUOTA_POOL_KEY, else
  ANTHROPIC_BASE_URL with ANTHROPIC_AUTH_TOKEN, else with ANTHROPIC_API_KEY.
Over http:// an address other than 127.0.0.1 or localhost is refused, unless ALLOW_HTTP=1.

Reading the output:
  Exit 0 means only that the proxy answered HTTP 200; the body is printed as it came. Parse all of
  stdout as one JSON document: it is a reading only when it parses, schema_version is 1, and it
  has models, each with model, verdict, unmeasured_because and rows. Anything else is the pool
  unmeasured ("unmeasured: unreadable document").
  verdict: enough, short, unmeasured (see unmeasured_because) or not_pooled; null without --floor.
  Exit 2 is a usage error. Exit 3 prints one JSON object {"error", "code", "help"}, code one of
  NO_PROXY_URL, KEY_OVER_HTTP, PROXY_UNREACHABLE, KEY_NOT_ACCEPTED, POOL_NOT_SUPPORTED, PROXY_ERROR.

Names: ask with a name the proxy lists for clients. A name no account has registered answers
unmeasured with name_not_registered, even when the proxy would serve it through a prefix or an
alias. A listed name that hides its model family is judged on the all-models week alone.

Schema 2 (--schema-version 2) reads /pool-v2 and never /pool. A window is named by its duration
in its largest exact unit (d, h, m or s): 5h, 7d, 30d; @family adds a model's own limit
(7d@fable); day@pacific is a Los Angeles calendar day. 168h or secondary is a usage error. A
--floor needs a --window. Exit 0 prints a schema 2 document that answers this call: each model
has windows (the names its accounts hold), window_status (known, unknown_window or
ambiguous_window; null without --window) and, for a known window, a verdict on that window
alone. Exit 3 adds the codes POOL_SCHEMA_UNSUPPORTED (the proxy has no schema 2 pool),
POOL_RESPONSE_INVALID (its answer does not match this call) and POOL_V2_UNAVAILABLE (no python3
to check the answer). After any of them the window is unmeasured: never decide on the weekly
pool instead.

Session (--session) is read-only. Use claude:ID or codex:ID. Check schema_version 1,
pool and session. A null session carries a reason. Exit 3 adds SESSION_NOT_SUPPORTED.
EOF
}

usage_error() {
  printf 'quota-pool: %s (see quota-pool --help)\n' "$1" >&2
  exit 2
}

# fail prints the one JSON object of exit 3; the address in its text has no userinfo.
fail() {
  local error=$1 help=$3
  case ${LC_ALL:-${LC_MESSAGES:-${LANG:-}}} in
    zh_TW*|zh-TW*|zh_Hant*|zh-Hant*)
      case $2 in
        NO_PROXY_URL) error="請檢查代理伺服器網址。"; help="請設定 QUOTA_POOL_URL 和 QUOTA_POOL_KEY。" ;;
        KEY_OVER_HTTP) error="${shown:-} · 連線未加密。"; help="請使用 HTTPS。" ;;
        KEY_NOT_ACCEPTED) error="${shown:-} · 用戶端金鑰遭拒。"; help="請使用這台代理伺服器接受的用戶端金鑰。" ;;
        POOL_V2_UNAVAILABLE) error="${window:+$window · }無法檢查讀值。"; help="請安裝 Python 3。" ;;
        POOL_SCHEMA_UNSUPPORTED|POOL_RESPONSE_INVALID) error="${window:+$window · }此時段沒有有效讀值。"; help="請檢查代理伺服器網址並啟用 Quota Pilot。" ;;
        *) error="${shown:-} · 無法取得讀值。"; help="請檢查代理伺服器網址並啟用 Quota Pilot。" ;;
      esac ;;
    zh*)
      case $2 in
        NO_PROXY_URL) error="请检查代理服务器地址。"; help="请设置 QUOTA_POOL_URL 和 QUOTA_POOL_KEY。" ;;
        KEY_OVER_HTTP) error="${shown:-} · 连接未加密。"; help="请使用 HTTPS。" ;;
        KEY_NOT_ACCEPTED) error="${shown:-} · 客户端密钥被拒绝。"; help="请使用此代理服务器接受的客户端密钥。" ;;
        POOL_V2_UNAVAILABLE) error="${window:+$window · }无法检查读数。"; help="请安装 Python 3。" ;;
        POOL_SCHEMA_UNSUPPORTED|POOL_RESPONSE_INVALID) error="${window:+$window · }该时段没有有效读数。"; help="请检查代理服务器地址并启用 Quota Pilot。" ;;
        *) error="${shown:-} · 无法获取读数。"; help="请检查代理服务器地址并启用 Quota Pilot。" ;;
      esac ;;
    ru*)
      case $2 in
        NO_PROXY_URL) error="Проверьте адрес прокси."; help="Задайте QUOTA_POOL_URL и QUOTA_POOL_KEY." ;;
        KEY_OVER_HTTP) error="${shown:-} · Соединение не зашифровано."; help="Используйте HTTPS." ;;
        KEY_NOT_ACCEPTED) error="${shown:-} · Ключ клиента отклонён."; help="Используйте ключ клиента, который принимает этот прокси." ;;
        POOL_V2_UNAVAILABLE) error="${window:+$window · }Проверка недоступна."; help="Установите Python 3." ;;
        POOL_SCHEMA_UNSUPPORTED|POOL_RESPONSE_INVALID) error="${window:+$window · }Нет данных за этот период."; help="Проверьте адрес прокси и включите Quota Pilot." ;;
        *) error="${shown:-} · Не удалось получить данные."; help="Проверьте адрес прокси и включите Quota Pilot." ;;
      esac ;;
  esac
  printf '{"error": %s, "code": "%s", "help": %s}\n' "$(json "$error")" "$2" "$(json "$help")"
  exit 3
}

json() {
  local s=${1//[[:cntrl:]]/}
  s=${s//\\/\\\\}
  printf '"%s"' "${s//\"/\\\"}"
}

# valid_window: a window name of schema 2, in its canonical spelling (core.ValidWindow).
valid_window() {
  local syntax='^([1-9][0-9]{0,8})([dhms])(@[a-z][a-z0-9_-]{0,47})?$'
  [ "$1" = day@pacific ] && return 0
  [[ $1 =~ $syntax ]] || return 1
  case ${BASH_REMATCH[2]} in
    h) [ $((BASH_REMATCH[1] % 24)) -ne 0 ] ;;
    m | s) [ $((BASH_REMATCH[1] % 60)) -ne 0 ] ;;
  esac
}

models=()
floor=
floor_given=false
schema=1
schema_given=false
window=
window_given=false
session=
session_given=false
while [ $# -gt 0 ]; do
  case $1 in
    --model)
      [ $# -ge 2 ] || usage_error "$1 needs a value"
      models+=("$2")
      shift 2
      ;;
    --floor)
      [ $# -ge 2 ] || usage_error "$1 needs a value"
      $floor_given && usage_error "--floor is given once"
      floor=$2 floor_given=true
      shift 2
      ;;
    --schema-version)
      [ $# -ge 2 ] || usage_error "$1 needs a value"
      $schema_given && usage_error "--schema-version is given once"
      schema=$2 schema_given=true
      shift 2
      ;;
    --window)
      [ $# -ge 2 ] || usage_error "$1 needs a value"
      $window_given && usage_error "--window is given once"
      window=$2 window_given=true
      shift 2
      ;;
    --session)
      [ $# -ge 2 ] || usage_error "$1 needs a value"
      $session_given && usage_error "--session is given once"
      session=$2 session_given=true
      shift 2
      ;;
    --help)
      usage
      exit 0
      ;;
    *) usage_error "unknown argument: $1" ;;
  esac
done
if $session_given; then
  { [ ${#models[@]} -gt 0 ] || $floor_given || $schema_given || $window_given; } && usage_error "--session is read on its own"
  # The id travels in a header: letters, digits and . _ : - alone, so it cannot add another.
  [[ $session =~ ^(claude|codex):[A-Za-z0-9._:-]{1,240}$ ]] || usage_error "--session is claude:<session id> or codex:<thread id>"
fi
case $schema in
  1) $window_given && usage_error "--window needs --schema-version 2" ;;
  2)
    if $window_given; then
      valid_window "$window" || usage_error "--window is a duration such as 5h, 7d or 30d, in its largest exact unit, with an optional @family, or day@pacific"
      [ ${#models[@]} -gt 0 ] || usage_error "--window needs --model"
    fi
    $floor_given && ! $window_given && usage_error "--floor with --schema-version 2 needs --window"
    ;;
  *) usage_error "--schema-version is 1 or 2" ;;
esac
if $floor_given; then
  [ ${#models[@]} -gt 0 ] || usage_error "--floor needs --model"
  [[ $floor =~ ^[0-9]+(\.[0-9]+)?$ ]] || usage_error "--floor is a percent from 0 to 100"
  whole=${floor%%.*}
  fraction=${floor#"$whole"}
  while [[ $whole == 0?* ]]; do whole=${whole#0}; done
  if [ ${#whole} -gt 3 ] || [ "$whole" -gt 100 ] || { [ "$whole" -eq 100 ] && [[ $fraction == *[1-9]* ]]; }; then
    usage_error "--floor is a percent from 0 to 100"
  fi
fi

if [ -n "${QUOTA_POOL_URL:-}" ]; then
  raw=$QUOTA_POOL_URL key=${QUOTA_POOL_KEY:-}
elif [ -n "${ANTHROPIC_BASE_URL:-}" ]; then
  raw=$ANTHROPIC_BASE_URL key=${ANTHROPIC_AUTH_TOKEN:-${ANTHROPIC_API_KEY:-}}
else
  fail "no proxy address" NO_PROXY_URL "set QUOTA_POOL_URL and QUOTA_POOL_KEY, or ANTHROPIC_BASE_URL with its token"
fi
while [[ $raw == */ ]]; do raw=${raw%/}; done
# Scheme and host are case-insensitive; the rest keeps its case. Userinfo is never printed.
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
scheme=$(lower "${raw%%://*}")
if [[ $raw != *://* || ($scheme != http && $scheme != https) ]]; then
  fail "the proxy address must start with http:// or https://" NO_PROXY_URL "set QUOTA_POOL_URL or ANTHROPIC_BASE_URL to the proxy's http(s) address"
fi
rest=${raw#*://}
authority=${rest%%[/?#]*}
host=$(lower "${authority##*@}")
shown=$scheme://$host${rest#"$authority"}
base=$scheme://${authority%"${authority##*@}"}$host${rest#"$authority"}
# The key goes with the request: across a network, only over an encrypted connection.
if [ "$scheme" = http ] && ! [[ $scheme://$(lower "$authority") =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?$ ]] && [ "${ALLOW_HTTP:-}" != 1 ]; then
  fail "the key would cross the network unencrypted to $shown" KEY_OVER_HTTP "use an https address, or set ALLOW_HTTP=1 if the network already encrypts it (a VPN)"
fi
# Schema 2's answer is checked before it is printed, by a strict JSON reader of Python's own.
unmeasured="${window:+$window · }No valid reading for this window. Do not use the weekly pool instead."
if [ "$schema" = 2 ] && ! command -v python3 >/dev/null 2>&1; then
  fail "--schema-version 2 needs python3 to check the answer" POOL_V2_UNAVAILABLE "install Python 3; $unmeasured"
fi

# -q first: curl reads no .curlrc, which could print the header or follow a redirect with it. The
# key reaches curl on stdin, as a header file, so no process listing shows it. No -L. A request to
# this machine goes straight there: a proxy named by http_proxy or ALL_PROXY would get it, key and
# all, in clear text.
direct=()
[[ $host =~ ^(127\.0\.0\.1|localhost)(:[0-9]+)?$ ]] && direct=(--noproxy '*')
query=()
for m in ${models[@]+"${models[@]}"}; do query+=(--data-urlencode "model=$m"); done
$window_given && query+=(--data-urlencode "window=$window")
$floor_given && query+=(--data-urlencode "floor=$floor")
resource=pool
[ "$schema" = 2 ] && resource=pool-v2
# ponytail: the body goes through a shell variable, so a NUL byte in it is dropped; a JSON document
# has none, and a temporary file would put the balance on disk.
$session_given && resource=session
reply=$({ [ -z "$key" ] || printf 'Authorization: Bearer %s\n' "$key"; ! $session_given || printf 'X-Quota-Session: %s\n' "$session"; } |
  curl -q ${direct[@]+"${direct[@]}"} -g -s -m 20 -G -H @- -w '\n%{http_code}' ${query[@]+"${query[@]}"} "$base/v0/resource/plugins/quota-pilot/$resource" 2>/dev/null) ||
  fail "the proxy did not answer at $shown" PROXY_UNREACHABLE "start CLIProxyAPI, or set QUOTA_POOL_URL and QUOTA_POOL_KEY"
status=${reply##*$'\n'}
body=${reply%$'\n'*}
if [ "$schema" = 2 ]; then
  # check_v2 reads the answer of status from stdin and the call from its arguments (window, floor,
  # "" for none, then the models): exit 0 for a schema 2 document that answers this call, 10 for
  # an answer of another schema, 12 for a typed schema 2 error (its message on stdout), else 11.
  # It evaluates nothing it reads.
  read -r -d '' check_v2 <<'PY'
import datetime, json, re, sys

def strings(xs):
    return isinstance(xs, list) and all(isinstance(x, str) and x for x in xs)

def count(n):
    return type(n) is int and n >= 0

def percentage(n):
    return type(n) in (int, float) and 0 <= n <= 100

def timestamp(value):
    match = re.fullmatch(r'([0-9]{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)', value)
    if not match:
        raise ValueError()
    seconds, fraction, zone = match.groups()
    dt = datetime.datetime.fromisoformat(seconds + ('+00:00' if zone == 'Z' else zone))
    return int(dt.timestamp()) * 10**9 + int((fraction or '').ljust(9, '0'))

def duration(name):
    if name == 'day@pacific':
        return None
    match = re.fullmatch(r'([1-9][0-9]{0,8})([dhms])(?:@[a-z][a-z0-9_-]{0,47})?', name)
    if not match:
        raise ValueError()
    n, unit = match.groups()
    if unit != 'd' and int(n) % (24 if unit == 'h' else 60) == 0:
        raise ValueError()
    return int(n) * {'d':86400, 'h':3600, 'm':60, 's':1}[unit]

def scope(w):
    return (w['duration_seconds'], w['scope'], w['slot'], w['metric'])

def reading(w, now, age):
    name, state = w['window'], w['status']
    seconds, key, slot, metric = scope(w)
    at = timestamp(w['read_at'])
    reset = timestamp(w['reset_at']) if w['reset_at'] is not None else None
    return (type(seconds) is int and seconds == duration(name) and isinstance(key, str) and key
            and slot in (None, 'primary', 'secondary') and metric == 'share' and percentage(w['left'])
            and at <= now and (state in ('stale', 'confirming') or
                 state == 'measured' and now-at <= age and (reset is None or now < reset)))

def matches(w, name, held, absent, now, age):
    if w['window'] != name:
        return False
    state = w['status']
    if not held:
        return (state == ('absent' if absent else 'unknown') and scope(w) == (None,)*4
                and w['left'] is None and w['reset_at'] is None and w['read_at'] is None)
    if scope(w) not in {scope(x) for x in held} or timestamp(w['read_at']) != max(timestamp(x['read_at']) for x in held):
        return False
    if absent or any(x['status'] == 'confirming' for x in held) or state == 'confirming':
        return (state == ('unknown' if absent else 'confirming') and w['left'] is None
                and w['reset_at'] is None and (absent or len(held) > 1 or held[0]['status'] == 'confirming'))
    if not reading(w, now, age):
        return False
    latest = [x for x in held if timestamp(x['read_at']) == timestamp(w['read_at'])]
    if len(held) == 1:
        return all(w[k] == held[0][k] for k in ('status', 'left', 'reset_at'))
    if not any(x['status'] == state and x['reset_at'] == w['reset_at'] for x in held):
        return False
    resets = [timestamp(x['reset_at']) for x in held if x['reset_at'] is not None]
    if resets and (w['reset_at'] is None or timestamp(w['reset_at']) < max(resets) - 120 * 10**9):
        return False
    candidates = [x for x in held if x['reset_at'] == w['reset_at'] or x['reset_at'] is None]
    return (any(x['left'] == w['left'] for x in candidates)
            and all(x['left'] >= w['left'] for x in latest if x['reset_at'] == w['reset_at']))

def valid(doc):
    now = timestamp(doc['generated_at'])
    errors = doc['errors']
    if not count(doc['stale_after_seconds']) or errors not in ([], ['inventory'], ['registry'], ['inventory','registry']):
        return False
    age = doc['stale_after_seconds'] * 10**9
    ids, groups, scopes = {}, {}, {}
    for a in doc['accounts']:
        key, provider = a['id'], a['provider']
        if not isinstance(key, str) or not key or key in ids or not isinstance(provider, str) or not provider:
            return False
        ids[key] = a
        parent = a['same_as']
        if parent is not None and (not isinstance(parent, str) or not parent or parent == key):
            return False
        groups.setdefault(parent or key, []).append(a)
        if a['disabled'] is not None and type(a['disabled']) is not bool:
            return False
        if a['registered_models'] is not None and not count(a['registered_models']):
            return False
        if not errors and (a['registered_models'] is None or a['registered_models'] == 0 and a['disabled'] is False):
            return False
        if a['windows'] is None and a['absent'] is None:
            continue
        if not isinstance(a['windows'], list) or not strings(a['absent']) or provider not in ('codex', 'claude'):
            return False
        if len(set(a['absent'])) != len(a['absent']):
            return False
        for name in a['absent']:
            duration(name)
        seen = set()
        for w in a['windows']:
            if not reading(w, now, age) or (w['window'], w['slot']) in seen:
                return False
            seen.add((w['window'], w['slot']))
            if scopes.setdefault(w['scope'], parent or key) != (parent or key):
                return False
    for key, group in groups.items():
        if ids[key]['same_as'] is not None or any(a['provider'] != ids[key]['provider'] for a in group):
            return False
    name, floor = doc['window'], doc['floor']
    for m in doc['models']:
        if not all(strings(m[k]) for k in ('providers','windows','uncertain')):
            return False
        providers = set(m['providers'])
        if len(providers) != len(m['providers']) or errors and providers:
            return False
        rows = {r['account']: r for r in m['rows']}
        if len(rows) != len(m['rows']) or set(rows) != {k for k,a in ids.items() if a['provider'] in providers}:
            return False
        registered, counted = set(), {}
        for key, row in rows.items():
            a = ids[key]
            why, under = row['why_not'], row['counted_under']
            if (row['provider'] != a['provider'] or row['counts'] is not (why is None)
                    or why not in (None, 'disabled', 'not_registered', 'same_account')
                    or (why == 'disabled') != bool(a['disabled'])
                    or (why == 'same_account') != (under is not None)):
                return False
            if why in (None, 'same_account'):
                registered.add(a['provider'])
                if not a['registered_models']:
                    return False
                group = a['same_as'] or key
                if why is None:
                    if group in counted:
                        return False
                    counted[group] = key
                elif not rows[under]['counts'] or (ids[under]['same_as'] or under) != group:
                    return False
            if row['order'] is not None and (not count(row['order']) or not row['order']):
                return False
            if row['back_at'] is not None:
                timestamp(row['back_at'])
            params = row['reason_params']
            if params is not None and (not isinstance(params, dict) or any(not isinstance(v,str) for v in params.values())):
                return False
        if not providers <= registered | {a['provider'] for a in ids.values() if a['disabled'] and a['registered_models']}:
            return False
        family = next((f for f in ('opus','sonnet','fable') if f in m['model'].lower()), None)
        windows, evidence, choices = set(), {}, []
        for group, key in counted.items():
            held, absent, eligible = [], False, []
            for a in groups[group]:
                weekly = 0
                for w in a['windows'] or []:
                    kind = w['window']
                    if '@' in kind and not (a['provider'] == 'claude' and family and kind == '7d@'+family):
                        continue
                    windows.add(kind)
                    if kind == '7d' and not weekly:
                        weekly = timestamp(w['read_at'])
                    if kind == name:
                        held.append(w)
                if rows[a['id']]['why_not'] in (None, 'same_account'):
                    eligible.append((-weekly, a['id']))
                    absent |= name in (a['absent'] or [])
            if min(eligible)[1] != key:
                return False
            evidence[key] = held, absent
            limits = {scope(w) for w in held}
            if len({w['scope'] for w in held}) > 1:
                return False
            if len(limits) > 1:
                choices.extend((key, item) for item in limits)
        if sorted(windows) != sorted(m['windows']) or not isinstance(m['choices'], list):
            return False
        offered = [(c['account'], scope(c)) for c in m['choices']]
        if len(offered) != len(choices) or set(offered) != set(choices):
            return False
        status = verdict = why = above = None
        if errors or not providers:
            if floor is not None:
                verdict, why = 'unmeasured', errors[0] if errors else 'name_not_registered'
        elif not providers.intersection(('claude','codex')):
            if floor is not None:
                verdict = 'not_pooled'
        elif name:
            status = 'ambiguous_window' if choices else 'known' if name in windows else 'unknown_window'
        if m['window_status'] != status:
            return False
        values, accounts = [], 0
        for key, row in rows.items():
            w = row['reading']
            if row['counts'] and status == 'known':
                if not matches(w, name, *evidence[key], now, age):
                    return False
                if w['status'] == 'measured':
                    values.append(w['left'])
                accounts += w['status'] != 'absent'
            elif w is not None:
                return False
        if any(not count(m[k]) for k in ('read','accounts')) or m['read'] != len(values) or m['accounts'] != accounts:
            return False
        if m['best_left'] != max(values, default=None) or values and not percentage(m['best_left']):
            return False
        if floor is not None and status == 'known':
            above = sum(left >= floor for left in values)
            if not count(m['at_or_above_floor']):
                return False
            if above:
                verdict = 'enough'
            elif accounts and len(values) == accounts:
                verdict = 'short'
            else:
                verdict, why = 'unmeasured', 'unread'
        if (m['verdict'], m['unmeasured_because'], m['at_or_above_floor']) != (verdict, why, above):
            return False
    return True

def main():
    status, window, floor, models = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
    raw = sys.stdin.buffer.read(4194305)
    if len(raw) > 4194304:
        return 11

    def pairs(items):
        doc = {}
        for name, value in items:
            if name in doc:
                raise ValueError('duplicate key')
            doc[name] = value
        return doc

    def constant(name):
        raise ValueError(name)

    try:
        doc = json.loads(raw.decode('utf-8'), object_pairs_hook=pairs, parse_constant=constant)
    except (ValueError, RecursionError):
        return 11
    if not isinstance(doc, dict):
        return 11
    if 'schema_version' not in doc or type(doc['schema_version']) is int and doc['schema_version'] != 2:
        return 10
    if type(doc['schema_version']) is not int:
        return 11
    if status == '400':
        error = doc.get('error')
        if set(doc) != {'schema_version', 'error'} or not isinstance(error, dict) or \
                not isinstance(error.get('code'), str) or not isinstance(error.get('message'), str):
            return 11
        said = '%s (%s)' % (error['message'], error['code'])
        print(''.join(c for c in said if c.isprintable())[:300])
        return 12
    number = (int, float)
    if 'error' in doc or doc.get('window', 0) != (window or None) or \
            not isinstance(doc.get('accounts'), list) or not isinstance(doc.get('errors'), list):
        return 11
    got = doc.get('floor', 0)
    if floor == '' and got is not None or floor != '' and (type(got) not in number or got != float(floor)):
        return 11
    answers = doc.get('models')
    if not isinstance(answers, list) or len(answers) != len(models):
        return 11
    for asked, m in zip(models, answers):
        if not isinstance(m, dict) or m.get('model') != asked or \
                not isinstance(m.get('windows'), list) or not isinstance(m.get('rows'), list):
            return 11
    try:
        return 0 if valid(doc) else 11
    except (ValueError, TypeError, KeyError, OverflowError):
        return 11

sys.exit(main())
PY
  said=$(printf '%s' "$body" | python3 -I -c "$check_v2" "$status" "$window" "$floor" ${models[@]+"${models[@]}"} 2>/dev/null)
  checked=$?
  case $status:$checked in
    200:0)
      printf '%s' "$body"
      exit 0
      ;;
    400:12) usage_error "the proxy refused the call: $said" ;;
    200:10 | 404:*) fail "the proxy at $shown has no schema 2 pool" POOL_SCHEMA_UNSUPPORTED "Check proxy address and enable Quota Pilot. $unmeasured" ;;
    200:* | 400:*) fail "the proxy at $shown answered with a document that does not match the call" POOL_RESPONSE_INVALID "Check proxy address and enable Quota Pilot. $unmeasured" ;;
  esac
fi
if $session_given && [ "$status" = 404 ]; then
  fail "the proxy at $shown has no session resource" SESSION_NOT_SUPPORTED "Check proxy address and enable Quota Pilot."
fi
case $status in
  200)
    printf '%s' "$body"
    exit 0
    ;;
  401) fail "the proxy at $shown did not accept the key" KEY_NOT_ACCEPTED "Use a client key accepted by this proxy." ;;
  404) fail "the proxy at $shown has no pool to read" POOL_NOT_SUPPORTED "Check proxy address and enable Quota Pilot." ;;
  *) fail "the proxy at $shown could not answer" PROXY_ERROR "Check proxy address and enable Quota Pilot." ;;
esac
