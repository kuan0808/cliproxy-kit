# 更新、移除與疑難排解

[README](../README.zh-TW.md) · [English](maintenance.md)

[它改了什麼](#它改了什麼) · [更新與移除](#更新與移除) · [疑難排解](#疑難排解) · [隱私與安全](#隱私與安全)

## 它改了什麼

| 位置 | 內容 | 還原方式 |
| --- | --- | --- |
| CLIProxyAPI 的 `config.yaml` | 開啟 `plugins:`、加入商店，以及 quota-pilot 的設定 | 刪掉這些設定。 |
| proxy 使用者的 `~/.cache/cliproxy-kit/` | `state.json`、`usage/YYYY-MM.jsonl` 和 `usage/sessions.json`，第一個和最後一個旁邊各有一個 `.changes` 檔。詳見[檔案權限與金鑰儲存方式](#隱私與安全)。 | 刪掉這個資料夾。 |
| 每台跑 Claude Code 的 `~/.claude/settings.json` | [步驟 3](../README.zh-TW.md#快速開始) 的 `env` 設定，以及 `extraKnownMarketplaces` 底下的 `cliproxy-kit` | 從 `env` 拿掉 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_PROMPT_CACHE_TTL`、`ENABLE_TOOL_SEARCH` 和 `ENABLE_CLAUDEAI_MCP_SERVERS`，再從 `extraKnownMarketplaces` 拿掉 `cliproxy-kit`。`settings.json.bak-<時間>` 是某一次執行腳本前的檔案：放回去也會撤銷之後的所有變更。 |
| Claude Code 的外掛 | `cliproxy-kit` marketplace 和 `quota-band` | `claude plugin uninstall quota-band@cliproxy-kit`，再執行 `claude plugin marketplace remove cliproxy-kit` |
| 額度列那台的 `~/.cache/cliproxy-kit/handoff/` | 交接寫的筆記 | 刪掉這個資料夾。 |
| `~/.codex/config.toml`（選用） | [Codex 的 model provider](connections.zh-TW.md)和[狀態列的服務](clients.zh-TW.md#在-codex-的狀態列) | 刪掉這些設定；狀態列的服務用 `setup remove --codex` 移除。 |
| `~/.local/share/cliproxy-kit/quota-session/`（選用） | [終端機指令](clients.zh-TW.md#在終端機裡)：使用中的版本和上一個版本 | `setup remove` |
| `~/.local/bin/quota-session`（選用） | 指向使用中版本的連結；Windows 上是啟動它的 `quota-session.cmd` | `setup remove --link` |
| `~/.cache/cliproxy-kit/session-switched`（選用） | `quota-session switch` 會更新的空檔案，讓 Codex 狀態列重新讀取對話 | 刪掉這個檔案。 |
| `~/.local/bin/quota-pool`（選用） | [給 agent 用的指令](clients.zh-TW.md#給-agent-用)；Windows 上還有 `quota-pool.cmd` | 刪掉這個檔案，Windows 上兩個都刪。 |
| 額度提前重設後，CLIProxyAPI 對那個帳號的冷卻 | quota-pilot 用可比較的讀數確認提前重設後，會解除一次 | 不用還原：proxy 在那個帳號下次被拒絕時會再設冷卻。 |
| agent 的 skill 資料夾（選用） | `quota-pool` skill | `npx skills remove quota-pool -g` |

## 更新與移除

- **更新**。在插件商店更新 Quota Pilot，不需重新啟動 proxy（退回舊版後再次更新，請看下一項）。更新額度列要依序執行 `claude plugin marketplace update cliproxy-kit` 和 `claude plugin update quota-band@cliproxy-kit`，再到開著的對話執行 `/reload-plugins`。少了第一個指令，第二個可能會說舊版已經是最新版。要更新選用工具，請重新執行 [`quota-pool` 和 skill](clients.zh-TW.md#給-agent-用) 或 [`quota-session`](clients.zh-TW.md#在終端機裡) 的安裝步驟。
- **退回舊版或再次更新。** 請先確認該版本有提供適用於 proxy 所在平台的程式庫。使用 CLIProxyAPI 8.1.5 或更早版本時，只要目前這個 proxy 行程執行過要安裝的版本，就請先重新啟動 proxy。重新啟動會中斷所有處理中的請求。若略過這一步，舊版會從被換掉的那一刻接著執行，忘掉之後各對話換過的帳號和標題，還可能覆寫這些紀錄。
- **在 macOS 或 Linux 上退回 0.4.1 或更早的版本。** 這些版本沒有 Windows 程式庫。面板的插件商店無法為已安裝的外掛選擇舊版。要請 proxy 安裝 0.4.1，請把管理金鑰放進 `KEY`，再執行下列指令。

  ```sh
  printf 'X-Management-Key: %s\n' "$KEY" | curl -q --noproxy '*' -X POST -H @- "http://127.0.0.1:8317/v0/management/plugin-store/quota-pilot/install?version=v0.4.1"
  ```

  舊版讀得到全部資料，不需再重新啟動 proxy。如果 proxy 是當掉的，舊版最多會少讀一天內對話、路線和額度讀數的變更。不論哪一種，用量紀錄都完整。舊版不會讀取更新後才有的設定：它會使用全部帳號，[先不用](configuration.zh-TW.md#使用哪些帳號)的也一樣，並沿用檔案裡留著的舊設定。你的新設定會留在檔案裡，再次更新後就恢復生效。
- 要修改規則，請打開[設定](configuration.zh-TW.md#設定)。每次修改都會立刻生效，頁面會說明結果，不需重新啟動 proxy。
- **移除：** 在面板的**插件**頁面刪除 Quota Pilot，用 `claude plugin uninstall quota-band@cliproxy-kit` 移除額度列，用 `rm ~/.local/bin/quota-pool`（Windows 上在 PowerShell 執行 `Remove-Item "$HOME\.local\bin\quota-pool", "$HOME\.local\bin\quota-pool.cmd"`）和 `npx skills remove quota-pool -g` 移除給 agent 用的指令，用 `"${XDG_DATA_HOME:-$HOME/.local/share}/cliproxy-kit/quota-session/current/setup" remove` 移除終端機指令和它的狀態列（Windows 上在 PowerShell 執行 `& "$HOME\.local\share\cliproxy-kit\quota-session\setup.cmd" remove`），其餘照[它改了什麼](#它改了什麼)還原。

## 疑難排解

| 你看到 | 這樣處理 |
| --- | --- |
| 設定遭拒 | 在檔案裡修正畫面指出的欄位，proxy 會自動重新載入。除了 Claude 額外用量規則暫停，以及[使用哪些帳號](configuration.zh-TW.md#使用哪些帳號)另有規則，其他規則會維持上次生效的設定。 |
| 其他帳號還有額度，Claude 或 Codex 卻停下來 | 那些帳號設成先不用。先不用的帳號不會被使用，沒有別的帳號可用時也一樣。請到設定打開一個帳號，或按下改用其他帳號的按鈕，或把「開著的都用完，先不用的」改成「拿來用」。詳見[使用哪些帳號](configuration.zh-TW.md#使用哪些帳號)。 |
| 新帳號一直沒有對話 | 有其他帳號先不用時，新帳號會先等你決定。請到設定打開它。 |
| 尚未確認修改是否生效 | 按**重新檢查**讀取結果，不會再次寫入。 |
| 從商店安裝失敗 | 面板只等 30 秒，從 GitHub 下載太慢就會失敗：改用[手動安裝](install.zh-TW.md#外掛)。 |
| 桌面版的額度列還沒有額度 | 桌面版的對話在第一則回覆時才回報額度。 |
| 插件底下沒有 Quota Pilot | 重新整理面板，並確認 `plugins.enabled: true`。 |
| 你請供應商重設額度後，proxy 仍拒絕那個帳號（`All credentials for model … are cooling down`） | 閒置後先按**重新整理**讀取目前額度。若用量查詢顯示用量下降，等一分鐘再按一次，讀數吻合且符合[重設時間條件](architecture.md#the-proxys-cooldown-after-a-reset-in-place)時就能提前確認。若是從回應標頭讀到用量下降，則等五分鐘讓帳本自動判定。檢查讀取是否失敗，以及方案或時段是否改變。同一時段較早的有效讀數仍可用來比對最高用量。 |
| proxy 的 log 寫著 `plugin schema version 10 is not supported` | CLIProxyAPI 8.0.48 以前的版本不會載入這個 quota-pilot：把 CLIProxyAPI 更新到 8.0.66 以上，再重新啟動。 |
| 額度列、Codex 狀態列或 `quota-session` 顯示 `先傳一則訊息，或檢查登入` | 這把金鑰的第一個請求獲接受後，就會顯示額度。傳送訊息後若仍未顯示，請檢查用戶端登入。一週沒有請求的金鑰，proxy 會視為沒用過。 |
| Mac 很忙時，頁面或額度列變慢 | Homebrew 把 proxy 當成低優先的服務執行。在 `~/Library/LaunchAgents/sh.brew.cliproxyapi.plist` 加上 `ProcessType` `Interactive`（`plutil -replace ProcessType -string Interactive <檔案>`），再用 `launchctl bootout gui/$(id -u)/sh.brew.cliproxyapi` 和 `launchctl bootstrap gui/$(id -u) <檔案>` 重新載入。`brew services restart` 會重寫這個檔案。 |
| 用量頁看不到 Codex 的對話 | Codex 還沒經過 proxy（見 [Codex 設定](connections.zh-TW.md)）。 |
| 打開**細節**時，預測的線在夜裡變淡、變成虛線 | 那段時間沒有讀數：15 分鐘沒有請求，輪詢就會暫停，線會沿用每個帳號上一次的讀數，直到下一次讀取。不用處理。 |
| 帳號沒有 5 小時時段 | 按**重新整理**並檢查是否讀取失敗。帳本明確標示沒有限制時，才表示方案沒有這項限制。否則可能還沒讀到。詳見[額度方塊](band.zh-TW.md#在-claude-code-裡)和[額度讀取規則](architecture.md#reading-quota)。 |
| Fable 的每週額度用完時，對話就停住 | [加入替代模型](configuration.zh-TW.md#替代模型)，並開啟 `upstream.claude.model-level-cooling`。只有通過驗證的主要請求才會自動換模型。 |
| 用量的 `每週 Fable` 大多是 `首次讀數前已用` | 帳號第一次讀到 Fable 額度時已經用掉的部分，沒辦法依專案或對話拆開；它會一直是一列，那幾天也一直畫斜線，直到那個帳號的 Fable 週額度重設。不用處理。 |
| 帳本裡沒有 `每週 Fable` 的量表 | 按 **重新整理**，確認是否有讀取失敗。供應商下方若列出 Fable 沒有獨立額度，表示畫面中的帳號回報沒有另設 Fable 額度，Fable 用的是整週額度。沒有這段說明時，也可能是還沒讀到額度。詳見[額度讀取規則](architecture.md#reading-quota)。 |
| 替代規則寫著 `無可用帳號` | 沒有任何啟用中的帳號登記了目標模型：登入方案有提供它的帳號，或改掉這條規則。`尚未檢查` 表示 proxy 還沒列出帳號的模型，或有帳號一個模型也沒列。 |
| Claude Code 顯示 `API error · Retrying`，附上 `quota-pilot: … retrying it now` | quota-pilot 讓請求留在對話原本的帳號重試一次，保住 prompt 快取。重試有回應後這一輪就在原帳號繼續，失敗就由它寫的那個帳號接手。 |
| 額度列顯示 `正在重試 · 2 分鐘` | 重試也卡住了。按 Esc 再送一次，對話就會換帳號。 |
| 額度列顯示 `尚未回應 · 下一輪可能使用 k•••` | 沒有回應之後的重試也沒有回應；你的下一則訊息很可能送到 k•••。不用做什麼。 |
| 請求卡住好幾分鐘 | 經過 proxy 時，Claude Code 沒有等待第一個位元組的上限，只有請求逾時 `API_TIMEOUT_MS`（預設 600 秒）。設短一點能更早結束卡住的請求，但也會切掉重建大型快取時比較慢的第一個回覆。按 Esc 再送一次會換帳號。 |
| 連線中斷後，Claude Code 顯示 `API error · Retrying` 與 `503 auth_unavailable: quota-pilot: …`，而不是一個比較久的請求 | CLIProxyAPI 8.0.49 到 8.0.65 會直接結束 quota-pilot 留著要重試的請求，所以每次重試都由 Claude Code 自己送：把 CLIProxyAPI 更新到 8.0.66 以上。設成 `request-retry: 0` 時，proxy 完全不會跑重試輪次。 |
| 「帳號」卡片顯示 `暫停中 · 4 分鐘後重試` | 不用處理。帳號會在顯示的時間恢復，若先成功處理請求就會提早恢復。詳見 [對話何時換帳號](band.zh-TW.md#帳號失敗時)。 |
| 切換提示附上「切回原帳號」 | 對話離開的帳號現在又能接手。按「切回原帳號」就能換回去，快取仍有效時會先問；quota-pilot 不會自己把對話換回去，因為有效的快取在新帳號上。 |
| 額度列顯示 `請求頻率受限 · 最早可於 14:20 重試` 或 `Proxy 冷卻中 · 最早可於 14:20 重試` | proxy 暫時不使用任何帳號。等到顯示的時間，或改用其他模型。 |
| `quota-session switch` 顯示 `未套用`、`請選擇其他帳號` 或 `對話已變更，請重新確認` | 用 `show` 重新讀取對話再選一次。對話會留在原帳號。 |
| 收到回覆後，Codex 狀態列或 `quota-session` 仍顯示 `尚無已連結的回覆` | proxy 在那之後重新啟動過：再送一則訊息。分支對話、`/side` 對話、review 和 sub-agent [無法連結](clients.zh-TW.md#在-codex-的狀態列)，它們的請求照常得到回覆，也照常計入用量。 |
| Codex 只顯示 `Bad Request` | 走 WebSocket 時，proxy 不會轉達 quota-pilot [擋下這一輪的原因](connections.zh-TW.md#讓-codex-經過-proxy)。執行 `quota-session show`，或設定 `supports_websockets = false`，就能在 Codex 裡看到原因。 |
| Codex 狀態列顯示 `Status line failed · /statusline` 或 `Status line unavailable · /statusline` | Codex 無法啟動或讀取這個服務：執行 `setup doctor`，它會說要修什麼，再到 `/statusline` 重新選 Quota Pilot。 |
| `setup` 說某個名稱 `is not setup's` | `~/.local/bin` 裡的 `quota-session`，或 Codex 設定裡的 `quota-pilot` 服務是別人的，會保留不動：改名或移除後，再執行 `setup install --link` 或 `--codex`。 |
| Codex 狀態列顯示 `Quota Pilot  錯誤  請檢查 proxy 網址並啟用 Quota Pilot` | 服務拿不到 proxy 和金鑰，或那個網址沒有 Quota Pilot 回應：把正確的值寫在設定的 `env` 裡，或 export `QUOTA_POOL_URL` 和 `QUOTA_POOL_KEY` 後執行 `codex app-server daemon restart`（沒有背景 app server 時重新啟動 Codex 即可）。 |
| `quota-pool` 說 `POOL_NOT_SUPPORTED` | proxy 沒有額度池可讀：確認已安裝並啟用 Quota Pilot。不提供外掛資源的 proxy，或那個網址上的其他服務，也會這樣回應。 |
| `quota-pool` 說 `KEY_NOT_ACCEPTED` | 這把金鑰的第一個請求獲接受後，就會顯示額度。傳送訊息後若仍未顯示，請檢查用戶端登入。一週沒有請求的金鑰，proxy 會視為沒用過。 |
| `quota-pool` 說 `NO_PROXY_URL` | 缺少 proxy 網址，或網址沒有以 `http://` 或 `https://` 開頭：把 `QUOTA_POOL_URL` 和 `QUOTA_POOL_KEY`，或 `ANTHROPIC_BASE_URL` 和它的 token，設為 proxy 的 HTTP(S) 網址，或在已連到 proxy 的 Claude Code 對話裡問同一個問題。 |
| `quota-pool` 說 `KEY_OVER_HTTP` | 這個網址會讓金鑰以明文跨網路傳送：改用 HTTPS，或位於 `127.0.0.1` 或 `localhost` 的本機 proxy。只有網路已經加密連線，例如 VPN，才設定 `ALLOW_HTTP=1`。 |
| `quota-pool` 說 `PROXY_UNREACHABLE` | proxy 沒有回應：啟動 CLIProxyAPI，確認選用的網址和連接埠能連到它。Codex 的沙箱會擋下網路，在沙箱裡看到這個訊息不代表 proxy 停了：請在沙箱外執行同一個指令。 |
| `quota-pool` 說 `POOL_SCHEMA_UNSUPPORTED` | proxy 上的 quota-pilot 沒有 schema 2 額度池，或用每週文件回應：到插件商店更新 quota-pilot。在那之前，你問的時段視為無法判斷，每週的結論不能拿來回答它。 |
| `quota-pool` 說 `POOL_RESPONSE_INVALID` | Schema 2 呼叫收到的回應和呼叫不符，例如模型或時段不同：把網址直接指向 CLIProxyAPI。 |
| `quota-pool --session` 說 `SESSION_NOT_SUPPORTED` | proxy 上的 quota-pilot 沒有對話資源：到插件商店更新 quota-pilot。在那之前，這段對話的狀態無從得知。 |
| `quota-pool --session` 回應 `session: null` | 查看 `reason`。proxy 啟動後，請用自己的金鑰完成一輪主要請求。若有多位擁有者，請另開對話。 |
| `quota-pool` 說 `POOL_V2_UNAVAILABLE` | Schema 2 需要 `PATH` 裡有 `python3`（Windows 上 `python` 或 `py` 也可以）來檢查回應：安裝 Python 3。 |
| `quota-pool` 說 `NO_GIT_BASH` | 在 Windows 上它在 Git Bash 裡執行：安裝 [Git for Windows](https://git-scm.com/downloads/win)，或把 `CLAUDE_CODE_GIT_BASH_PATH` 設成它的 `bash.exe`。 |
| `quota-pool` 說 `PROXY_ERROR` | proxy 回應其他 HTTP 狀態，包含重新導向：查看錯誤裡的狀態碼，把網址直接指向 CLIProxyAPI；指令不會跟隨重新導向。 |
| 每個 verdict 都是 `unmeasured`，原因是 `inventory` 或 `registry` | 一分鐘後再查。若啟用中的帳號顯示 `registered_models: 0`，請替它註冊模型或停用該帳號。否則請依[額度池的判斷規則](architecture.md#the-pool)核對 proxy 的帳號清單和模型註冊資料。 |
| verdict 是 `unmeasured`，原因是 `name_not_registered` | 沒有帳號註冊這個名稱：改用 proxy 列給用戶端的名稱，不加帳號的前綴。 |
| verdict 是 `unmeasured`，原因是 `unread` | 讀到的帳號都低於門檻，而且有計入的帳號未讀到，或因 `not_in_use` 以外的原因沒有帳號計入。查看 `rows` 裡的 `counts`、`why_not`，以及每個帳號的 `read_failure` 和 `windows` 裡的 `read_at`、`stale`。尚未確認的讀數見[每週額度規則](architecture.md#the-pool)；頁面上的**重新整理**會重試到期的 Claude 和 Codex 額度讀取。 |

## 隱私與安全

- **單一擁有者。** proxy 的每一把用戶端金鑰都視為可信。proxy 接受過某把金鑰的請求後，這把金鑰就能讀到 Claude 和 Codex 帳號的額度（遮罩過的名稱，不含 email 或路徑）、哪些帳號開著，以及每個 Codex 帳號的點數餘額。對話的第一筆成功請求決定哪把金鑰能用[額度列](architecture.md#management-routes-and-the-page)替它命名、切換帳號。其他金鑰送出同一個對話 ID 時，會用它自己指定的模型，不會套用擁有者的路線。外掛只在記憶體裡記住這個對應，所以重新啟動後，要等擁有者下一輪成功，[才會再次生效](route-identity.md#route-ownership)。同一個對話 ID 一旦服務過另一把金鑰，兩把金鑰的額度列都不會再顯示這段對話，所以請勿讓不同的金鑰共用同一個 Claude 對話 ID。只把金鑰給你願意讓他看到用量和 Codex 點數餘額的人；從 proxy 移除的金鑰最多還能讀這些內容一週。不要求金鑰的 proxy，只要最近一週服務過不帶金鑰的請求，任何連得到它的人都能讀到同樣的內容；開啟金鑰之後，直到它第一次收到帶金鑰的請求為止也是如此。透過 [`quota-pool`](clients.zh-TW.md#給-agent-用)，金鑰還能讀到每個帳號註冊了幾個模型、[額度讀取失敗或逾時的資訊](architecture.md#the-pool)、quota-pilot 不讀取的帳號屬於哪些供應商，以及外掛的版本；schema 2 還會讀到每個帳號的所有時段，以及新對話最可能分到哪個帳號和原因。金鑰也能讓 quota-pilot 提早讀取帳號額度，最多每分鐘一次。加上 `--session` 時，金鑰只能讀一段對話，而且必須是它自己有一輪主要對話成功、沒有其他金鑰被服務過的對話。
- **Antigravity Business。** 在管理面板按「重新整理」時，外掛可將已驗證的專案 ID 和該登入的 token 送到供應商的額度端點。讀數只保留在記憶體中。用戶端金鑰無法要求查詢或讀取結果。詳見 [Google 產品](architecture.md#google-products)。
- **留在本機。** 狀態和用量檔案放在 proxy 使用者的 `~/.cache/cliproxy-kit/`，用戶端金鑰只存雜湊。macOS 和 Linux 的檔案權限為 0600。Windows 上，外掛會把資料夾設為只有執行 proxy 的使用者和 SYSTEM 能存取。若無法變更現有資料夾的權限，外掛會回報 `data folder not closed to other users`，並繼續使用該資料夾。請檢查誰能存取資料夾和檔案，個別檔案另設的權限仍然有效。外掛拒絕使用目錄接合點當作資料夾。詳見[資料夾檢查方式](architecture.md#files)。除了轉送的請求，外掛只會用帳號既有的 token 呼叫供應商自己的用量和帳號資料端點，以及查詢裝置名稱的 DNS。
- **用戶端的檔案。** 它不讀 Claude Code 或 Codex 的檔案。標題和專案來自請求、額度列，以及你要求時的 `quota-session`，存在 `usage/sessions.json` 和它的 `.changes` 檔，和 token 記錄分開。
- **額度列送出的內容。** 額度列每 10 秒向 `ANTHROPIC_BASE_URL` 讀取快照，帶著 Claude Code 用的用戶端金鑰、對話 ID 和模型。要等這個網址回過 quota-pilot 的快照，它才會再附上對話的標題、開始時的資料夾，以及 repository 的根目錄和 remote（放在 header 裡，不會進 proxy 的請求記錄），也才會讀你這台裝置上的對話記錄來找標題。不是 quota-pilot 的 gateway 永遠收不到這些資料。[讀取期限與連線上限](architecture.md#quota-band)會限制沒有回應時的等待時間。
- **都在金鑰後面。** 頁面本身不含任何資料，一切都經過 management 路由讀取，需要管理金鑰。額度列和 `quota-pool` 的路由需要 proxy 接受過的用戶端金鑰。腳本和本文件裡的指令把金鑰送往 `127.0.0.1` 或 `localhost` 的 proxy 時一律直連，不經過 `http_proxy` 或 `ALL_PROXY`，也不讀 `.curlrc`。
