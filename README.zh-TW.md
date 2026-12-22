<p align="center">
  <img src="plugin/logo.svg" width="88" alt="cliproxy-kit">
</p>

<h1 align="center">cliproxy-kit</h1>

<p align="center">
  <b>讓 Claude Code 和 Codex 的每個 session 盡量留在同一個帳號，<br>看清楚額度用到哪裡。</b>
</p>

<p align="center">
  <a href="https://github.com/kuan0808/cliproxy-kit/actions/workflows/ci.yml"><img src="https://github.com/kuan0808/cliproxy-kit/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/kuan0808/cliproxy-kit/releases/latest"><img src="https://img.shields.io/github/v/release/kuan0808/cliproxy-kit?include_prereleases&label=release" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="授權：MIT"></a>
  <img src="https://img.shields.io/badge/status-preview-orange.svg" alt="狀態：預覽版">
</p>

<p align="center">
  <a href="#快速開始">快速開始</a> ·
  <a href="#使用">使用</a> ·
  <a href="#設定">設定</a> ·
  <a href="#疑難排解">疑難排解</a> ·
  <a href="docs/architecture.md">運作原理</a>
  <br>
  <a href="README.md">English</a> · 繁體中文
</p>

<p align="center">
  <img src="docs/images/band.png" alt="Claude Code 輸入框上方的額度列：下一輪會冷啟動的提醒和費用，以及帳號、5 小時與每週用量、context、快取與所有帳號">
</p>

給透過 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 使用多個訂閱帳號跑 Claude Code 和 Codex 的人：一個 proxy 外掛（**quota-pilot**），附帶管理面板裡的用量頁，以及 Claude Code 裡的額度列（**quota-band**）。

- **保留 prompt 快取。** 新 session 和 review 預設優先選用每週額度最快重置的就緒帳號，盡量留在同一個帳號。
- **看懂變化。** 依專案和 session 查看用量。變更路由前，先比較目前設定和 policy 草稿各自預估會選哪個帳號。
- **在終端機操作。** 用 [`quota-session`](docs/clients.zh-TW.md#在終端機裡) 查看對話、切換帳號，或指定下一輪優先使用的 Claude 帳號。用 [`quota-pool`](docs/clients.zh-TW.md#給-agent-用) 讓 agent 判斷模型的額度是否足夠。

<table>
  <tr>
    <td width="50%"><b>用量</b>：依專案、session 和日期查看 5 小時與每週用量</td>
    <td width="50%"><b>帳本</b>：依帳號、模型和時段列出額度</td>
  </tr>
  <tr>
    <td valign="top"><img src="docs/images/zh-TW/usage.png" alt="用量頁：Claude 的 5 小時、每週和每週 Fable 時段各是一張卡片，下面把這一週依專案、session 和日期拆開"></td>
    <td valign="top"><img src="docs/images/zh-TW/ledger.png" alt="選了 Fable 5.2 的帳本：預估挑選和原因、各帳號的排序原因、與額度分開的額外用量，以及每週、30 天和模型專屬額度"></td>
  </tr>
  <tr>
    <td colspan="2"><b>預測</b>：每個供應商的額度剩餘、消耗得多快、什麼時候用完</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/zh-TW/forecast.png" alt="預測頁：Claude 近 7 天的每週額度剩餘合成一條線，接著依過去 24 小時的速度用虛線往後推一週，標出什麼時候用完"></td>
  </tr>
  <tr>
    <td colspan="2"><b>設定</b>可以預覽挑選結果、儲存變更，並確認設定是否生效。</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/zh-TW/settings.png" alt="設定頁的 Claude 帳號順序與 Fable 5.2 預估挑選結果"></td>
  </tr>
</table>

> [!NOTE]
> **預覽版。** 1.0 之前，設定和資料檔都可能變動。支援 Claude 和 Codex 帳號；其他供應商照常由 CLIProxyAPI 自己分配。

## 快速開始

需要 macOS 或 Linux 上的 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 8.0.66 以上，並已登入你的帳號；以及 [Claude Code](https://code.claude.com) 2.1.287 以上。quota-pilot 在 CLIProxyAPI 8.0.66、8.0.69 和 8.1.23 上都驗證過。

> [!IMPORTANT]
> 若版本低於 8.0.66，請先更新 CLIProxyAPI。CLIProxyAPI 8.0.48 以前的版本不會載入 quota-pilot；8.0.49 到 8.0.65 會載入，但重試沒辦法留在同一個請求裡（[原因](docs/adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)）。

> [!WARNING]
> 到面板確認正在執行的 CLIProxyAPI 版本。`brew list --versions cliproxyapi` 列出的是所有已安裝版本。千萬不要為了查版本啟動 `cliproxyapi` 執行檔：它沒有版本參數，多開的那個行程會載入外掛，並從正在執行的 proxy 的外掛資料夾刪掉舊版外掛程式庫。

**1. 安裝 quota-pilot。** 在 CLIProxyAPI 的 `config.yaml` 開啟外掛，並加入這個商店：

```yaml
plugins:
  enabled: true
  store-sources:
    - "https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/registry.json"
```

接著在管理面板的**插件商店**安裝 **Quota Pilot**，重新整理面板：它的頁面在**插件**底下。

<details>
<summary>手動安裝，或從原始碼安裝</summary>

- **手動：** 從 [release](https://github.com/kuan0808/cliproxy-kit/releases/latest) 下載你的系統的 zip（Apple 晶片選 `darwin_arm64`，大多數伺服器選 `linux_amd64`），把裡面的程式庫放進 CLIProxyAPI 的外掛資料夾（`plugins.dir`），設定 `plugins.configs.quota-pilot.enabled: true`，再重新啟動 CLIProxyAPI。重新啟動會中斷所有正在處理的請求。
- **從原始碼：** 需要 [`plugin/go.mod`](plugin/go.mod) 指定的 Go 版本、Bun 和 C 編譯器。`scripts/install-plugin.sh` 會建置、測試並安裝；proxy 由 launchd（Homebrew）或 systemd 執行時，重新啟動前會先問（加上 `--yes` 就不問），最後確認 proxy 跑的就是這個版本。其他執行方式請指定位置和重啟方式：`CPA_PLUGINS_DIR=/path/to/plugins CPA_RESTART_CMD="docker restart cliproxyapi" scripts/install-plugin.sh`。

</details>

**2. 安裝額度列。** 在 Claude Code 裡：

```
/plugin marketplace add kuan0808/cliproxy-kit
/plugin install quota-band@cliproxy-kit
/reload-plugins
```

<details>
<summary>也可以請 Claude 裝、用終端機，或從 clone 下來的資料夾執行</summary>

- **請 Claude 裝：**「從 kuan0808/cliproxy-kit marketplace 安裝 quota-band 外掛，然後重新載入外掛。」
- **終端機：** `claude plugin marketplace add kuan0808/cliproxy-kit && claude plugin install quota-band@cliproxy-kit`
- **從 clone：** `claude --plugin-dir ./cliproxy-kit/mod`，或把這個資料夾寫進 `~/.claude/settings.json` 的 `env` 底下的 `CLAUDE_CODE_PLUGIN_DIRS`。

</details>

額度列不經過 proxy 也能用，例如桌面版或直接登入 claude.ai：見[各部分單獨能做什麼](docs/connections.zh-TW.md#有沒有裝額度列)。

**3. 讓 Claude Code 改走 proxy。** 在你執行 Claude Code 的機器上：

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh)
```

它會詢問一把 proxy 的 client key，確認 proxy 接受它，讓 Claude Code 改走 proxy；還沒裝額度列的話也會一起裝。開一個新的 session，額度列就會顯示 proxy 分給它的帳號。

[換供應商](docs/band.zh-TW.md#換供應商)前，請先確認哪一家會收到對話內容和工具資料。這個選擇適用於整個 session，包含其他請求。

<details>
<summary>它改了什麼（要手動設定時）</summary>

在 `~/.claude/settings.json`（舊檔會保留在旁邊，名為 `settings.json.bak-<時間>`）的 `env` 底下：

```json
"ANTHROPIC_BASE_URL": "http://127.0.0.1:8317",
"ANTHROPIC_AUTH_TOKEN": "<proxy 的一把 client key>",
"CLAUDE_CODE_PROMPT_CACHE_TTL": "1h",
"ENABLE_TOOL_SEARCH": "true",
"ENABLE_CLAUDEAI_MCP_SERVERS": "false"
```

1 小時的快取讓長 session 比較省；tool search 讓經過 proxy 的 prompt 保持精簡；claude.ai 的連接器無法經過 proxy 使用。

</details>

也可以[連接 Codex](docs/connections.zh-TW.md)，或[使用 Docker 或另一台機器](docs/connections.zh-TW.md#proxy-跑在哪裡)。

## 使用

### 在 Claude Code 裡

額度列顯示帳號、額度時段、context 和 prompt 快取。冷啟動前會依 API 價格估算重寫費用。用 `hand off` 從摘要開始新的 session，用 `quota` 查看限制，用「切換帳號」或「變更模型」選擇其他帳號或模型，用「換回原模型」結束路由。

模型額度用完時，Quota Pilot 會依序檢查[替代模型](docs/configuration.zh-TW.md#policy)，略過已知無法使用的模型。無法確認額度或對話長度是否符合上限時就會停止。額度列詢問是否改用 Codex 時，按「使用」會將之後每一輪的完整對話紀錄送到指定模型，包含其他請求。按「沿用目前模型」，這次額度用完期間就不會再問。按「換回原模型」會結束路線。額度列不會重送失敗的請求。

開始新 session 前，可在帳本選模型，或執行 `quota-pool --model claude-opus-5-5` 查看最早重試時間。兩者都不會送出模型請求。所有帳號都暫停時，現在開始仍可能用到暫停中的帳號。詳見[額度列操作](docs/band.zh-TW.md#在-claude-code-裡)與[重試和暫停](docs/band.zh-TW.md#帳號失敗時)。

### 在管理面板裡

| 想查什麼 | 開啟哪個檢視 |
| --- | --- |
| 模型或 session 預估會用哪個帳號，以及原因 | **帳本** |
| 哪些專案與 session 用了額度，包含跨供應商請求 | **用量** |
| 何時可能停止服務、用完額度、恢復額度 | **預測** |
| policy 如何影響帳號選擇，或如何設定 client | **設定** |

[管理面板使用指南](docs/panel.zh-TW.md#在管理面板裡) · [服務指定模型的帳號](docs/panel.zh-TW.md#服務指定模型的帳號)。在 Google 產品旁按「查看用量」，可查看該產品經過 proxy 的請求和失敗次數。按「重新整理」也能讀取已驗證的 Antigravity Business 專案額度。其他 Google 登入僅顯示用量。帳號仍由 CLIProxyAPI 選擇。

### 給 agent 用

[`quota-pool`](docs/clients.zh-TW.md#給-agent-用) 回傳 JSON。可以查每週額度是否達到門檻，或用 schema 2 和 Python 3 查指定時段。缺少讀數或不支援時段時，無法據此判斷額度。

```sh
quota-pool --model claude-opus-5-5 --floor 15
quota-pool --schema-version 2 --model gpt-6.3-astra --window 30d --floor 15
```

### 在終端機裡

在「設定」的「本機工具」選擇用戶端。範例只留在這部裝置上。額度列、終端機和 Codex 狀態列會顯示限制模型的額度時段、讀取時間，並標出過期或不完整的讀數。上次回覆和下一輪選用的帳號不同時，會分開列出。額度列也會標明預估帳號。在 Codex 切換模型後，狀態列會顯示新選擇，等收到對應的額度資料再顯示讀數。使用 Codex 時，請先離線檢查安裝結果，再用 `show` 確認對話的即時讀數。

[安裝 `quota-session`](docs/clients.zh-TW.md#在終端機裡) 後，用 `show`、`watch` 查看自己的對話，或在兩輪之間用 `switch` 切換帳號。切換時要先確認，且只能選同一供應商的帳號。用 `prefer` 指定下一輪優先使用的 Claude 帳號，帳號 ID 請從 `show` 的可指定清單選取。用 `cancel-preference` 取消單次指定。兩個指令都需要在終端機確認，直接按 Enter 就會放棄操作。`quota-pool --session` 會以 JSON 回傳對話資料。[Codex 選用的狀態列](docs/clients.zh-TW.md#在-codex-的狀態列)只供查看。

## 設定

在**設定**查看使用中的設定，修改規則後按**儲存**，等頁面顯示**已生效**。如果其他分頁也改了同一個欄位，請先選擇**使用已儲存的值**或**保留修改**，再儲存。按**復原已生效的變更**會重新檢查並儲存原設定。同一份規則存放在 `config.yaml` 的 `plugins.configs.quota-pilot.policy`。呼叫端通過驗證後，第一輪主要請求就能在同一供應商內自動換模型。跨供應商時，請在額度列選擇是否切換。

在「設定」把[剩餘額度低於此值時提醒](docs/configuration.zh-TW.md#額度偏低提醒)設為 1 至 50%。當模型的所有可用帳號都低於門檻，且方案內還有額度時，額度列或 `quota-session` 會在下次讀取時提醒一次。預設為 0，表示關閉。

**帳本**在方案額度旁列出 Claude 回報的額外用量每月上限、已用與剩餘金額。點選百分比，就能查看該帳號或群組的**用量**。點選**預測**可查看同一項限制，返回時會保留篩選條件。額度可比較時，頁面會顯示平均值和讀到的筆數。若這項限制沒有歷史讀數，仍可查看經過 proxy 的活動。

在「設定」選擇模型，用新 session 或使用中的 session 預覽下一輪。可以查看預計選用的帳號、套用的規則，以及對話還能不能容納回覆。預覽會比較草稿和使用中的設定，不會切換帳號或模型。

[設定帳號順序、替代模型清單、重試、暫停與額度列](docs/configuration.zh-TW.md#設定)。用 Claude 成功完成一輪對話後，執行 `quota-session identify --session claude:ID`，或在額度列的「切換帳號」或「變更模型」選擇「辨識這個用戶端」。在「設定」的「Claude 額外用量」新增規則，選擇模型、帳號和相符的用戶端。開啟「允許單次指定」後，就能[在額度列或終端機指定下一輪的帳號](docs/architecture.md#manual-extra-usage)。「允許自動優先使用」可獨立開啟。兩項權限預設都關閉。啟用前請先[確認計費與主機限制](docs/architecture.md#payer-rules)。

## 更新與移除

1. 在面板確認正在執行的 CLIProxyAPI 版本。8.0.66 以上可直接在**插件商店**更新 Quota Pilot，不必重新啟動。
2. 執行 `claude plugin update quota-band@cliproxy-kit`，再執行 `/reload-plugins`。
3. 選用工具請重跑 [agent](docs/clients.zh-TW.md#給-agent-用) 和[終端機指令](docs/clients.zh-TW.md#在終端機裡)的安裝步驟。

**移除時**，在**插件**頁面刪除 Quota Pilot，再執行 `claude plugin uninstall quota-band@cliproxy-kit`。刪除歷史紀錄前，請先[移除選用工具並還原本機設定](docs/maintenance.zh-TW.md#它改了什麼)。

## 疑難排解

| 狀況 | 做法 |
| --- | --- |
| 插件下沒有頁面 | 啟用 `plugins.enabled` 後重新整理面板。 |
| 額度列還沒顯示額度 | 用同一把 client key 經過 proxy 傳送一個請求。 |
| 設定遭拒 | 修正頁面標出的欄位後再儲存。額外用量規則會留在草稿中，下次成功載入後恢復生效。 |
| 尚未確認設定是否生效 | 按**重新檢查**即可查看結果，不會再次寫入。 |

[所有狀況與排解方式](docs/maintenance.zh-TW.md#疑難排解)

## 隱私與安全

請使用可信任的 proxy。client key 移除後，最多一週內仍能讀到遮蔽帳號名稱的用量和 Codex 點數。共用 key 也會共用控制權。外掛不讀取 client 的檔案。詳見[傳送與儲存的資料](docs/maintenance.zh-TW.md#隱私與安全)。

## 開發

<details>
<summary>建置、測試與發布</summary>

前三個指令依序測試外掛、頁面和額度列。路由與用戶端測試會使用模擬資料、本機 Claude Code 介面與快取的 CLIProxyAPI 模組。其餘指令在暫存資料夾測試用戶端和安裝工具。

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

`scripts/install-plugin.sh` 會安裝本機建置的版本，`python3 scripts/build-client.py <版本>` 會把終端機指令的封存檔建置到 `dist/`。`git config core.hooksPath scripts/git-hooks` 會開啟 commit 前的憑證檢查（需要 PyYAML；讀 Codex 的設定需要 Python 3.11 以上）。打上 `v<版本>` tag 會發布商店安裝用的 release，版本必須和 `mod/.claude-plugin/plugin.json` 一致；release 說明是 tag 的訊息（`git tag -a`），一般 tag 則用那個 commit 的訊息。各部分怎麼決定、存了什麼：[docs/architecture.md](docs/architecture.md)。

</details>

## 授權

[MIT](LICENSE)。頁面沿用了 CLIProxyAPI 管理面板的樣式和元件，依其 MIT 授權使用（[ui/LICENSE.panel](ui/LICENSE.panel)）。

與 Anthropic、OpenAI 或 CLIProxyAPI 專案無關。透過 proxy 使用訂閱帳號可能違反供應商的條款；使用前請先確認，並自行承擔風險。
