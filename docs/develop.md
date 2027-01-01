# Build, test and release

[README](../README.md) · [繁體中文](develop.zh-TW.md)

The first three commands test the plugin, page and band. The route and client checks use synthetic
data, local Claude Code surfaces and cached CLIProxyAPI modules. The remaining commands exercise the
clients and installers in temporary homes against stubs.

```sh
(cd plugin && go test ./...)
(cd ui && bun install && bun run verify)
(cd mod && claude plugin test . && claude plugin validate .)
python3 scripts/test_band_tiles.py
python3 scripts/test_manual_routes.py
python3 scripts/test_client_gate.py
python3 scripts/test_quota_pool.py
python3 scripts/test_quota_session.py
python3 scripts/test_quota_statusline.py
python3 scripts/test_quota_session_setup.py
python3 scripts/test_install_plugin.py
python3 scripts/test_connect_claude_code.py
```

- On Windows, in Git Bash, `python scripts/test_windows_commands.py` checks the commands in PowerShell, cmd
  and a real console (`pip install pywinpty`), and all but `test_quota_session.py`,
  `test_quota_session_setup.py`, `test_band_tiles.py`, `test_manual_routes.py` and `test_client_gate.py` run there too.
- `scripts/test_released_proxy.py` starts a real released CLIProxyAPI, so it runs only in CI
  ([ci.yml](../.github/workflows/ci.yml)), on Linux, macOS and Windows.
- To build a Windows DLL on Linux or macOS, put [llvm-mingw](https://github.com/mstorsjo/llvm-mingw)
  on `PATH` and build the embedded page with `(cd ui && bun install --frozen-lockfile && bun run build)`.
  For a local build, run `GOOS=windows scripts/build-plugin.sh dev amd64` or replace `amd64` with `arm64`.
- `scripts/install-plugin.sh` [installs a local build](install.md#the-plugin).
- `python3 scripts/build-client.py <version>` builds the terminal command's archives into `dist/`.
- `git config core.hooksPath scripts/git-hooks` turns on a pre-commit check for credentials (PyYAML;
  Python 3.11+ to read Codex's config).

**README pictures and preview.** These commands need Chrome and the dependencies in `ui/`.

```sh
bun scripts/dev/readme-pictures.ts   # takes all 28 PNGs of both READMEs again, into docs/images/
bun scripts/dev/readme-pictures.ts --panel-only  # 16 panel tiles and both guide pictures
bun scripts/dev/readme-preview.ts    # draws both READMEs as GitHub shows them, into a temporary folder
```

- The panel pictures use the offline stand-in on macOS with Go. The terminal pictures also need
  Claude Code, Codex, tmux and Python 3. The command
  writes nothing if a picture fails, or shows a real e-mail, a credential file or a name of this machine
  (`bun test scripts/dev` tests that check). Look at every picture before you commit it.
- The preview is light and dark, 1280 and 390 px wide, and sends nothing anywhere. It fails on a missing
  picture, markup GitHub drops, or a page wider than its window.

**Release.** A `v<version>` tag publishes the release the store installs, and must match
`mod/.claude-plugin/plugin.json`. The release's notes are the tag's message
(`git tag -a v<version> --cleanup=whitespace -F <notes>`, or git drops the lines that start with
`#`), or the tagged commit's for a plain tag.

How the parts decide and what they store: [architecture.md](architecture.md).
