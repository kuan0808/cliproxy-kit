"""Compare an unconverted installation of this build with the tagged 0.4.1 plugin, CLI and skill.

Runs plugin/legacy_parity_test.go in the v0.4.1 plugin and in this one, on CLIProxyAPI 8.0.66,
8.0.69 and 8.1.23, and both quota-pool commands, with each skill's commands, against each plugin
over loopback. Requires the local v0.4.1 tag and Go with those modules in its cache; it fetches
nothing. --suites also runs the whole plugin suite, the host contract included, on each of the
three.
"""

from datetime import datetime
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BASE, BASE_COMMIT = "v0.4.1", "22e6d95e7ef92c7ae66d83f565414e725a2dc830"
HOSTS = ("8.0.66", "8.0.69", "8.1.23")  # 8.0.69 is plugin/go.mod's
INSTANT = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$")
# The one window kinds 0.4.1 called absent that this build calls unknown: a Claude usage answer
# that leaves its model-week keys out entirely (5546b1c; README, "A missing window is unknown
# unless absent names it"). Its account is the fixture's e•••.
LEFT_OUT, LEFT_OUT_LABEL = ["7d_fable", "7d_opus", "7d_sonnet"], "e\u2022\u2022\u2022"
READING_FACT = re.compile(r"^\.body\.providers\.[a-z]+\.credentials\[\]\.windows\[\]\."
                          r"(coverage|duration_seconds|family|metric|scope|slot|source)$")
V1 = ("weekly", "weekly-two", "weekly-unknown", "figures", "floor-no-model", "wrong-key-week")
V2 = ("v2-month", "v2-week", "wrong-key-month")
SKILL_VALUES = {"--model": "claude-opus-5-5", "--floor": "25", "--window": "30d", "--session": "claude:s1"}
failures = []


def check(ok, what):
    print(("PASS " if ok else "FAIL ") + what)
    if not ok:
        failures.append(what)


def run(args, cwd, env):
    result = subprocess.run(args, cwd=cwd, env=env, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT)
    if result.returncode:
        raise SystemExit(f"{' '.join(args)} in {cwd}:\n{result.stdout}")
    return result.stdout


def record(plugin, env, clis, skill, out):
    env = dict(env, QP_PARITY_OUT=str(out), QP_PARITY_CLIS=json.dumps(clis), QP_PARITY_SKILL=json.dumps(skill))
    run(["go", "test", "-count=1", "-run", "^TestLegacyParity$", "."], plugin, env)
    return {e["name"]: e["got"] for e in json.loads(out.read_text())}


def on_host(tmp, version, env):
    """A copy of this plugin built against another CLIProxyAPI, from the module cache only."""
    copy = tmp / f"host-{version}"
    plugin = copy / "plugin"
    shutil.copytree(ROOT / "plugin", plugin)
    # What the plugin's tests read beside it: the command, the store entry and a page fixture.
    shutil.copytree(ROOT / "scripts", copy / "scripts")
    shutil.copy(ROOT / "registry.json", copy)
    shutil.copytree(ROOT / "ui/tests/fixtures", copy / "ui/tests/fixtures")
    env = dict(env, GOFLAGS="-mod=mod")
    module = f"github.com/router-for-me/CLIProxyAPI/v8@v{version}"
    run(["go", "mod", "edit", "-require=" + module], plugin, env)
    run(["go", "mod", "tidy"], plugin, env)
    return plugin


def normal(v):
    """A reply as both builds can be held to it: the port of the loopback proxy dropped, instants
    as UTC milliseconds, and a zero instant or an empty list as nothing (0.4.1 wrote both where
    this build omits them; neither band reads them apart)."""
    if isinstance(v, dict):
        out = {}
        for k, x in v.items():
            x = normal(x)
            if x is not None:
                out[k] = x
        return out
    if isinstance(v, list):
        return [normal(x) for x in v] or None
    if isinstance(v, str):
        v = re.sub(r"127\.0\.0\.1:\d+", "127.0.0.1:PORT", v)
        if INSTANT.match(v):
            t = datetime.fromisoformat(v.replace("Z", "+00:00"))
            return None if t.year == 1 else round(t.timestamp() * 1000)
    return v


def pinned(doc):
    """0.4.1's reading of the account whose answer leaves the model-week keys out, as this build
    reads it: those kinds unknown, not absent."""
    if isinstance(doc, dict):
        if doc.get("label") == LEFT_OUT_LABEL and doc.get("absent") == LEFT_OUT:
            doc = dict(doc, absent=[])
        return {k: pinned(x) for k, x in doc.items()}
    if isinstance(doc, list):
        return [pinned(x) for x in doc]
    return doc


def differences(old, new, path=""):
    """Where new does not carry what old said. New keys are allowed: an old reader skips them."""
    if isinstance(old, dict) and isinstance(new, dict):
        out = []
        for k, x in old.items():
            if k not in new:
                out.append(f"{path}.{k} gone")
            else:
                out += differences(x, new[k], f"{path}.{k}")
        return out
    if isinstance(old, list) and isinstance(new, list):
        if len(old) != len(new):
            return [f"{path}: {len(old)} entries, now {len(new)}"]
        return [d for i, (a, b) in enumerate(zip(old, new))
                for d in differences(a, b, f"{path}[{i}]")]
    return [] if old == new else [f"{path}: {json.dumps(old)[:120]} now {json.dumps(new)[:120]}"]


def added(old, new, path=""):
    if isinstance(old, dict) and isinstance(new, dict):
        out = [f"{path}.{k}" for k in new if k not in old]
        return out + [d for k in old if k in new for d in added(old[k], new[k], f"{path}.{k}")]
    if isinstance(old, list) and isinstance(new, list):
        return sorted({re.sub(r"\[\d+\]", "[]", d)
                       for a, b in zip(old, new) for d in added(a, b, path + "[]")})
    return []


def fields(reg):
    return [(f["Name"], f["Type"]) for f in reg["metadata"]["ConfigFields"]]


def compare(old, new):
    check(set(old) == set(new), f"both builds answered the same {len(old)} questions")
    for name in ("register", "register floor 95"):
        o, n = old[name], new[name]
        check(fields(o) == fields(n) and len(fields(o)) == 4,
              f"{name}: the panel's four controls keep their names, types and order {fields(o)}")
        meta = ("Name", "Version", "Author", "GitHubRepository")
        check(all(o["metadata"][k] == n["metadata"][k] for k in meta)
              and o["capabilities"] == n["capabilities"], f"{name}: metadata and capabilities unchanged")
        changed = [a["Name"] for a, b in zip(o["metadata"]["ConfigFields"],
                                             n["metadata"]["ConfigFields"])
                   if a["Description"] != b["Description"]]
        print(f"     help text reworded since 0.4.1 (b1b18e5): {', '.join(changed) or 'none'}")
    for name in sorted(k for k in old if k.startswith("pick") or k == "s4 pick"):
        check(old[name] == new[name], f"{name}: {old[name]['AuthID'] or 'unhandled'} on both")
    for name in sorted(k for k in old if "reads" in k):
        more = [k for k, n in new[name].items() if n > old[name].get(k, 0)]
        google = [k for k in list(old[name]) + list(new[name]) if k.startswith("7 ")]
        check(not more and not google, f"{name}: {sum(new[name].values())} provider reads, 0.4.1 "
              f"{sum(old[name].values())}; none more on any account, none of the Google sign-in")
    accounts = zip(old["pool figures"]["body"]["accounts"], new["pool figures"]["body"]["accounts"])
    left_out = [(a.get("absent"), b.get("absent")) for a, b in accounts if a.get("label") == LEFT_OUT_LABEL]
    check(left_out == [(LEFT_OUT, [])], "the one known difference: kinds a Claude answer leaves out, "
          f"absent on 0.4.1 and unknown here (5546b1c): {left_out}")
    for name in sorted(k for k in old if k.startswith("pool")):
        o, n = normal(pinned(old[name])), normal(new[name])
        why = "" if o == n else ": " + "; ".join(differences(o, n) + added(o, n))[:400]
        check(o == n, f"{name}: schema 1 answer equal{why}")
    for name in sorted(k for k in old if k.startswith(("band", "s4 band", "timeline")) and "reads" not in k):
        o, n = normal(pinned(old[name])), normal(new[name])
        gone = differences(o, n)
        why = "" if not gone else ": " + "; ".join(gone)[:400]
        check(not gone, f"{name}: everything 0.4.1 answered is answered alike{why}")
        # What a newer reader gets besides: the readings' own facts (5546b1c) and, unconverted, the
        # transfer mode that keeps both manual routes (76f8148). Anything else, an offer, a reminder
        # or another action above all, is an expansion an old band would meet: it fails here.
        extra = added(o, n)
        unknown = [p for p in extra if p != ".body.config.transfer" and not READING_FACT.match(p)]
        mode = new[name]["body"].get("config", {}).get("transfer", "suggest")
        why = "" if not unknown else ": " + ", ".join(unknown)
        check(not unknown and mode == "suggest",
              f"{name}: adds only reading facts and transfer suggest ({len(extra)} fields){why}")
    for name in ("s4 route", "s4 intercept"):
        check(old[name] == new[name], f"{name}: equal, {json.dumps(new[name])[:160]}")
    check(new["s4 route"]["TargetModel"] == "claude-opus-5-5",
          "S4: the header-only first turn keeps the flat map's Opus")
    o, n = old["s4 session"], new["s4 session"]
    owned = n["body"].get("session") or {}
    check(o["status"] == 404 and n["status"] == 200 and owned.get("id") == "claude:legacy",
          f"S4: the served caller scope owns its session here ({n['status']}, {owned.get('id')}), "
          f"0.4.1 has no session resource ({o['status']})")
    refused, after = new["s4 session other"]["body"], new["s4 session after"]["body"] or {}
    check(refused.get("session") is None and refused.get("reason") == "not_owned"
          and (refused.get("ack") or {}).get("status") == "rejected"
          and (after.get("session") or {}).get("auth_id") == owned.get("auth_id")
          and old["s4 session other"]["status"] == old["s4 session after"]["status"] == 404,
          f"S4: the session headers give another key nothing: reason {refused.get('reason')}, "
          f"switch {(refused.get('ack') or {}).get('status')}, "
          f"next turn still {(after.get('session') or {}).get('auth_id')}")


def compare_cli(old, new):
    for plugin, got in (("0.4.1", old), ("this", new)):
        for cmd in V1:
            a, b = normal(got[f"cli 0.4.1 {cmd}"]), normal(got[f"cli candidate {cmd}"])
            check(a == b, f"plugin {plugin}, quota-pool {cmd}: both commands print the same "
                  f"and exit {a['exit']}")
        for cmd in ("session",) + V2 + ("v2-bad-window",):
            a = got[f"cli 0.4.1 {cmd}"]
            check(a["exit"] == 2 and not a["paths"],
                  f"plugin {plugin}: 0.4.1 quota-pool refuses {cmd} as a usage error, asking nothing")
        bad = got["cli candidate v2-bad-window"]
        check(bad["exit"] == 2 and not bad["paths"],
              f"plugin {plugin}: --window 168h is a usage error, asking nothing")
    for cmd in V1:
        a = normal(pinned(json_or(old[f"cli candidate {cmd}"])))
        b = normal(json_or(new[f"cli candidate {cmd}"]))
        check(a == b, f"quota-pool {cmd}: the same document and exit from both plugins")
    for cmd in V2:
        a = old[f"cli candidate {cmd}"]
        check(a["exit"] == 3 and '"POOL_SCHEMA_UNSUPPORTED"' in a["stdout"]
              and "verdict" not in a["stdout"] and a["paths"] == ["/v0/resource/plugins/quota-pilot/pool-v2"],
              f"quota-pool {cmd} on 0.4.1: exit 3 POOL_SCHEMA_UNSUPPORTED, no verdict, /pool never asked")
    a = old["cli candidate session"]
    check(a["exit"] == 3 and '"SESSION_NOT_SUPPORTED"' in a["stdout"]
          and a["paths"] == ["/v0/resource/plugins/quota-pilot/session"],
          "quota-pool --session on 0.4.1: exit 3 SESSION_NOT_SUPPORTED, nothing else asked")
    month = json.loads(new["cli candidate v2-month"]["stdout"])["models"][0]
    week = json.loads(new["cli candidate weekly-two"]["stdout"])["models"][0]
    check(week["verdict"] == "enough" and month["window_status"] == "unknown_window"
          and month["verdict"] is None,
          f"a 30d query on this plugin takes no weekly verdict: week {week['verdict']}, "
          f"30d {month['window_status']} with verdict {month['verdict']}")


def json_or(got):
    got = dict(got)
    try:
        got["stdout"] = json.loads(got["stdout"])
    except ValueError:
        pass
    return got


def skill_commands(skill):
    """Each quota-pool command a skill gives, by its text, with a made-up value in each placeholder."""
    out = {}
    for span in re.findall(r"`(quota-pool[^`]*)`", skill):
        words = re.sub(r"(--[a-z-]+) <[^>]*>", lambda m: m[1] + " " + SKILL_VALUES[m[1]], span).split()
        if any("<" in w for w in words):
            raise SystemExit(f"skill command with an unfilled placeholder: {span}")
        out[span] = words[1:]
    return out


def compare_skill(old, new, old_spans, new_spans):
    # 0.4.1's skill on every pairing: its own CLI on its own plugin answers first, and each command
    # it gives must be answered alike by either CLI on either plugin.
    for span in sorted(old_spans):
        oracle = json_or(old[f"cli 0.4.1 skill {span}"])
        for plugin, got in (("0.4.1", old), ("this", new)):
            for cli in ("0.4.1", "candidate"):
                r = json_or(got[f"cli {cli} skill {span}"])
                if isinstance(oracle["stdout"], str):
                    lines = str(r["stdout"]).splitlines()
                    same = all(line in lines for line in oracle["stdout"].splitlines())
                else:
                    want = pinned(oracle["stdout"]) if got is new else oracle["stdout"]
                    same = normal(want) == normal(r["stdout"])
                check(r["exit"] == oracle["exit"] and r["paths"] == oracle["paths"] and same,
                      f"skill `{span}`: the {cli} command on plugin {plugin} answers as 0.4.1's own "
                      f"(exit {r['exit']}, asked {r['paths']})")
    # The commands only the new skill gives: a usage error on the 0.4.1 command, the documented exit
    # 3 object on the 0.4.1 plugin without /pool asked, so no weekly verdict, and a reading here.
    for span in sorted(set(new_spans) - set(old_spans)):
        for plugin, got in (("0.4.1", old), ("this", new)):
            r = got[f"cli 0.4.1 skill {span}"]
            check(r["exit"] == 2 and not r["paths"],
                  f"skill `{span}`: 0.4.1's command refuses it on plugin {plugin}, asking nothing")
        r = json_or(old[f"cli candidate skill {span}"])
        check(r["exit"] == 3 and isinstance(r["stdout"], dict)
              and set(r["stdout"]) == {"error", "code", "help"}
              and "/v0/resource/plugins/quota-pilot/pool" not in r["paths"],
              f"skill `{span}` on plugin 0.4.1: exit {r['exit']} with "
              f"{r['stdout'].get('code') if isinstance(r['stdout'], dict) else r['stdout'][:80]}, "
              f"no verdict, /pool never asked")
        r = json_or(new[f"cli candidate skill {span}"])
        check(r["exit"] == 0 and isinstance(r["stdout"], dict) and "schema_version" in r["stdout"],
              f"skill `{span}` on this plugin: exit {r['exit']} with a document")


def main(tmp, suites):
    tagged = subprocess.check_output(["git", "rev-parse", BASE + "^{}"], cwd=ROOT, text=True).strip()
    if tagged != BASE_COMMIT:
        raise SystemExit(f"{BASE} is not {BASE_COMMIT}")
    old = tmp / BASE
    old.mkdir()
    archive = subprocess.check_output(["git", "archive", BASE, "plugin", "scripts/quota-pool.sh", "skills"],
                                      cwd=ROOT)
    subprocess.run(["tar", "-xf", "-"], input=archive, cwd=old, check=True)
    shutil.copy(ROOT / "plugin/legacy_parity_test.go", old / "plugin")
    env = {k: os.environ[k] for k in ("PATH", "GOCACHE", "GOMODCACHE", "TMPDIR") if k in os.environ}
    env.update(HOME=str(tmp), GOTOOLCHAIN="local", GOPROXY="off", GOTELEMETRY="off")
    if "GOMODCACHE" not in env:
        env["GOMODCACHE"] = subprocess.check_output(["go", "env", "GOMODCACHE"], text=True).strip()
    if "GOCACHE" not in env:
        env["GOCACHE"] = subprocess.check_output(["go", "env", "GOCACHE"], text=True).strip()
    clis = {"0.4.1": str(old / "scripts/quota-pool.sh"),
            "candidate": str(ROOT / "scripts/quota-pool.sh")}
    old_spans = skill_commands((old / "skills/quota-pool/SKILL.md").read_text())
    new_spans = skill_commands((ROOT / "skills/quota-pool/SKILL.md").read_text())
    skill = old_spans | new_spans
    baseline = record(old / "plugin", env, clis, skill, tmp / "0.4.1.json")
    hosts = {}
    for version in HOSTS:
        plugin = ROOT / "plugin" if version == "8.0.69" else on_host(tmp, version, env)
        hosts[version] = (plugin, record(plugin, env, clis, skill, tmp / f"{version}.json"))
    print(f"== 0.4.1 ({BASE_COMMIT[:7]}, CLIProxyAPI 8.0.69) against this build on 8.0.69")
    candidate = hosts["8.0.69"][1]
    compare(baseline, candidate)
    compare_cli(baseline, candidate)
    compare_skill(baseline, candidate, old_spans, new_spans)
    for version in ("8.0.66", "8.1.23"):
        # The host's ABI is its own: 8.1 registers schema 13 and its replies carry fields 8.0 has not.
        other = normal(hosts[version][1])
        for reg in ("register", "register floor 95"):
            other[reg] = dict(other[reg], schema_version=candidate[reg]["schema_version"])
        gone = differences(normal(candidate), other)
        check(not gone, f"this build on CLIProxyAPI {version} answers everything as on 8.0.69"
              f"{'' if not gone else ': ' + '; '.join(gone)[:400]}")
    if suites:
        for version, (plugin, _) in hosts.items():
            run(["go", "vet", "./..."], plugin, env)
            run(["go", "test", "-count=1", "./..."], plugin, env)
            check(True, f"plugin suite with the host contract on CLIProxyAPI {version}")
    if failures:
        raise SystemExit(f"{len(failures)} failed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        main(Path(directory), "--suites" in sys.argv[1:])
