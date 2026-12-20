<p align="center">
  <img src="plugin/logo.svg" width="88" alt="cliproxy-kit">
</p>

<h1 align="center">cliproxy-kit</h1>

<p align="center">
  <b>讓每個 Claude Code session 都跑在對的訂閱帳號上，<br>也看得清楚額度用到哪裡去。</b>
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

- 🧭 **每個 session 分到對的帳號。** 新 session 會優先使用可用帳號中每週額度最快重置的那一個。之後留在同一個帳號，就能保留 prompt 快取。Codex 的 session 和 review 也一樣。
- 📊 **額度用到哪裡去。** 管理面板裡的頁面，把一個時段依專案和 session 拆開：5 小時時段、這一週，或某個模型自己的一週（例如 Fable），看目前這一段或近 7、30 天。
- 📈 **額度什麼時候用完。** 同一個頁面畫出每個供應商的每週額度剩餘、照你選的速度消耗得多快，以及照這個速度什麼時候用完、什麼時候恢復服務。
- 🎛️ **在工作的地方看額度。** Claude Code 輸入框上方的額度列，終端機和桌面版都有，顯示帳號、用量、context 和 prompt 快取，也能切換帳號。
- 🧊 **不再意外冷啟動。** 下一輪要重寫 prompt 快取之前（快取過期，或 session 換了帳號或模型），額度列會說要重寫多少、以 API 價格計算要花多少，也能交接到從摘要開始的新 session。
- 🔀 **模型用完時自動接手。** 同一個供應商內會自動改用你設定的替代模型；其他供應商的替代模型由你在額度列選用。
- 🤖 **給 agent 看的額度。** [`quota-pool`](#給-agent-用) 用 JSON 告訴 agent 所有帳號加起來還有沒有某個模型的額度，不只看它登入的那一個帳號。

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
    <td colspan="2"><b>設定</b>：草擬帳號順序和替代模型，預覽挑選結果並匯出</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/zh-TW/settings.png" alt="設定頁，目前生效的是「外掛設定」的四個欄位：Fable 5.2 怎麼選 Claude 帳號和預估挑選、Fable 5.2 用完時換哪個模型、跨供應商的規則，以及只能匯出"></td>
  </tr>
</table>

> [!NOTE]
> **預覽版。** 1.0 之前，設定和資料檔都可能變動。支援 Claude 和 Codex 帳號；其他供應商照常由 CLIProxyAPI 自己分配。

## 快速開始

需要 macOS 或 Linux 上的 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 8.0.66 以上，並已登入你的帳號；以及 [Claude Code](https://code.claude.com) 2.1.287 以上。quota-pilot 在 CLIProxyAPI 8.0.69 和 8.1.23 上都驗證過。

> [!IMPORTANT]
> 先更新 CLIProxyAPI，再更新 quota-pilot。CLIProxyAPI 8.0.48 以前的版本不會載入 quota-pilot；8.0.49 到 8.0.65 會載入，但重試沒辦法留在同一個請求裡（[原因](docs/adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)）。

> [!WARNING]
> 想知道跑的是哪一版 CLIProxyAPI，問 Homebrew（`brew list --versions cliproxyapi`）或看面板。千萬不要為了查版本啟動 `cliproxyapi` 執行檔：它沒有版本參數，多開的那個行程會載入外掛，並從正在執行的 proxy 的外掛資料夾刪掉舊版外掛程式庫。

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

- **手動：** 從 [release](https://github.com/kuan0808/cliproxy-kit/releases/latest) 下載你的系統的 zip（Apple 晶片選 `darwin_arm64`，大多數伺服器選 `linux_amd64`），把裡面的程式庫放進 CLIProxyAPI 的外掛資料夾（`plugins.dir`），設定 `plugins.configs.quota-pilot.enabled: true`，再重新啟動 CLIProxyAPI。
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

額度列不經過 proxy 也能用，例如桌面版或直接登入 claude.ai：見[各部分單獨能做什麼](#有沒有裝額度列)。

**3. 讓 Claude Code 改走 proxy。** 在你執行 Claude Code 的機器上：

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh)
```

它會詢問一把 proxy 的 client key，確認 proxy 接受它，讓 Claude Code 改走 proxy；還沒裝額度列的話也會一起裝。開一個新的 session，額度列就會顯示 proxy 分給它的帳號。

[換供應商](#換供應商)前，請先確認哪一家會收到對話內容和工具資料。這個選擇適用於整個 session，包含其他請求。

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

**4. 讓 Codex 經過 proxy**（選用）。quota-pilot 只看得到經過 proxy 的請求：照 CLIProxyAPI 的[Codex 指南](https://help.router-for.me/agent-client/codex)設定 Codex。

<details>
<summary><code>~/.codex/config.toml</code></summary>

```toml
model_provider = "cliproxyapi"

[model_providers.cliproxyapi]
name = "OpenAI"
base_url = "http://127.0.0.1:8317/v1"
model_catalog_url = "http://127.0.0.1:8317/v1/models"   # Codex 0.156 起需要
experimental_bearer_token = "<proxy 的一把 client key>"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = true

[features]
api_key_model_discovery = true   # Codex 0.156 起需要
```

少了這兩行，Codex 0.156 以上讀不到模型的資料，請求會大很多。

</details>

### proxy 跑在哪裡

每個部分都只連 proxy 的位址，所以 proxy 可以和 Claude Code 在同一台、跑在容器裡，或是在完全不跑 client 的伺服器上。

| 情況 | 要改什麼 |
| --- | --- |
| **同一台機器** | 不用改：照上面步驟 1 到 4。 |
| **Docker** | 把 proxy 使用者的 `~/.cache/cliproxy-kit/` 放在 volume 上（大多數映像檔是 `/root/.cache/cliproxy-kit`），否則重新啟動就會遺失記錄和狀態。 |
| **另一台機器** | 透過加密的位址連到 proxy，例如 [Tailscale Serve](https://tailscale.com/kb/1312/serve) 提供的位址，再把這個位址交給連接指令和 Codex。 |

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh) https://proxy.example.ts.net:8317
```

- **裝置。** Tailscale Serve 這類反向代理轉送 client 位址時，用量頁會標出裝置的短名稱，查不到名稱時顯示「其他裝置」。位址在 `100.64.0.0/10` 範圍內時，quota-pilot 會先問 Tailscale 的 MagicDNS，查不到再問系統的 DNS。其他位址只問系統的 DNS。直接連到 port 的 client 無法區分。
- **名稱。** proxy 不讀 Claude Code 的任何檔案。額度列會在任何裝置上替 session 命名；沒裝額度列時，session 用第一個請求的第一行當標題，請求沒說資料夾的 session 會列在「沒有回報專案」。
- **純 http。** 其他機器上的 `http://` 位址會被腳本拒絕；網路本身已經加密時（例如 VPN），可以設定 `ALLOW_HTTP=1`。

### 有沒有裝額度列

quota-pilot 單獨就能運作；額度列補上只有 Claude Code 裡才能顯示或做到的事，單獨也能用。

| | 只有 quota-pilot | 加上額度列 | 只有額度列² |
| --- | :---: | :---: | :---: |
| 每個 session 分到帳號，並保留 prompt 快取 | ✅ | ✅ | |
| 用量頁：帳號、專案、session | ✅ | ✅ | |
| 額度隨時間的剩餘，以及什麼時候用完 | ✅ | ✅ | |
| 用量頁上 session 的名稱 | 第一則訊息¹ | Claude Code 取的標題，包含你改過的名稱，任何裝置都是 | |
| 同一個 repo 跨裝置算成一個專案 | 依資料夾 | ✅ | |
| 輸入框上方的帳號、額度、context 和快取 | | ✅ | 登入帳號自己的額度 |
| 手動切換帳號或供應商 | | ✅ | |
| 冷啟動前的提醒和費用、交接 | | ✅ | ✅ |

¹ 第一行，最多 60 個字元。Claude Code 自己取的標題只會經由額度列傳到 proxy。

² 桌面版，或不經過 proxy、直接登入 claude.ai 的 Claude Code。

桌面版的 session 由 app 自己登入 Claude，完全不經過 proxy：proxy 不會替它們分配帳號，用量頁上看不到，也不能切換。桌面版登入的帳號如果也在 proxy 裡，它的用量仍會讓那個帳號的額度下降，用量頁會把這部分算成「未對應到請求」。

額度列用 Claude Code 本來就送的 key 讀額度，但 proxy 最近一週內要處理過這把 key 的請求才會給。所以剛安裝好，或隔了一週以上沒用，額度列會在第一則回覆之後才顯示額度。

## 使用

### 在 Claude Code 裡

Claude 等待時顯示方塊，工作時縮成一行：

| 額度列上的 | 意思 |
| --- | --- |
| **Account** | proxy 分給這個 session 的帳號（第一個請求之前標成 `expected`）、方案和模型。 |
| **5-hour**、**Weekly** | 那個帳號在各個額度週期的用量，以及何時重置。方案沒有 5 小時限制時，不顯示 5-hour 這一格；`quota` 會列出方案沒有哪些限制。模型自己的每週額度剩得比整週少時，會用它的名稱顯示在 Weekly 這一格，已經獨立顯示的除外。 |
| **Weekly Fable** | 經過 proxy 的 Claude 帳號沒有 5 小時限制時，空出的位置會顯示 Fable 自己的每週額度，不受 session 的模型或哪個額度剩得較少影響。帳號沒有另設 Fable 額度時寫 `no separate limit`，表示 Fable 只扣整週額度。 |
| **Context** | 對話用了多少 context。 |
| **Cache** | prompt 快取還剩多久變冷；變冷後顯示下一輪要重寫多少、花多少。 |
| **Accounts** | 所有帳號的每週用量，以及下次切換或新 session 會分到的帳號：不會是無法服務這個 session 所用模型的帳號，旁邊的用量是限制這個模型的每週額度，和切換選單顯示的一樣。[恢復倒數規則](docs/architecture.md#quota-band)。 |
| **上方那一列** | 一次一件事：要你決定的問題、剛做完的結果，或提醒（proxy 正在 `retrying` 你的帳號、某個帳號 `resting`、還沒有回應、下一個請求目前無法處理的原因、下一輪會冷啟動、session 換了帳號、context 快滿了）。指令的 `done` 會自動消失，遇到警告立即讓位。[通知保留時間與已關閉提示的規則](docs/architecture.md#quota-band)。 |

<details>
<summary>沒有 5 小時限制：更新前後</summary>

0.1.18：Fable 剩得比整週多時會被藏起來。

![0.1.18](docs/images/zh-TW/fable-before.png)

0.1.19：Claude 帳號使用的所有模型都會在空出的位置顯示 Fable。

![0.1.19](docs/images/zh-TW/fable-after.png)

</details>

| 按鈕 | 作用 |
| --- | --- |
| `switch` | 換帳號，或先選供應商，再選模型。 |
| 「優先使用」或 `Prefer` | 有[手動付費規則](docs/architecture.md#manual-extra-usage)時，只在下一輪標準模式的主對話優先使用指定帳號。Claude 可能會收取額外用量費用。按下按鈕不會送出請求或切換帳號，選擇會在 10 分鐘後失效。 |
| `use <model>` | 模型額度用完時，選用提示上的替代模型。 |
| `back` | 在兩輪之間結束目前的路由。如果原模型的額度還沒恢復，下一輪主對話可能自動改用同一家供應商的替代模型。 |
| `hand off` | context 超過 60%、下一輪會冷啟動，或切換會造成冷啟動時，出現在上方那一列。Claude 寫一份交接筆記（目標、已完成、未完成、修改內容、注意事項、下一步，或[你自己定的段落](#自訂交接筆記)），清空對話，新的對話從筆記開始。輸入 `/handoff [訊息]` 隨時都能交接，訊息會接在筆記後面。 |
| `quota` | 顯示各帳號的 5 小時與每週額度，以及額度列的設定。方案沒有的限制會標示 `no such limit`。輸入 `/quota` 也一樣。直接登入 Claude 的 session 在同一個位置是 `settings`。 |
| `more` / `less` | 在換輪之前固定顯示方塊或一行（桌面版是 **Expand** / **Collapse**）。 |

**冷啟動之前。** 下一輪會冷啟動時，上方那一列會說要重寫多少、花多少，附上 `hand off` 和 `ok`。每次回覆後，額度列會先確認路由再記錄快取，避免自動 fallback 或換回原模型時，因為舊的額度資料而被當成冷啟動提醒。

#### 換供應商

所有帳號都用完某個模型的額度時，提示上可能會出現 `use <model>`，讓你選用 `fallback_map` 指定的替代模型。即使還有額度，也沒設定替代模型，仍可從 `switch` 選單選擇。選單從能辨識的每個系列取最新的模型，每家供應商最多列出 3 個。更新失敗時會沿用上次的清單。換過供應商後，仍可選同一家其他模型，或按 `back` 結束目前的路由。設定檔 policy 的 [`transfer`](#設定) 模式可以只保留選單，或兩者都擋。

兩種方式都會影響**這個 session 的每一次請求**，包含產生標題和子代理程式的請求。對話內容和工具資料可能送到你選的供應商。下一輪可能需要重寫快取。快取還熱著且對話長度達到 `confirmColdAbove` 門檻時，額度列會先詢問。選擇 `hand off first` 後，額度列會等 proxy 收到新 session 的請求，再為新 session 送出換供應商的指令。開啟選單、取消或按 `back` 都不會重送上一則訊息。

Quota Pilot 會估算對話長度，無法保證轉換後一定放得下，或每個工具都能沿用。外掛不會自動換供應商，Codex 也沒有換供應商的指令。無法選用想要的模型時，可以等額度重置，或另開 session 選擇能使用的模型。

### 帳號失敗時

Claude Code 遇到連線中斷、逾時或沒有回應，且沒收到 HTTP 狀態碼時，Quota Pilot 會要求立刻用原帳號重試一次，保住 prompt 快取。若 session 換了帳號，額度列會說明原因。一直失敗的帳號會暫停使用。預設值不用設定。若使用下方的選用 policy，`recovery` 可以縮短重試期限或關閉重試，也可以調整暫停時間；修改不會影響已經在進行的重試或暫停。詳見[失敗處理規則](docs/architecture.md#when-an-account-fails)。

續接 Claude 訊息執行緒時，proxy 可能還沒試過其他帳號就回傳錯誤。Claude Code 可以不帶原執行緒重送這一輪。詳見[重送規則](docs/architecture.md#when-an-account-fails)和[各版本 proxy 的重試方式](docs/route-identity.md#support-floor-control)。

| 情況 | 會發生什麼 | 額度列顯示 |
| --- | --- | --- |
| 連線中斷或逾時 | 立刻在同一個帳號上重試一次 | `! d••• lost its connection · retrying it, 3s so far; k••• is next if needed`，成功後顯示 `↪ Stayed on d••• after a lost connection · the retry worked; cache kept` |
| 沒有回應 | 在同一個帳號上重試一次 | 等待期間顯示 `! no answer for 45s`，接著是 `! d••• hung for 2m 15s · retrying it, 40s so far; k••• is next if needed` |
| 帶狀態碼的失敗（HTTP 529、503、速率限制） | proxy 讓那個帳號冷卻。其他帳號成功回應後，session 才換到該帳號 | `↪ Switched d••• → k••• · d••• returned HTTP 529` |
| 重試也失敗 | 其他帳號成功回應後，session 才換到該帳號。若重試沒有回應，可能要等你送出下一則訊息才會換 | `↪ Switched d••• → k••• · d••• hung for 2m 15s; the retry got no answer`，等 proxy 再次提供 d••• 時附上 `switch back`；或先顯示 `! d••• got no answer · moves to k••• (3% used) on the next turn` |
| 帳號一直失敗 | 帳號會暫停使用。若 proxy 提供另一個未暫停且能服務該模型的帳號，原本的 session 會在下一輪換過去。 | `! d••• resting after 2 failures · moves to k••• (3% used) on the next turn`；Account 卡片顯示 `resting, back in 4m` |

> [!NOTE]
> **所有帳號都暫停時，新 session 仍可能選到暫停中的帳號。** 無論用哪種方式連線，Quota Pilot 都會優先選擇未暫停且能服務該模型的帳號。帳號暫停不代表額度用完。詳見[各用戶端的測試結果](docs/stop-proof.md)。
>
> 遇到 HTTP 錯誤、登入失敗、額度、模型或請求本身的錯誤時，Quota Pilot 不會要求用原帳號重試。已暫停的帳號和 Codex 的 session 也一樣。proxy 或用戶端仍可能自行重試。若失敗時沒有狀態碼，且請求在一秒內結束，例如這台機器斷網，就不計入暫停次數。詳見 [proxy 和 Claude Code 的重試方式](docs/architecture.md#upstream-behaviour-it-relies-on)。

在桌面版裡，額度列畫成卡片，跟著 app 的淺色或深色主題，顯示那個帳號自己的額度（見[不經過 proxy 時](#有沒有裝額度列)）：

<p align="center">
  <img src="docs/images/desktop.png" width="720" alt="桌面版的額度列：登入的帳號和模型、5 小時與每週用量、context 和快取，以圓環卡片呈現">
</p>

下一個請求無法照原樣處理時，額度列、帳本和 [`quota-session`](#在終端機裡) 會說同一個原因，並附上何時能再試，或要等什麼改變。三者都不會說請求被擋下：請求仍會送到原本順序選中的帳號。

| 原因 | 額度列和 `quota-session` |
| --- | --- |
| 請求太頻繁，proxy 暫停所有帳號 | `Quota Pilot · too many requests · try again in about 1 min; the quota is not used up` |
| proxy 自己的冷卻暫停所有帳號 | `Quota Pilot · the proxy holds back opus-5-5 on every account · wait for its cooldown to end, in about 3 min` |
| 沒有帳號能用這個模型 | `Quota Pilot · no account can serve fable-5-2 · pick another model` |
| 選中的帳號無法使用，也不知道何時有帳號能用 | `Quota Pilot · not known yet when to try again · wait until an account succeeds once or a reading updates` |
| 所有帳號都暫停 | 額度列不顯示：沿用原本的帳號順序，如上方說明。`quota-session` 顯示 `keeps the original account order, so it may still pick a resting account` |

### 在管理面板裡

打開**插件**底下的 **quota-pilot**。登入面板時勾選了「記住密碼」，頁面就直接沿用；否則每個分頁會詢問一次 management key。四個檢視共用供應商篩選、搜尋和正在看的時段，下次打開時會停在你離開時的樣子。

- **帳本：** 依新 session 分配順序列出各帳號的額度、限制和上次讀取失敗的原因。上方按供應商和時段加總用量。點選依過去 24 小時速度推算的用完時間，就能查看該週的預測；讀數不足以推算時，這一行寫「無法預測何時用完」。Codex 的 30 天額度和模型專屬額度只在帳本分開顯示。用量和預測都不計入這些額度，所以即使 30 天額度已用完，預測仍可能顯示每週額度還有剩餘。共用額度的最新有效讀數為零時，切換帳號和建議 fallback 都會排除該帳號。若 proxy 提供的帳號都已用完額度，新 session 仍會分到排名最前面的帳號。`quota-pool` 只用實際的每週額度判斷是否達到門檻；它的 schema 2 可以指名任何時段來判斷。每個時段都會顯示適用的帳號或模型系列、時段長度、讀取狀態和上次更新時間。`~` 標示過時的讀數和包含這些讀數的合計。閒置後，帳本可能同時顯示「確認中」和 `~`。帳本會在確認用量是否下降時保留原本的讀數，倒數顯示最長還要等多久。回應有誤或資料不完整時，帳本會立即把先前的讀數標為過時。網路或 HTTP 出錯時，仍依原本的時間判斷。Codex 方案旁會列出額外額度的剩餘點數和更新時間。時段和點數的讀數滿一小時後，更新時間改用小時表示，滿 24 小時後改用天數。缺少額度或重置時間時的判斷方式見[額度讀取規則](docs/architecture.md#reading-quota)。
- **預估挑選：** 在帳本上方選一個模型，就能看到新 session 預估會用哪個帳號，以及它比排在後面的帳號先被選的原因。再選一個使用中的 session，可以看到它下一個請求會怎麼分配，以及它綁定的帳號和會接手的帳號。帳號依這個順序排列，並說明各自排在那裡的原因。Claude 帳號另有一行額外用量讀數，只說讀到什麼，不顯示金額。只有付費規則能讓 Quota Pilot 依額外用量挑選帳號。選擇模型只會讀取挑選結果，不會改變任何東西。所有提供的帳號都暫停時，標題正下方會說明沿用原本的帳號順序，仍可能選到暫停中的帳號；proxy 暫停所有帳號時，會說冷卻大約還要多久。再試時間以時鐘和約略時間表示；不知道的時間不會顯示，改說明怎樣才會有時間。
- **用量：** 5 小時時段、這一週和各個 Claude 模型的專屬週額度各是一張卡片，加總方式和帳本相同。點一張卡片，就把它依專案和 session 拆開，看目前這一段或近 7、30 天，附上 token 和快取命中率。**每週 Fable** 算的是佔 Fable 自己每週額度的比例。指向或點一根長條就看得到它的數字。日期依你的時區劃分。
- **跨供應商：** 卡片上方的切換鈕可以列出跨供應商的 session，例如你從 Claude Code 改到 Astra 的 session。每一段寫出開始時間、要求的模型、回答的模型、回答與失敗次數和 token 數；每次回答只計入回答的供應商。token 用同一個單位。各供應商的額度用各自的單位分開列出，不會相加；沒有測得的讀數上升涵蓋這些回答的供應商顯示「不知道」，不會顯示 0%。選一個供應商時，畫面仍停在跨供應商，並保留它參與的每個 session 的兩邊。
- **預測：** 每個供應商近 7、14 或 38 天的每週額度剩餘合成一條線，接著照你選的速度（過去 1、3、6、24 小時或 7 天；預設 24 小時）用虛線往後推一週，上方一行寫出消耗得多快、這一週的額度什麼時候用完。線上的一個點標出什麼時候沒有帳號能服務，5 小時額度用完時，這可能比每週額度用完還早；點它就看得到什麼時候恢復服務。點任何一個位置，或用方向鍵逐一移動，就能看到那個時間點的帳號、重置和資料來源。打開卡片上的**細節**，會加上每個帳號的線、每個帳號都滿的位置、原地重置、上限變更和帳號清單，沒有讀數的地方線會變淡；頁面會記住這個設定。Claude 的卡片可以切換到模型專屬的週額度，例如 Fable。讀數不足以延續某個速度時，卡片不畫虛線、不寫日期，改寫出原因：proxy 上有帳號沒有這個時段的讀數，或按其他時段計算；帳號的方案不同；這段時間內額度上限變了；或有請求，讀數卻沒有變化。
- **Google 產品（只能查看用量）：** Gemini API、Gemini Interactions、Vertex、AI Studio、Antigravity 或 Gemini Code Assist 的登入，各有自己的分頁和一張**只能查看用量**卡片：列出登入和專案數（多把金鑰共用的專案只算一次）、近 7 天經過 proxy 的請求和失敗次數，並說明 Quota Pilot 為什麼還不能確認它的額度、選帳號或換模型。帳號仍由 proxy 自己選。用量頁列出它近 7、30 天的請求和 token，不換算成額度的百分比；沒經過 proxy 的請求不會計入。沒有任何東西會把 session 換到 Google 產品或從它換走：替代清單遇到 Google 產品的步驟就停下並說明原因，設定頁把為它保留的規則標為從不執行，額度列的 route 指令和 `quota-session` 會用文字拒絕 Google 的 session 或目的地。舊版存下的 Google route 會保留但不會執行，額度列也會說明；在額度列按 **back** 就能清掉。詳見[讀不到額度的供應商](docs/architecture.md#providers-whose-quota-is-not-read)。
- **設定：** 排一份草稿，調整某個供應商的帳號順序，以及模型用完時換哪個模型，再用外掛自己的預覽比較草稿和目前生效的設定各會選哪個帳號。可以拖曳項目，也可以按它的箭頭按鈕；焦點會留在移動的項目上，並唸出它的新位置。「復原」、「放棄變更」和「還原預設值」只改草稿。這裡不會儲存任何東西：草稿只留在頁面上，和生效的設定不同時，「設定」分頁會加上標記，離開頁面前也會先詢問。替代模型清單中同供應商的步驟，寫進設定檔後就會執行；其他供應商的模型在清單中不會啟用，並寫出原因。**跨供應商**為所有模型決定額度列保留 `use <model>` 提示和切換選單、只保留選單，或兩者都不保留。**額度和等待**放的是所有模型共用的時間（5 小時額度門檻、讀取間隔、閒置後的切換、重試和暫停），另外是單一模型的對話長度上限：每個欄位都寫出範圍、單位和目前的影響，外掛退回的值會標在它的欄位，**前往第一個問題**從兩個區塊都能跳過去。清空的欄位維持空白，不會變成 0；對話長度上限留白就用內建值。用頁面的搜尋框可以找到任何設定。從帳本底部和預估挑選都能打開設定；**外掛設定**仍會打開面板自己的頁面，草稿未儲存時會先詢問。其他檢視一律顯示目前生效的設定。設定分頁只能匯出：它會寫出 proxy 的 CLIProxyAPI 版本，並說明在那裡還沒確認能安全儲存。「匯出目前設定（備份）」會從 proxy 的檔案讀取外掛設定，照檔案原樣給出 `policy` 和四個欄位，不含草稿、預設值或 proxy 的其他鍵；讀不到時會直接說明沒有完整的備份。「匯出草稿」把草稿放在 `plugins.configs.quota-pilot.policy`，並說明要放在哪裡、怎麼確認已經生效。兩種匯出都不會改動 proxy。
- **Claude 額外用量**。在「設定」搜尋 `claude_extra_usage`，開啟搜尋結果就能新增第一條[付費規則](docs/architecture.md#payer-rules)。選擇完整的 Claude 模型名稱、已驗證帳號和一個呼叫端選擇器。請用自己控制的 session 核對選擇器，光靠標籤或請求時間無法辨識呼叫端。額外費用由帳號持有人負擔，須取得持有人和所有共用這把金鑰的人的授權才能開啟。手動切換和自動接手預設都關閉，變更適用範圍會關閉兩項權限。兩項都只限標準模式。手動切換還需要 session 擁有者在額度列按「優先使用」，只適用於下一輪主對話。匯出草稿不會授權付費。
- **本機工具**（在設定裡）：照你在頁面上的選擇產生設定範例，複製到你自己的用戶端；頁面不會傳送任何東西，也不會要 key 或位址。Claude Code 部分有：在 `/config` 調整額度列[兩個設定](#設定)的步驟（用它們原本的標題）、另外一段要合併到 `~/.claude/settings.json` 的快取保留時間 `env`、自訂交接提示放在哪裡，以及經過 proxy 和直接登入的差別，每一項都附上還原方法。給 agent 的是依你選的模型、門檻和時段產生的 [`quota-pool`](#給-agent-用) 指令：門檻留白就不判斷，0 也是門檻；選每週以外的時段時，會加註它需要 `python3`，以及不支援時絕不改用每週的答案。Codex 有 [`quota-session`](#在終端機裡) 的指令，需要的話還有[狀態列](#在-codex-的狀態列)的步驟。Gemini CLI 有兩行 `.env`，讓它用 API key 經過 proxy，並附上還原方法；也列出這裡沒有設定的路徑（用 Google 登入會直接連到 Google，Vertex AI 經過 proxy 還沒驗證）；另外指向「用量」，擴充功能還沒有驗證，所以維持關閉。每個用戶端各自設定，「還原預設值」不會改動這些選擇。
- **重新整理：** 查詢已啟用且已到更新時間的 Claude 和 Codex 帳號，最多等 20 秒讀取額度。分配帳號或 `quota-pool` 先逾時，不會中斷共用查詢。帳本會保留上次有效讀數並顯示更新時間。查詢成功或遇到速率限制時，從查詢開始算起，滿一分鐘才能再查詢。外掛確認多份憑證屬於[同一席位](docs/architecture.md#reading-quota)時，可以共用一次查詢。Codex 的工作區 ID 和使用者 ID 都必須相同。查詢登入資料逾時和沒取得帳號清單時，畫面會顯示不同的訊息。共用查詢失敗時，畫面會列出受影響的憑證和原因。若收到 401 或 403，畫面只會列出遭拒的憑證。請檢查該憑證。外掛之後會[分別查詢各份憑證](docs/architecture.md#management-routes-and-the-page)，直到每份遭拒且仍啟用的憑證都成功查到用量。
- **失敗與切換：** session 的詳細資料列出它失敗的請求、重試和帳號切換，每一筆附上時間和模型；所有請求都失敗的 session 也有自己的一列，寫著「沒有成功的請求」。

![Claude 的 Fable 這一週背後的專案和 session，依裝置和執行方式加上標籤，以及 Fable 第一次讀數之前已經用掉的部分](docs/images/zh-TW/projects.png)

### 服務指定模型的帳號

從 0.5.0 起，可用管理金鑰查詢[單一模型的快照](docs/architecture.md#serving-accounts)。要查 Astra，請送出 `GET /v0/management/quota-pilot/snapshot?provider=codex&model=gpt-6.3-astra`。`serving.accounts` 是服務 Astra 的帳號總數，`serving.health` 是 Astra 的額度判斷結果。舊版可能忽略查詢參數。快照若缺少 `serving`，就沒有單一模型的判斷結果。

在 `serving.rows` 中，已啟用但只能用 Sol 的帳號會列為 `not_registered`，不影響 Astra 的帳號總數和額度判斷。若這個帳號還有額度，即使 `serving.health` 顯示 `exhausted`，`providers.codex.health` 仍可能顯示 `healthy`。重複登入的紀錄會標為 `same_account`，`counted_under` 會指出計入的是哪一列。清單不完整時會顯示 `unchecked`。`serving.health` 只看帳號共用額度和指定 Claude 模型的專屬週額度，不計入 Codex 特定模型系列的額度。

服務這個模型的 Claude 列另有 `extra_usage`：帳號最新一次用量讀數對 Claude 額外用量的說法，與方案內額度和 `health` 分開。`enabled` 是 `on`、`off` 或 `unknown`，`left` 是 `some`、`none` 或 `unknown`。`reason_code` 說明是哪一種：`extra_usage_some_left`（已開啟，額度還有剩）、`extra_usage_used_up`（已開啟，額度已用完）、`extra_usage_left_unknown`（已開啟，剩餘不明）、`extra_usage_off`（未開啟）、`extra_usage_unverified`（讀數提到額外用量，但格式未經證實）、`extra_usage_absent`（讀數沒有提到）或 `extra_usage_unread`（還沒有讀數）。這一列只顯示分類和讀取時間（`read_at`、`stale`），不顯示任何金額。只有付費規則（見下方的設定檔）會依這份讀數行動，Quota Pilot 也不會存下這份讀數。

同一份快照另有 `preview`：這個模型的請求現在會分到哪個帳號、原因是什麼，讀的是排程本身做的同一個決定。加上 `session=<Claude Code session id>`，看的就是那個 session 的下一個請求，而不是新 session。`outcome` 說明這次挑選會留在綁定的帳號、改挑帳號，還是先為重試保留請求；`rows` 依挑選順序列出每個帳號，附上 `reason_code`（例如 `used_up`、`ready`）、相關的時段、讀數時間（`read_at`），以及給舊版看的英文 `reason`。`offer` 是 `assumed`：proxy 仍可能略過冷卻中的帳號，只有實際挑選時才看得到。預覽不會讀取新資料，也不會改變任何狀態，也從不因為 Claude 額外用量選擇帳號（`extra_usage_permission: unavailable`）：只有實際挑選時的付費規則會這麼做。不論有沒有規則，請求若分到方案內額度已用完的帳號，仍可能由那個帳號服務，Claude 也可能從它的額外用量計費。

這份清單會區分同一個 Codex 工作區內能辨識的使用者。缺少使用者識別碼的登入紀錄只依工作區分組，也不提供 `account_reference`。帳本和 `quota-pool` 一律按工作區分組。身分確認後，可從該列複製完整的識別碼。重新登入後仍可用它認出同一個帳號，請勿公開。

### 給 agent 用

`quota-pool` 是給 agent 用的指令，附帶一個教 agent 怎麼讀結果的 skill。每次呼叫印出一份 JSON 文件：proxy 持有的每個帳號，以及每個問到的模型由哪些帳號服務、各自還剩多少每週額度，和對照門檻得出的結論。

```sh
quota-pool --model claude-opus-5-5 --floor 15
```

| `verdict` | 意思 |
| --- | --- |
| `enough` | 至少有一個服務這個模型的帳號讀到了額度，而且這週剩下的不低於門檻。 |
| `short` | 每個服務它的帳號都讀到了，而且每個剩下的都低於門檻。 |
| `unmeasured` | 無法判斷，`unmeasured_because` 會說明原因：有帳號沒讀到、沒有帳號註冊這個名稱，或 proxy 對自己帳號的掌握還不完整。 |
| `not_pooled` | 只有 quota-pilot 不讀取的供應商服務它。 |

請用 proxy 列給 client 的名稱來問：額度池依每個帳號註冊的名稱判斷誰服務某個模型，不解析 proxy 設定裡的前綴或別名。名稱看不出模型系列的別名，只用所有模型共用的每週額度判斷。

即使外掛分開查詢各個使用者的額度，每個 [Claude 席位或 Codex 工作區](docs/architecture.md#where-quota-went)在額度池裡仍只算一個帳號。額度數字會合併每次登入持有的額度週期，包含已停用或沒有註冊所問模型的登入；只有啟用且註冊了該模型的登入能當計入的那一列。

要用每週以外的時段做判斷，就指定 schema 2 並說出時段名稱：

```sh
quota-pool --schema-version 2 --model gpt-6.3-astra --window 30d --floor 15
```

時段用長度命名（`5h`、`7d`、`30d`），模型專屬的每週額度加上 `@系列`（`7d@fable`）。每個模型會列出它的帳號持有哪些時段。帳號沒有的名稱回應 `unknown_window`，同一個帳號有兩個額度都符合的名稱回應 `ambiguous_window`，兩者都不給結論。回應也會逐一列出新 session 最可能分到哪個帳號和原因。Schema 2 讀取自己的資源，絕不退回每週的結論：遇到較舊的 quota-pilot 會以 `POOL_SCHEMA_UNSUPPORTED` 結束。上面的每週呼叫維持原樣。

要讀自己的一個 session 而不是額度池，就用它的標準 ID 指定：

```sh
quota-pool --session claude:<Claude Code 的 session ID>   # 或 codex:<Codex 的 thread ID>
```

回應只有那一個 session，遮蔽方式和額度列相同：下一輪會分到哪個帳號、需要接手時由哪個帳號接手、上一輪由誰服務、它的上下文、快取和提示，旁邊附上額度池。必須是這把 key 自己在那個 session 有一輪主要對話成功過，而且沒有其他 key 在同一個 session 被服務過，才讀得到。否則 `session` 是 `null`，`reason` 說明原因，額度池照常附上。這個指令只會讀取。遇到 quota-pilot 0.4.1 或更舊的版本，它會以 `SESSION_NOT_SUPPORTED` 結束，絕不改讀額度列的快照。

<details>
<summary>安裝指令和它的 skill</summary>

```sh
mkdir -p ~/.local/bin && curl -fsSL https://github.com/kuan0808/cliproxy-kit/releases/latest/download/quota-pool -o ~/.local/bin/quota-pool && chmod +x ~/.local/bin/quota-pool
npx skills add kuan0808/cliproxy-kit --skill quota-pool -g
```

需要 quota-pilot 0.2.1 以上、`bash` 和 `curl`，而且 `~/.local/bin` 要在 `PATH` 裡。它從 `ANTHROPIC_BASE_URL` 和 `ANTHROPIC_AUTH_TOKEN` 取得 proxy 和 client key，完成步驟 3 的 Claude Code session 已經有這兩個；其他地方（例如 Codex）請設定 `QUOTA_POOL_URL` 和 `QUOTA_POOL_KEY`。其餘說明見 `quota-pool --help`。Schema 2 另外需要 `python3`，指令會先用它檢查回應再印出。Schema 2 和 `--session` 都需要比 0.4.1 新的 quota-pilot。

</details>

### 在終端機裡

`quota-session` 顯示你的一個 session、它下一個請求無法處理時的原因，以及同一個供應商的帳號和各自的 id。你確認後，它能把這個 session 的下一個請求改到同一個供應商的另一個帳號：

```sh
quota-session show --session claude:<session id>         # 或 codex:<thread id>
quota-session watch --session claude:<id>               # 有變化就再顯示一次
quota-session switch <account id> --session claude:<id>  # 先問 [y/N]
```

它取得 proxy 和 key 的方式和 `quota-pool` 相同；也可以用 `QUOTA_SESSION` 指定 session。切換要用 `show` 印出的帳號 id，不接受編號或標籤。切換只會在終端機上詢問，不接受 pipe 或腳本。proxy 會在切換送到時檢查帳號，所以讀取已過時或帳號無法使用時會拒絕，session 留在原帳號。正在執行的請求留在原帳號。它不會換供應商。設定 `QUOTA_SESSION_PROJECT=1` 並在 git repository 裡執行時，它也會把這個 repository 的名稱和 `origin` remote 告訴 proxy，只用於你的 key 擁有的 session，讓沒有額度列的 session 在用量頁歸到它的專案；額度列和 proxy 那台機器上的資料夾仍優先決定 session 的專案。它不送路徑、標題或 prompt。搭配 quota-pilot 0.4.1 或更舊的版本時，只顯示帳號，並說明無法切換。其餘說明見 `--help`；[詳細規則](docs/architecture.md#the-terminal-command)。

<details>
<summary>安裝指令</summary>

```sh
p=darwin_arm64   # 或 darwin_amd64、linux_amd64、linux_arm64
curl -fsSLO https://github.com/kuan0808/cliproxy-kit/releases/latest/download/quota-session_$p.tar.gz
curl -fsSLO https://github.com/kuan0808/cliproxy-kit/releases/latest/download/checksums.txt
# Linux 上把 shasum -a 256 換成 sha256sum
shasum -a 256 -c --ignore-missing checksums.txt &&
  tar -xzf quota-session_$p.tar.gz && quota-session/setup install --link
```

需要 Python 3.9 以上的 `python3`。`setup` 會先用封存檔的 manifest 檢查每個檔案，把這個版本放進 `~/.local/share/cliproxy-kit/quota-session/`（有設定 `$XDG_DATA_HOME` 時放在它底下），再把 `~/.local/bin/quota-session` 連到它。不加 `--link` 就不會放進 `PATH`：用 `setup` 印出的路徑執行。`setup` 不會取代不是它加的 `quota-session`；`~/.local/bin` 不在 `PATH` 裡，或 `PATH` 上有另一個 `quota-session` 排在前面時會告訴你。它不會連 proxy，也不會寫入任何 key。

裝好之後，`setup` 在 `~/.local/share/cliproxy-kit/quota-session/current/setup`：

| 要做的事 | 執行 |
| --- | --- |
| 更新 | 再跑一次上面幾行。連結和狀態列的設定會跟著使用中的版本。 |
| 退回 | `setup rollback` 改回上一個版本。要更舊的版本，從 `releases/download/v<版本>/` 下載它的封存檔，執行裡面的 `setup install`。 |
| 檢查 | `setup doctor`：離線檢查檔案和 manifest、連結、`PATH` 和狀態列的設定。 |
| 移除 | `setup remove`：連結和狀態列的設定只要還是它加的就拿掉，再刪掉它的資料夾。加 `--link` 或 `--codex` 只移除那一項。你改過、但仍執行這份程式的設定會讓資料夾留著：先用 `codex mcp remove quota-pilot` 拿掉它。 |
| 修正 `command not found` | 在 `~/.zshrc` 或 `~/.bashrc` 加上 `export PATH="$HOME/.local/bin:$PATH"`，再開一個新的終端機。 |

在 clone 下來的專案裡，`python3 scripts/quota-session.py` 是同一個指令。

</details>

#### 在 Codex 的狀態列

Codex CLI 0.177.3 可以在輸入框下方顯示同一個 session，只供查看：

```text
Quota Pilot  x•••  gpt-6.3-astra  read 3 min ago
```

依序是這個 thread 所在的帳號、實際回答的模型（有路由時顯示 `gpt-6.2-sol for gpt-6.3-astra`），以及這個帳號的額度讀數有多舊。有停止原因時，原因取代讀數時間。這個 thread 透過你的 key 第一次成功回答之前，它顯示 `pool only`、Codex 的帳號、模型和原因；搭配 quota-pilot 0.4.1 或更舊的版本時，顯示帳號、模型和更新提示。Codex 只給狀態列一行，終端機夠高時最多三行，超出的部分會被截掉。狀態列沒有按鈕：切換仍用 `quota-session switch`，切換後狀態列會馬上更新。

<details>
<summary>開啟方式</summary>

1. [裝好指令](#在終端機裡)、`PATH` 上有 `codex` 之後，加入它的服務：

   ```sh
   ~/.local/share/cliproxy-kit/quota-session/current/setup install --codex
   ```

   它會在 `~/.codex/config.toml`（有設定 `$CODEX_HOME` 時放在它底下）加入這段設定，指向安裝好的路徑，其他每一行都不動，再請 Codex 讀回來確認：

   ```toml
   [mcp_servers.quota-pilot]
   command = "/Users/you/.local/share/cliproxy-kit/quota-session/current/bin/quota-session"
   args = ["statusline"]
   env_vars = ["QUOTA_POOL_URL", "QUOTA_POOL_KEY", "ALLOW_HTTP"]
   ```

   已經有名為 `quota-pilot` 的服務時（例如照舊版 README 手寫的），它會保留不動：先用 `codex mcp remove quota-pilot` 拿掉，再執行一次 `setup install --codex`。Codex 只把列出的環境變數交給這個服務，沒設定的會略過：啟動 Codex 前先 export 位址和 key，或自己加一行 `env = { … }` 直接寫值，之後 `setup` 就把這段設定當成你的。共用背景 app server 的 Codex 會沿用啟動它的 shell 的變數，直到 `codex app-server daemon restart`；寫在 `env` 裡則不受影響。`ALLOW_HTTP` 讓狀態列沿用 `show` 和 `watch` 的[純 http](#proxy-跑在哪裡) 設定。

2. 在 Codex 輸入 `/experimental`，開啟 **Custom status line**，然後重新開啟 Codex。
3. 輸入 `/statusline`，選 **Choose a status line provider**，再選 **Quota Pilot**。

Codex 大約每秒讀一次狀態列；這個服務每個 thread 最多每 10 秒問一次 proxy，切換帳號、換模型或一輪回答結束後會馬上再問。proxy 5 秒內沒有回應時，狀態列保留上次的讀數並標上 `stale`，沒有讀數時顯示 `error`。Codex 的 `notify` 和 hook 都不會改動。沒有開啟實驗設定、Codex 版本較舊或用 `codex exec` 時，什麼都不顯示，`show` 和 `watch` 照常可用。要移除時，在 `/statusline` 選回預設，再執行 `setup remove --codex`。

</details>

### 值得知道

- **額度提前重新計算時**（例如變更方案），從那一刻重新計算；之前的用量仍在近 7、30 天的檢視裡。
- **額度提前重置時**，若預定重置前還有剩餘額度，quota-pilot 可以解除一次 proxy 的冷卻。同一帳號、額度範圍、時段和方案的最高用量與下降後的用量，必須都來自用量查詢或都來自回應標頭，且降幅要超過 5 個百分點。帳本會顯示還要等多久。至少一分鐘後，用同一種方式讀到吻合的用量就能提前確認。符合條件但未提前確認的讀數會在五分鐘後判定。哪些讀數和重置時間符合條件，詳見[解除冷卻規則](docs/architecture.md#the-proxys-cooldown-after-a-reset-in-place)。
- **預測是同樣的速度延續下去**，不是猜你這一週會怎麼用：只計入 5 小時和每週額度，優先使用每週額度最快重置的帳號，在重置時補滿額度；每個帳號都算 100%，所以帳號的方案不同時不做預測。模型專屬的週額度只計入 proxy 用來服務那個模型的帳號。quota-pilot 0.2.3 開始記錄 Fable 週額度之前的那一週，依 Fable 的請求估算，打開**細節**時畫成點線。詳見[額度隨時間的剩餘](docs/architecture.md#quota-left-over-time)。
- **Fast 模式：** Codex 的 Fast（`service_tier = "fast"`）以 2.5 倍速度消耗方案額度，也照這個比例計算。Claude Code 的 `/fast` 計入用量點數，不計入方案額度，所以不算進帳號的額度；經過 proxy 時，要設定 `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK=1`，Claude Code 才會提供 `/fast`。
- **多個 Codex 帳號**會像 Claude 帳號一樣分配 session；改用另一個供應商只適用於 Claude Code 的 session。

## 設定

加入 `policy` 前，仍可在面板的**插件管理**頁面或 `config.yaml` 的 `plugins.configs.quota-pilot` 底下編輯這四個欄位。

| 設定 | 預設 | 作用 |
| --- | --- | --- |
| `min_five_hour_left_percent` | `25` | 新 session 優先使用 5 小時額度剩餘達到這個百分比的帳號，除非該時段會在 30 分鐘內重置。方案沒有 5 小時限制時，不套用這個門檻。 |
| `fallback_map` | 無 | 模型在所有帳號都用完時改用什麼，寫成 `鍵: 目標`。鍵是供應商，或模型 id 的開頭（取最長相符者）。目標可以是能推知供應商的模型 id，或 `供應商:模型`；名稱無法辨識供應商時，需要用後者，例如 `claude:team-opus`。範例：`claude-fable: claude-opus-5-5`、`claude: codex:gpt-6.1-sol`。同一個供應商的目標會自動套用，等原模型恢復且 session 閒置滿一小時後自動換回，也可以在額度列按 `back` 提早結束目前的路由。其他供應商的替代模型由你在額度列選用。沒有任何帳號提供的目標不會執行，額度列和頁面都會說明。 |
| `idle_poll_minutes` | `10` | proxy 有流量時，每隔幾分鐘在背景[查詢額度](docs/architecture.md#reading-quota)。 |
| `context_lengths` | 內建表 | 各模型的 context 大小，用來判斷對話放不放得進另一個模型。 |

自訂目標的 context 大小不明時，也要設定 `context_lengths`。Fallback 選擇、手動選項與自動換回的詳細規則，見[路由說明](docs/architecture.md#running-another-model-when-one-is-used-up)。0.3.0 以前留下的 `cross_provider` 設定會被忽略。

<details>
<summary>可選用的新版設定檔（v1，0.5.0 起）</summary>

**改用 v1 前，請先備份上面四個欄位。** 如果還需要改用其他供應商的替代模型，或每 90 分鐘讀取一次額度，請保留舊格式。改用 v1 後，額度列依規則顯示的提示只在兩個條件都成立時保留：舊設定原本就會顯示、policy 的順序仍把同一個目標列為 `ask` 步驟；而且外掛要在執行中看到舊設定換成 policy。只升級外掛不會改變第一則訊息的處理方式。v1 生效後，若只有 session 標頭，第一則訊息就不能自動換成同供應商的模型，還需要 proxy 確認請求來自誰。啟用 v1 期間，外掛會擋下符合既有自動路由的請求。可在額度列按 `back` 移除該路由，手動切換選單仍可使用。v1 不讀舊格式的 `fallback_map`。四個欄位生效期間，「設定」的草稿會從它們轉換而來，「匯出草稿」可以取得：每個鍵把它原本決定的模型寫成開頭比對，替代順序寫到第一個其他供應商的模型為止，該步驟維持 `ask`；無法照原樣表達的鍵，頁面都會寫出來。轉換不會放寬舊設定允許的範圍：舊設定遇到沒有帳號提供的替代模型就停下，v1 則會略過它、改試下一個，所以替代順序有兩個自動替代模型時，要先修改從第一個換到第二個的那一項才能轉換，例如改成順序原本到達的其他供應商模型，它的提示就會保留，之後再到 policy 加入後面的步驟。v1 放不下的值，例如每 90 分鐘讀一次，會照原樣保留並標出可填範圍，改成範圍內的值之前不會轉換，也不會自動四捨五入。

1. 在 `plugins.configs.quota-pilot` 底下加入 `policy: {version: 1}`，即可套用[預設值](plugin/policy/default.yaml)。在 `policy` 裡可設定 `idle_poll_minutes` 為 1 到 60 分鐘、`min_five_hour_left_percent` 為 0.01 到 99.99，最多兩位小數，也可設定 `context_lengths` 和 `recovery`：`retry_window_seconds` 為 0 到 10 秒（0 代表關閉重試），`rest_window_minutes`、`first_rest_minutes` 和 `max_rest_minutes` 各為 1 到 60 分鐘，第一次暫停不能超過最長暫停。`claude_extra_usage` 列出付費規則，預設沒有。每條規則指定一個可以用 Claude 額外用量付費的帳號：帳號填帳本上的 `account_reference`，模型填完整名稱，不加 `[1m]`、`(high)` 後綴，也不用萬用字元或別名，`mode` 填 `standard`，`payer_scope` 填呼叫端的選擇器（`sel-` 加 24 個十六進位數字，不能填金鑰或標籤）。`manual` 和 `automatic` 沒設成 `true` 就是關閉。設成 `automatic: true` 後，這個呼叫端只用到規則涵蓋模型的標準模式主要請求，若 proxy 提供的帳號方案內額度都已用完，而該帳號最新讀數顯示額外用量已開啟且還有剩，就改由它服務。刪除規則或重新載入遭拒後，該工作階段的下一個這類請求就不再這樣服務。方案內額度還能用的帳號一定優先。設成 `manual: true` 後，已驗證的工作階段擁有者可以在額度列按「優先使用」[指定一次額外用量偏好](docs/architecture.md#manual-extra-usage)。這個選擇不會送出請求，10 分鐘後失效。只有下一個主要請求第一次挑選帳號時能用，屆時會重新檢查所有指定的模型和 proxy 提供的帳號。方案內額度即使只剩一點，或讀數不明、過期，都會優先。額度列會說明為何不顯示按鈕。只有擁有者看得到工作階段的選擇器，多個呼叫端用過同一個工作階段時就不顯示。用 `GET /v0/management/quota-pilot/selectors` 列出選擇器。`account_order` 決定同一供應商中同樣就緒的帳號誰先用：例如 `claude: {by: most_left}`，或 `by: listed` 搭配 `accounts`，識別碼從帳本的「複製設定檔用的帳號識別碼」取得（見[帳號順序](docs/architecture.md#account-order)）。帳號若只因 5 小時額度會在 `refill_soon_minutes` 內重置而就緒，`most_left` 仍依讀到的 5 小時剩餘排序。`switching` 可設定 `refill_soon_minutes` 為 0 到 60 分鐘，`move_after_idle_hours` 和 `return_after_idle_hours` 為 0 到 23 小時。`fallback_map` 為每個請求的模型各自指定替代順序，最多 8 步，例如 `'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]`。鍵可以是 `供應商:模型`、`供應商:開頭*` 或 `供應商:*`：完全相符的鍵優先，其次是最長的開頭。空清單代表不替代，刪除某個鍵則改由範圍較大的鍵套用。只有確認過呼叫端的主要請求會依順序走，而且要等提供該模型的每個帳號最新讀數都顯示已用完，上面的額外用量付費規則也無法服務時才開始。同供應商的 `auto` 步驟，只要有已啟用的帳號提供該模型、對話也放得下，就會執行，除非提供它的每個帳號都讀到已用完；讀不到額度不會跳過這一步。遇到無法判斷的步驟、`ask` 步驟或其他供應商的步驟（目前還不執行）就停止。替代模型不會再接著走它自己的順序。修改後不再列為 `auto` 步驟的替代，會在該 session 的下一個請求結束。檢查工具會拒絕指向自己鍵中模型的步驟、重複的步驟、自動循環、格式錯誤的鍵、改用其他供應商的自動步驟、沒有版本的名稱（例如 `claude-opus-latest`），以及超過 256 個鍵。`transfer.mode` 限制額度列原有的兩種手動換模型方式，不會新增任何方式：`suggest`（預設）保留切換選單和上面所說的提示，`manual` 只保留選單，`off` 則擋下所有換到其他供應商的路由，舊版額度列送來的也一樣，`back` 和換帳號仍可使用。`remind_below_percent`（0 到 50，只限 `suggest`）可以設定，但目前還不會提醒。詳見[跨供應商模式](docs/architecture.md#transfer-mode)和[範例](plugin/policy/example.yaml)。
2. 套用前，請只把這個外掛的設定放進 `snippet.yaml`，保留 `policy:` 這一層。在 `plugin/` 執行 `go run ./cmd/check-policy < snippet.yaml`，檢查 proxy 解析時可能漏掉的重複欄位。用管理金鑰呼叫執行中 proxy 的 `validate` 和 `preview` [設定檢查路由](docs/architecture.md#policy-operations)，會得到相同的摘要，也能看到指定的請求在草稿下會用哪個帳號和模型、每個替代步驟的結果和原因，而且不會寫入任何東西。`validate` 會一次列出所有問題，檢查工具只寫出第一個。頁面上的**設定**檢視會對你在那裡排的草稿做相同的檢查。只要有 `policy`，外掛重新註冊後，面板就會隱藏這四個欄位。這時只能編輯檔案，先前開啟的表單無法覆寫新版設定。
3. 重新載入後，查看需要驗證身分的[快照](docs/architecture.md#policy-files)。確認 `policy.mode` 是 `policy`、`policy.digest` 與檢查結果相符，且沒有 `policy.rejection`。即使沒載入 `policy`，也可能看到相同的預設值摘要。用 `policy.ignored_fields` 查看還有哪些舊欄位。若外掛拒絕套用，帳本會顯示原因，外掛會沿用同一個 `boot_id` 下最後一次生效的設定，但其中的付費規則會暫停，直到下次成功載入。若啟動時第一次載入就失敗，外掛會採用基本預設值，停用自動替換。已有自動路由的 session 仍會使用請求指定的模型。

> [!IMPORTANT]
> 額外用量偏好只在 CLIProxyAPI 8.1.23 上驗證過。8.0.66 到 8.0.69 的挑選不帶 request id，規則在那裡不會生效，session 會說明原因（`extra_pick_unjoined`）。只有在 proxy 的設定不改動 Claude 請求的模型、beta 和速度時才支援：`anthropic-beta-append`、`anthropic-beta-strip`、`payload`、`oauth-model-alias` 和 `server-side-fallback` 會在選定帳號後改寫請求，quota-pilot 看不到這些改動，已涵蓋的請求可能因此用到規則沒列出的模型或 context 大小。詳見[付費規則](docs/architecture.md#payer-rules)。

要恢復面板編輯或降回 0.4.1，請同時移除 `policy` 並還原原本的四個欄位。先確認模式和四個欄位都已恢復，再降版。若兩種格式並存，舊版外掛可能套用過時的設定。改用新格式前，可以用設定分頁的「匯出目前設定（備份）」照檔案原樣取得這四個欄位。完整順序見[更新與移除](#更新與移除)。

</details>

<details>
<summary>面板的路由編排與 quota-pilot</summary>

每個 Claude Code 和 Codex session 用哪個帳號由 quota-pilot 決定。路由編排仍然決定沒有 session 的請求（例如直接呼叫 API 的腳本），以及 quota-pilot 不讀取的供應商。它的預覽不知道有 quota-pilot。

| 路由編排上的設定 | 對 quota-pilot 安排的 session | 建議設成 |
| --- | --- | --- |
| 分層（首選、備用） | 忽略：首選正常時，新 session 也可能分到備用帳號 | 所有帳號放在同一層；不想讓 session 用某個帳號，就停用它 |
| 同層分配 | 沒有作用 | 輪詢，也就是預設 |
| 加權輪詢的權重設為 0 | 那個帳號被藏起來，等於停用 | 只在想藏起那個帳號時使用 |
| 啟用會話親和性 | 沒有作用：quota-pilot 自己綁定 session | 關閉 |
| 故障轉移：重試輪數、每輪最多憑證 | 需要：請求內的重試就跑在這些輪次裡 | 3 和不限，也就是預設；不要設成 0 輪 |

用 `claude-fable: claude-opus-5-5` 這類 fallback 時，也要打開 proxy 對 Claude 的依模型冷卻（`upstream.claude.model-level-cooling: true`），否則 Fable 被拒絕一次，整個帳號都會停用。若這項設定沒開或無法確認，帳本會在這類規則旁註明。

</details>

額度列的設定在 Claude Code 的 `/config`，安裝時也會詢問：

| 設定 | 預設 | 作用 |
| --- | --- | --- |
| 建議交接的 context 用量 | `60` | context 用到這個百分比時，上方那一列建議交接。`0` 表示不建議。 |
| 切換前先問的對話大小 | `100000` | 快取還熱著時選了切換或改用其他模型，對話從這麼多 token 起會先說要花多少。`0` 表示任何大小。 |

費用是 Anthropic 和 OpenAI 的 API 定價，僅供比較：訂閱方案不是按 token 計費。沒有已知價格的模型只顯示 token 數。

#### 自訂交接筆記

交接筆記是照一段 prompt 寫的。想照自己的方式寫，把你的 prompt 放進 `~/.claude/quota-band/handoff-prompt.md`（有設定 `CLAUDE_CONFIG_DIR` 時放在那個資料夾底下）：每次交接都會重新讀取，改了不用重新載入；檔案是空的或不存在，就用內建的 prompt。Claude 最後一則回覆，以及你帶著交接的訊息，仍會附在它後面。

<details>
<summary>內建的 prompt，可以從這裡改起</summary>

```text
Write a handoff note so a new session can carry on this work without this conversation.
Use these sections, in this order, each as a markdown heading:
Goal (what the user wants, and why);
Done (what was finished, and how it was verified);
Not done (what is left, and what was tried that failed);
Changes (each file touched, and what changed in it);
Watch out (decisions made and why, and the limits and preferences the user stated, in their words where it matters);
Next step (the one exact next action).
Be specific: paths, commands, names, numbers. Write in the language the user writes in. No preamble.
```

</details>

## 它改了什麼

| 位置 | 內容 | 還原方式 |
| --- | --- | --- |
| CLIProxyAPI 的 `config.yaml` | 開啟 `plugins:`、加入商店，以及 quota-pilot 的設定 | 刪掉這些設定。 |
| proxy 使用者的 `~/.cache/cliproxy-kit/` | 狀態、請求記錄，以及每個 session 的資料（權限 0600；client key 只存雜湊） | 刪掉這個資料夾。 |
| 每台跑 Claude Code 的 `~/.claude/settings.json` | 步驟 3 的 `env` 設定，以及 `extraKnownMarketplaces` 底下的 `cliproxy-kit` | 從 `env` 拿掉 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_PROMPT_CACHE_TTL`、`ENABLE_TOOL_SEARCH` 和 `ENABLE_CLAUDEAI_MCP_SERVERS`，再從 `extraKnownMarketplaces` 拿掉 `cliproxy-kit`。`settings.json.bak-<時間>` 是某一次執行腳本前的檔案：放回去也會撤銷之後的所有變更。 |
| Claude Code 的外掛 | `cliproxy-kit` marketplace 和 `quota-band` | `claude plugin uninstall quota-band@cliproxy-kit`，再執行 `claude plugin marketplace remove cliproxy-kit` |
| 額度列那台的 `~/.cache/cliproxy-kit/handoff/` | 交接寫的筆記 | 刪掉這個資料夾。 |
| `~/.codex/config.toml`（選用） | 步驟 4 的 model provider、quota-pilot 0.2.x 的 hook，以及[狀態列的服務](#在-codex-的狀態列) | 刪掉這些設定；狀態列的服務用 `setup remove --codex` 移除。 |
| `~/.local/share/cliproxy-kit/quota-session/`（選用） | [終端機指令](#在終端機裡)：使用中的版本和上一個版本 | `setup remove` |
| `~/.local/bin/quota-session`（選用） | 指向使用中版本的連結 | `setup remove --link` |
| `~/.cache/cliproxy-kit/session-switched`（選用） | `quota-session switch` 會更新的空檔案，讓 Codex 狀態列重新讀取 session | 刪掉這個檔案。 |
| `~/.local/bin/quota-pool`（選用） | [給 agent 用的指令](#給-agent-用) | 刪掉這個檔案。 |
| 額度提前重置後，CLIProxyAPI 對那個帳號的冷卻 | quota-pilot 用可比較的讀數確認提前重置後，會解除一次 | 不用還原：proxy 在那個帳號下次被拒絕時會再設冷卻。 |
| agent 的 skill 資料夾（選用） | `quota-pool` skill | `npx skills remove quota-pool -g` |

## 更新與移除

- **更新：** 面板的插件商店會提供 quota-pilot 的新版本，商店一裝好，proxy 就改跑新版，不必重新啟動。手動用同一個檔名蓋掉舊的程式庫，要等 proxy 重新啟動才會跑新版，重新啟動會中斷所有正在經過它的請求。額度列用 `claude plugin update quota-band@cliproxy-kit` 更新，或在 `/plugin` 的 **Marketplaces** 開啟自動更新；執行中的 session 用 `/reload-plugins` 載入新版。從 0.1.19 升到 0.1.20 只要更新額度列，proxy 外掛的行為沒有變更。`quota-pool` 和它的 skill 只要再跑一次那兩行安裝指令就會更新，`quota-session` 則是再跑一次[它的安裝指令](#在終端機裡)。
- **從 0.4.1 升到 0.5.0：** 所有部分一次安裝。在你自己改用 policy 之前，quota-pilot 選帳號的方式不變。
  1. 先確認正在執行的 CLIProxyAPI 版本：面板會顯示，Homebrew 則會列出所有已安裝的版本。8.0.66 或更新的版本不必更新或重新啟動，最低支援版本仍是 8.0.66。接著到面板的插件商店更新 quota-pilot；商店會直接載入，不必重新啟動。
  2. 更新額度列：`claude plugin update quota-band@cliproxy-kit`，再執行 `/reload-plugins`。
  3. 選用：再跑一次 `quota-pool` 的兩行安裝指令，並安裝 [`quota-session`](#在終端機裡)。
  - **新功能：** 頁面的**設定**檢視可以預覽 policy 並匯出，也能照檔案原樣備份；它不會儲存，因為還沒有任何 CLIProxyAPI 證明過有保護的儲存（見疑難排解的「只能匯出」）。policy v1 新增帳號順序和每個模型各自的替代清單。帳本會寫出可能分到的帳號和原因。另有 `quota-pool --schema-version 2` 和 `--session`、`quota-session` 和 Codex 狀態列，以及 Gemini 用量。[各功能的支援範圍](docs/architecture.md#what-this-release-runs-where)列出哪些已檢查、哪些還不能用：新的跨供應商路由、提醒、所有帳號都在暫停時擋下新 session，以及直接儲存。
  - **預設行為的變化：** 只要檔案保留那四個設定就沒有變化：選帳號、替代模型、面板欄位、額度列的提示、切換選單和 `back` 都和以前一樣。面板側欄的說明多列出第四個檢視。額度列依 remote 認出的 repo，在用量頁改用 remote 的名稱顯示，所以工具放在以雜湊命名的資料夾裡的副本，也會顯示成那個 repo。
  - **為什麼是 0.5.0：** 改用 policy v1 後多了一個條件。同供應商的第一則訊息要自動換模型，需要 proxy 從 client key 推得的呼叫端範圍；只用 session 標頭指名 session 的請求，例如經過不要求 key 的 proxy，會拿到它要求的模型。只升級不會改變 0.4.1 的行為。
  - **還原方式**，照這個順序：用「匯出目前設定（備份）」放回四個設定，並在同一次編輯移除 `policy`；仍在 0.5.0 時確認快照的 `policy.mode` 是 `legacy`、沒有 `ignored_fields`，面板也列出四個欄位；再照[快速開始](#快速開始)的「手動安裝」從 release 安裝 quota-pilot 0.4.1，這一步要重新啟動 CLIProxyAPI，會中斷所有正在經過它的請求。0.5.0 的額度列、`quota-pool` 和 `quota-session` 搭配它仍可使用（`quota-session` 只列出帳號，不能切換）；`setup rollback` 或 `setup remove` 可以還原終端機指令。用量紀錄和每個 session 的帳號，升級和降級都會保留。0.4.1 最後儲存過的 session，再次更新後對 `quota-session` 和 `--session` 會一直是 `unattributed`：開新的 session 才讀得到。
  - **0.4.1 遇到留著的 `policy`** 會忽略它，改用自己的預設值：沒有替代模型、每 10 分鐘讀一次、門檻 25%。做同樣的編輯即可；proxy 重新載入 `config.yaml` 後，0.4.1 就會採用這四個設定。不要同時保留兩種格式：下次更新會改跑 policy，忽略這四個設定。
- **升到 0.4.1** 後，只有 MagicDNS 查得到的裝置名稱也會顯示在用量頁。到插件商店更新 quota-pilot 即可。CLIProxyAPI 8.0.69 和 8.1.23 都能用同一個程式庫。額度列沒有變更。
- **升到 0.4.0：** 頁面更簡潔，用量可以拆開任何一個時段。到插件商店更新 quota-pilot；額度列沒有變更。
  - **新功能：** 用量把 5 小時時段、這一週和每個模型自己的一週各做成一張卡片；點一張就把它依專案和 session 拆開。**每週 Fable** 拆的是 Fable 自己的一週；Fable 第一次讀數之前已經用掉的部分是一列 `首次讀數前已用`。帳本把每個供應商的帳號在每個時段加總，點用完時間那一行就會在預測裡打開那個時段。頁面會記住供應商、時段和用量的期間，下次打開時沿用。
  - **改名：** 標題 `用量帳本` 改成 `Quota Pilot`；用量的 `本週額度` 改成 `目前時段`；預測的 `所有模型` 改成 `每週`，`詳細資訊` 改成 `細節`；帳本的搜尋改成 `搜尋帳號`。頁面的中文用詞和這份 README 一致：外掛、額度、帳號、時段、session、用完。
  - **移除：** 用量的大數字和圖例，由時段卡片取代；`5 小時視窗` 這個範圍，改成 5 小時卡片；用量表格的帳號欄，移到 session 的細節裡。
  - **還原方式：** 從 release 手動安裝 quota-pilot 0.3.0（步驟 1）。
- **升到 0.3.0：** 到插件商店更新 quota-pilot，同時用 `claude plugin update quota-band@cliproxy-kit` 更新額度列。
  - **移除：** 等待中的那一輪上的 `switch to k•••`；`/hold-cold`、`/keep-warm`、它們在 `/config` 的設定和 `QUOTA_BAND_UNATTENDED`；`cross_provider: auto`；以及 Codex hook。還寫著這些的設定照樣能載入，只是會被忽略。請從 `~/.codex/config.toml` 刪掉那兩個 Codex hook：它們現在會以代碼 22 結束。
  - **預設行為的改變：** 連線中斷、逾時或沒有回應時，立刻重試一次；帶狀態碼的失敗之後，[換帳號](#帳號失敗時)不再等 proxy 的冷卻結束。沒有狀態碼、一秒內就結束的失敗不再讓帳號暫停。沒有任何帳號提供的 fallback 目標不會執行，額度列和頁面都會說明。
  - **新增：** proxy 因為略過某個帳號而換帳號時，會說是在哪一次拒絕之後；額度列有 `gpt-6.3-astra`、`gpt-6.2-astra` 和 `gpt-6.2-sol` 的價格；quota-pilot 在 CLIProxyAPI 8.1.23 上驗證過。
  - **還原：** 從 0.2.5 的 release 手動安裝 quota-pilot（步驟 1）。這個額度列可以搭配它使用，只是少了上面移除的功能。
- **升到 0.2.5：** 預測的圖更簡潔：一條合計的線，往後用虛線，用完的地方一個點加一行字，速度在上方寫成一行。每個帳號的線、每個帳號都滿的位置和各種標記，改放到每張卡片的**詳細資訊**開關後面。到插件商店更新 quota-pilot；額度列沒有變更。
- **升到 0.2.4：** 頁面多了第三個檢視[預測](#在管理面板裡)：每個供應商的每週額度隨時間的剩餘、消耗得多快、什麼時候用完，帳本也會在每個供應商底下寫出用完的時間。到插件商店更新 quota-pilot；額度列沒有變更。
- **升到 0.2.3：** 到插件商店更新 quota-pilot，再用 `claude plugin update quota-band@cliproxy-kit` 更新額度列。這個版本開始支援[額度提前重置後解除冷卻](docs/architecture.md#the-proxys-cooldown-after-a-reset-in-place)。閒置一段時間後，新 session 會優先分到還有額度的帳號。讀取 proxy 失敗時在額度列按下的切換，會跟著下一次讀取送出，不會遺失。頁面上的外掛錯誤會顯示發生時間，失敗的那項操作恢復後就消失。`scripts/install-plugin.sh` 重新啟動 proxy 前會先問（`--yes` 不問），腳本也不會再透過 `http_proxy` 把 key 送往本機 proxy。
- **升到 0.2.2：** 經 proxy 的 Claude Code 2.1.328 session 會再顯示專案，不再是「未歸類」：到插件商店更新 quota-pilot。額度列沒有變更。
- **升到 0.2.1：** agent 可以用 [`quota-pool`](#給-agent-用) 讀取所有帳號加起來的額度：先到插件商店更新 quota-pilot，再安裝指令和 skill。額度列和頁面都沒有變更。
- **升到 0.2.0：** quota-pilot 需要 CLIProxyAPI 8.0.66 以上。先更新並重新啟動 proxy，再更新 quota-pilot：現在跑的 quota-pilot 在新版 proxy 上照常運作，重試也一樣；新版 quota-pilot 則不會在 CLIProxyAPI 8.0.48 以前的版本載入。
- **從 0.1.16 升級：** 失敗的請求會先在 session 原本的帳號上重試，一直失敗的帳號會暫停使用，每次切換都會說明原因。額度列和 quota-pilot 請一起更新，額度列的文字兩邊都要新版：舊版額度列會把新版外掛的每次切換都寫成 `was unavailable`，新版額度列則把舊版外掛做的切換寫成 `reason not recorded`。
- **從 0.1.6 升級：** 額度列改成全部走網路，用 Claude Code 本來就在用的 key，所以 `band_tokens` 不再讀取，可以從 `config.yaml` 刪掉。session、專案和記住的資料夾會自動移進 `usage/sessions.json`。
- **移除：** 在面板的**插件**頁面刪除 Quota Pilot，用 `claude plugin uninstall quota-band@cliproxy-kit` 移除額度列，用 `rm ~/.local/bin/quota-pool` 和 `npx skills remove quota-pool -g` 移除給 agent 用的指令，用 `~/.local/share/cliproxy-kit/quota-session/current/setup remove` 移除終端機指令和它的狀態列，其餘照上表還原。

## 疑難排解

| 你看到 | 這樣處理 |
| --- | --- |
| 降回 0.4.1 後，用完的模型不再換成替代模型，面板上的四個值也不見了 | 0.4.1 會忽略 `policy`。用備份放回四個設定，並在同一次編輯移除 `policy`（見[更新與移除](#更新與移除)）。 |
| 設定分頁顯示「只能匯出」 | 還沒有任何 CLIProxyAPI 證明過儲存時會在寫入當下核對檔案、而且之後會套用。請用「匯出草稿」編輯 `config.yaml`，或繼續在面板的**插件**頁面編輯四個設定。 |
| 從商店安裝失敗 | 面板只等 30 秒，從 GitHub 下載 2 MB 太慢就會失敗：改用手動安裝（步驟 1）。 |
| 桌面版的額度列還沒有額度 | 桌面版的 session 在第一則回覆時才回報額度。 |
| 插件底下沒有 quota-pilot | 重新整理面板，並確認 `plugins.enabled: true`。 |
| 你請供應商重置額度後，proxy 仍拒絕那個帳號（`All credentials for model … are cooling down`） | 閒置後先按**重新整理**讀取目前額度。若用量查詢顯示用量下降，等一分鐘再按一次，讀數吻合且符合[重置時間條件](docs/architecture.md#the-proxys-cooldown-after-a-reset-in-place)時就能提前確認。若是從回應標頭讀到用量下降，則等五分鐘讓帳本自動判定。檢查讀取是否失敗，以及方案或時段是否改變。同一時段較早的有效讀數仍可用來比對最高用量。 |
| proxy 的 log 寫著 `plugin schema version 10 is not supported` | CLIProxyAPI 8.0.48 以前的版本不會載入這個 quota-pilot：把 CLIProxyAPI 更新到 8.0.66 以上，再重新啟動。 |
| 額度列說這把 key 送出請求後才有額度資料 | 送出一個 prompt：proxy 最近一週還沒接受過這把 key 的請求。 |
| Mac 很忙時，頁面或額度列變慢 | Homebrew 把 proxy 當成低優先的服務執行。在 `~/Library/LaunchAgents/sh.brew.cliproxyapi.plist` 加上 `ProcessType` `Interactive`（`plutil -replace ProcessType -string Interactive <檔案>`），再用 `launchctl bootout gui/$(id -u)/sh.brew.cliproxyapi` 和 `launchctl bootstrap gui/$(id -u) <檔案>` 重新載入。`brew services restart` 會重寫這個檔案。 |
| 用量頁看不到 Codex 的 session | Codex 還沒經過 proxy（步驟 4）。 |
| 打開**細節**時，預測的線在夜裡變淡、變成虛線 | 那段時間沒有讀數：15 分鐘沒有請求，輪詢就會暫停，線會沿用每個帳號上一次的讀數，直到下一次讀取。不用處理。 |
| Codex 說 hook 以代碼 7 或 22 結束 | quota-pilot 0.3.0 沒有 Codex hook 了：從 `~/.codex/config.toml` 刪掉那兩個 hook。 |
| 帳號沒有 5 小時時段 | 按**重新整理**並檢查是否讀取失敗。帳本明確標示沒有限制時，才表示方案沒有這項限制。否則可能還沒讀到。詳見[額度方塊](#在-claude-code-裡)和[額度讀取規則](docs/architecture.md#reading-quota)。 |
| 額度列沒有 `Weekly Fable` 這一格 | 從 0.1.19 起，經過 proxy 的 Claude 帳號沒有 5 小時限制時，所有模型都會在空出的位置顯示 Fable，不受哪個額度剩得較少影響。有 5 小時限制的方案維持原本兩格，模型自己的每週額度只有剩得比整週少時才會顯示。Codex 帳號與直接登入 Claude 的 session 都沒有獨立的 Fable 格；Claude Code 不會回報直接登入帳號的 Fable 額度。 |
| Fable 的每週額度用完時，用 Fable 的 session 就停住 | 使用[舊版設定](#設定)時，在 `fallback_map` 加上 `claude-fable: claude-opus-5-5`，並在 proxy 的設定裡把 `upstream.claude.model-level-cooling` 設為 `true`，避免 Fable 拒絕請求後，同一個帳號的其他模型也無法使用。使用 v1 時，若既有路由已暫停，先按 `back` 解除路由，再在 `policy.fallback_map` 加上 `'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]`。 |
| 用量的 `每週 Fable` 大多是 `首次讀數前已用` | quota-pilot 從 0.2.3 起才記錄 Fable 的讀數。帳號第一次讀到 Fable 額度時已經用掉的部分，沒辦法依專案或 session 拆開；它會一直是一列，那幾天也一直畫斜線，直到那個帳號的 Fable 週額度重置。不用處理。 |
| 帳本裡沒有 `每週 Fable` 的量表 | 按 **重新整理**，確認是否有讀取失敗。供應商下方若列出 Fable 沒有獨立額度，表示畫面中的帳號回報沒有另設 Fable 額度，Fable 用的是整週額度。沒有這段說明時，也可能是還沒讀到額度。詳見[額度讀取規則](docs/architecture.md#reading-quota)。 |
| 額度列顯示 `Switched d••• → k••• · reason not recorded` | quota-pilot 比額度列舊，不會記錄 session 換帳號的原因：到面板的插件商店更新它。 |
| fallback 規則寫著 `no account serves it` | 沒有任何啟用中的帳號登記了目標模型：登入方案有提供它的帳號，或改掉這條規則。`not checked` 表示 proxy 還沒列出帳號的模型，或有帳號一個模型也沒列。 |
| 這台機器斷網後，session 被換離原本的帳號 | quota-pilot 0.2.x 會因沒有狀態碼的失敗讓帳號暫停；0.3.0 不再計入一秒內就結束的這種失敗。請更新 quota-pilot。 |
| Claude Code 顯示 `API error · Retrying`，附上 `quota-pilot: … retrying it now` | quota-pilot 讓請求留在 session 原本的帳號重試一次，保住 prompt 快取。重試有回應後這一輪就在原帳號繼續，失敗就由它寫的那個帳號接手。 |
| 額度列顯示 `retrying it, 2m so far` | 重試也卡住了。按 Esc 再送一次，session 就會換帳號。 |
| 額度列說 `got no answer · moves to k••• on the next turn` | 沒有回應之後的重試也沒有回應；你的下一則訊息會送到 k•••。不用做什麼。 |
| 請求卡住好幾分鐘 | 經過 proxy 時，Claude Code 沒有等待第一個位元組的上限，只有請求逾時 `API_TIMEOUT_MS`（預設 600 秒）。設短一點能更早結束卡住的請求，但也會切掉大型冷啟動 prompt 比較慢的第一個回覆。按 Esc 再送一次會換帳號。 |
| 連線中斷後，Claude Code 顯示 `API error · Retrying` 與 `503 auth_unavailable: quota-pilot: …`，而不是一個比較久的請求 | CLIProxyAPI 8.0.49 到 8.0.65 會直接結束 quota-pilot 留著要重試的請求，所以每次重試都由 Claude Code 自己送：把 CLIProxyAPI 更新到 8.0.66 以上。設成 `request-retry: 0` 時，proxy 完全不會跑重試輪次。 |
| Account 卡片顯示 `resting, back in 4m` | 不用處理。帳號會在顯示的時間恢復，若先成功處理請求就會提早恢復。詳見 [session 何時換帳號](#帳號失敗時)。 |
| 切換提示附上 `switch back` | session 離開的帳號現在又能接手。按 `switch back` 換回去，快取還熱著時會先問；quota-pilot 不會自己把 session 換回去，因為新帳號的快取才是熱的。 |
| 額度列顯示 `Quota Pilot · too many requests` 或 `… holds back … on every account` | proxy 暫時讓所有帳號休息。等到顯示的時間，或改用其他模型。 |
| `quota-session switch` 顯示 `Not switched` | 原因寫在後面：用 `show` 重新讀取 session 再選一次。session 會留在原帳號。 |
| Codex 狀態列顯示 `Status line failed · /statusline` 或 `Status line unavailable · /statusline` | Codex 無法啟動或讀取這個服務：執行 `setup doctor`，它會說要修什麼，再到 `/statusline` 重新選 Quota Pilot。 |
| `setup` 說某個名稱 `is not setup's` | `~/.local/bin` 裡的 `quota-session`，或 Codex 設定裡的 `quota-pilot` 服務是別人的，會保留不動：改名或移除後，再執行 `setup install --link` 或 `--codex`。 |
| Codex 狀態列顯示 `Quota Pilot  error  no proxy address` | 服務拿不到 proxy 和 key：寫在設定的 `env` 裡，或 export `QUOTA_POOL_URL` 和 `QUOTA_POOL_KEY` 後執行 `codex app-server daemon restart`（沒有背景 app server 時重新啟動 Codex 即可）。 |
| `quota-pool` 說 `POOL_NOT_SUPPORTED` | proxy 沒有額度池可讀：到插件商店把 quota-pilot 更新到 0.2.1 以上，並確認它已開啟。不提供外掛資源的 proxy，或那個位址上的其他服務，也會這樣回應。 |
| `quota-pool` 說 `KEY_NOT_ACCEPTED` | proxy 最近一週沒有服務過這把 key 的請求：用它送出一個 prompt，或改用 proxy 的另一把 client key。 |
| `quota-pool` 說 `NO_PROXY_URL` | 缺少 proxy 位址，或位址沒有以 `http://` 或 `https://` 開頭：把 `QUOTA_POOL_URL` 和 `QUOTA_POOL_KEY`，或 `ANTHROPIC_BASE_URL` 和它的 token，設為 proxy 的 HTTP(S) 位址。 |
| `quota-pool` 說 `KEY_OVER_HTTP` | 這個位址會讓 key 以明文跨網路傳送：改用 HTTPS，或位於 `127.0.0.1` 或 `localhost` 的本機 proxy。只有網路已經加密連線，例如 VPN，才設定 `ALLOW_HTTP=1`。 |
| `quota-pool` 說 `PROXY_UNREACHABLE` | proxy 沒有回應：啟動 CLIProxyAPI，確認選用的位址和連接埠能連到它。 |
| `quota-pool` 說 `POOL_SCHEMA_UNSUPPORTED` | proxy 上的 quota-pilot 沒有 schema 2 額度池，或用每週文件回應：到插件商店更新 quota-pilot。在那之前，你問的時段視為無法判斷，每週的結論不能拿來回答它。 |
| `quota-pool` 說 `POOL_RESPONSE_INVALID` | Schema 2 呼叫收到的回應和呼叫不符，例如模型或時段不同：把位址直接指向 CLIProxyAPI。 |
| `quota-pool --session` 說 `SESSION_NOT_SUPPORTED` | proxy 上的 quota-pilot 沒有 session 資源：到插件商店更新 quota-pilot。在那之前，這個 session 的狀態無從得知。 |
| `quota-pool --session` 回應 `session: null` | `reason` 說明原因。`not_verified`：proxy 啟動後，這把 key 在這個 session 還沒有一輪主要對話成功，送出一輪即可。`not_owned`：這把 key 沒有在這個 ID 的 session 被服務過。`ambiguous`：另一把 key 也在這個 session 被服務過，所以誰都讀不到，重啟後也一樣。`unattributed`：這個 session 最後由 quota-pilot 0.4.1 或更舊的版本存下，沒有記錄是否有其他 key 被服務過，所以誰都讀不到；開一個新的 session 才能讀。`no_session`：ID 不是 `claude:` 或 `codex:` 加上 session 自己的 ID。`no_caller_scope`：proxy 不要求 client key，所以沒有任何 session 有擁有者。 |
| `quota-pool` 說 `POOL_V2_UNAVAILABLE` | Schema 2 需要 `PATH` 裡有 `python3` 來檢查回應：安裝 Python 3。 |
| `quota-pool` 說 `PROXY_ERROR` | proxy 回應其他 HTTP 狀態，包含重新導向：查看錯誤裡的狀態碼，把位址直接指向 CLIProxyAPI；指令不會跟隨重新導向。 |
| 每個 verdict 都是 `unmeasured`，原因是 `inventory` 或 `registry` | 一分鐘後再查。若啟用中的帳號顯示 `registered_models: 0`，請替它註冊模型或停用該帳號。否則請依[額度池的判斷規則](docs/architecture.md#the-pool)核對 proxy 的帳號清單和模型註冊資料。 |
| verdict 是 `unmeasured`，原因是 `name_not_registered` | 沒有帳號註冊這個名稱：改用 proxy 列給 client 的名稱，不加帳號的前綴。 |
| verdict 是 `unmeasured`，原因是 `unread` | 讀到的帳號都低於門檻，而且有計入的帳號未讀到，或沒有帳號計入。查看 `rows` 裡的 `counts`、`why_not`，以及每個帳號的 `read_failure` 和 `windows` 裡的 `read_at`、`stale`。尚未確認的讀數見[每週額度規則](docs/architecture.md#the-pool)；頁面上的**重新整理**會重試到期的 Claude 和 Codex 額度讀取。 |

## 隱私與安全

- **單一擁有者。** proxy 的每一把 client key 都視為可信。proxy 接受過某把 key 的請求後，這把 key 就能讀到所有帳號的額度（遮蔽過的名稱，不含 email 或路徑）和每個 Codex 帳號的點數餘額。session 的第一筆成功請求決定哪把 key 能用[額度列](docs/architecture.md#management-routes-and-the-page)替它命名、切換帳號。其他 key 送出同一個 session ID 時，會用它自己指定的模型，不會套用擁有者的路由。外掛只在記憶體裡記住這個對應，所以重新啟動後，要等擁有者下一輪成功，[才會再次生效](docs/route-identity.md#compatibility-boundary)。不同的 key 仍請勿共用同一個 Claude session ID。只把 key 給你願意讓他看到用量和 Codex 點數餘額的人；從 proxy 移除的 key 最多還能讀這兩樣一週。不要求 key 的 proxy，只要最近一週服務過不帶 key 的請求，任何連得到它位址的人都能讀到同樣的內容；開啟 key 之後，直到它第一次收到帶 key 的請求為止也是如此。透過 [`quota-pool`](#給-agent-用)，key 還能讀到每個帳號註冊了幾個模型、[額度讀取失敗或逾時的資訊](docs/architecture.md#the-pool)、quota-pilot 不讀取的帳號屬於哪些供應商，以及外掛的版本；schema 2 還會讀到每個帳號的所有時段，以及新 session 最可能分到哪個帳號和原因。key 也能讓 quota-pilot 提早讀取帳號額度，最多每分鐘一次。加上 `--session` 時，key 只能讀一個 session，而且必須是它自己有一輪主要對話成功、沒有其他 key 被服務過的 session。
- **留在本機。** 狀態和用量檔案放在 proxy 使用者的 `~/.cache/cliproxy-kit/`（權限 0600），client key 只存雜湊。除了轉送的請求，外掛只會用帳號既有的 token 呼叫供應商自己的用量和帳號資料端點，以及查詢裝置名稱的 DNS。
- **Client 的檔案。** 它不讀 Claude Code 或 Codex 的檔案。標題和專案來自請求、額度列，以及你要求時的 `quota-session`，存在 `usage/sessions.json`，和 token 記錄分開。
- **額度列送出的內容。** 額度列每 10 秒向 `ANTHROPIC_BASE_URL` 讀取快照，帶著 Claude Code 用的 client key、session 的 id 和模型。要等這個位址回過 quota-pilot 的快照，它才會再附上 session 的標題、開始時的資料夾，以及 repository 的根目錄和 remote（放在 header 裡，不會進 proxy 的請求記錄），也才會讀你這台裝置上的對話記錄來找標題。不是 quota-pilot 的 gateway 永遠收不到這些資料。[讀取期限與連線上限](docs/architecture.md#quota-band)會限制沒有回應時的等待時間。
- **都在金鑰後面。** 頁面本身不含任何資料，一切都經過 management 路由讀取，需要 management key。額度列和 `quota-pool` 的路由需要 proxy 接受過的 client key。腳本和本文件裡的指令把 key 送往 `127.0.0.1` 或 `localhost` 的 proxy 時一律直連，不經過 `http_proxy` 或 `ALL_PROXY`，也不讀 `.curlrc`。

## 開發

```sh
cd plugin && go test ./...                                   # 外掛
cd ui && bun install && bun run verify                       # 頁面：測試、lint、型別、建置
cd mod && claude plugin test . && claude plugin validate .   # 額度列
python3 scripts/test_manual_routes.py                        # 用本機的 v0.4.1 標籤比對新舊額度列與外掛
python3 scripts/test_legacy_parity.py                        # 用本機的 v0.4.1 標籤比對未轉換的安裝
python3 scripts/test_upgrade_rollback.py                     # 用本機的 v0.4.1 標籤演練升級和還原
python3 scripts/test_client_gate.py                          # 用本機的 v0.4.1 標籤比對每個用戶端與額度列
python3 scripts/test_quota_pool.py                           # 獨立 CLI，從專案根目錄執行
python3 scripts/test_quota_session.py                        # 終端機指令，對照 stub
python3 scripts/test_quota_statusline.py                     # Codex 狀態列，對照 stub
python3 scripts/test_quota_session_setup.py                  # 它的封存檔和 setup，在拋棄式 home 裡
python3 scripts/test_install_plugin.py                       # 安裝腳本，用替身執行
python3 scripts/test_connect_claude_code.py                  # 連線腳本，對著假的 proxy
```

`scripts/install-plugin.sh` 會安裝本機建置的版本，`python3 scripts/build-client.py <版本>` 會把終端機指令的封存檔建置到 `dist/`。`git config core.hooksPath scripts/git-hooks` 會開啟 commit 前的憑證檢查（需要 PyYAML；讀 Codex 的設定需要 Python 3.11 以上）。打上 `v<版本>` tag 會發布商店安裝用的 release，版本必須和 `mod/.claude-plugin/plugin.json` 一致；release 說明是 tag 的訊息（`git tag -a`），一般 tag 則用那個 commit 的訊息。各部分怎麼決定、存了什麼：[docs/architecture.md](docs/architecture.md)。

## 授權

[MIT](LICENSE)。頁面沿用了 CLIProxyAPI 管理面板的樣式和元件，依其 MIT 授權使用（[ui/LICENSE.panel](ui/LICENSE.panel)）。

與 Anthropic、OpenAI 或 CLIProxyAPI 專案無關。透過 proxy 使用訂閱帳號可能違反供應商的條款；使用前請先確認，並自行承擔風險。
