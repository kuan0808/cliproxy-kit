# 安裝與連接

[README](../README.zh-TW.md) · [English](install.md)

[需要什麼](#需要什麼) · [外掛](#外掛) · [額度列](#額度列) · [在 Windows 上](#在-windows-上) · [手動連接 Claude Code](#手動連接-claude-code)

[快速開始](../README.zh-TW.md#快速開始)是最短的做法。這一頁是其他做法，以及每一步會改動什麼。

## 需要什麼

- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 8.0.66 以上，macOS、Linux 或 Windows 都可以，並已登入你的帳號。詳見[測試範圍](architecture.md#what-this-release-runs-where)。
- 額度列需要 [Claude Code](https://code.claude.com) 2.1.287 以上。

> [!IMPORTANT]
> 若版本低於 8.0.66，請先更新 CLIProxyAPI。CLIProxyAPI 8.0.48 以前的版本不會載入 quota-pilot；8.0.49 到 8.0.65 會載入，但重試沒辦法留在同一個請求裡（[原因](adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)）。

> [!WARNING]
> 到面板確認正在執行的版本。`brew list --versions cliproxyapi` 列出的是所有已安裝版本。千萬不要為了查版本啟動 `cliproxyapi` 執行檔：它沒有版本參數，多開的那個行程會載入外掛，並從正在執行的 proxy 的外掛資料夾刪掉舊版外掛程式庫。

## 外掛

**從插件商店安裝：**[步驟 1](../README.zh-TW.md#快速開始)。

**手動安裝：**

1. 從 [release](https://github.com/kuan0808/cliproxy-kit/releases/latest) 下載你的系統的 zip：Apple 晶片選 `darwin_arm64`，大多數伺服器選 `linux_amd64`，大多數 Windows 電腦選 `windows_amd64`。
2. 把裡面的程式庫放進 CLIProxyAPI 的外掛資料夾（`plugins.dir`）。
3. 設定 `plugins.configs.quota-pilot.enabled: true`。
4. 重新啟動 CLIProxyAPI。重新啟動會中斷所有正在處理的請求。

**從原始碼安裝：**需要 [`plugin/go.mod`](../plugin/go.mod) 指定的 Go 版本、Bun、Python 3 和 C 編譯器。Windows 上請用 Git Bash，`PATH` 裡要有 [llvm-mingw](https://github.com/mstorsjo/llvm-mingw) 或 Go 能用的其他 C 編譯器。

```sh
scripts/install-plugin.sh
```

腳本會建置、測試並安裝外掛。它可以重新啟動 Homebrew 或 systemd 的使用者服務，也可以執行你指定的 `CPA_RESTART_CMD`。除非加上 `--yes`，否則重新啟動前會先問，啟動後會確認版本。在 Windows 上若未指定重啟指令，請自行重新啟動 proxy，再到面板的**插件**頁面確認版本。重新啟動會中斷所有正在處理的請求。以下範例指定外掛資料夾和重啟指令。

```sh
CPA_PLUGINS_DIR=/path/to/plugins CPA_RESTART_CMD="docker restart cliproxyapi" scripts/install-plugin.sh
```

## 額度列

**在 Claude Code 裡安裝：**[步驟 2](../README.zh-TW.md#快速開始)。同一個外掛也能這樣裝：

- **請 Claude 裝：**「從 kuan0808/cliproxy-kit marketplace 安裝 quota-band 外掛，然後重新載入外掛。」
- **終端機：**`claude plugin marketplace add kuan0808/cliproxy-kit && claude plugin install quota-band@cliproxy-kit`
- **從 clone 下來的資料夾：**`claude --plugin-dir ./cliproxy-kit/mod`，或把這個資料夾寫進 `~/.claude/settings.json` 的 `env` 底下的 `CLAUDE_CODE_PLUGIN_DIRS`。

額度列不經過 proxy 也能用，例如桌面版或直接登入 claude.ai：見[各部分單獨能做什麼](connections.zh-TW.md#有沒有裝額度列)。

## 在 Windows 上

頁面、額度列和指令的功能都和 macOS、Linux 相同。不同的地方：

- **`~`** 在這些指南裡是你的使用者資料夾 `C:\Users\you`。請檢查 [proxy 資料夾的存取權限](maintenance.zh-TW.md#隱私與安全)。
- **[Git for Windows](https://git-scm.com/downloads/win)** 附有 Git Bash，[步驟 3](../README.zh-TW.md#快速開始) 的指令和 `quota-pool` 都在裡面執行。步驟 3 還需要 `jq`（`winget install jqlang.jq`）。裝好後請開一個新的 Git Bash。指令會用 Windows PowerShell 建立只有你能讀寫的設定檔和備份，請選用支援 Windows 權限的磁碟。
- **終端機指令**在 PowerShell 安裝，在 PowerShell 和 cmd 都能執行。詳見[哪些終端機可以確認操作](clients.zh-TW.md#在終端機裡)。
- **額度列**依序檢查 `LC_ALL`、`LC_MESSAGES` 和 `LANG`。都沒設定時顯示英文。要顯示繁體中文，請在 `~/.claude/settings.json` 的 `env` 底下加入 `"LANG": "zh_TW.UTF-8"`。
- **從原始碼安裝**的方式請看[外掛安裝步驟](#外掛)。

> [!NOTE]
> 我們已建置兩種 Windows 架構的程式庫並分別測試各元件，這一版仍待在原生 Windows 環境實測安裝。

初版在 GitHub 的 Windows Intel/AMD 和 ARM 電腦上，用 CLIProxyAPI 8.1.40 和虛構帳號通過商店安裝、路由、執行中更新和還原測試。Intel/AMD 也通過 8.0.66 的測試，還原時需要重新啟動。尚未測試真實帳號登入或以 Windows 服務執行。

## 手動連接 Claude Code

[步驟 3](../README.zh-TW.md#快速開始) 的指令會詢問一把 proxy 的用戶端金鑰，確認 proxy 接受它，讓 Claude Code 改走 proxy；還沒裝額度列的話也會一起裝。

它會修改 `~/.claude/settings.json`，舊檔保留在旁邊，名為 `settings.json.bak-<時間>`。要自己動手，就在 `env` 底下加入：

```json
"ANTHROPIC_BASE_URL": "http://127.0.0.1:8317",
"ANTHROPIC_AUTH_TOKEN": "<proxy 的一把用戶端金鑰>",
"CLAUDE_CODE_PROMPT_CACHE_TTL": "1h",
"ENABLE_TOOL_SEARCH": "true",
"ENABLE_CLAUDEAI_MCP_SERVERS": "false"
```

1 小時的快取讓長對話比較省；tool search 讓經過 proxy 的 prompt 保持精簡；claude.ai 的連接器無法經過 proxy 使用。

接著開始新對話，額度列就會顯示 proxy 分給它的帳號。Codex、Docker 和另一台機器上的 proxy 請看[連接指南](connections.zh-TW.md)。
