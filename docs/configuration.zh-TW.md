# 設定 Quota Pilot 和額度列

[README](../README.zh-TW.md) · [English](configuration.md)

[設定](#設定) · [Policy v1](#policy-v1) · [額度列設定](#額度列設定)

## 設定

加入 `policy` 前，仍可在面板的**插件管理**頁面或 `config.yaml` 的 `plugins.configs.quota-pilot` 底下編輯這四個欄位。

| 設定 | 預設 | 作用 |
| --- | --- | --- |
| `min_five_hour_left_percent` | `25` | 新 session 優先使用 5 小時額度剩餘達到這個百分比的帳號，除非該時段會在 30 分鐘內重置。方案沒有 5 小時限制時，不套用這個門檻。 |
| `fallback_map` | 無 | 模型在所有帳號都用完時改用什麼，寫成 `鍵: 目標`。鍵是供應商，或模型 id 的開頭（取最長相符者）。目標可以是能推知供應商的模型 id，或 `供應商:模型`；名稱無法辨識供應商時，需要用後者，例如 `claude:team-opus`。範例：`claude-fable: claude-opus-5-5`、`claude: codex:gpt-6.1-sol`。同一個供應商的目標會自動套用，等原模型恢復且 session 閒置滿一小時後自動換回，也可以在額度列按 `back` 提早結束目前的路由。其他供應商的替代模型由你在額度列選用。沒有任何帳號提供的目標不會執行，額度列和頁面都會說明。 |
| `idle_poll_minutes` | `10` | proxy 有流量時，每隔幾分鐘在背景[查詢額度](architecture.md#reading-quota)。 |
| `context_lengths` | 內建表 | 各模型的 context 大小，用來判斷對話放不放得進另一個模型。 |

自訂目標的 context 大小不明時，也要設定 `context_lengths`。Fallback 選擇、手動選項與自動換回的詳細規則，見[路由說明](architecture.md#running-another-model-when-one-is-used-up)。0.3.0 以前留下的 `cross_provider` 設定會被忽略。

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

### Policy v1

**改用 v1 前，請先備份上面四個欄位。** 如果還需要改用其他供應商的替代模型，或每 90 分鐘讀取一次額度，請保留舊格式。改用 v1 後，額度列依規則顯示的提示只在兩個條件都成立時保留：舊設定原本就會顯示、policy 的順序仍把同一個目標列為 `ask` 步驟；而且外掛要在執行中看到舊設定換成 policy。只升級外掛不會改變第一則訊息的處理方式。v1 生效後，若只有 session 標頭，第一則訊息就不能自動換成同供應商的模型，還需要 proxy 確認請求來自誰。啟用 v1 期間，外掛會擋下符合舊版自動路由的請求。可在額度列按 `back` 移除該路由，手動切換選單仍可使用。v1 不讀舊格式的 `fallback_map`。四個欄位生效期間，「設定」的草稿會從它們轉換而來，「匯出草稿」可以取得：每個鍵把它原本決定的模型寫成開頭比對，替代順序寫到第一個其他供應商的模型為止，該步驟維持 `ask`；無法照原樣表達的鍵，頁面都會寫出來。轉換不會放寬舊設定允許的範圍：舊設定遇到沒有帳號提供的替代模型就停下，v1 則會略過它、改試下一個，所以替代順序有兩個自動替代模型時，要先修改從第一個換到第二個的那一項才能轉換，例如改成順序原本到達的其他供應商模型，它的提示就會保留，之後再到 policy 加入後面的步驟。v1 放不下的值，例如每 90 分鐘讀一次，會照原樣保留並標出可填範圍，改成範圍內的值之前不會轉換，也不會自動四捨五入。

請用單一 YAML 文件，上限 1 MiB。`context_lengths` 最多可設定 256 個模型，每個模型可填 1 到 2,147,483,647 個 tokens。預設順序為 `reset_first`。閒置門檻填 0 會停用對應的移動或換回功能。付費規則最多 256 筆。更換 key 後要改用新的 selector。欄位限制詳見 [schema](../plugin/policy/schema.json)。

1. 在 `plugins.configs.quota-pilot` 底下加入 `policy: {version: 1}`，即可套用[預設值](../plugin/policy/default.yaml)。在 `policy` 裡可設定 `idle_poll_minutes` 為 1 到 60 分鐘、`min_five_hour_left_percent` 為 0.01 到 99.99，最多兩位小數，也可設定 `context_lengths` 和 `recovery`：`retry_window_seconds` 為 0 到 10 秒（0 代表關閉重試），`rest_window_minutes`、`first_rest_minutes` 和 `max_rest_minutes` 各為 1 到 60 分鐘，第一次暫停不能超過最長暫停。`claude_extra_usage` 列出付費規則，預設沒有。每條規則指定一個可以用 Claude 額外用量付費的帳號：帳號填帳本上的 `account_reference`，模型填完整名稱，不加 `[1m]`、`(high)` 後綴，也不用萬用字元或別名，`mode` 填 `standard`，`payer_scope` 填呼叫端的選擇器（`sel-` 加 24 個十六進位數字，不能填金鑰或標籤）。`manual` 和 `automatic` 沒設成 `true` 就是關閉。兩種方式都要求這個呼叫者以標準模式送出 Claude 主要請求，規則須涵蓋所有指定的模型，最新有效讀數也須顯示額外用量還有剩。proxy 提供的帳號都用完方案內額度時，偏好才會生效。方案內額度即使只剩一點，或讀數不明、過期，都會優先。設成 `manual: true` 後，已驗證的 session 擁有者可以在兩輪之間按「優先使用」，用額度列 API [指定一次額外用量偏好](architecture.md#manual-extra-usage)。這個選擇不會送出模型請求，10 分鐘後失效。只有下一個主要請求第一次挑選帳號時能用，屆時會重新檢查所有指定的模型和 proxy 提供的帳號。額度列會說明為何不顯示按鈕。只有擁有者看得到 session 的選擇器，多個呼叫端用過同一個 session 時就不顯示。有效的手動選擇優先。若沒有，設成 `automatic: true` 可讓排名最前且符合條件的帳號服務。移除規則或重新載入遭拒，這條規則就會停止生效。用 `GET /v0/management/quota-pilot/selectors` 列出選擇器。`account_order` 決定同一供應商中同樣就緒的帳號誰先用：例如 `claude: {by: most_left}`，或 `by: listed` 搭配 `accounts`，識別碼從帳本的「複製設定檔用的帳號識別碼」取得（見[帳號順序](architecture.md#account-order)）。帳號若只因 5 小時額度會在 `refill_soon_minutes` 內重置而就緒，`most_left` 仍依讀到的 5 小時剩餘排序。`switching` 可設定 `refill_soon_minutes` 為 0 到 60 分鐘，`move_after_idle_hours` 和 `return_after_idle_hours` 為 0 到 23 小時。`fallback_map` 為每個請求的模型各自指定替代順序，最多 8 步，例如 `'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]`。鍵可以是 `供應商:模型`、`供應商:開頭*` 或 `供應商:*`：完全相符的鍵優先，其次是最長的開頭。空清單代表不替代，刪除某個鍵則改由範圍較大的鍵套用。只有確認過呼叫端的主要請求會依順序走，而且要等提供該模型的每個帳號最新讀數都顯示已用完，上面的額外用量付費規則也無法服務時才開始。同供應商的 `auto` 步驟，只要有已啟用的帳號提供該模型、對話也放得下，就會執行，除非提供它的每個帳號都讀到已用完；讀不到額度不會跳過這一步。遇到無法判斷的步驟、`ask` 步驟或其他供應商的步驟（目前還不執行）就停止。替代模型不會再接著走它自己的順序。修改後不再列為 `auto` 步驟的替代，會在該 session 的下一個請求結束。檢查工具會拒絕指向自己鍵中模型的步驟、重複的步驟、自動循環、格式錯誤的鍵、改用其他供應商的自動步驟、沒有版本的名稱（例如 `claude-opus-latest`），以及超過 256 個鍵。`transfer.mode` 限制額度列原有的兩種手動換模型方式，不會新增任何方式：`suggest`（預設）保留切換選單和[原有的提示](band.zh-TW.md#換供應商)，`manual` 只保留選單，`off` 則擋下所有換到其他供應商的路由，舊版額度列送來的也一樣，`back` 和換帳號仍可使用。`remind_below_percent`（0 到 50，只限 `suggest`）可以設定，但目前還不會提醒。詳見[跨供應商模式](architecture.md#transfer-mode)和[範例](../plugin/policy/example.yaml)。
2. 套用前，請只把這個外掛的設定放進 `snippet.yaml`，保留 `policy:` 這一層。在 `plugin/` 執行 `go run ./cmd/check-policy < snippet.yaml`，檢查 proxy 解析時可能漏掉的重複欄位。用管理金鑰呼叫執行中 proxy 的 `validate` 和 `preview` [設定檢查路由](architecture.md#policy-operations)，會得到相同的摘要，也能看到指定的請求在草稿下會用哪個帳號和模型、每個替代步驟的結果和原因，而且不會寫入任何東西。`validate` 會一次列出所有問題，檢查工具只寫出第一個。頁面上的**設定**檢視會對你在那裡排的草稿做相同的檢查。只要有 `policy`，外掛重新註冊後，面板就會隱藏這四個欄位。這時只能編輯檔案，先前開啟的表單無法覆寫新版設定。
3. 把檢查過的 `policy` 合併到外掛設定中，同時刪除四個舊欄位。保留 `enabled` 等主機設定。CLIProxyAPI 會自動重新載入檔案。重新載入後，查看需要驗證身分的[快照](architecture.md#policy-files)。確認 `policy.mode` 是 `policy`、`policy.digest` 與檢查結果相符，且沒有 `policy.rejection`。即使沒載入 `policy`，也可能看到相同的預設值摘要。用 `policy.ignored_fields` 查看還有哪些舊欄位。若外掛拒絕套用，帳本會顯示原因，外掛會沿用同一個 `boot_id` 下最後一次生效的設定，但其中的付費規則會暫停，直到下次成功載入。若啟動時第一次載入就失敗，外掛會採用基本預設值，停用自動替換。已有自動路由的 session 仍會使用請求指定的模型。

> [!IMPORTANT]
> 額外用量偏好只在 CLIProxyAPI 8.1.23 上驗證過。8.0.66 到 8.0.69 的挑選不帶 request id，偏好在那裡不會生效，session 會說明原因（`extra_pick_unjoined`）。只有在 proxy 的設定不改動 Claude 請求的模型、beta 和速度時才支援：`anthropic-beta-append`、`anthropic-beta-strip`、`payload`、`oauth-model-alias` 和 `server-side-fallback` 會在選定帳號後改寫請求，quota-pilot 看不到這些改動，已涵蓋的請求可能因此用到規則沒列出的模型或 context 大小。詳見[付費規則](architecture.md#payer-rules)。

要恢復面板編輯或降回 0.4.1，請同時移除 `policy` 並還原原本的四個欄位。先確認模式和四個欄位都已恢復，再降版。若兩種格式並存，舊版外掛可能套用過時的設定。改用新格式前，可以用設定分頁的「匯出目前設定（備份）」照檔案原樣取得這四個欄位。完整順序見[更新與移除](maintenance.zh-TW.md#更新與移除)。

### 額度列設定

額度列的設定在 Claude Code 的 `/config`，安裝時也會詢問：

| 設定 | 預設 | 作用 |
| --- | --- | --- |
| 建議交接的 context 用量 (`handoffAt`) | `60` | context 用到這個百分比時，上方那一列建議交接。`0` 表示不建議。 |
| 切換前先問的對話大小 (`confirmColdAbove`) | `100000` | 快取還熱著時選了切換或改用其他模型，對話從這麼多 token 起會先說要花多少。`0` 表示任何大小。 |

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
