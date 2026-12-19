"""Rehearse the one installation path and its rollback, from quota-pilot 0.4.1 to this build and back.

One proxy home is carried through every run, as a user's would be: the tagged 0.4.1 plugin with the
four flat settings, this build on the same settings (the upgrade alone), the policy adopted, a
restart, 0.4.1 loaded on the policy alone (the rollback done in the wrong order), the four fields
restored and the policy removed under this build (the file checked), 0.4.1 again, and this build
again. Each run reads the state, session names and usage log the run before it left. Beside it the
terminal command is installed from this build's client archive in a throwaway home, its link and
Codex entry checked, rolled back, reinstalled and, at the end, removed; that installed copy and both
quota-pool commands are run against this build after the upgrade, against 0.4.1 after the rollback
and against this build after the re-upgrade, and the 0.4.1 band and this one are drawn on the same
0.4.1 answer.

Requires the local v0.4.1 tag, Go with plugin/go.mod's modules in its cache, Python 3.11+ and the
claude command for the band; it fetches nothing, starts no proxy and reads nothing of this machine:
every HOME is a temporary directory and every environment is built here, with no proxy address or
key of the user's. python3 scripts/test_upgrade_rollback.py
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BASE, BASE_COMMIT = "v0.4.1", "22e6d95e7ef92c7ae66d83f565414e725a2dc830"
HOSTS = ("8.0.69", "8.1.23")  # 8.0.69 is plugin/go.mod's
KEY = "sk-made-up-parity"
# The four flat settings of a 0.4.1 user: a same-provider fallback, one to another provider, a floor,
# an interval v1 cannot hold (90 minutes) and a context length.
LEGACY = """fallback_map: {claude-fable: claude-opus-5-5, claude: codex:gpt-6-sol}
min_five_hour_left_percent: 30
idle_poll_minutes: 90
context_lengths: {claude-opus-5-5: 400000}
"""
# The same, adopted as policy v1, with the interval changed into its range: the four fields go and
# policy comes in one replacement, as Settings' conversion writes it.
POLICY = """policy:
  version: 1
  min_five_hour_left_percent: 30
  idle_poll_minutes: 60
  context_lengths: {claude-opus-5-5: 400000}
  fallback_map:
    'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]
    'claude:*': [{provider: codex, model: gpt-6-sol, mode: ask}]
"""
# Each run: its name, the build, the settings the file holds, and whether the key's own session has
# a turn in it.
RUNS = [
    ("0.4.1", BASE, LEGACY, False),
    ("upgrade", "candidate", LEGACY, False),
    ("adopt", "candidate", POLICY, True),
    ("restart", "candidate", POLICY, True),
    ("0.4.1 on policy alone", BASE, POLICY, False),
    ("restored", "candidate", LEGACY, False),
    ("rollback", BASE, LEGACY, False),
    ("re-upgrade", "candidate", LEGACY, True),
]
failures = []


def check(ok, what):
    print(("PASS " if ok else "FAIL ") + what)
    if not ok:
        failures.append(what)


def run(args, cwd=None, env=None, stdin=None):
    result = subprocess.run(args, cwd=cwd, env=env, input=stdin, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT)
    if result.returncode:
        raise SystemExit(f"{' '.join(map(str, args))}:\n{result.stdout}")
    return result.stdout


def go_env(tmp):
    env = {k: os.environ[k] for k in ("PATH", "GOCACHE", "GOMODCACHE", "TMPDIR") if k in os.environ}
    env.update(HOME=str(tmp / "go-home"), GOTOOLCHAIN="local", GOPROXY="off", GOTELEMETRY="off", GOWORK="off")
    for name in ("GOMODCACHE", "GOCACHE"):
        if name not in env:
            env[name] = subprocess.check_output(["go", "env", name], text=True).strip()
    return env


def release_041(tmp):
    """The tagged 0.4.1 plugin, quota-pool and band, with the rehearsal's test files beside them."""
    tagged = subprocess.check_output(["git", "rev-parse", BASE + "^{}"], cwd=ROOT, text=True).strip()
    if tagged != BASE_COMMIT:
        raise SystemExit(f"{BASE} is not {BASE_COMMIT}")
    old = tmp / BASE
    old.mkdir()
    archive = subprocess.check_output(["git", "archive", BASE, "plugin", "scripts/quota-pool.sh", "mod/hooks",
                                       "mod/.claude-plugin", "mod/types"], cwd=ROOT)
    subprocess.run(["tar", "-xf", "-"], input=archive, cwd=old, check=True)
    for name in ("legacy_parity_test.go", "upgrade_rehearsal_test.go"):
        shutil.copy(ROOT / "plugin" / name, old / "plugin")
    return old


def on_host(tmp, host, env):
    """This build's plugin built against another CLIProxyAPI, from the module cache only."""
    plugin = tmp / f"host-{host}" / "plugin"
    shutil.copytree(ROOT / "plugin", plugin)
    env = dict(env, GOFLAGS="-mod=mod")
    run(["go", "mod", "edit", f"-require=github.com/router-for-me/CLIProxyAPI/v8@v{host}"], cwd=plugin, env=env)
    run(["go", "mod", "tidy"], cwd=plugin, env=env)
    return plugin


def version():
    return json.loads((ROOT / "mod/.claude-plugin/plugin.json").read_text())["version"]


# --- the terminal command, from its archive, in a throwaway home ---------------------------------

FAKE_CODEX = r'''#!PYTHON
import json, os, sys, tomllib
if sys.argv[1:3] != ['mcp', 'get'] or sys.argv[4:] != ['--json']:
    sys.exit(2)
try:
    with open(os.path.join(os.environ['CODEX_HOME'], 'config.toml'), 'rb') as f:
        config = tomllib.load(f)
except FileNotFoundError:
    config = {}
server = config.get('mcp_servers', {}).get(sys.argv[3])
if server is None:
    sys.exit(f"Error: No MCP server named '{sys.argv[3]}' found.")
print(json.dumps({'name': sys.argv[3], 'transport': {'type': 'stdio', 'command': server.get('command'),
      'args': server.get('args', []), 'env': server.get('env'), 'env_vars': server.get('env_vars', []),
      'cwd': server.get('cwd')}}))
'''


class Client:
    """A user's machine with no proxy address or key in it: HOME, the data folder and CODEX_HOME are
    temporary, PATH is ~/.local/bin, a stand-in codex and this Python, then the system's tools."""

    def __init__(self, tmp):
        self.home = tmp / "client"
        tools = self.home / "tools"
        tools.mkdir(parents=True)
        (self.home / "codex").mkdir()
        os.symlink(sys.executable, tools / "python3")
        (tools / "codex").write_text(FAKE_CODEX.replace("PYTHON", sys.executable))
        (tools / "codex").chmod(0o755)
        self.env = {"HOME": str(self.home), "XDG_DATA_HOME": str(self.home / "data"),
                    "CODEX_HOME": str(self.home / "codex"),
                    "PATH": os.pathsep.join([str(self.home / ".local/bin"), str(tools), "/usr/bin", "/bin"])}
        self.dist = tmp / "dist"

    def archive(self, v):
        out = self.dist / v
        run([sys.executable, str(ROOT / "scripts/build-client.py"), v, str(out)])
        setup_py = ROOT / "scripts/quota-session-setup.py"
        plat = subprocess.check_output([sys.executable, "-c", "import importlib.util as u,sys;"
                                        "s=u.spec_from_file_location('s',sys.argv[1]);m=u.module_from_spec(s);"
                                        "s.loader.exec_module(m);print(m.this_platform())", str(setup_py)], text=True).strip()
        with tarfile.open(out / f"quota-session_{plat.replace('-', '_')}.tar.gz") as tar:
            tar.extractall(out / "x", filter="data")
        return out / "x/quota-session/setup"

    def setup(self, exe, *args):
        r = subprocess.run([str(exe), *args], env=self.env, text=True, capture_output=True, timeout=60)
        return r.returncode, " ".join((r.stdout + r.stderr).split())

    @property
    def current(self):
        return self.home / "data/cliproxy-kit/quota-session/current"


def install_client(client, final):
    """Install an earlier archive, then this one; check, roll back, install again. Codex's other
    settings and a user's own command in ~/.local/bin stay as they were."""
    (client.home / ".local/bin").mkdir(parents=True)
    own = client.home / ".local/bin/quota-pool"
    own.write_text("#!/bin/sh\necho mine\n")
    own.chmod(0o755)
    config = client.home / "codex/config.toml"
    config.write_text('model = "gpt-6.3-astra"\n\n[mcp_servers.other]\ncommand = "/made/up/other"\n')
    before = config.read_text()
    earlier = client.archive(final + "-rc.1")
    code, out = client.setup(earlier, "install", "--link", "--codex")
    check(code == 0, f"setup install --link --codex of {final}-rc.1: exit {code}")
    newer = client.archive(final)
    code, out = client.setup(newer, "install")
    link = client.home / ".local/bin/quota-session"
    check(code == 0 and os.path.realpath(link).startswith(os.path.realpath(client.home / "data")),
          f"installing {final} switches the managed link: {os.readlink(link) if link.is_symlink() else 'no link'}")
    code, out = client.setup(client.current / "setup", "--version")
    check(out == f"setup {final}", f"the current version is {final}: {out}")
    code, out = client.setup(client.current / "setup", "doctor")
    check(code == 0, f"doctor on {final}: exit {code} {out[:160]}")
    code, out = client.setup(client.current / "setup", "rollback")
    _, now = client.setup(client.current / "setup", "--version")
    check(code == 0 and now == f"setup {final}-rc.1", f"rollback returns to the version used before: {now}")
    code, out = client.setup(newer, "install")
    _, now = client.setup(client.current / "setup", "--version")
    check(code == 0 and now == f"setup {final}", f"installing {final} again: {now}")
    text = config.read_text()
    check(text.startswith(before) and "[mcp_servers.quota-pilot]" in text and KEY not in text
          and "QUOTA_POOL_KEY =" not in text, "the Codex entry is added after the user's settings, with no key")
    check(own.read_text() == "#!/bin/sh\necho mine\n", "the user's own command in ~/.local/bin is untouched")
    return config, before, own


def remove_client(client, config, before, own):
    code, out = client.setup(client.current / "setup", "remove", "--codex")
    check(code == 0 and config.read_text() == before, f"remove --codex leaves Codex's config as it was: exit {code}")
    code, out = client.setup(client.home / "data/cliproxy-kit/quota-session/current/setup", "remove")
    left = sorted(str(p.relative_to(client.home)) for p in (client.home / "data").rglob("*")) if (client.home / "data").exists() else []
    check(code == 0 and not (client.home / ".local/bin/quota-session").exists() and not left,
          f"remove takes out the link and the versioned tree: exit {code}, left {left}")
    check(own.read_text() == "#!/bin/sh\necho mine\n" and config.read_text() == before,
          "after removal the user's own command and Codex settings are as they were")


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


def clients(client, old):
    """The commands each run after the rollback asks its plugin, with the client's environment."""
    qs = str(client.home / ".local/bin/quota-session")
    pool = ["--model", "claude-opus-5-5", "--floor", "25"]
    return json.dumps({"env": [f"{k}={v}" for k, v in client.env.items()], "commands": {
        "quota-pool 0.4.1": {"args": ["bash", str(old / "scripts/quota-pool.sh"), *pool]},
        "quota-pool candidate": {"args": ["bash", str(ROOT / "scripts/quota-pool.sh"), *pool]},
        "quota-session show": {"args": [qs, "show", "--session", "claude:legacy"]},
        "quota-session statusline": {"args": [qs, "statusline"], "stdin": statusline_input("019a-made-up-thread")},
    }})


# --- the proxy runs ----------------------------------------------------------------------------

def step(plugin, env, home, out, settings, hours, own, client_json):
    env = dict(env, QP_REHEARSAL_HOME=str(home), QP_REHEARSAL_SETTINGS=settings, QP_REHEARSAL_HOURS=str(hours),
               QP_PARITY_OUT=str(out))
    if own:
        env["QP_REHEARSAL_OWN"] = "1"
    if client_json:
        env["QP_REHEARSAL_CLIENTS"] = client_json
    run(["go", "test", "-count=1", "-run", "^TestUpgradeRehearsalStep$", "."], cwd=plugin, env=env)
    return {e["name"]: e["got"] for e in json.loads(out.read_text())}


def drawn(mod, answers, tmp):
    """What a band draws on each /band answer, on the terminal and the desktop surface."""
    tests = mod / "tests"
    tests.mkdir(exist_ok=True)
    shutil.copy(ROOT / "scripts/dev/rehearsal-band.ts", tests / "rehearsal-band.test.ts")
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


def compare_bands(got, old, tmp):
    """The 0.4.1 band and this one draw the same on 0.4.1's answers after the rollback and on this
    build's after the re-upgrade: the old band against the newer plugin, the new against the old."""
    answers = {f"{run}-{name.replace(' ', '-')}": body(got[run], name)
               for run in ("rollback", "re-upgrade") for name in ("band", "band fable")}
    tmp.mkdir()
    candidate = tmp / "candidate-band"
    for folder in ("hooks", ".claude-plugin", "types"):
        shutil.copytree(ROOT / "mod" / folder, candidate / "mod" / folder)
    then = drawn(old / "mod", answers, tmp)
    now = drawn(candidate / "mod", answers, tmp)
    for key in sorted(then):
        same = then[key] == now[key]
        why = "" if same else f": 0.4.1 band {then[key]}, this band {now[key]}"
        plugin = "0.4.1's answer after the rollback" if key.startswith("rollback") else "this build's answer after the re-upgrade"
        check(same and "a\u2022\u2022\u2022" in now[key]["words"],
              f"{key}: on {plugin} the 0.4.1 band and this one draw the same, the bound account a\u2022\u2022\u2022 included{why}")
    return then, now


def body(got, name):
    return (got.get(name) or {}).get("body") or {}


def main(tmp):
    old = release_041(tmp)
    env = go_env(tmp)
    final = version()
    client = Client(tmp)
    config, before, own = install_client(client, final)
    dump = os.environ.get("QP_REHEARSAL_DUMP")
    # The released 0.4.1 library was built against plugin/go.mod's 8.0.69; this build's runs are
    # repeated on each CLIProxyAPI it is checked with, each sequence on a fresh proxy home.
    for host in HOSTS:
        print(f"==== CLIProxyAPI {host}")
        home = tmp / f"proxy-home-{host}"
        home.mkdir()
        candidate = ROOT / "plugin" if host == "8.0.69" else on_host(tmp, host, env)
        plugins = {BASE: old / "plugin", "candidate": candidate}
        got = {}
        for i, (name, build, settings, own_turn) in enumerate(RUNS):
            with_clients = clients(client, old) if name in ("upgrade", "rollback", "re-upgrade") else ""
            got[name] = step(plugins[build], env, home, tmp / f"{host}-{i}.json", settings, 2 * i, own_turn, with_clients)
            print(f"== {name}: {build}")
        compare(got)
        bands = compare_bands(got, old, tmp / f"bands-{host}")
        if dump:
            Path(f"{dump}.{host}.json").write_text(json.dumps({"runs": got, "bands": bands}, indent=1, ensure_ascii=False))
    remove_client(client, config, before, own)
    if failures:
        raise SystemExit(f"{len(failures)} failed")


FOUR = ["fallback_map", "min_five_hour_left_percent", "idle_poll_minutes", "context_lengths"]
OPUS = {"handled": True, "target": "claude", "model": "claude-opus-5-5"}
ASKED = {"handled": False, "target": "", "model": ""}
SESSION = "/v0/resource/plugins/quota-pilot/session"
POOL = "/v0/resource/plugins/quota-pilot/pool"


def owned(got, name):
    """The /session answer for the key's own session: 404 where the build has none, else the
    session's id or the reason there is none."""
    reply = got.get(name)
    if reply is None:
        return None
    if reply["status"] == 404:
        return 404
    doc = reply["body"]
    return (doc.get("session") or {}).get("id") or doc.get("reason")


def statusline(reply):
    """The footer's words from the statusline server's answer to its resource read."""
    for line in reply["stdout"].splitlines():
        doc = json.loads(line)
        if doc.get("id") == 2:
            tree = json.loads(doc["result"]["contents"][0]["text"])

            def words(node):
                if isinstance(node, str):
                    return [node]
                return [w for c in (node.get("children") or []) for w in words(c)] if isinstance(node, dict) else []
            return " ".join(w for w in words(tree) if w.strip())
    return ""


def compare(got):
    first = got["0.4.1"]
    turns = 0
    for name, build, settings, own_turn in RUNS:
        g = got[name]
        turns += 2 if own_turn else 1
        policy = settings is POLICY
        label = f"{name} ({build})"
        check(g["load error"] is None, f"{label}: reads the state, names and log the run before left, no error")
        check(g["bound pick"]["AuthID"] == first["bound pick"]["AuthID"] == "made-up-ada.json",
              f"{label}: the session bound on 0.4.1 stays on its account ({g['bound pick']['AuthID']})")
        if name != "0.4.1":
            check(g["new pick"]["AuthID"] == "made-up-bea.json",
                  f"{label}: a new session takes the account whose week resets soonest now")
        models = [m.get("verdict") for m in body(g, "pool").get("models", [])]
        check(models == ["enough"], f"{label}: the weekly pool answers {models}")
        requests = body(g, "usage").get("composition", {}).get("requests")
        check(requests == turns, f"{label}: usage counts every turn of every run once, {requests} of {turns}")
        save = (body(g, "schema").get("capabilities") or {}).get("save")
        check(g["schema"]["status"] == 404 if build == BASE else save is False,
              f"{label}: Settings exports only, no direct save ({g['schema']['status']}, save {save})")
        if build == BASE:
            check(g["panel fields"] == FOUR, f"{label}: the panel shows the four fields")
            check(g["policy"] is None and owned(g, "owned before") == 404, f"{label}: no policy status, no session resource")
        elif policy:
            p = g["policy"]
            check(p["mode"] == "policy" and not p.get("rejection") and not p.get("ignored_fields") and g["panel fields"] is None,
                  f"{label}: policy runs, nothing ignored, the panel's four fields hidden")
        else:
            p = g["policy"]
            check(p["mode"] == "legacy" and not p.get("present") and not p.get("ignored_fields") and g["panel fields"] == FOUR,
                  f"{label}: the file holds the four fields alone and the panel edits them")
    # The upgrade alone keeps the header-only first turn's same-provider fallback; adopting policy v1
    # adds the caller-scope condition; 0.4.1 left on the policy alone runs neither.
    for name, _, settings, _ in RUNS:
        g = got[name]
        scoped, bare = g["first turn"], g["first turn header only"]
        if name == "0.4.1 on policy alone":
            check(scoped == bare == ASKED, f"{name}: 0.4.1 ignores policy; Fable used up stays on Fable ({scoped}, {bare})")
        elif settings is POLICY:
            check(scoped == OPUS and bare["model"] != "claude-opus-5-5",
                  f"{name}: under policy v1 a turn with caller scope runs Opus, a header alone gets Fable ({bare['model'] or 'unhandled'})")
        else:
            check(scoped == bare == OPUS, f"{name}: the flat map runs Opus for a header-only first turn, as on 0.4.1")
    # The key's own session: owned again after a restart, but never again once 0.4.1 rewrote the
    # state, however many of its turns succeed.
    check(owned(got["adopt"], "owned after") == "claude:legacy", f"adopt: the key owns its session after its turn ({owned(got['adopt'], 'owned after')})")
    check(owned(got["restart"], "owned before") == "not_verified" and owned(got["restart"], "owned after") == "claude:legacy",
          f"restart: ownership waits for the owner's next turn, then holds ({owned(got['restart'], 'owned before')}, {owned(got['restart'], 'owned after')})")
    check(owned(got["re-upgrade"], "owned before") == "not_verified" and owned(got["re-upgrade"], "owned after") == "unattributed",
          f"re-upgrade: after 0.4.1 rewrote the state no turn makes the session readable again "
          f"({owned(got['re-upgrade'], 'owned before')}, {owned(got['re-upgrade'], 'owned after')})")
    # Clients after the upgrade, after the rollback and after the re-upgrade.
    for name in ("upgrade", "rollback", "re-upgrade"):
        g = got[name]
        a, b = g["client quota-pool 0.4.1"], g["client quota-pool candidate"]
        check(a["exit"] == b["exit"] == 0 and a["stdout"] == b["stdout"] and a["paths"] == b["paths"] == [POOL],
              f"{name}: both quota-pool commands print the same weekly answer")
        show, footer = g["client quota-session show"], g["client quota-session statusline"]
        writes = [p for c in g if c.startswith("client ") for p in g[c]["paths"] if p not in (SESSION, POOL)]
        check(not writes and all("X-Quota-Session-Command" not in g[c]["stderr"] for c in g if c.startswith("client ")),
              f"{name}: the installed quota-session asks only {SESSION} and {POOL}, never a command")
        if name == "rollback":
            check(show["exit"] == 0 and show["paths"] == [SESSION, POOL] and "has no session resource (quota-pilot 0.4.1 or older)" in show["stdout"]
                  and "switch is not available" in show["stdout"], f"rollback: quota-session show on 0.4.1 lists the accounts, no switch")
            words = statusline(footer)
            check("pool only" in words and "update quota-pilot" in words, f"rollback: Codex's footer on 0.4.1: {words}")
        elif name == "upgrade":
            check(show["exit"] == 0 and show["paths"] == [SESSION] and "has no session resource" not in show["stdout"]
                  and "this key owns no session by that id" in show["stdout"],
                  f"upgrade: quota-session show reads this build's session resource: {show['stdout'].splitlines()[0]}")
            words = statusline(footer)
            check("update quota-pilot" not in words and "this key owns no session here" in words,
                  f"upgrade: Codex's footer reads this build's session resource: {words}")
        else:
            check(show["exit"] == 0 and show["paths"] == [SESSION] and "cannot say whose it is" in show["stdout"],
                  f"re-upgrade: quota-session show finds the session unattributed: {show['stdout'].splitlines()[0]}")
            words = statusline(footer)
            check("pool only" in words, f"re-upgrade: Codex's footer: {words}")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        main(Path(directory))
