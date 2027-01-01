# 建置、測試與發布

[README](../README.zh-TW.md) · [English](develop.md)

前三個指令依序測試外掛、頁面和額度列。路線與用戶端測試會使用模擬資料、本機 Claude Code 介面與快取的 CLIProxyAPI 模組。其餘指令在暫存資料夾裡，用模擬服務測試用戶端和安裝工具。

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

- 在 Windows 的 Git Bash 執行 `python scripts/test_windows_commands.py`，會在 PowerShell、cmd 和真正的主控台檢查各個指令（需要 `pip install pywinpty`）。除了 `test_quota_session.py`、`test_quota_session_setup.py`、`test_band_tiles.py`、`test_manual_routes.py` 和 `test_client_gate.py`，其他測試在 Windows 上也能執行。
- `scripts/test_released_proxy.py` 會啟動真正的 CLIProxyAPI 正式版，所以只在 CI 執行（[ci.yml](../.github/workflows/ci.yml)），涵蓋 Linux、macOS 和 Windows。
- 在 Linux 或 macOS 上建置 Windows DLL 時，先把 [llvm-mingw](https://github.com/mstorsjo/llvm-mingw) 加入 `PATH`，用 `(cd ui && bun install --frozen-lockfile && bun run build)` 建置內嵌頁面。要在本機建置開發版，請執行 `GOOS=windows scripts/build-plugin.sh dev amd64`。若要建置 ARM 版，請把 `amd64` 換成 `arm64`。
- `scripts/install-plugin.sh` 會[安裝本機建置的版本](install.zh-TW.md#外掛)。
- `python3 scripts/build-client.py <版本>` 會把終端機指令的封存檔建置到 `dist/`。
- `git config core.hooksPath scripts/git-hooks` 會開啟 commit 前的憑證檢查（需要 PyYAML；讀 Codex 的設定需要 Python 3.11 以上）。

**README 圖片與預覽。**這些指令需要 Chrome 和 `ui/` 的相依套件。

```sh
bun scripts/dev/readme-pictures.ts   # 重拍兩份 README 的全部 28 張 PNG，存到 docs/images/
bun scripts/dev/readme-pictures.ts --panel-only  # 只重拍 16 張面板圖和兩張使用指南的圖片
bun scripts/dev/readme-preview.ts    # 照 GitHub 的樣子畫出兩份 README，存到暫存資料夾
```

- 面板圖片使用離線模擬的資料，需要 macOS 和 Go。終端機圖片還需要 Claude Code、Codex、tmux 和 Python 3。只要有一張失敗，或出現真實 email、憑證檔名、這台電腦的名稱，就一張都不寫入（`bun test scripts/dev` 會測試這項檢查）。commit 前請逐張看過。
- 預覽有淺色和深色，寬度 1280 和 390 px，不會把內容送到任何地方。少了圖片、有 GitHub 會移除的標記，或頁面比視窗寬，指令就會失敗。

**發布。**打上 `v<版本>` tag 會發布商店安裝用的 release，版本必須和 `mod/.claude-plugin/plugin.json` 一致。release 說明是 tag 的訊息（`git tag -a v<版本> --cleanup=whitespace -F <說明檔>`，少了這個選項，git 會刪掉 `#` 開頭的行），一般 tag 則用那個 commit 的訊息。

各部分怎麼決定、存了什麼：[architecture.md](architecture.md)。
