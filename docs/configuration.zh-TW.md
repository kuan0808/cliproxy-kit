# 設定 Quota Pilot 和額度列

[README](../README.zh-TW.md) · [English](configuration.md)

[設定](#設定) · [Policy](#policy) · [額度列設定](#額度列設定)

設定最上方的「說明」會教你怎麼設定電腦上的工具。請在解壓縮後的資料夾安裝 Codex 狀態列，用 `./setup doctor` 檢查，用 `./setup remove --codex` 移除。

## 設定

在 Quota Pilot 的**設定**裡，每次修改都會立刻生效。頁面只會寫入 `plugins.configs.quota-pilot.policy`，proxy 開始使用後會說明結果。**復原**會用同樣的方式寫回先前的設定，可復原的步驟只保留在開著的頁面裡。若寫入失敗，頁面會改回檔案裡的設定，並讓你按**再試一次**。若回應中斷，頁面最多自動檢查 12 次，按**重新檢查**只會讀取結果。

如果其他頁面或檔案同時有修改，兩邊的修改都會生效，訊息會說明合起來的結果。若兩邊改了同一項，以較晚的為準，也就是你的修改。若連上其他 proxy，頁面會停止修改，請連回原本的 proxy。

載入遭拒時仍使用原設定（[使用哪些帳號](#使用哪些帳號)另有規則），Claude 額外用量規則會暫停。頁面會說明哪裡有問題。若檔案裡有頁面無法顯示的內容（例如不認得的欄位），在你修正檔案之前，頁面上的修改都不會儲存。也可以按**修正設定**：確認後會用頁面顯示的設定取代檔案裡的 `policy`，其他內容會消失，頁面上的額外用量規則也會重新生效。

也可以直接編輯 `config.yaml`，保留其他設定。這個範例每 90 分鐘讀取一次額度。所有提供 Fable 的帳號都用完時，先試 Claude 的 Opus。輪到 Codex 時，額度列可以讓你選用 Astra。

```yaml
plugins:
  configs:
    quota-pilot:
      policy:
        min_five_hour_left_percent: 25
        idle_poll_minutes: 90
        fallback_map:
          "claude:claude-fable*":
            - {provider: claude, model: claude-opus-5-5, mode: auto}
            - {provider: codex, model: gpt-6.3-astra, mode: ask}
```

<details>
<summary>面板的路由編排與 quota-pilot</summary>

每個 Claude Code 和 Codex 對話用哪個帳號由 quota-pilot 決定。路由編排仍然決定不屬於任何對話的請求（例如直接呼叫 API 的腳本），以及 quota-pilot 不讀取的供應商。有帳號[先不用](#使用哪些帳號)時，不屬於任何對話的 Claude 和 Codex 請求也由 quota-pilot 選帳號。路由編排的預覽不知道有 quota-pilot。

| 路由編排上的設定 | 對 quota-pilot 安排的對話 | 建議設成 |
| --- | --- | --- |
| 分層（首選、備用） | 忽略：首選正常時，新對話也可能分到備用帳號 | 所有帳號放在同一層；不想讓對話用某個帳號，就停用它 |
| 同層分配 | 沒有作用 | 輪詢，也就是預設 |
| 加權輪詢的權重設為 0 | 那個帳號被藏起來，等於停用 | 只在想藏起那個帳號時使用 |
| 啟用會話親和性 | 沒有作用：quota-pilot 自己綁定對話 | 關閉 |
| 故障轉移：重試輪數、每輪最多憑證 | 需要：請求內的重試就跑在這些輪次裡 | 3 和不限，也就是預設；不要設成 0 輪 |

在 Claude 內用 Opus 替代 Fable 時，也要打開 proxy 對 Claude 的依模型冷卻（`upstream.claude.model-level-cooling: true`），否則 Fable 被拒絕一次，整個帳號都會停用。若這項設定沒開或無法確認，「設定」會在這類規則旁顯示提醒。

</details>

### Policy

省略 `policy` 或填入 `policy: {}` 就會使用預設值。請參考[欄位定義](../plugin/policy/schema.json)與[完整範例](../plugin/policy/example.yaml)。要檢查 YAML，請將這個外掛的設定連同 `policy:` 存成 `snippet.yaml`，在 `plugin/` 執行 `go run ./cmd/check-policy < snippet.yaml`。檔案限單一 YAML 文件，最大 1 MiB。proxy 會自動重新載入。[管理 API](architecture.md#policy-operations) 會回報生效中的設定摘要和拒絕原因。

先用原始剩餘比例比較，顯示時才四捨五入。5 小時額度即將重設且仍有剩餘時，可低於門檻。有效讀數為零時仍不能使用。讀數的有效時間是讀取間隔的兩倍再加 5 分鐘。閒置 15 分鐘後暫停背景檢查。即使每天才讀取一次，額外用量仍須有 25 分鐘內的有效讀數。

預設可在 10 秒內重試。15 分鐘內失敗兩次就暫停 5 分鐘，試用時再失敗就加倍，最長 60 分鐘。更換低額度帳號和自動切回原模型各有獨立的閒置時間，預設都是 1 小時，到時要等下一輪才會判斷。重試、即將重設時的例外、換帳號與切回模型都可各自填 0 關閉。讀取間隔、累計失敗的時段與暫停時間須大於 0。儲存時會保留已經過的時間。

| 欄位 | 用法 |
| --- | --- |
| `min_five_hour_left_percent` | 預設 25，可填 0.01 到 99.99，最多兩位小數。新對話優先使用達到門檻的帳號，即將重設時例外。沒有 5 小時限制的方案不套用。 |
| `transfer.remind_below_percent` | 在 `suggest` 模式下填入 1 到 50 的整數百分比，即可開啟[額度偏低提醒](#額度偏低提醒)。預設為 0，表示關閉。 |
| `idle_poll_minutes` | proxy 有流量時，背景讀取額度的間隔。預設 10 分鐘，可填 1 到 1,440（一天）的整數。 |
| `context_lengths` | 自訂模型的上下文大小。最多 256 個模型，每個模型 1 到 2,147,483,647 個 token。 |
| `account_order` | 同樣可用的帳號依 `reset_first`（預設）、`most_left` 或 `listed` 排序。自訂清單使用[帳號識別碼](panel.zh-TW.md#服務指定模型的帳號)。 |
| `accounts_in_use` | 依供應商選擇[使用哪些帳號](#使用哪些帳號)，也能設定從什麼時候開始、到什麼時候為止。沒寫到的供應商會使用全部帳號。 |
| `switching` | `refill_soon_minutes` 可填 0 到 60，`move_after_idle_hours` 和 `return_after_idle_hours` 可填 0 到 23。 |
| `recovery` | 設定 `retry_window_seconds`、`rest_window_minutes`、`first_rest_minutes` 和 `max_rest_minutes`。首次暫停時間不得超過上限。 |

#### 使用哪些帳號

`accounts_in_use` 記錄 `claude` 和 `codex` 要使用哪些帳號。每個帳號用一個[帳號識別碼](panel.zh-TW.md#服務指定模型的帳號)。

```yaml
policy:
  accounts_in_use:
    claude:
      accounts:
        acc_A1: {in_use: true}
        acc_B2: {in_use: false}
        acc_C3: {in_use: false, back_at: "2099-01-04T08:00:00Z"}
        acc_D4: {in_use: false, used_until: "2099-01-02T14:30:00Z"}
      when_used_up: stop
```

- `in_use: false` 表示先不用這個帳號，直到你恢復使用。加上 `back_at`，時間到了會自動恢復。加上 `used_until`，到那個時間前還是會用，之後才先不用。
- 清單裡只要有 `in_use: false`，沒列出的帳號就算新帳號，會等到你打開才使用。那個時間到了也一樣：`back_at` 只會恢復它旁邊的那個帳號。清單裡沒有 `in_use: false` 時，新帳號會直接使用。
- `when_used_up` 決定開著的帳號都用完時怎麼辦：`stop`（預設）會停下來，`others` 會拿先不用的帳號來用，直到有帳號恢復。停下來之前，仍會先用你允許的[額外用量](#claude-額外用量)和自動的[替代模型](#替代模型)。每個模型分開計算。5 小時額度低於下限、額度不明或失敗後休息中的帳號，都不算用完。
- 對話原本用的帳號改成先不用時，下一則訊息就會換帳號。選 `others` 時，開著的帳號都用完後，還在用完帳號上的對話也會在下一則訊息換帳號。正在執行的請求會做完。
- 請求停下來時，Claude Code 和走 HTTP 的 Codex 會顯示哪個帳號用完、何時恢復。Codex 預設走 WebSocket，只會顯示 `Bad Request`。
- 先不用的帳號、新帳號、只用到某個時間的帳號，以及暫時接手的帳號，都不會用[額外用量](#claude-額外用量)付費。
- `quota-pool` 和額度偏低提醒只計入開著的帳號和暫時接手的帳號。proxy 仍會讀取先不用的帳號。已排定恢復時間的帳號何時列入預測，詳見[面板指南](panel.zh-TW.md#值得知道)。
- 少數請求[不會經過 Quota Pilot](architecture.md#limitations)，因此不受這項選擇限制。
- 時間要寫出時區，例如 `2099-01-04T08:00:00Z` 或 `2099-01-04T16:00:00+08:00`。加引號的時間照你寫的保存。沒加引號的時間可能會存成標準寫法，例如 `2099-01-04T08:00:00.000Z` 會變成 `2099-01-04T08:00:00Z`，代表的時間不變。

檔案其他地方寫錯，不會影響這裡的選擇。這個部分本身寫錯時，執行中的 proxy 會沿用上次的選擇。剛啟動時沒有上次的選擇可用，所以會使用全部帳號。

0.4.1 以前（含）的 Quota Pilot 不會讀取 `policy`，因此會使用全部帳號。你的選擇會留在檔案裡，再次更新後就恢復生效。

#### 替代模型

`fallback_map` 先比對 `provider:model`，再取最長的 `provider:prefix*`，最後才用 `provider:*`。空清單會排除較廣的規則。每個清單最多 8 步。[可以使用](#使用哪些帳號)且提供原模型的帳號都用完後，通過驗證的主要請求從第一輪就能用 `auto` 在同一供應商內換模型。單靠對話標頭無法授權，[無法連結](clients.zh-TW.md#在-codex-的狀態列)的 Codex 請求也不會換模型。Claude 內換模型時，請開啟 `upstream.claude.model-level-cooling`。

同一供應商內請用 `auto`。只有從 Claude 換到 Codex 才能用 `ask`。儲存設定不會傳送對話，也不會同意切換。`transfer.mode` 為 `suggest` 時，遇到第一個符合條件的詢問步驟就會停止。在 [Claude Code 額度列](band.zh-TW.md#換供應商)按「改用 `<model>`」會從下一輪切換，按「沿用 `<model>`」則會略過這次詢問。兩者都不會重送上一輪。

在設定裡，「模型用完時」會把每個清單畫成一條路線，「改用 Codex」決定模式：「先詢問」（`suggest`）、「只能手動」（`manual`）或「關閉」（`off`）。`manual` 保留手動選單。`manual` 和 `off` 都會保留並略過詢問步驟。`off` 也會暫停現有的跨供應商路線。重新啟用時，尚未按「換回 `<model>`」結束的路線可能會恢復。

未註冊、額度用完或共用額度用完的模型會略過。無法確認帳號、額度或上下文上限，或對話超過上限時，清單就會停止。請選特定版本或已註冊且上限已知的別名。上限不明時可設定 `context_lengths`。請避開系列名稱、`-latest`、重複和循環，也要避免萬用字元讓模型替代自己。

請求成功後才會建立自動路線。移除或重排目前步驟或前面的步驟，會在下次符合的請求結束這條路線。替代模型用完或移除時，會從原清單重新檢查。閒置達到設定時間且原模型恢復可用時，會改回原模型。兩輪之間按「換回 `<model>`」可結束目前的路線。詳見[替代順序](architecture.md#replacement-orders)。

#### 額度偏低提醒

在設定的「額度都偏低時提醒」填入門檻，「改用 Codex」要選「先詢問」。假設門檻設為 20%，第一個帳號每週剩餘 60%，5 小時剩餘 12%，可用額度就按 12% 計算。第二個帳號若還有 20% 就不會提醒。等它降到 10%，額度列或 `quota-session` 會顯示第一個帳號的 5 小時限制、剩餘 12% 和上次讀取時間。讀數過時或不完整時不提醒。所有帳號都用完時，另依替代模型規則處理。

額度恢復到至少 20%、進入下一個週期或修改提醒規則後，才會再次提醒。提醒只看 Claude 或 Codex 的方案內額度，不會切換帳號、模型或授權付費。切換到 `manual` 或 `off` 會清除提醒。

#### Claude 額外用量

在設定打開「額外用量」，選一個帳號（`account_reference`）、一個模型，以及什麼時候付費：「我按了才付費」（`manual`）或「用完就自動付費」（`automatic`）。這項許可只限用一把用戶端金鑰的 Claude Code（`payer_scope`）。成功完成一輪主要對話後，頁面就會認得這把金鑰。有好幾把時，請用上次使用的時間分辨。直接編輯檔案時，可以在[額度列選擇「辨識這個用戶端」](band.zh-TW.md#在-claude-code-裡)，或執行 `quota-session identify --session claude:ID` 取得代號。按「允許付費」會在 `claude_extra_usage` 寫入 `mode: standard` 的規則。按「不再付費」就會移除，查詢失敗時也可以。

[單次指定](clients.zh-TW.md#在終端機裡)只限下一輪，10 分鐘後失效。兩項權限都需要最新讀數確認所有[可以使用](#使用哪些帳號)的候選帳號方案額度都已用完，且指定帳號還有額外用量。即使兩項權限都關閉，Claude 仍可能收費。重新載入遭拒時，Claude 額外用量規則會暫停到下次成功套用為止。設定頁會保留這些規則，下次修改或按**修正設定**時一併寫回。

> [!IMPORTANT]
> 額外用量偏好只在 CLIProxyAPI 8.1.23 上驗證過。8.0.66 到 8.0.69 的挑選不帶 request id，偏好在那裡不會生效，對話會說明原因（`extra_pick_unjoined`）。只有在 proxy 的設定不改動 Claude 請求的模型、beta 和速度時才支援：`anthropic-beta-append`、`anthropic-beta-strip`、`payload`、`oauth-model-alias` 和 `server-side-fallback` 會在選定帳號後改寫請求，quota-pilot 看不到這些改動，已涵蓋的請求可能因此用到規則沒列出的模型或上下文大小。詳見 [Claude 額外用量規則](architecture.md#payer-rules)。

### 額度列設定

額度列的設定在 Claude Code 的 `/config`，安裝時也會詢問：

| 設定 | 預設 | 作用 |
| --- | --- | --- |
| 建議交接的上下文用量 (`handoffAt`) | `60` | 上下文用到這個百分比時，上方那一列建議交接。`0` 表示不建議。 |
| 切換前先問的對話大小 (`confirmColdAbove`) | `100000` | 快取仍有效時選了切換或改用其他模型，對話從這麼多 token 起會先說要花多少。`0` 表示任何大小。 |

費用是 Anthropic 和 OpenAI 的 API 定價，僅供比較：訂閱方案不是按 token 計費。沒有已知價格的模型只顯示 token 數。

### 自訂交接筆記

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
