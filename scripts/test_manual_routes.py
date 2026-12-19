"""Compare mounted bands with both plugins' /band replies. Requires the local v0.4.1 tag."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BASE = "v0.4.1"


def check(*args, cwd, env):
    result = subprocess.run(args, cwd=cwd, env=env, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT)
    if result.returncode:
        raise SystemExit(result.stdout)
    return result.stdout


def replies(plugin, env):
    output = check("go", "test", "-count=1", "-v", "-run", "^TestManualRoute", ".",
                   cwd=plugin, env=env)
    cases = {}
    for line in output.splitlines():
        if ": manual " in line:
            name, body = line.split(": manual ", 1)[1].split(" ", 1)
            cases[name] = json.loads(body)
    if set(cases) != {"alert", "menu"}:
        raise SystemExit(output)
    return cases


def transcript(mod, cases, env):
    tests = mod / "tests"
    tests.mkdir(exist_ok=True)
    shutil.copy(ROOT / "scripts/dev/manual-routes.ts", tests / "manual-routes.test.ts")
    (tests / "replies.ts").write_text("export default " + json.dumps(cases) + "\n")
    output = check("claude", "plugin", "test", str(mod), cwd=mod, env=env)
    rows = {}
    for line in output.splitlines():
        if line.startswith("transcript "):
            _, name, body = line.split(" ", 2)
            rows[name] = json.loads(body)
    expected = {f"{surface}-{entry}-{cache}" for surface in ("terminal", "desktop")
                for entry in ("alert", "menu") for cache in ("cold", "warm")}
    if set(rows) != expected:
        raise SystemExit(output)
    return rows


def compare(tmp):
    # Stage only source fixtures. No checkout, proxy process, provider, or live client profile.
    old, candidate = tmp / BASE, tmp / "candidate"
    old.mkdir()
    archive = subprocess.check_output(["git", "archive", BASE, "plugin", "mod/hooks",
                                       "mod/.claude-plugin", "mod/types"], cwd=ROOT)
    subprocess.run(["tar", "-xf", "-"], input=archive, cwd=old, check=True)
    shutil.copy(ROOT / "plugin/manual_route_test.go", old / "plugin")
    for folder in ("hooks", ".claude-plugin", "types"):
        shutil.copytree(ROOT / "mod" / folder, candidate / "mod" / folder)
    env = {k: os.environ[k] for k in ("PATH", "GOCACHE", "GOMODCACHE", "TMPDIR") if k in os.environ}
    env.update(HOME=str(tmp), CLAUDE_CONFIG_DIR=str(tmp / ".claude"),
               CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", DISABLE_AUTOUPDATER="1",
               GOTOOLCHAIN="local", GOPROXY="off", GOTELEMETRY="off", QUOTA_TEST_BAND_REPLIES="1")
    if "GOMODCACHE" not in env:
        env["GOMODCACHE"] = subprocess.check_output(["go", "env", "GOMODCACHE"], text=True).strip()
    baseline = None
    # Each plugin with a policy-shaped settings block it must give no authority, and as an
    # unconverted installation whose flat fallback_map is saved through its settings.
    for server, plugin in [(BASE, old / "plugin"), ("candidate", ROOT / "plugin")]:
        for settings in ("policy-shaped", "legacy"):
            cases = replies(plugin, dict(env, QUOTA_TEST_MANUAL_SETTINGS=settings))
            for client, mod in [(BASE, old / "mod"), ("candidate", candidate / "mod")]:
                rows = transcript(mod, cases, env)
                if baseline is None:
                    baseline = rows
                    print(json.dumps(rows, indent=2, ensure_ascii=False))
                if rows != baseline:
                    raise SystemExit(f"band {client}, plugin {server}, {settings} settings: {rows}")
                print(f"band {client}, plugin {server}, {settings} settings: {len(rows)} matching transcripts")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        compare(Path(directory))
