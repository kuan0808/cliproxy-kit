<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/hero-dark.svg">
    <img src="docs/images/readme/hero-light.svg" width="838" alt="Quota Pilot">
  </picture>
</h1>

<p align="center">
  <b>讓 Claude Code 和 Codex 的每段對話留在同一個帳號。<br>看清楚額度用到哪裡、什麼時候用完。</b>
</p>

<p align="center">
  適合透過 <a href="https://github.com/router-for-me/CLIProxyAPI">CLIProxyAPI</a> 使用多個訂閱帳號的人。
</p>

<p align="center">
  <a href="https://github.com/kuan0808/cliproxy-kit/actions/workflows/ci.yml"><img src="https://github.com/kuan0808/cliproxy-kit/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/kuan0808/cliproxy-kit/releases/latest"><img src="https://img.shields.io/github/v/release/kuan0808/cliproxy-kit?include_prereleases&label=release" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="授權：MIT"></a>
  <img src="https://img.shields.io/badge/status-preview-orange.svg" alt="狀態：預覽版">
</p>

<p align="center">
  <a href="#快速開始"><b>三步驟開始</b></a> ·
  <a href="#支援的供應商">支援的供應商</a> ·
  <a href="#使用指南">使用指南</a> ·
  <a href="#疑難排解">疑難排解</a>
  <br>
  <a href="README.md">English</a> · 繁體中文
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-TW/readme/band-dark.png">
    <img src="docs/images/zh-TW/readme/band-light.png" width="838" alt="Claude Code 的對話畫面，輸入框上方框出額度列：帳號、5 小時與每週剩餘額度、上下文和快取">
  </picture>
</p>

**額度列**就在 Claude Code 的輸入框上方，顯示帳號、額度、上下文和快取。

## 支援的供應商

| | Claude | Codex | 其他供應商 |
| --- | :---: | :---: | :---: |
| 對話留在同一個帳號 | ✅ | ✅ | 由 proxy 決定 |
| 選擇帳號 | ✅ | ✅ | 由 proxy 決定 |
| 讀取額度 | ✅ | ✅ | 無 |
| 用量 | ✅ | ✅ | 請求、token |
| 預測 | ✅ | ✅ | 無 |
| 額外用量、點數 | ✅ | 顯示點數 | 無 |
| 輸入框旁的額度 | 有按鈕 | 只有文字 | 無 |
| 模型用完時自動替代 | ✅ | ✅ | 無 |

- **Codex** 的最後兩項已用模擬帳號在 Codex CLI 0.177.3 和 0.179.0 上測試過。[詳情](docs/clients.zh-TW.md#在-codex-的狀態列)
- **其他供應商**照常能用，Quota Pilot 只計算請求和 token。
- **額外用量**是 Claude 方案外的付費用量。[你允許](docs/configuration.zh-TW.md#claude-額外用量)後，Quota Pilot 才會優先用它。就算沒有允許，Claude 仍可能收費。

## 主要功能

### 在輸入框旁看額度

在 Claude Code 按「換帳號」可比較額度或變更模型。按「看額度」可查看各帳號最早一筆讀數距今多久。按「收合」後，第一行顯示帳號和模型，第二行顯示剩餘額度。按鈕在模型旁，空間不足時會移到第二行。桌面版視窗較窄時預設收合，手動展開或收合後，下一輪會保留你的選擇。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-TW/readme/buttons-dark.png">
    <img src="docs/images/zh-TW/readme/buttons-light.png" width="838" alt="標上編號的額度列：1 切換帳號、2 按 Codex 變更模型、3 交接。選單列出各帳號還剩多少額度">
  </picture>
</p>

1. **換帳號**。先比較剩餘額度和重設時間，再選要換到哪個帳號。
2. **變更模型**。按 `Codex ›` 選模型。確認切換前，先看哪些資料會送到 OpenAI。
3. **交接**。Claude 寫筆記，新對話從筆記開始。上下文快滿或要重建快取時會出現，並依 API 價格估算費用。

**Codex** 在輸入框下方有一行唯讀文字：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-TW/readme/codex-dark.png">
    <img src="docs/images/zh-TW/readme/codex-light.png" width="838" alt="Codex 的唯讀狀態列：Quota Pilot、帳號、gpt-6.3-astra、每週額度剩 59%、重設時間和多久前讀取">
  </picture>
</p>

狀態列會顯示帳號、模型、剩餘額度、已知的重設時間和多久前讀取。換帳號要在終端機執行 `quota-session switch`。[設定方式和限制](docs/clients.zh-TW.md#在-codex-的狀態列)

### 知道下一個會用哪個帳號

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-TW/readme/ledger-dark.png">
  <img align="right" width="400" src="docs/images/zh-TW/readme/ledger-light.png" alt="帳本列出 4 個 Claude 帳號的剩餘額度，其中 3 個使用中，另 1 個會定時恢復">
</picture>

**帳本**在頁首顯示使用中的對話總數，列出可用帳號、剩餘額度和重設時間。同一帳號重複登入時，若一份憑證查詢額度時收到 401，帳本仍會用另一份有效憑證計入一次。已登出或無限期暫停的帳號保留讀數，合計下方會列出這些未計入的帳號。合計時會扣除來不及使用就會重設的模型額度。Proxy 冷卻期間，若已知重試時間，帳本也會顯示。額度用完時，看「恢復」就知道何時能再用該帳號。點帳號狀態或名稱就能開啟選單。在**設定**的帳號順序下方選擇模型，可查看新對話預估會用哪個帳號和原因。

新對話和程式碼審查預設用每週額度最快重設的可用帳號，之後就留在那裡，保住 prompt 快取。只有手動切換、帳號用完或出問題，或對話閒置超過一小時，才可能換帳號。

<br clear="all">

### 決定要用哪些帳號

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-TW/readme/settings-dark.png">
  <img align="right" width="400" src="docs/images/zh-TW/readme/settings-light.png" alt="設定列出帳號順序、剩餘額度和重設時間">
</picture>

在**設定**關掉一個帳號，就不會再用它。其他帳號用完時也一樣，除非你[讓它接手](docs/panel.zh-TW.md#在管理面板裡)。

它可以在額度重設時自動恢復。拖曳帳號就能排順序。每次修改都會馬上存好，按**復原**就能改回來。

<br clear="all">

### 看清楚額度用到哪裡

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-TW/readme/usage-dark.png">
  <img align="right" width="400" src="docs/images/zh-TW/readme/usage-light.png" alt="用量：每天用掉的額度依專案堆疊，下面是各專案和對話占一份每週額度的比例">
</picture>

**用量**可以查哪個專案、對話或裝置用掉了額度。選「每週」看整週用量，也能單看 Fable。手機上，額度占比下方會顯示最後使用時間。

可以看目前時段、近 7 天或近 30 天。要查看換過供應商的對話，先選「全部」，再按「跨供應商」。

<br clear="all">

### 知道什麼時候用完

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-TW/readme/forecast-dark.png">
  <img align="right" width="400" src="docs/images/zh-TW/readme/forecast-light.png" alt="Claude 近 7 天的每週剩餘額度，虛線顯示接下來的預測和重設時間">
</picture>

**預測**畫出剩餘額度，標出用完和恢復的時間。Fable 也會消耗 Claude 的每週額度，帳號的 5 小時額度用完時會暫停。沒有 Fable 專屬上限的帳號仍可用共用的每週額度。切換「每週」和「每週 Fable」，就能合併查看不同 Claude 方案的預測，也能看到暫停中的帳號何時恢復。無法預測時，圖表會保留歷史紀錄並說明原因。

在圖表上方選擇速度和過去紀錄的天數。開啟「細節」可看各帳號的用量速度和 5 小時額度可能中斷的時段。

<br clear="all">

### 模型用完也能繼續工作

即使下次重設時間延後，Quota Pilot 確認每週額度提前恢復後，也會自動請 proxy [解除帳號的冷卻](docs/architecture.md#the-proxys-cooldown-after-a-reset-in-place)。

在**設定**列出[替代模型](docs/configuration.zh-TW.md#替代模型)，這份清單預設是空的。在 CLIProxyAPI 的 `config.yaml` 也設定 `upstream.claude.model-level-cooling: true`，Claude 對話就會自動換成下一個 Claude 模型。要送到 Codex 之前，額度列會先問你。

## 快速開始

需要 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 8.0.66 以上並登入你的帳號，以及 [Claude Code](https://code.claude.com) 2.1.287 以上。macOS、Linux 和 [Windows](docs/install.zh-TW.md#在-windows-上) 都可以用。目前是預覽版，1.0 之前設定和資料檔都可能變動。

> [!WARNING]
> 到面板確認正在執行的 CLIProxyAPI 版本。千萬不要為了查版本啟動 `cliproxyapi` 執行檔：第二個行程會刪掉執行中 proxy 外掛資料夾裡的舊版外掛程式庫。

**1. 安裝外掛。** 在 CLIProxyAPI 的 `config.yaml` 加入：

```yaml
plugins:
  enabled: true
  store-sources:
    - "https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/registry.json"
```

接著在管理面板的**插件商店**安裝 **Quota Pilot**，重新整理面板。它的頁面在**插件**底下。如果還沒有帳號，在帳本、用量或預測按「連結帳號」。

**2. 安裝額度列。** 在 Claude Code 裡：

```
/plugin marketplace add kuan0808/cliproxy-kit
/plugin install quota-band@cliproxy-kit
/reload-plugins
```

**3. 連接 Claude Code。** 在你執行 Claude Code 的機器上：

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh)
```

在 Windows 上，請先執行 `winget install jqlang.jq`，再到 [Git Bash](https://git-scm.com/downloads/win) 執行這一行。

它會請你輸入一把 proxy 的用戶端金鑰，再讓 Claude Code 改走 proxy。開始新對話，額度列就會顯示你的帳號。

<details>
<summary>其他安裝和連接方式</summary>

- [手動安裝，或從原始碼安裝](docs/install.zh-TW.md)
- [連接 Codex](docs/connections.zh-TW.md)
- [使用 Docker 或另一台機器](docs/connections.zh-TW.md#proxy-跑在哪裡)
- [加裝終端機和 agent 指令](docs/clients.zh-TW.md)

</details>

## 各部分怎麼連在一起

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-TW/readme/connect-dark.svg">
    <img src="docs/images/zh-TW/readme/connect-light.svg" width="660" alt="Claude Code 和 Codex 把請求送到 CLIProxyAPI，裡面的 quota-pilot 讓每段對話留在同一個帳號。其他供應商由 CLIProxyAPI 選帳號。額度列和指令從 quota-pilot 讀取額度。">
  </picture>
</p>

- **quota-pilot** 是外掛：選帳號、讀額度、記錄用量，並在面板加上一頁。
- **quota-band** 在 Claude Code 裡顯示額度、切換帳號。
- **quota-session** 在終端機做同樣的事，也負責 Codex 的狀態列。
- **quota-pool** 用 JSON 告訴 agent 某個模型還有沒有額度。

## 使用指南

[安裝](docs/install.zh-TW.md) · [設定](docs/configuration.zh-TW.md) · [額度列](docs/band.zh-TW.md) · [管理面板](docs/panel.zh-TW.md) · [終端機、agent、Codex 狀態列](docs/clients.zh-TW.md) · [Codex、Docker、遠端 proxy](docs/connections.zh-TW.md)<br>參與開發：[運作原理](docs/architecture.md) · [建置與測試](docs/develop.zh-TW.md)

## 更新與移除

1. 在**插件商店**更新 Quota Pilot，proxy 不必重新啟動。只有[退回後再更新](docs/maintenance.zh-TW.md#更新與移除)可能需要。
2. 依序執行 `claude plugin marketplace update cliproxy-kit` 和 `claude plugin update quota-band@cliproxy-kit`，再到開著的對話執行 `/reload-plugins`。
3. 有裝 [agent](docs/clients.zh-TW.md#給-agent-用) 或[終端機](docs/clients.zh-TW.md#在終端機裡)指令的話，再裝一次。

**移除時**，在**插件**頁面刪除 Quota Pilot，再執行 `claude plugin uninstall quota-band@cliproxy-kit`。刪除歷史紀錄前，請先[移除選用工具並還原本機設定](docs/maintenance.zh-TW.md#它改了什麼)。

## 疑難排解

| 狀況 | 做法 |
| --- | --- |
| 插件下沒有頁面 | 啟用 `plugins.enabled` 後重新整理面板。 |
| 額度列還沒顯示額度 | 用同一把用戶端金鑰經過 proxy 傳送一個請求。 |
| 其他帳號還有額度，卻停了下來 | 那些帳號是關著的。到**設定**打開一個。 |
| 無法讀取設定 | 按「重試」重新讀取設定和帳號。 |
| 設定裡的修改又變回原樣 | 沒有存成功，訊息會說明原因。 |
| 尚未確認設定是否生效 | 按**重新檢查**，不會再次寫入。 |

[所有狀況與排解方式](docs/maintenance.zh-TW.md#疑難排解)

## 隱私與安全

> [!CAUTION]
> 透過 proxy 使用訂閱帳號可能違反供應商的條款。使用前請先確認，並自行承擔風險。

- **請使用可信任的 proxy。** 共用用戶端金鑰，就是共用控制權。移除的金鑰最多還有一週能讀到用量和 Codex 點數，帳號名稱會遮罩。
- **換供應商之前**，先確認哪一家會收到對話內容和工具資料。這個選擇適用於整個對話，包含標題和 subagent。
- 外掛不讀取用戶端的檔案。詳見[傳送與儲存的資料及 Windows 資料夾權限](docs/maintenance.zh-TW.md#隱私與安全)。

## 授權

[MIT](LICENSE)。頁面沿用了 CLIProxyAPI 管理面板的樣式和元件，依其 MIT 授權使用（[ui/LICENSE.panel](ui/LICENSE.panel)）。與 Anthropic、OpenAI 或 CLIProxyAPI 專案無關。
