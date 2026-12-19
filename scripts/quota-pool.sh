#!/usr/bin/env bash
# quota-pool: the quota of every account CLIProxyAPI routes to, read from quota-pilot's /pool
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

Prints quota-pilot's pool document: every account CLIProxyAPI holds and, for each model asked,
the accounts that serve it, the weekly quota each has left, and a verdict against the floor.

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

Session (--session) reads quota-pilot's /session resource and nothing else; it sends no command.
The id is the session's canonical id: claude: and Claude Code's session id, or codex: and the
Codex thread id. Exit 0 prints the answer as it came: a reading only when it parses, schema_version
is 1, and it has session and pool. session is that session alone, and only when this key's
requests were served under it and no other key's were; otherwise it is null and reason says why
(not_owned, not_verified, ambiguous, unattributed, no_session, no_caller_scope), with pool beside
it. Exit 3 adds SESSION_NOT_SUPPORTED: the proxy has no session resource (quota-pilot 0.4.1 or older);
nothing is known of the session then, and the band's snapshot cannot say whose it is.
EOF
}

usage_error() {
  printf 'quota-pool: %s (see quota-pool --help)\n' "$1" >&2
  exit 2
}

# fail prints the one JSON object of exit 3; the address in its text has no userinfo.
fail() {
  printf '{"error": %s, "code": "%s", "help": %s}\n' "$(json "$1")" "$2" "$(json "$3")"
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
unmeasured="the window asked is unmeasured until then; do not decide on the weekly pool instead"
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
import json, sys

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
        known, verdict = m.get('window_status', 0), m.get('verdict', 0)
        if known not in (None, 'known', 'unknown_window', 'ambiguous_window') or \
                verdict not in (None, 'enough', 'short', 'unmeasured', 'not_pooled'):
            return 11
        if window == '' and known is not None or floor == '' and verdict is not None or \
                verdict in ('enough', 'short') and known != 'known' or \
                known in ('unknown_window', 'ambiguous_window') and verdict is not None:
            return 11
    return 0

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
    200:10 | 404:*) fail "the proxy at $shown has no schema 2 pool" POOL_SCHEMA_UNSUPPORTED "update quota-pilot on the proxy; $unmeasured" ;;
    200:* | 400:*) fail "the proxy at $shown answered with a document that does not match the call" POOL_RESPONSE_INVALID "check that the address is the proxy itself; $unmeasured" ;;
  esac
fi
if $session_given && [ "$status" = 404 ]; then
  fail "the proxy at $shown has no session resource" SESSION_NOT_SUPPORTED "update quota-pilot on the proxy; until then nothing is known of the session: never take the band's snapshot as its owner's"
fi
case $status in
  200)
    printf '%s' "$body"
    exit 0
    ;;
  401) fail "the proxy at $shown did not accept the key" KEY_NOT_ACCEPTED "use a client key the proxy accepted for a request in the last week" ;;
  404) fail "the proxy at $shown has no pool to read" POOL_NOT_SUPPORTED "one of: quota-pilot older than 0.2.1, quota-pilot turned off, a proxy that serves no plugin resources (Home), or another service at that address" ;;
  *) fail "the proxy at $shown answered HTTP $status" PROXY_ERROR "check that the address is the proxy itself; a redirect is not followed" ;;
esac
