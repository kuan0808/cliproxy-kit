"""Ticket 40's client gate: the shared selection fixture through every client surface.

Runs plugin/client_gate_test.go on CLIProxyAPI 8.0.66, 8.0.69 and 8.1.23 with the real quota-pool
(schema 1, schema 2 and --session), quota-session show (a Claude session and a Gemini one) and
Codex's footer (quota-session statusline) run against the plugin over loopback at each stage, then
draws every stage's /band answer with the tagged 0.4.1 band and this one. It holds each client to
what the plugin decided: the account the session is on, quota-pool's order with the real pick
first, the account whose read fails shown as unknown, no Google account controlled, no stop called
qualified and no word that nothing was sent. The three hosts must answer alike, since nothing in
the plugin may tell two builds of one plugin schema apart. Then it serves drifted answers (unknown
fields, an unknown stop code, another schema, a missing part) to the same clients and both bands.
Unknown fields change nothing anywhere. The unknown stop is given in the plugin's own sentence by
quota-session, the footer and this band; the 0.4.1 band, which reads no stop, draws the plain
answer. Another schema or a missing part is refused by quota-session, shown as an error by the
footer and as a form the band does not read by both bands; quota-pool --session prints every answer
as it came. None claims that nothing was sent, and none sends a command.

Requires the local v0.4.1 tag, Go with the three CLIProxyAPI modules in its cache, Python 3.11+ and
the claude command for the bands; it fetches nothing, starts no proxy and reads nothing of this
machine: every HOME is a temporary directory and every client environment is built here, with no
proxy address or key of the user's. python3 scripts/test_client_gate.py
"""

import copy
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

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from test_upgrade_rollback import drawn, go_env, on_host, release_041, run, statusline_input  # noqa: E402

HOSTS = ("8.0.66", "8.0.69", "8.1.23")  # 8.0.69 is plugin/go.mod's
STAGES = ("pending", "activated", "B listed before A", "B low", "Fable used up on both", "both used up",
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
    system's tools."""
    home = tmp / "client"
    tools = home / "tools"
    tools.mkdir(parents=True)
    os.symlink(sys.executable, tools / "python3")
    return {"HOME": str(home), "XDG_CACHE_HOME": str(home / "cache"),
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
    check(r["exit"] == 0 and order[0] == first and all(x["reading"]["status"] == "unknown" for x in unknown),
          f"{at}: quota-pool --schema-version 2 puts {who.get(first)} first and reads c\u2022\u2022\u2022 as unknown ({len(unknown)})")
    r = got[f"{name} client quota-pool session"]
    doc = json.loads(r["stdout"])
    check(r["exit"] == 0 and doc["session"]["auth_label"] == served and r["paths"] == ["/v0/resource/plugins/quota-pilot/session"],
          f"{at}: quota-pool --session names {served} and asks nothing else")

    r = got[f"{name} client quota-session show"]
    lines = r["stdout"].splitlines()
    listed = [tuple(re.split(r"\s{2,}", line.strip())[1:3]) for line in lines if re.match(r"^  [0-9a-f]{16}  ", line)]
    listed = [(lab, why.replace("this session \u00b7 ", "")) for lab, why in listed]
    check(r["exit"] == 0 and lines[0].startswith(f"{SESSION} \u00b7 opus-5-5 \u00b7 on {served} ") and listed == rows(session)
          and SENT not in r["stdout"],
          f"{at}: quota-session show: on {served}, the accounts as the band lists them {listed}")
    r = got[f"{name} client quota-session gemini"]
    check(r["exit"] == 2 and not r["paths"] and "Gemini request shows in the Usage page" in r["stderr"],
          f"{at}: quota-session refuses a Gemini session before asking anything")
    r = got[f"{name} client quota-session statusline"]
    words = footer_words(r["stdout"])
    check(r["exit"] == 0 and words.startswith("Quota Pilot") and "pool only" in words and "x\u2022\u2022\u2022" in words
          and SENT not in words and all(p == "/v0/resource/plugins/quota-pilot/session" for p in r["paths"] or []),
          f"{at}: Codex's footer: {words!r}")
    for doc in (band, session):
        check(not (doc.get("stop") or {}).get("qualified"), f"{at}: no qualified stop")
    return served


def normal(v):
    """An answer as two hosts can be held to it: the time keys dropped, ISO instants and the
    loopback port rewritten."""
    if isinstance(v, dict):
        return {k: normal(x) for k, x in v.items() if k not in ("generated_at", "observed_at", "read_at", "at", "last_seen")}
    if isinstance(v, list):
        return [normal(x) for x in v]
    if isinstance(v, str):
        v = re.sub(r"127\.0\.0\.1:\d+", "127.0.0.1:PORT", v)
        return re.sub(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)", "T", v)
    return v


def bands(old, got, tmp):
    """Every stage's /band answer drawn by the 0.4.1 band and by this one."""
    answers = {f"s{i}": got[f"{name} band"]["body"] for i, name in enumerate(STAGES)}
    answers["resting-new-session"] = got["every account resting band new session"]["body"]
    candidate = tmp / "candidate-band"
    for folder in ("hooks", ".claude-plugin", "types"):
        shutil.copytree(ROOT / "mod" / folder, candidate / "mod" / folder)
    return answers, drawn(old / "mod", answers, tmp), drawn(candidate / "mod", answers, tmp)


def check_bands(answers, then, now):
    for key in sorted(now):
        name, surface = key.rsplit(" ", 1)
        snap = answers[name]
        bound = (snap.get("sessions") or {}).get("bound")
        served = labels(snap).get(bound["auth_id"]) if bound else None
        old, new = then[key], now[key]
        lost = [w for w in old["words"] if w not in new["words"]]
        check(not lost and old["buttons"] == new["buttons"] and SENT not in " ".join(new["words"])
              and (served is None or served in new["words"]),
              f"band {key}: this band draws all the 0.4.1 band draws, the same buttons{', on ' + served if served else ''}"
              f"{'' if not lost else ', lost ' + str(lost)}")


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


def check_drift(base, client, old, tmp):
    server = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}"
    Stub.answers = {"session": (200, base["B low session"]["body"])}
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
            ok = show["exit"] == 0 and "Quota Pilot \u00b7 a made-up reason" in show["stdout"] and "a made-up reason" in footer
            what = "quota-session and the footer give the plugin's own sentence"
        else:
            ok = show["exit"] == 3 and "a document this command does not read" in show["stderr"] and footer.startswith("Quota Pilot") \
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
    for label, mod in (("0.4.1", old / "mod"), ("this", candidate / "mod")):
        rows_ = drawn(mod, answers, tmp)
        for key, r in sorted(rows_.items()):
            name, surface = key.rsplit(" ", 1)
            if name == "plain":
                continue
            text = " ".join(r["words"])
            if name == "unknown-fields" or (name == "unknown-stop-code" and label == "0.4.1"):
                ok = r == rows_[f"plain {surface}"]
            elif name == "unknown-stop-code":
                ok = "Quota Pilot \u00b7 a made-up reason" in text
            else:
                # The band's own menu and collapse stay; no switch or other action on an account.
                ok = "not in a form this band reads" in text and "switch" not in [b.lower() for b in r["buttons"]]
            check(ok and SENT not in text, f"drift band {label} {key}: {text[:160]!r} {r['buttons']}")


def main(tmp):
    old = release_041(tmp)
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
    answers, then, now = bands(old, base, tmp / "bands")
    check_bands(answers, then, now)
    check_drift(base, client, old, tmp / "drift")
    if failures:
        raise SystemExit(f"{len(failures)} failed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        base = Path(directory)
        (base / "bands").mkdir()
        (base / "drift").mkdir()
        main(base)
