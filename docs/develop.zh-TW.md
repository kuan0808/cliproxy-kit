# 建置、測試與發布

[README](../README.zh-TW.md) · [English](develop.md)

前三個指令依序測試外掛、頁面和額度列。路由與用戶端測試會使用模擬資料、本機 Claude Code 介面與快取的 CLIProxyAPI 模組。其餘指令在暫存資料夾裡，用模擬服務測試用戶端和安裝工具。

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

- `scripts/install-plugin.sh` 會[安裝本機建置的版本](install.zh-TW.md#外掛)。
- `python3 scripts/build-client.py <版本>` 會把終端機指令的封存檔建置到 `dist/`。
- `git config core.hooksPath scripts/git-hooks` 會開啟 commit 前的憑證檢查（需要 PyYAML；讀 Codex 的設定需要 Python 3.11 以上）。

**發布。**打上 `v<版本>` tag 會發布商店安裝用的 release，版本必須和 `mod/.claude-plugin/plugin.json` 一致。release 說明是 tag 的訊息（`git tag -a`），一般 tag 則用那個 commit 的訊息。

各部分怎麼決定、存了什麼：[architecture.md](architecture.md)。
