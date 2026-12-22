# Build, test and release

[README](../README.md) · [繁體中文](develop.zh-TW.md)

The first three commands test the plugin, page and band. The route and client checks use synthetic
data, local Claude Code surfaces and cached CLIProxyAPI modules. The remaining commands exercise the
clients and installers in temporary homes against stubs.

```sh
(cd plugin && go test ./...)
(cd ui && bun install && bun run verify)
(cd mod && claude plugin test . && claude plugin validate .)
python3 scripts/test_manual_routes.py
python3 scripts/test_client_gate.py
python3 scripts/test_quota_pool.py
python3 scripts/test_quota_session.py
python3 scripts/test_quota_statusline.py
python3 scripts/test_quota_session_setup.py
python3 scripts/test_install_plugin.py
python3 scripts/test_connect_claude_code.py
```

- `scripts/install-plugin.sh` [installs a local build](install.md#the-plugin).
- `python3 scripts/build-client.py <version>` builds the terminal command's archives into `dist/`.
- `git config core.hooksPath scripts/git-hooks` turns on a pre-commit check for credentials (PyYAML;
  Python 3.11+ to read Codex's config).

**Release.** A `v<version>` tag publishes the release the store installs, and must match
`mod/.claude-plugin/plugin.json`. The release's notes are the tag's message (`git tag -a`), or the
tagged commit's for a plain tag.

How the parts decide and what they store: [architecture.md](architecture.md).
