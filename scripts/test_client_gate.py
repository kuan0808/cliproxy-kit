"""Exercise the current clients on three cached CLIProxyAPI modules and synthetic loopback data.
Check the plugin's choices on each surface, malformed replies and unknown fields.
"""

import copy
import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
def run(args, cwd=None, env=None, stdin=None):
    result = subprocess.run(args, cwd=cwd, env=env, input=stdin, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT)
    if result.returncode:
        raise SystemExit(f"{' '.join(map(str, args))}:\n{result.stdout}")
    return result.stdout


def go_env(tmp):
    env = {k: os.environ[k] for k in ("PATH", "GOCACHE", "GOMODCACHE", "TMPDIR") if k in os.environ}
    env.update(HOME=str(tmp / "go-home"), GOTOOLCHAIN=os.environ.get("GOTOOLCHAIN", "local"), GOPROXY="off", GOTELEMETRY="off", GOWORK="off")
    for name in ("GOMODCACHE", "GOCACHE"):
        if name not in env:
            env[name] = subprocess.check_output(["go", "env", name], text=True).strip()
    return env


def on_host(tmp, host, env):
    """This build's plugin built against another CLIProxyAPI, from the module cache only."""
    plugin = tmp / f"host-{host}" / "plugin"
    shutil.copytree(ROOT / "plugin", plugin)
    env = dict(env, GOFLAGS="-mod=mod")
    run(["go", "mod", "edit", f"-require=github.com/router-for-me/CLIProxyAPI/v8@v{host}"], cwd=plugin, env=env)
    run(["go", "mod", "tidy"], cwd=plugin, env=env)
    return plugin


def statusline_input(thread):
    snapshot = {"account": {"rate_limits": []}, "app": {"cli_version": "0.177.3", "display_mode": "standard"},
                "config": {"statusline_items": []},
                "thread": {"id": thread, "name": None, "agent": {"state": "ready"},
                           "model": {"display_name": "gpt-6.3-astra", "id": "gpt-6.3-astra", "provider": "cliproxyapi"},
                           "workspace": {"cwd": "/made/up"}, "usage": {"context": {}}}}
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                                                       "clientInfo": {"name": "codex", "version": "0.177.3"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "resources/read",
         "params": {"uri": "ui://quota-pilot/statusline", "_meta": {"com.openai/codex-statusline-state": snapshot}}},
    ]
    return "".join(json.dumps(m) + "\n" for m in messages)


def drawn(mod, answers, tmp):
    """What a band draws on each /band answer, on the terminal and the desktop surface."""
    tests = mod / "tests"
    tests.mkdir(exist_ok=True)
    shutil.copy(ROOT / "scripts/dev/client-band.ts", tests / "client-band.test.ts")
    (tests / "replies.ts").write_text("export default " + json.dumps(answers) + "\n")
    env = {k: os.environ[k] for k in ("PATH", "TMPDIR") if k in os.environ}
    env.update(HOME=str(tmp / "band-home"), CLAUDE_CONFIG_DIR=str(tmp / "band-home/.claude"),
               CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", DISABLE_AUTOUPDATER="1")
    out = run(["claude", "plugin", "test", str(mod)], cwd=mod, env=env)
    rows = {}
    for line in out.splitlines():
        if line.startswith("drawn "):
            _, name, surface, doc = line.split(" ", 3)
            rows[f"{name} {surface}"] = json.loads(doc)
    if len(rows) != 2 * len(answers):
        raise SystemExit(out)
    return rows


HOSTS = ("8.0.66", "8.0.69", "8.1.23")  # 8.0.69 is plugin/go.mod's
STAGES = ("activated", "B listed before A", "B low", "Fable used up on both", "both used up",
          "every account resting")
SESSION, THREAD, KEY = "claude:bound", "019a-made-up-thread", "sk-made-up-parity"
SENT = "nothing was sent"
QS, QP = str(ROOT / "scripts/quota-session.py"), str(ROOT / "scripts/quota-pool.sh")
failures = []


def check(ok, what):
    print(("PASS " if ok else "FAIL ") + what)
    if not ok:
        failures.append(what)


def client_env(tmp):
    """A user's machine with no proxy address or key in it: a temporary HOME, this Python and the
    system's tools, and one time of day for every host's turn."""
    home = tmp / "client"
    tools = home / "tools"
    tools.mkdir(parents=True)
    os.symlink(sys.executable, tools / "python3")
    clock = home / "clock"
    clock.mkdir()
    (clock / "sitecustomize.py").write_text(
        "import os, time\nnow = float(os.environ['QUOTA_TEST_NOW'])\ntime.time = lambda: now\n")
    return {"HOME": str(home), "XDG_CACHE_HOME": str(home / "cache"),
            "PYTHONPATH": str(clock), "QUOTA_TEST_NOW": str(time.time()),
            "PATH": os.pathsep.join([str(tools), "/usr/bin", "/bin"])}


def commands():
    return {
        "quota-pool weekly": {"args": ["/bin/bash", QP, "--model", "{model}", "--floor", "25"]},
        "quota-pool v2": {"args": ["/bin/bash", QP, "--schema-version", "2", "--model", "{model}", "--window", "7d", "--floor", "25"]},
        "quota-pool session": {"args": ["/bin/bash", QP, "--session", SESSION]},
        "quota-session show": {"args": [sys.executable, QS, "show", "--session", SESSION]},
        "quota-session gemini": {"args": [sys.executable, QS, "show", "--session", "gemini:made-up"]},
        "quota-session statusline": {"args": [sys.executable, QS, "statusline"], "stdin": statusline_input(THREAD)},
    }


def record(plugin, env, client, out):
    clients = json.dumps({"env": [f"{k}={v}" for k, v in client.items()], "commands": commands()})
    run(["go", "test", "-count=1", "-run", "^TestClientGate$", "."], cwd=plugin,
        env=dict(env, QP_PARITY_OUT=str(out), QP_CLIENT_GATE_CLIENTS=clients))
    return {e["name"]: e["got"] for e in json.loads(out.read_text())}


def footer_words(stdout):
    """The words Codex's footer draws: the text nodes of the tree the resources/read answer holds."""
    for line in stdout.splitlines():
        msg = json.loads(line)
        if msg.get("id") == 2:
            tree = json.loads(msg["result"]["contents"][0]["text"])
            words = []

            def walk(node):
                if isinstance(node, str):
                    words.append(node)
                elif isinstance(node, dict):
                    for child in node.get("children") or []:
                        walk(child)
            walk(tree)
            return "".join(words)
    return ""


def labels(doc):
    out = {}
    for provider in (doc.get("providers") or doc.get("pool") or {}).values():
        for c in provider.get("credentials") or []:
            out[c["id"]] = c.get("label")
    return out


def rows(doc):
    creds = ((doc.get("providers") or doc.get("pool") or {}).get("claude") or {}).get("credentials") or []
    return [(c.get("label"), c.get("reason")) for c in sorted(creds, key=lambda c: c.get("order") or 0)]


def check_stage(host, name, got):
    band, session = got[f"{name} band"]["body"], got[f"{name} session"]["body"]
    pool = got[f"{name} pool"]["body"]
    who = labels(band)
    served = who[band["sessions"]["bound"]["auth_id"]]
    first = pool["models"][0]["rows"][0]["account"]
    at = f"{host} {name}"

    r = got[f"{name} client quota-pool weekly"]
    doc = json.loads(r["stdout"])
    check(r["exit"] == 0 and [x["account"] for x in doc["models"][0]["rows"]] == [x["account"] for x in pool["models"][0]["rows"]]
          and "gemini" not in doc["models"][0]["providers"],
          f"{at}: quota-pool ranks as the plugin, {who.get(first)} first, no Google account pooled")
    r = got[f"{name} client quota-pool v2"]
    doc = json.loads(r["stdout"])
    order = [x["account"] for x in sorted(doc["models"][0]["rows"], key=lambda x: x["order"])]
    unknown = [x for x in doc["models"][0]["rows"] if who.get(x["account"]) == "c\u2022\u2022\u2022"]
    check(r["exit"] == 0 and order[0] == first and [x["reading"]["status"] for x in unknown] == ([] if name == "activated" else ["unknown"]),
          f"{at}: quota-pool --schema-version 2 puts {who.get(first)} first and reads c\u2022\u2022\u2022 as unknown ({len(unknown)})")
    r = got[f"{name} client quota-pool session"]
    doc = json.loads(r["stdout"])
    check(r["exit"] == 0 and doc["session"]["auth_label"] == served and r["paths"] == ["/v0/resource/plugins/quota-pilot/session"],
          f"{at}: quota-pool --session names {served} and asks nothing else")

    r = got[f"{name} client quota-session show"]
    lines = r["stdout"].splitlines()
    available = {
        "activated": "ab", "B listed before A": "abc", "B low": "ac",
        "Fable used up on both": "ac", "both used up": "c", "every account resting": "abc",
    }[name]
    current = {"claude-one.json": "a", "claude-two.json": "b", "claude-three.json": "c"}[got[f"{name} served"]]
    ids = {label: key for key, label in who.items()}
    expected = sorted(f"quota-session switch {ids[letter + '•••']} --session '{SESSION}'"
                      for letter in available if letter != current)
    actual = sorted(line[line.index('quota-session switch'):] for line in lines if 'quota-session switch' in line)
    check(r['exit'] == 0 and served == current + '•••' and served in lines[0] and 'Opus 5.5' in lines[0] and actual == expected
          and SENT not in r['stdout'], f"{at}: quota-session show: {served}, expected {expected}, got {actual}")
    r = got[f"{name} client quota-session gemini"]
    check(r["exit"] == 2 and not r["paths"] and "Gemini request shows in the Usage page" in r["stderr"],
          f"{at}: quota-session refuses a Gemini session before asking anything")
    r = got[f"{name} client quota-session statusline"]
    words = footer_words(r["stdout"])
    check(r["exit"] == 0 and words.startswith("Quota Pilot") and "No linked reply yet" in words and "x\u2022\u2022\u2022" not in words
          and SENT not in words and all(p == "/v0/resource/plugins/quota-pilot/session" for p in r["paths"] or []),
          f"{at}: Codex's footer: {words!r}")
    for doc in (band, session):
        check(not (doc.get("stop") or {}).get("qualified"), f"{at}: no qualified stop")
    return served


def normal(v, field=None):
    """An answer as two hosts can be held to it: the time keys dropped, ISO instants and the
    loopback port rewritten."""
    if isinstance(v, dict):
        return {k: normal(x, k) for k, x in v.items() if k not in ("generated_at", "observed_at", "read_at", "at", "last_seen")}
    if isinstance(v, list):
        return [normal(x) for x in v]
    if isinstance(v, str):
        # Each fixture boot signs its own opaque client reference.
        if field == "selector" and re.fullmatch(r"sel-[a-f0-9]{24}", v):
            return "sel-BOOT"
        v = re.sub(r"127\.0\.0\.1:\d+", "127.0.0.1:PORT", v)
        return re.sub(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)", "T", v)
    return v


def bands(got, tmp):
    """Draw each stage's /band answer on both surfaces."""
    answers = {f"s{i}": got[f"{name} band"]["body"] for i, name in enumerate(STAGES)}
    answers["resting-new-session"] = got["every account resting band new session"]["body"]
    candidate = tmp / "candidate-band"
    for folder in ("hooks", ".claude-plugin", "types"):
        shutil.copytree(ROOT / "mod" / folder, candidate / "mod" / folder)
    return answers, drawn(candidate / "mod", answers, tmp)


def check_bands(answers, now):
    for key in sorted(now):
        name, surface = key.rsplit(" ", 1)
        snap = answers[name]
        bound = (snap.get("sessions") or {}).get("bound")
        served = labels(snap).get(bound["auth_id"]) if bound else None
        row = now[key]
        check(row["words"] and SENT not in " ".join(row["words"])
              and (served is None or served in " ".join(row["words"])), f"band {key} shows the serving account")


# --- drift: answers no plugin of this build gives ---------------------------------------------

class Stub(BaseHTTPRequestHandler):
    answers, seen = {}, []

    def do_GET(self):
        Stub.seen.append((self.command, self.path.split("?")[0], sorted(k for k in self.headers if k.lower().endswith("-command"))))
        status, body = Stub.answers.get(self.path.split("?")[0].rsplit("/", 1)[-1], (404, {}))
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    do_POST = do_GET

    def log_message(self, *args):
        pass


def drifted(base):
    """Each drift of the B low stage's answers, by name: the band's and the session read's."""
    band, session = base["B low band"]["body"], base["B low session"]["body"]

    def extra(doc):
        doc = copy.deepcopy(doc)
        doc["made_up_future"] = {"offer": "a field no client knows"}
        for p in (doc.get("providers") or doc.get("pool")).values():
            for c in p["credentials"]:
                c["made_up_future"] = True
        return doc

    stop = {"code": "made_up_future_stop", "reason": "a made-up reason", "provider": "claude", "model": "claude-opus-5-5", "qualified": False}
    out = {
        "unknown fields": (extra(band), extra(session)),
        "unknown stop code": (dict(copy.deepcopy(band), stop=stop), dict(copy.deepcopy(session), stop=stop)),
        "another schema": (dict(copy.deepcopy(band), schema_version=2), dict(copy.deepcopy(session), schema_version=2)),
        "a missing part": ({k: v for k, v in band.items() if k != "providers"}, {k: v for k, v in session.items() if k != "pool"}),
    }
    return out


def run_clients(client, url):
    env = dict(client, QUOTA_POOL_URL=url, QUOTA_POOL_KEY=KEY)
    got = {}
    for name in ("quota-pool session", "quota-session show", "quota-session statusline"):
        c = commands()[name]
        r = subprocess.run(c["args"], env=env, input=c.get("stdin", ""), text=True, capture_output=True, timeout=60)
        got[name] = {"exit": r.returncode, "stdout": r.stdout, "stderr": r.stderr}
    return got


def check_clock(base, client, url):
    """The age a client prints changes with the minute, and two hosts take their turns in different
    minutes: it must follow the clock all of them share, not the machine's."""
    session = base["B low session"]["body"]
    served = next(c for c in session["pool"]["claude"]["credentials"] if c["id"] == session["session"]["auth_id"])
    window = next(w for w in served["windows"] if w["kind"] == served["limiting_window"])
    seen = datetime.datetime.fromisoformat(window["observed_at"].replace("Z", "+00:00")).timestamp()
    # 31 seconds before "14h" becomes "15h", and a minute later.
    turns = [seen + 100 * 86400 + 15 * 3600 - 31 + later for later in (0, 60)]
    said = [run_clients(dict(client, QUOTA_TEST_NOW=str(at)), url)["quota-session show"]["stdout"] for at in turns]
    check("100d 14h ago" in said[0] and "100d 15h ago" in said[1], "the clients read the clock every host shares")


def check_drift(base, client, tmp):
    server = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}"
    Stub.answers = {"session": (200, base["B low session"]["body"])}
    check_clock(base, client, url)
    plain = run_clients(client, url)
    answers = {}
    for name, (band, session) in drifted(base).items():
        Stub.answers, Stub.seen = {"session": (200, session)}, []
        got = run_clients(client, url)
        show, footer, pool = got["quota-session show"], footer_words(got["quota-session statusline"]["stdout"]), got["quota-pool session"]
        said = show["stdout"] + show["stderr"] + footer
        if name == "unknown fields":
            ok = show == plain["quota-session show"] and footer == footer_words(plain["quota-session statusline"]["stdout"])
            what = "quota-session and the footer read it as before"
        elif name == "unknown stop code":
            ok = show["exit"] == 0 and "a made-up reason" not in said
            what = "quota-session and the footer omit unknown prose"
        else:
            ok = show["exit"] == 3 and "Check proxy address" in show["stderr"] and footer.startswith("Quota Pilot") \
                and "error" in footer
            what = "quota-session refuses it and the footer shows an error"
        commands_sent = [s for s in Stub.seen if s[0] != "GET" or s[2]]
        check(ok and SENT not in said and not commands_sent,
              f"drift {name}: {what}; no claim that nothing was sent, no command or write ({len(Stub.seen)} reads)"
              f"{'' if ok else ': ' + json.dumps(got)[:600]}")
        # The agents' command hands over the document as it came, its schema version included.
        check(pool["exit"] == 0 and json.loads(pool["stdout"]) == session,
              f"drift {name}: quota-pool --session prints the answer as it came (schema {session.get('schema_version')})")
        answers[name.replace(" ", "-")] = band
    server.shutdown()
    candidate = tmp / "drift-band"
    for folder in ("hooks", ".claude-plugin", "types"):
        shutil.copytree(ROOT / "mod" / folder, candidate / "mod" / folder)
    answers["plain"] = base["B low band"]["body"]
    rows_ = drawn(candidate / "mod", answers, tmp)
    for key, r in sorted(rows_.items()):
        name, surface = key.rsplit(" ", 1)
        if name == "plain":
            continue
        text = " ".join(r["words"])
        if name == "unknown-fields":
            ok = r == rows_[f"plain {surface}"]
        elif name == "unknown-stop-code":
            ok = "a made-up reason" not in text and bool(r["words"])
        else:
            # The band's own menu and collapse stay; no switch or other action on an account.
            ok = "Waiting for a fresh reading" in text and not any("switch" in b.lower() for b in r["buttons"])
        check(ok and SENT not in text, f"drift band {key}: {text[:160]!r} {r['buttons']}")


def main(tmp):
    env = go_env(tmp)
    client = client_env(tmp)
    hosts = {}
    for host in HOSTS:
        print(f"==== CLIProxyAPI {host}")
        plugin = ROOT / "plugin" if host == "8.0.69" else on_host(tmp, host, env)
        got = record(plugin, env, client, tmp / f"{host}.json")
        for name in STAGES:
            check_stage(host, name, got)
        hosts[host] = got
    base = hosts["8.0.69"]
    for host in ("8.0.66", "8.1.23"):
        gone = [k for k in base if normal(base[k]) != normal(hosts[host][k])]
        check(not gone, f"CLIProxyAPI {host}: every client and every answer as on 8.0.69{'' if not gone else ': ' + ', '.join(gone)[:400]}")
    answers, now = bands(base, tmp / "bands")
    check_bands(answers, now)
    check_drift(base, client, tmp / "drift")
    if failures:
        raise SystemExit(f"{len(failures)} failed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        base = Path(directory)
        (base / "bands").mkdir()
        (base / "drift").mkdir()
        main(base)
