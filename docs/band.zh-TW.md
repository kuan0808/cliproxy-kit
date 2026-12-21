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

![沒有 5 小時限制的 Claude 帳號顯示每週 Fable 額度](images/zh-TW/fable.png)

| 按鈕 | 作用 |
| --- | --- |
| `switch` | 換帳號，或先選供應商，再選模型。 |
| 「優先使用」或 `Prefer` | 有[手動付費規則](architecture.md#manual-extra-usage)時，只在下一輪標準模式的主對話優先使用指定帳號。Claude 可能會收取額外用量費用。按下按鈕不會送出請求或切換帳號，選擇會在 10 分鐘後失效。 |
| 「使用 <model>」、「沿用目前模型」或 `Use <model>`、`Keep current model` | 模型額度用完時出現在[詢問](#換供應商)中：之後改用該 Codex 模型，或這次額度用完期間沿用目前模型。 |
| 「換回原模型」或 `back` | 在兩輪之間結束目前的路由。如果原模型的額度還沒恢復，下一輪主對話可能自動改用同一家供應商的替代模型。 |
| `hand off` | context 超過 60%、下一輪會冷啟動，或切換會造成冷啟動時，出現在上方那一列。Claude 寫一份交接筆記（目標、已完成、未完成、修改內容、注意事項、下一步，或[你自己定的段落](configuration.zh-TW.md#自訂交接筆記)），清空對話，新的對話從筆記開始。輸入 `/handoff [訊息]` 隨時都能交接，訊息會接在筆記後面。 |
| `quota` | 顯示各帳號的 5 小時與每週額度，以及額度列的設定。方案沒有的限制會標示 `no such limit`。輸入 `/quota` 也一樣。直接登入 Claude 的 session 在同一個位置是 `settings`。 |
| `more` / `less` | 在換輪之前固定顯示方塊或一行（桌面版是 **Expand** / **Collapse**）。 |

**辨識這個用戶端。** 成功完成一輪 Claude 對話後，在「Switch」選擇「辨識這個用戶端」，就能到[設定](configuration.zh-TW.md#claude-額外用量)比對代號。還沒有規則也可以。多個用戶端共用對話時，無法確認唯一的擁有者。

**優先使用。** 可用帳號的方案額度都已用完，且已驗證的用戶端獲得同一帳號對這一輪所有模型的授權時，兩輪之間會出現「優先使用」。選擇時仍會確認實際候選帳號和標準模式。等待時可按「取消單次指定」。proxy 拒絕時會顯示「未套用」和原因；「尚未確認」表示沒有收到相符的回條。[`quota-session show` 和 `watch`](clients.zh-TW.md#在終端機裡) 會顯示相同結果。按「OK」只會隱藏額度列的結果。單次指定支援英文、繁體中文、簡體中文和俄文。

**冷啟動之前。** 下一輪會冷啟動時，上方那一列會說要重寫多少、花多少，附上 `hand off` 和 `ok`。每次回覆後，額度列會先確認路由再記錄快取，避免自動 fallback 或換回原模型時，因為舊的額度資料而被當成冷啟動提醒。

### 額度偏低

開啟[額度偏低提醒](configuration.zh-TW.md#額度偏低提醒)後，額度列會顯示限制額度的時段、剩餘百分比和上次讀取時間。按「知道了」只會隱藏這次提醒，不會送出指令。額度列會優先顯示更緊急的警示。提醒依語系顯示英文或繁體中文。

### 換供應商

能使用原模型的帳號都用完額度時，額度列會依[替代順序](configuration.zh-TW.md#policy)詢問是否改用第一個符合條件的 Codex 模型。選擇前請確認供應商和模型名稱。

1. 按「使用」就會確認切換。之後每一輪都會將完整對話紀錄和工具資料送到該 Codex 模型，包含產生標題和子代理程式的請求。快取可能要重建。
2. 按「沿用目前模型」，這次額度用完期間就不會再問。更新額度或重開額度列都會保留選擇。選項過期後需要重新確認。
3. 按「換回原模型」即可結束路線。關閉跨供應商切換時也能換回。

選項過期或路線結束時，額度列會顯示原因，按「知道了」才會隱藏。路線不再符合條件時會自動結束，例如換了模型、額度恢復或替代順序變更，下一輪就會送到原本的模型。proxy 無法驗證這段對話屬於你時，額度列不會詢問，只會在顯示模型何時恢復的那一列補充說明不提供切換。

額度列不會讓請求等待，也不會重送上一輪。Quota Pilot 會估算對話長度，無法保證每個工具都能沿用。

即使還有額度或沒設定替代順序，也能用 **Switch** 選單。每家供應商最多列出 3 個模型，每個系列只列最新的模型。目前使用的模型無法重選。更新失敗時會沿用上次的清單。只有從選單切換時，快取還熱著且對話長度達到 `confirmColdAbove` 門檻，才會再詢問。選擇 `hand off first` 後，額度列會等 proxy 收到新 session 的請求，再為新 session 送出切換指令。取消不會送出對話。

## 帳號失敗時

Claude Code 遇到連線中斷、逾時或沒有回應，且沒收到 HTTP 狀態碼時，Quota Pilot 會要求立刻用原帳號重試一次，保住 prompt 快取。若 session 換了帳號，額度列會說明原因。一直失敗的帳號會暫停使用。預設值不用設定。若使用[選用的 policy](configuration.zh-TW.md#policy)，`recovery` 可以縮短重試期限或關閉重試，也可以調整暫停時間；修改不會影響已經在進行的重試或暫停。詳見[失敗處理規則](architecture.md#when-an-account-fails)。

續接 Claude 訊息執行緒時，proxy 可能還沒試過其他帳號就回傳錯誤。Claude Code 可以不帶原執行緒重送這一輪。詳見[重送規則](architecture.md#when-an-account-fails)和[各版本 proxy 的重試方式](route-identity.md#support-floor-control)。

| 情況 | 會發生什麼 | 額度列顯示 |
| --- | --- | --- |
| 連線中斷或逾時 | 立刻在同一個帳號上重試一次 | `! d••• lost its connection · retrying it, 3s so far · may try k••• next`，成功後顯示 `↪ Stayed on d••• after a lost connection · Retry succeeded; cache kept` |
| 沒有回應 | 在同一個帳號上重試一次 | 等待期間顯示 `! no answer for 45s`，接著是 `! d••• hung for 2m 15s · retrying it, 40s so far · may try k••• next` |
| 帶狀態碼的失敗（HTTP 529、503、速率限制） | proxy 讓那個帳號冷卻。其他帳號成功回應後，session 才換到該帳號 | `↪ Switched d••• → k••• · d••• was busy` |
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
| 所有帳號都暫停 | `All accounts resting. Earliest retry 14:20. Starting now may still use a resting account.` |
| 帳號因兩種以上原因無法使用 | `No account free now: 1 resting, 1 on proxy cooldown, 1 used up. Earliest retry 14:20. Starting now may still use a resting account.` |
| 請求頻率受限 | `Rate limited. Earliest retry 14:20.` |
| Proxy 冷卻 | `Proxy cooldown. Earliest retry 14:20.` |
| 沒有帳號提供這個模型 | `Model unavailable. Choose another model.` |
| 額度用完，重置時間未知 | `Quota used up. Reset time unknown. Check again later.` |

請求頻率受限無法判斷剩餘額度。開始新對話前，可在帳本選模型查詢，這不會送出模型請求。
