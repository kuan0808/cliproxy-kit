# Claude Code 額度列

[README](../README.zh-TW.md) · [English](band.md)

[在 Claude Code 裡](#在-claude-code-裡) · [帳號失敗時](#帳號失敗時)

## 在 Claude Code 裡

Claude 等待時顯示方塊，工作時縮成一行：

| 額度列上的 | 意思 |
| --- | --- |
| **Account** | proxy 分給這個 session 的帳號（第一個請求之前標成 `expected`）、方案和模型。 |
| **5-hour**、**Weekly** | 那個帳號在各個額度週期的用量，以及何時重置。方案沒有 5 小時限制時，不顯示 5-hour 這一格；`quota` 會列出方案沒有哪些限制。模型自己的每週額度剩得比整週少時，會用它的名稱顯示在 Weekly 這一格，已經獨立顯示的除外。 |
| **Weekly Fable** | 經過 proxy 的 Claude 帳號沒有 5 小時限制時，空出的位置會顯示 Fable 自己的每週額度，不受 session 的模型或哪個額度剩得較少影響。帳號沒有另設 Fable 額度時寫 `no separate limit`，表示 Fable 只扣整週額度。 |
| **Context** | 對話用了多少 context。 |
| **Cache** | prompt 快取還剩多久變冷；變冷後顯示下一輪要重寫多少、花多少。 |
| **Accounts** | 所有帳號的每週用量，以及下次切換或新 session 會分到的帳號：不會是無法服務這個 session 所用模型的帳號，旁邊的用量是限制這個模型的每週額度，和切換選單顯示的一樣。[恢復倒數規則](architecture.md#quota-band)。 |
| **上方那一列** | 一次一件事：要你決定的問題、剛做完的結果，或提醒（proxy 正在 `retrying` 你的帳號、某個帳號 `resting`、還沒有回應、下一個請求目前無法處理的原因、下一輪會冷啟動、session 換了帳號、context 快滿了）。指令的 `done` 會自動消失，遇到警告立即讓位。[通知保留時間與已關閉提示的規則](architecture.md#quota-band)。 |

<details>
<summary>沒有 5 小時限制：更新前後</summary>

0.1.18：Fable 剩得比整週多時會被藏起來。

![0.1.18](images/zh-TW/fable-before.png)

0.1.19：Claude 帳號使用的所有模型都會在空出的位置顯示 Fable。

![0.1.19](images/zh-TW/fable-after.png)

</details>

| 按鈕 | 作用 |
| --- | --- |
| `switch` | 換帳號，或先選供應商，再選模型。 |
| 「優先使用」或 `Prefer` | 有[手動付費規則](architecture.md#manual-extra-usage)時，只在下一輪標準模式的主對話優先使用指定帳號。Claude 可能會收取額外用量費用。按下按鈕不會送出請求或切換帳號，選擇會在 10 分鐘後失效。 |
| `use <model>` | 模型額度用完時，選用提示上的替代模型。 |
| `back` | 在兩輪之間結束目前的路由。如果原模型的額度還沒恢復，下一輪主對話可能自動改用同一家供應商的替代模型。 |
| `hand off` | context 超過 60%、下一輪會冷啟動，或切換會造成冷啟動時，出現在上方那一列。Claude 寫一份交接筆記（目標、已完成、未完成、修改內容、注意事項、下一步，或[你自己定的段落](configuration.zh-TW.md#自訂交接筆記)），清空對話，新的對話從筆記開始。輸入 `/handoff [訊息]` 隨時都能交接，訊息會接在筆記後面。 |
| `quota` | 顯示各帳號的 5 小時與每週額度，以及額度列的設定。方案沒有的限制會標示 `no such limit`。輸入 `/quota` 也一樣。直接登入 Claude 的 session 在同一個位置是 `settings`。 |
| `more` / `less` | 在換輪之前固定顯示方塊或一行（桌面版是 **Expand** / **Collapse**）。 |

**何時能按「優先使用」。** 手動規則生效時，請看終端機或桌面版額度列提示下方。只有已驗證的擁有者看得到呼叫端選擇器。若多個呼叫端用過這個 session，額度列會隱藏選擇器和按鈕。所有啟用的 Claude 帳號都要有最新有效讀數，顯示方案內額度已用完。同一帳號的規則必須涵蓋上一輪標準模式主要請求的所有模型，並確認額外用量還有剩。經過路由、使用別名或 1M 變體的請求都不適用。換模型後，請先用新模型送出一輪對話。額度列會說明無法選擇的原因，等待下一輪時會顯示選定的帳號和剩餘時間。這一列和它的通知依程式的語系顯示英文或繁體中文，其他內容維持英文。舊版額度列或外掛不提供這個選擇。

**冷啟動之前。** 下一輪會冷啟動時，上方那一列會說要重寫多少、花多少，附上 `hand off` 和 `ok`。每次回覆後，額度列會先確認路由再記錄快取，避免自動 fallback 或換回原模型時，因為舊的額度資料而被當成冷啟動提醒。

### 換供應商

所有帳號都用完某個模型的額度時，提示上可能會出現 `use <model>`，讓你選用 `fallback_map` 指定的替代模型。即使還有額度，也沒設定替代模型，仍可從 `switch` 選單選擇。選單從能辨識的每個系列取最新的模型，每家供應商最多列出 3 個。更新失敗時會沿用上次的清單。換過供應商後，仍可選同一家其他模型，或按 `back` 結束目前的路由。設定檔 policy 的 [`transfer`](configuration.zh-TW.md#policy-v1) 模式可以只保留選單，或兩者都擋。

兩種方式都會影響**這個 session 的每一次請求**，包含產生標題和子代理程式的請求。對話內容和工具資料可能送到你選的供應商。下一輪可能需要重寫快取。快取還熱著且對話長度達到 `confirmColdAbove` 門檻時，額度列會先詢問。選擇 `hand off first` 後，額度列會等 proxy 收到新 session 的請求，再為新 session 送出換供應商的指令。開啟選單、取消或按 `back` 都不會重送上一則訊息。

Quota Pilot 會估算對話長度，無法保證轉換後一定放得下，或每個工具都能沿用。外掛不會自動換供應商，Codex 也沒有換供應商的指令。無法選用想要的模型時，可以等額度重置，或另開 session 選擇能使用的模型。

## 帳號失敗時

Claude Code 遇到連線中斷、逾時或沒有回應，且沒收到 HTTP 狀態碼時，Quota Pilot 會要求立刻用原帳號重試一次，保住 prompt 快取。若 session 換了帳號，額度列會說明原因。一直失敗的帳號會暫停使用。預設值不用設定。若使用[選用的 policy](configuration.zh-TW.md#policy-v1)，`recovery` 可以縮短重試期限或關閉重試，也可以調整暫停時間；修改不會影響已經在進行的重試或暫停。詳見[失敗處理規則](architecture.md#when-an-account-fails)。

續接 Claude 訊息執行緒時，proxy 可能還沒試過其他帳號就回傳錯誤。Claude Code 可以不帶原執行緒重送這一輪。詳見[重送規則](architecture.md#when-an-account-fails)和[各版本 proxy 的重試方式](route-identity.md#support-floor-control)。

| 情況 | 會發生什麼 | 額度列顯示 |
| --- | --- | --- |
| 連線中斷或逾時 | 立刻在同一個帳號上重試一次 | `! d••• lost its connection · retrying it, 3s so far; k••• is next if needed`，成功後顯示 `↪ Stayed on d••• after a lost connection · the retry worked; cache kept` |
| 沒有回應 | 在同一個帳號上重試一次 | 等待期間顯示 `! no answer for 45s`，接著是 `! d••• hung for 2m 15s · retrying it, 40s so far; k••• is next if needed` |
| 帶狀態碼的失敗（HTTP 529、503、速率限制） | proxy 讓那個帳號冷卻。其他帳號成功回應後，session 才換到該帳號 | `↪ Switched d••• → k••• · d••• returned HTTP 529` |
| 重試也失敗 | 其他帳號成功回應後，session 才換到該帳號。若重試沒有回應，可能要等你送出下一則訊息才會換 | `↪ Switched d••• → k••• · d••• hung for 2m 15s; the retry got no answer`，等 proxy 再次提供 d••• 時附上 `switch back`；或先顯示 `! d••• got no answer · moves to k••• (3% used) on the next turn` |
| 帳號一直失敗 | 帳號會暫停使用。若 proxy 提供另一個未暫停且能服務該模型的帳號，原本的 session 會在下一輪換過去。 | `! d••• resting after 2 failures · moves to k••• (3% used) on the next turn`；Account 卡片顯示 `resting, back in 4m` |

> [!NOTE]
> **所有帳號都暫停時，新 session 仍可能選到暫停中的帳號。** 無論用哪種方式連線，Quota Pilot 都會優先選擇未暫停且能服務該模型的帳號。帳號暫停不代表額度用完。詳見[各用戶端的測試結果](stop-proof.md)。
>
> 遇到 HTTP 錯誤、登入失敗、額度、模型或請求本身的錯誤時，Quota Pilot 不會要求用原帳號重試。已暫停的帳號和 Codex 的 session 也一樣。proxy 或用戶端仍可能自行重試。若失敗時沒有狀態碼，且請求在一秒內結束，例如這台機器斷網，就不計入暫停次數。詳見 [proxy 和 Claude Code 的重試方式](architecture.md#upstream-behaviour-it-relies-on)。

在桌面版裡，額度列畫成卡片，跟著 app 的淺色或深色主題，顯示那個帳號自己的額度（見[不經過 proxy 時](connections.zh-TW.md#有沒有裝額度列)）：

<p align="center">
  <img src="images/desktop.png" width="720" alt="桌面版的額度列：登入的帳號和模型、5 小時與每週用量、context 和快取，以圓環卡片呈現">
</p>

下一個請求無法照原樣處理時，額度列、帳本和 [`quota-session`](clients.zh-TW.md#在終端機裡) 會說同一個原因，並附上何時能再試，或要等什麼改變。三者都不會說請求被擋下：請求仍會送到原本順序選中的帳號。

| 原因 | 額度列和 `quota-session` |
| --- | --- |
| 請求太頻繁，proxy 暫停所有帳號 | `Quota Pilot · too many requests · try again in about 1 min; the quota is not used up` |
| proxy 自己的冷卻暫停所有帳號 | `Quota Pilot · the proxy holds back opus-5-5 on every account · wait for its cooldown to end, in about 3 min` |
| 沒有帳號能用這個模型 | `Quota Pilot · no account can serve fable-5-2 · pick another model` |
| 選中的帳號無法使用，也不知道何時有帳號能用 | `Quota Pilot · not known yet when to try again · wait until an account succeeds once or a reading updates` |
| 所有帳號都暫停 | 額度列不顯示：沿用原本的帳號順序，如上方說明。`quota-session` 顯示 `keeps the original account order, so it may still pick a resting account` |
