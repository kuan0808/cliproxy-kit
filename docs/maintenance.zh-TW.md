# 更新、移除與疑難排解

[README](../README.zh-TW.md) · [English](maintenance.md)

[它改了什麼](#它改了什麼) · [更新與移除](#更新與移除) · [疑難排解](#疑難排解) · [隱私與安全](#隱私與安全)

## 它改了什麼

| 位置 | 內容 | 還原方式 |
| --- | --- | --- |
| CLIProxyAPI 的 `config.yaml` | 開啟 `plugins:`、加入商店，以及 quota-pilot 的設定 | 刪掉這些設定。 |
| proxy 使用者的 `~/.cache/cliproxy-kit/` | `state.json`、`usage/YYYY-MM.jsonl` 和 `usage/sessions.json`（權限 0600；client key 只存雜湊） | 刪掉這個資料夾。 |
| 每台跑 Claude Code 的 `~/.claude/settings.json` | [步驟 3](../README.zh-TW.md#快速開始) 的 `env` 設定，以及 `extraKnownMarketplaces` 底下的 `cliproxy-kit` | 從 `env` 拿掉 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_PROMPT_CACHE_TTL`、`ENABLE_TOOL_SEARCH` 和 `ENABLE_CLAUDEAI_MCP_SERVERS`，再從 `extraKnownMarketplaces` 拿掉 `cliproxy-kit`。`settings.json.bak-<時間>` 是某一次執行腳本前的檔案：放回去也會撤銷之後的所有變更。 |
| Claude Code 的外掛 | `cliproxy-kit` marketplace 和 `quota-band` | `claude plugin uninstall quota-band@cliproxy-kit`，再執行 `claude plugin marketplace remove cliproxy-kit` |
| 額度列那台的 `~/.cache/cliproxy-kit/handoff/` | 交接寫的筆記 | 刪掉這個資料夾。 |
| `~/.codex/config.toml`（選用） | [Codex 的 model provider](connections.zh-TW.md)、quota-pilot 0.2.x 的 hook，以及[狀態列的服務](clients.zh-TW.md#在-codex-的狀態列) | 刪掉這些設定；狀態列的服務用 `setup remove --codex` 移除。 |
| `~/.local/share/cliproxy-kit/quota-session/`（選用） | [終端機指令](clients.zh-TW.md#在終端機裡)：使用中的版本和上一個版本 | `setup remove` |
| `~/.local/bin/quota-session`（選用） | 指向使用中版本的連結 | `setup remove --link` |
| `~/.cache/cliproxy-kit/session-switched`（選用） | `quota-session switch` 會更新的空檔案，讓 Codex 狀態列重新讀取 session | 刪掉這個檔案。 |
| `~/.local/bin/quota-pool`（選用） | [給 agent 用的指令](clients.zh-TW.md#給-agent-用) | 刪掉這個檔案。 |
| 額度提前重置後，CLIProxyAPI 對那個帳號的冷卻 | quota-pilot 用可比較的讀數確認提前重置後，會解除一次 | 不用還原：proxy 在那個帳號下次被拒絕時會再設冷卻。 |
| agent 的 skill 資料夾（選用） | `quota-pool` skill | `npx skills remove quota-pool -g` |

## 更新與移除

- **更新：** 面板的插件商店會提供 quota-pilot 的新版本，商店一裝好，proxy 就改跑新版，不必重新啟動。手動用同一個檔名蓋掉舊的程式庫，要等 proxy 重新啟動才會跑新版，重新啟動會中斷所有正在經過它的請求。額度列用 `claude plugin update quota-band@cliproxy-kit` 更新，或在 `/plugin` 的 **Marketplaces** 開啟自動更新；執行中的 session 用 `/reload-plugins` 載入新版。從 0.1.19 升到 0.1.20 只要更新額度列，proxy 外掛的行為沒有變更。`quota-pool` 和它的 skill 只要再跑一次那兩行安裝指令就會更新，`quota-session` 則是再跑一次[它的安裝指令](clients.zh-TW.md#在終端機裡)。
- **從 0.4.1 升到 0.5.0：** 在你自己改用 policy 之前，仍會沿用舊版路由規則。
  1. 先確認正在執行的 CLIProxyAPI 版本：面板會顯示，Homebrew 則會列出所有已安裝的版本。8.0.66 或更新的版本不必更新或重新啟動，最低支援版本仍是 8.0.66。接著到面板的插件商店更新 quota-pilot；商店會直接載入，不必重新啟動。
  2. 更新額度列：`claude plugin update quota-band@cliproxy-kit`，再執行 `/reload-plugins`。
  3. 選用：再跑一次 `quota-pool` 的兩行安裝指令，並安裝 [`quota-session`](clients.zh-TW.md#在終端機裡)。
  - **新功能：** 頁面的**設定**檢視可以預覽 policy 並匯出，也能照檔案原樣備份；它不會儲存，因為還沒有任何 CLIProxyAPI 證明過有保護的儲存（見疑難排解的「只能匯出」）。policy v1 新增帳號順序和每個模型各自的替代清單。帳本會寫出可能分到的帳號和原因。另有 `quota-pool --schema-version 2` 和 `--session`、`quota-session` 和 Codex 狀態列，以及 Gemini 用量。[各功能的支援範圍](architecture.md#what-this-release-runs-where)列出哪些已檢查、哪些還不能用：新的跨供應商路由、提醒、所有帳號都在暫停時擋下新 session，以及直接儲存。
  - **Claude 額外用量。** 在「設定」草擬[付費規則](architecture.md#payer-rules)。兩項權限預設都關閉。手動規則可讓已驗證的 session 擁有者在額度列按「優先使用」，只適用於下一輪。方案內額度用完後，Claude 可能會收費。
  - **舊版路由規則：** 保留那四個設定時，帳號順序、替代模型、面板欄位、額度列的提示、切換選單和 `back` 都和以前一樣。面板側欄的說明多列出第四個檢視。額度列依 remote 認出的 repo，在用量頁改用 remote 的名稱顯示，所以工具放在以雜湊命名的資料夾裡的副本，也會顯示成那個 repo。
  - **讀數與路由限制。** 帳本分開列出不同長度的時段和讀數狀態。共用額度的登入可共用查詢。用量依實際服務的供應商計算，讀數無法比較時，預測不提供日期。外掛不再讀取本機 Claude Code 的對話檔案。沒有回報專案的 session，用量頁會列在「沒有回報專案」。Google 產品只記錄用量，先前存下的 Google 路由也不會執行。
  - **為什麼是 0.5.0：** 改用 policy v1 後多了一個條件。同供應商的第一則訊息要自動換模型，需要 proxy 從 client key 推得的呼叫端範圍；只用 session 標頭指名 session 的請求，例如經過不要求 key 的 proxy，會拿到它要求的模型。只升級不會改變 0.4.1 的行為。
  - **改用 policy 後要還原**，請用「匯出目前設定（備份）」放回原本的舊設定，並在同一次編輯移除 `policy`；仍在 0.5.0 時確認快照的 `policy.mode` 是 `legacy`、沒有 `ignored_fields`，面板也列出四個欄位。若原本兩種格式都沒有，模式應為 `unconfigured`。再照[快速開始](../README.zh-TW.md#快速開始)的「手動安裝」從 [0.4.1 的 release](https://github.com/kuan0808/cliproxy-kit/releases/tag/v0.4.1) 安裝 quota-pilot，這一步要重新啟動 CLIProxyAPI，會中斷所有正在經過它的請求。0.5.0 的額度列、`quota-pool` 和 `quota-session` 搭配它仍可使用（`quota-session` 只列出帳號，不能切換）；`setup rollback` 或 `setup remove` 可以還原終端機指令。升降級都會保留用量紀錄和已儲存的一般帳號綁定。額外用量規則建立的綁定和 v1 自動路由只存在記憶體裡。0.4.1 最後儲存過的 session，再次更新後對 `quota-session` 和 `--session` 會一直是 `unattributed`：開新的 session 才讀得到。
  - **0.4.1 遇到只剩 `policy` 的設定檔時** 會忽略它，改用自己的預設值：沒有替代模型、每 10 分鐘讀一次、門檻 25%。做同樣的編輯即可；proxy 重新載入 `config.yaml` 後，0.4.1 就會採用這四個設定。不要同時保留兩種格式：下次更新會改跑 policy，忽略這四個設定。
- **升到 0.4.1** 後，只有 MagicDNS 查得到的裝置名稱也會顯示在用量頁。到插件商店更新 quota-pilot 即可。CLIProxyAPI 8.0.69 和 8.1.23 都能用同一個程式庫。額度列沒有變更。
- **升到 0.4.0：** 頁面更簡潔，用量可以拆開任何一個時段。到插件商店更新 quota-pilot；額度列沒有變更。
  - **新功能：** 用量把 5 小時時段、這一週和每個模型自己的一週各做成一張卡片；點一張就把它依專案和 session 拆開。**每週 Fable** 拆的是 Fable 自己的一週；Fable 第一次讀數之前已經用掉的部分是一列 `首次讀數前已用`。帳本把每個供應商的帳號在每個時段加總，點用完時間那一行就會在預測裡打開那個時段。頁面會記住供應商、時段和用量的期間，下次打開時沿用。
  - **改名：** 標題 `用量帳本` 改成 `Quota Pilot`；用量的 `本週額度` 改成 `目前時段`；預測的 `所有模型` 改成 `每週`，`詳細資訊` 改成 `細節`；帳本的搜尋改成 `搜尋帳號`。頁面的中文用詞和這份 README 一致：外掛、額度、帳號、時段、session、用完。
  - **移除：** 用量的大數字和圖例，由時段卡片取代；`5 小時視窗` 這個範圍，改成 5 小時卡片；用量表格的帳號欄，移到 session 的細節裡。
  - **還原方式：** 從 release 手動安裝 quota-pilot 0.3.0（[步驟 1](../README.zh-TW.md#快速開始)）。
- **升到 0.3.0：** 到插件商店更新 quota-pilot，同時用 `claude plugin update quota-band@cliproxy-kit` 更新額度列。
  - **移除：** 等待中的那一輪上的 `switch to k•••`；`/hold-cold`、`/keep-warm`、它們在 `/config` 的設定和 `QUOTA_BAND_UNATTENDED`；`cross_provider: auto`；以及 Codex hook。還寫著這些的設定照樣能載入，只是會被忽略。請從 `~/.codex/config.toml` 刪掉那兩個 Codex hook：它們現在會以代碼 22 結束。
  - **預設行為的改變：** 連線中斷、逾時或沒有回應時，立刻重試一次；帶狀態碼的失敗之後，[換帳號](band.zh-TW.md#帳號失敗時)不再等 proxy 的冷卻結束。沒有狀態碼、一秒內就結束的失敗不再讓帳號暫停。沒有任何帳號提供的 fallback 目標不會執行，額度列和頁面都會說明。
  - **新增：** proxy 因為略過某個帳號而換帳號時，會說是在哪一次拒絕之後；額度列有 `gpt-6.3-astra`、`gpt-6.2-astra` 和 `gpt-6.2-sol` 的價格；quota-pilot 在 CLIProxyAPI 8.1.23 上驗證過。
  - **還原：** 從 0.2.5 的 release 手動安裝 quota-pilot（[步驟 1](../README.zh-TW.md#快速開始)）。這個額度列可以搭配它使用，只是少了上面移除的功能。
- **升到 0.2.5：** 預測的圖更簡潔：一條合計的線，往後用虛線，用完的地方一個點加一行字，速度在上方寫成一行。每個帳號的線、每個帳號都滿的位置和各種標記，改放到每張卡片的**詳細資訊**開關後面。到插件商店更新 quota-pilot；額度列沒有變更。
- **升到 0.2.4：** 頁面多了第三個檢視[預測](panel.zh-TW.md#在管理面板裡)：每個供應商的每週額度隨時間的剩餘、消耗得多快、什麼時候用完，帳本也會在每個供應商底下寫出用完的時間。到插件商店更新 quota-pilot；額度列沒有變更。
- **升到 0.2.3：** 到插件商店更新 quota-pilot，再用 `claude plugin update quota-band@cliproxy-kit` 更新額度列。這個版本開始支援[額度提前重置後解除冷卻](architecture.md#the-proxys-cooldown-after-a-reset-in-place)。閒置一段時間後，新 session 會優先分到還有額度的帳號。讀取 proxy 失敗時在額度列按下的切換，會跟著下一次讀取送出，不會遺失。頁面上的外掛錯誤會顯示發生時間，失敗的那項操作恢復後就消失。`scripts/install-plugin.sh` 重新啟動 proxy 前會先問（`--yes` 不問），腳本也不會再透過 `http_proxy` 把 key 送往本機 proxy。
- **升到 0.2.2：** 經 proxy 的 Claude Code 2.1.328 session 會再顯示專案：到插件商店更新 quota-pilot。額度列沒有變更。
- **升到 0.2.1：** agent 可以用 [`quota-pool`](clients.zh-TW.md#給-agent-用) 讀取所有帳號加起來的額度：先到插件商店更新 quota-pilot，再安裝指令和 skill。額度列和頁面都沒有變更。
- **升到 0.2.0：** quota-pilot 需要 CLIProxyAPI 8.0.66 以上。先更新並重新啟動 proxy，再更新 quota-pilot：現在跑的 quota-pilot 在新版 proxy 上照常運作，重試也一樣；新版 quota-pilot 則不會在 CLIProxyAPI 8.0.48 以前的版本載入。
- **從 0.1.16 升級：** 失敗的請求會先在 session 原本的帳號上重試，一直失敗的帳號會暫停使用，每次切換都會說明原因。額度列和 quota-pilot 請一起更新，額度列的文字兩邊都要新版：舊版額度列會把新版外掛的每次切換都寫成 `was unavailable`，新版額度列則把舊版外掛做的切換寫成 `reason not recorded`。
- **從 0.1.6 升級：** 額度列改成全部走網路，用 Claude Code 本來就在用的 key，所以 `band_tokens` 不再讀取，可以從 `config.yaml` 刪掉。session、專案和記住的資料夾會自動移進 `usage/sessions.json`。
- **移除：** 在面板的**插件**頁面刪除 Quota Pilot，用 `claude plugin uninstall quota-band@cliproxy-kit` 移除額度列，用 `rm ~/.local/bin/quota-pool` 和 `npx skills remove quota-pool -g` 移除給 agent 用的指令，用 `"${XDG_DATA_HOME:-$HOME/.local/share}/cliproxy-kit/quota-session/current/setup" remove` 移除終端機指令和它的狀態列，其餘照[它改了什麼](#它改了什麼)還原。

## 疑難排解

| 你看到 | 這樣處理 |
| --- | --- |
| 降回 0.4.1 後，用完的模型不再換成替代模型，面板上的四個值也不見了 | 0.4.1 會忽略 `policy`。用備份放回四個設定，並在同一次編輯移除 `policy`（見[更新與移除](#更新與移除)）。 |
| 設定分頁顯示「只能匯出」 | 還沒有任何 CLIProxyAPI 證明過儲存時會在寫入當下核對檔案、而且之後會套用。請用「匯出草稿」編輯 `config.yaml`，或繼續在面板的**插件**頁面編輯四個設定。 |
| 從商店安裝失敗 | 面板只等 30 秒，從 GitHub 下載太慢就會失敗：改用手動安裝（[步驟 1](../README.zh-TW.md#快速開始)）。 |
| 桌面版的額度列還沒有額度 | 桌面版的 session 在第一則回覆時才回報額度。 |
| 插件底下沒有 quota-pilot | 重新整理面板，並確認 `plugins.enabled: true`。 |
| 你請供應商重置額度後，proxy 仍拒絕那個帳號（`All credentials for model … are cooling down`） | 閒置後先按**重新整理**讀取目前額度。若用量查詢顯示用量下降，等一分鐘再按一次，讀數吻合且符合[重置時間條件](architecture.md#the-proxys-cooldown-after-a-reset-in-place)時就能提前確認。若是從回應標頭讀到用量下降，則等五分鐘讓帳本自動判定。檢查讀取是否失敗，以及方案或時段是否改變。同一時段較早的有效讀數仍可用來比對最高用量。 |
| proxy 的 log 寫著 `plugin schema version 10 is not supported` | CLIProxyAPI 8.0.48 以前的版本不會載入這個 quota-pilot：把 CLIProxyAPI 更新到 8.0.66 以上，再重新啟動。 |
| 額度列說這把 key 送出請求後才有額度資料 | 送出一個 prompt：proxy 最近一週還沒接受過這把 key 的請求。 |
| Mac 很忙時，頁面或額度列變慢 | Homebrew 把 proxy 當成低優先的服務執行。在 `~/Library/LaunchAgents/sh.brew.cliproxyapi.plist` 加上 `ProcessType` `Interactive`（`plutil -replace ProcessType -string Interactive <檔案>`），再用 `launchctl bootout gui/$(id -u)/sh.brew.cliproxyapi` 和 `launchctl bootstrap gui/$(id -u) <檔案>` 重新載入。`brew services restart` 會重寫這個檔案。 |
| 用量頁看不到 Codex 的 session | Codex 還沒經過 proxy（見 [Codex 設定](connections.zh-TW.md)）。 |
| 打開**細節**時，預測的線在夜裡變淡、變成虛線 | 那段時間沒有讀數：15 分鐘沒有請求，輪詢就會暫停，線會沿用每個帳號上一次的讀數，直到下一次讀取。不用處理。 |
| Codex 說 hook 以代碼 7 或 22 結束 | quota-pilot 0.3.0 沒有 Codex hook 了：從 `~/.codex/config.toml` 刪掉那兩個 hook。 |
| 帳號沒有 5 小時時段 | 按**重新整理**並檢查是否讀取失敗。帳本明確標示沒有限制時，才表示方案沒有這項限制。否則可能還沒讀到。詳見[額度方塊](band.zh-TW.md#在-claude-code-裡)和[額度讀取規則](architecture.md#reading-quota)。 |
| 額度列沒有 `Weekly Fable` 這一格 | 從 0.1.19 起，經過 proxy 的 Claude 帳號沒有 5 小時限制時，所有模型都會在空出的位置顯示 Fable，不受哪個額度剩得較少影響。有 5 小時限制的方案維持原本兩格，模型自己的每週額度只有剩得比整週少時才會顯示。Codex 帳號與直接登入 Claude 的 session 都沒有獨立的 Fable 格；Claude Code 不會回報直接登入帳號的 Fable 額度。 |
| Fable 的每週額度用完時，用 Fable 的 session 就停住 | 使用[舊版設定](configuration.zh-TW.md#設定)時，在 `fallback_map` 加上 `claude-fable: claude-opus-5-5`，並在 proxy 的設定裡把 `upstream.claude.model-level-cooling` 設為 `true`，避免 Fable 拒絕請求後，同一個帳號的其他模型也無法使用。使用 v1 時，若既有路由已暫停，先按 `back` 解除路由，再在 `policy.fallback_map` 加上 `'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]`。 |
| 用量的 `每週 Fable` 大多是 `首次讀數前已用` | quota-pilot 從 0.2.3 起才記錄 Fable 的讀數。帳號第一次讀到 Fable 額度時已經用掉的部分，沒辦法依專案或 session 拆開；它會一直是一列，那幾天也一直畫斜線，直到那個帳號的 Fable 週額度重置。不用處理。 |
| 帳本裡沒有 `每週 Fable` 的量表 | 按 **重新整理**，確認是否有讀取失敗。供應商下方若列出 Fable 沒有獨立額度，表示畫面中的帳號回報沒有另設 Fable 額度，Fable 用的是整週額度。沒有這段說明時，也可能是還沒讀到額度。詳見[額度讀取規則](architecture.md#reading-quota)。 |
| 額度列顯示 `Switched d••• → k••• · reason not recorded` | quota-pilot 比額度列舊，不會記錄 session 換帳號的原因：到面板的插件商店更新它。 |
| fallback 規則寫著 `no account serves it` | 沒有任何啟用中的帳號登記了目標模型：登入方案有提供它的帳號，或改掉這條規則。`not checked` 表示 proxy 還沒列出帳號的模型，或有帳號一個模型也沒列。 |
| 這台機器斷網後，session 被換離原本的帳號 | quota-pilot 0.2.x 會因沒有狀態碼的失敗讓帳號暫停；0.3.0 不再計入一秒內就結束的這種失敗。請更新 quota-pilot。 |
| Claude Code 顯示 `API error · Retrying`，附上 `quota-pilot: … retrying it now` | quota-pilot 讓請求留在 session 原本的帳號重試一次，保住 prompt 快取。重試有回應後這一輪就在原帳號繼續，失敗就由它寫的那個帳號接手。 |
| 額度列顯示 `retrying it, 2m so far` | 重試也卡住了。按 Esc 再送一次，session 就會換帳號。 |
| 額度列說 `got no answer · moves to k••• on the next turn` | 沒有回應之後的重試也沒有回應；你的下一則訊息會送到 k•••。不用做什麼。 |
| 請求卡住好幾分鐘 | 經過 proxy 時，Claude Code 沒有等待第一個位元組的上限，只有請求逾時 `API_TIMEOUT_MS`（預設 600 秒）。設短一點能更早結束卡住的請求，但也會切掉大型冷啟動 prompt 比較慢的第一個回覆。按 Esc 再送一次會換帳號。 |
| 連線中斷後，Claude Code 顯示 `API error · Retrying` 與 `503 auth_unavailable: quota-pilot: …`，而不是一個比較久的請求 | CLIProxyAPI 8.0.49 到 8.0.65 會直接結束 quota-pilot 留著要重試的請求，所以每次重試都由 Claude Code 自己送：把 CLIProxyAPI 更新到 8.0.66 以上。設成 `request-retry: 0` 時，proxy 完全不會跑重試輪次。 |
| Account 卡片顯示 `resting, back in 4m` | 不用處理。帳號會在顯示的時間恢復，若先成功處理請求就會提早恢復。詳見 [session 何時換帳號](band.zh-TW.md#帳號失敗時)。 |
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
| 每個 verdict 都是 `unmeasured`，原因是 `inventory` 或 `registry` | 一分鐘後再查。若啟用中的帳號顯示 `registered_models: 0`，請替它註冊模型或停用該帳號。否則請依[額度池的判斷規則](architecture.md#the-pool)核對 proxy 的帳號清單和模型註冊資料。 |
| verdict 是 `unmeasured`，原因是 `name_not_registered` | 沒有帳號註冊這個名稱：改用 proxy 列給 client 的名稱，不加帳號的前綴。 |
| verdict 是 `unmeasured`，原因是 `unread` | 讀到的帳號都低於門檻，而且有計入的帳號未讀到，或沒有帳號計入。查看 `rows` 裡的 `counts`、`why_not`，以及每個帳號的 `read_failure` 和 `windows` 裡的 `read_at`、`stale`。尚未確認的讀數見[每週額度規則](architecture.md#the-pool)；頁面上的**重新整理**會重試到期的 Claude 和 Codex 額度讀取。 |

## 隱私與安全

- **單一擁有者。** proxy 的每一把 client key 都視為可信。proxy 接受過某把 key 的請求後，這把 key 就能讀到所有帳號的額度（遮蔽過的名稱，不含 email 或路徑）和每個 Codex 帳號的點數餘額。session 的第一筆成功請求決定哪把 key 能用[額度列](architecture.md#management-routes-and-the-page)替它命名、切換帳號。其他 key 送出同一個 session ID 時，會用它自己指定的模型，不會套用擁有者的路由。外掛只在記憶體裡記住這個對應，所以重新啟動後，要等擁有者下一輪成功，[才會再次生效](route-identity.md#compatibility-boundary)。不同的 key 仍請勿共用同一個 Claude session ID。只把 key 給你願意讓他看到用量和 Codex 點數餘額的人；從 proxy 移除的 key 最多還能讀這兩樣一週。不要求 key 的 proxy，只要最近一週服務過不帶 key 的請求，任何連得到它位址的人都能讀到同樣的內容；開啟 key 之後，直到它第一次收到帶 key 的請求為止也是如此。透過 [`quota-pool`](clients.zh-TW.md#給-agent-用)，key 還能讀到每個帳號註冊了幾個模型、[額度讀取失敗或逾時的資訊](architecture.md#the-pool)、quota-pilot 不讀取的帳號屬於哪些供應商，以及外掛的版本；schema 2 還會讀到每個帳號的所有時段，以及新 session 最可能分到哪個帳號和原因。key 也能讓 quota-pilot 提早讀取帳號額度，最多每分鐘一次。加上 `--session` 時，key 只能讀一個 session，而且必須是它自己有一輪主要對話成功、沒有其他 key 被服務過的 session。
- **留在本機。** 狀態和用量檔案放在 proxy 使用者的 `~/.cache/cliproxy-kit/`（權限 0600），client key 只存雜湊。除了轉送的請求，外掛只會用帳號既有的 token 呼叫供應商自己的用量和帳號資料端點，以及查詢裝置名稱的 DNS。
- **Client 的檔案。** 它不讀 Claude Code 或 Codex 的檔案。標題和專案來自請求、額度列，以及你要求時的 `quota-session`，存在 `usage/sessions.json`，和 token 記錄分開。
- **額度列送出的內容。** 額度列每 10 秒向 `ANTHROPIC_BASE_URL` 讀取快照，帶著 Claude Code 用的 client key、session 的 id 和模型。要等這個位址回過 quota-pilot 的快照，它才會再附上 session 的標題、開始時的資料夾，以及 repository 的根目錄和 remote（放在 header 裡，不會進 proxy 的請求記錄），也才會讀你這台裝置上的對話記錄來找標題。不是 quota-pilot 的 gateway 永遠收不到這些資料。[讀取期限與連線上限](architecture.md#quota-band)會限制沒有回應時的等待時間。
- **都在金鑰後面。** 頁面本身不含任何資料，一切都經過 management 路由讀取，需要 management key。額度列和 `quota-pool` 的路由需要 proxy 接受過的 client key。腳本和本文件裡的指令把 key 送往 `127.0.0.1` 或 `localhost` 的 proxy 時一律直連，不經過 `http_proxy` 或 `ALL_PROXY`，也不讀 `.curlrc`。
