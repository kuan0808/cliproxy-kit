# 終端機指令與 Codex 狀態列

[README](../README.zh-TW.md) · [English](clients.md)

[給 agent 用](#給-agent-用) · [在終端機裡](#在終端機裡)

兩個指令都用 proxy 的用戶端金鑰，請勿使用管理金鑰。優先使用成對的 `QUOTA_POOL_URL` 和 `QUOTA_POOL_KEY`，其次是 `ANTHROPIC_BASE_URL` 搭配 `ANTHROPIC_AUTH_TOKEN` 或 `ANTHROPIC_API_KEY`。除了 `127.0.0.1` 和 `localhost`，都請使用 HTTPS。只有在網路本身已加密時才能設定 `ALLOW_HTTP=1`。

把 `SESSION_ID` 換成 Claude Code 的對話 ID。Codex 則用 `codex:THREAD_ID`，把 `THREAD_ID` 換成實際的 thread id。把 `ACCOUNT_ID` 換成 `show` 印出的帳號 id。

## 給 agent 用

`quota-pool` 每次回傳一份 JSON。判讀每週額度前，先確認各模型有多少帳號提供有效讀數。指定時段時使用 schema 2，指令會檢查查詢範圍、每列對應的帳號，以及筆數和判定是否與各列讀數一致。格式錯誤時會以狀態碼 3 結束。多個限制同名時只列出選項。兩種情況都不會改用每週額度。

**請勿公開輸出內容。** 兩種額度池格式都可能含有 Codex 餘額。額度列和 `--session` 會遮罩帳號並省略餘額。移除金鑰後，最多一週內仍可能讀到資料。管理權限分開驗證。

```sh
quota-pool --model claude-opus-5-5 --floor 15
```

開始新對話前，查看 `models[].stop`。若 `code` 是 `all_resting`，或是帶有 `counts.resting` 的 `mixed`，可等到 `retry_at` 再試。時間不明時請稍後再查。查詢可能更新額度，不會送出模型請求，也無法阻止其他用戶端使用暫停中的帳號。

| `verdict` | 意思 |
| --- | --- |
| `enough` | 至少有一個服務這個模型的帳號讀到了額度，而且這週的剩餘額度不低於門檻。 |
| `short` | 開著且服務它的帳號都讀到了，而且每個帳號的剩餘額度都低於門檻。服務它的帳號[全部先不用](configuration.zh-TW.md#使用哪些帳號)時也是 `short`。 |
| `unmeasured` | 無法判斷，`unmeasured_because` 會說明原因：有帳號沒讀到、沒有帳號註冊這個名稱，或 proxy 對自己帳號的掌握還不完整。 |
| `not_pooled` | 只有 quota-pilot 不讀取的供應商服務它。 |

請用 proxy 列給用戶端的名稱來問：額度池依每個帳號註冊的名稱判斷誰服務某個模型，不解析 proxy 設定裡的前綴或別名。名稱看不出模型系列的別名，只用所有模型共用的每週額度判斷。

即使外掛分開查詢各個使用者的額度，每個 [Claude 席位或 Codex 工作區](architecture.md#where-quota-went)在額度池裡仍只算一個帳號。額度數字會合併每次登入持有的額度週期，包含已停用或沒有註冊所問模型的登入，但不含先不用的登入；只有開著、已啟用且註冊了該模型的登入能當計入的那一列。

要用每週以外的時段做判斷，就指定 schema 2 並說出時段名稱：

```sh
quota-pool --schema-version 2 --model gpt-6.3-astra --window 30d --floor 15
```

時段用長度命名（`5h`、`7d`、`30d`），模型專屬的每週額度加上 `@系列`（`7d@fable`）。每個模型會列出它的帳號持有哪些時段。帳號沒有的名稱回應 `unknown_window`，同一個帳號有兩個額度都符合的名稱回應 `ambiguous_window`，兩者都不給結論。回應也會逐一列出新對話最可能分到哪個帳號和原因。Schema 2 使用獨立的資源。缺少該資源時，指令會回報 `POOL_SCHEMA_UNSUPPORTED`。

要讀自己的一段對話而不是額度池，就用它的標準 ID 指定，也就是 `claude:SESSION_ID` 或 `codex:THREAD_ID`：

```sh
quota-pool --session claude:SESSION_ID
```

回應只有那一段對話，遮罩方式和額度列相同：下一輪會分到哪個帳號、需要接手時由哪個帳號接手、上一輪由誰服務、它的上下文、快取和提示，旁邊附上額度池。必須是這把金鑰自己在那段對話有一輪主要對話成功過，而且沒有其他金鑰在同一段對話被服務過，才讀得到。否則 `session` 是 `null`，`reason` 說明原因，額度池照常附上。這個指令只會讀取。

用多個 `--model` 能一次查幾個模型。省略 `--floor` 就沒有判定。門檻範圍是 0 到 100，必須指定模型。預設是 schema 1。用 schema 2 時，設定門檻還要加上 `--window`，指定時段也要指定模型。請用能整除的最大單位，例如用 `7d` 表示 `168h`。洛杉磯當地的一天用 `day@pacific`。`--session` 必須單獨使用。

結束狀態 2 表示參數錯誤，3 表示指令失敗，不能拿來判斷額度。狀態 0 時，schema 2 已檢查回覆。每週和對話查詢則要自行檢查 JSON，確認有 `schema_version: 1`，每週查詢要有 `models`，對話查詢要有 `session` 和 `pool`。判讀方式見 [skill](../skills/quota-pool/SKILL.md)。

<details>
<summary>安裝指令和它的 skill</summary>

```sh
mkdir -p ~/.local/bin && curl -fsSL https://github.com/kuan0808/cliproxy-kit/releases/latest/download/quota-pool -o ~/.local/bin/quota-pool && chmod +x ~/.local/bin/quota-pool
```

在 Windows 上，請先安裝 [Git for Windows](https://git-scm.com/downloads/win)，再到 PowerShell 執行下面幾行。第二個檔案會在 Git Bash 裡啟動第一個：

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $release = 'https://github.com/kuan0808/cliproxy-kit/releases/latest/download'
  $bin = "$HOME\.local\bin"
  $files = 'quota-pool', 'quota-pool.cmd'
  New-Item -ItemType Directory -Force $bin | Out-Null
  foreach ($file in $files) {
    curl.exe -fsSL "$release/$file" -o "$bin\$file.new"
    if ($LASTEXITCODE) { throw "$file was not downloaded" }
  }
  foreach ($file in $files) { Move-Item -Force "$bin\$file.new" "$bin\$file" }
  $env:Path = "$bin;$env:Path"
}
```

這段指令只會變更目前 PowerShell 的 `PATH`。要在其他終端機使用，請看[如何修正 `command not found`](#在終端機裡)。各系統都用這一行安裝 skill。

```sh
npx skills add kuan0808/cliproxy-kit --skill quota-pool -g
```

需要 quota-pilot 0.2.1 以上、`bash` 和 `curl`，而且 `~/.local/bin` 要在 `PATH` 裡。它從 `ANTHROPIC_BASE_URL` 和 `ANTHROPIC_AUTH_TOKEN` 取得 proxy 和用戶端金鑰，完成[步驟 3](../README.zh-TW.md#快速開始) 的 Claude Code 對話已經有這兩個；其他地方（例如 Codex）請設定 `QUOTA_POOL_URL` 和 `QUOTA_POOL_KEY`。其餘說明見 `quota-pool --help`。Schema 2 另外需要 `python3`（Windows 上 `python` 或 `py` 也可以），指令會先用它檢查回應再印出。Schema 2 和 `--session` 都需要 quota-pilot 0.6.1 以上。

</details>

## 在終端機裡

`show` 和 `watch` 顯示下一輪選用的帳號。如果有帳號能接手，會顯示「k••• 無法使用時，改用 p0•••」。上次回覆由其他帳號提供時，會分別標示「上一輪」和「下一輪」。限制模型的時段會顯示還剩多少額度、何時重設和多久前讀取。剩不到 1% 時會顯示 `剩 <1%`。暫停中的帳號會標示多久後重試，例如 `b••• · 暫停中 · 4 分鐘後重試 · 下一輪可能使用 a•••`。有帳號[先不用](band.zh-TW.md#先不用的帳號)時，會有一行寫 `用 2 個，共 3 個帳號`，先不用的帳號不會有切換指令，除非它正代替其他帳號處理這個模型。請求沒有送出時，那一行以「停下來了」開頭，並說明到哪裡更改。在這裡無法更改使用哪些帳號。從可用帳號複製切換指令，指令會帶入對話 ID。若有目標帳號的額度讀數，確認切換前會再顯示一次。直接按 Enter 可取消。

```sh
quota-session show --session claude:SESSION_ID
quota-session watch --session claude:SESSION_ID
quota-session switch ACCOUNT_ID --session claude:SESSION_ID
quota-session identify --session claude:SESSION_ID
quota-session prefer ACCOUNT_ID --session claude:SESSION_ID
quota-session cancel-preference --session claude:SESSION_ID
```

成功完成一輪主要對話後，執行 `identify` 就能取得這把用戶端金鑰的代號，也就是 [Claude 額外用量](configuration.zh-TW.md#claude-額外用量)規則裡的代號，還沒有規則也可以。在設定允許「我按了才付費」後，從 `show` 複製可用的 `prefer` 指令。確認遮罩帳號、ID、完整模型名稱和可能產生的費用後，輸入 `yes` 就能指定下一輪優先使用的帳號，10 分鐘後失效。等待期間可用 `cancel-preference` 取消。兩個指令都需要終端機，預設不執行。確認時不會送出請求或切換帳號。proxy 拒絕時會顯示「未套用」和原因。「尚未確認」表示沒有收到相符的回條，請執行 `show` 查看。

`show`、`watch` 和額度列會顯示同一筆結果。略過時會顯示原因。「已用於這一次選擇」僅表示選過帳號，實際費用請向 Claude 確認。重試時需要另有授權。切換帳號不會授權使用額外用量。

開啟[額度偏低提醒](configuration.zh-TW.md#額度偏低提醒)後，`show` 會顯示目前的提醒，`watch` 執行期間同一次提醒只會顯示一次。沒有背景推播。關閉用戶端後，可以再用 `show` 查看。

`quota-session` 沿用 `quota-pool` 的網址和金鑰，也可以用 `QUOTA_SESSION` 指定對話。切換只接受終端機確認，同一供應商的下一輪才會生效。正在執行的請求會繼續。沒有收到確認、proxy 重啟或目標改變時，請先用 `show` 查看。指令不會自動重送切換要求。

在 Git 專案內設定 `QUOTA_SESSION_PROJECT=1`，可回報專案名稱與 `origin` 網址。只套用到自己擁有的對話，不會送出路徑、標題或提示詞。詳見[終端機指令](architecture.md#the-terminal-command)。

預設執行 `show`，`--session` 優先於 `QUOTA_SESSION`。proxy 重新啟動後，要等下一輪主要請求成功。`watch` 每 10 秒查一次，按 Ctrl-C 停止。預設不回報專案，`statusline` 一律不回報。結束狀態 1 表示取消或拒絕指令，2 表示參數錯誤或缺少終端機，3 表示 proxy 錯誤或不支援切換。`quota-session` 和 `setup` 都能離線執行 `--version` 和 `--help`。

在 Windows 的 Git Bash 裡，用 `quota-session.cmd show` 查看對話。Git Bash 預設的 MinTTY 無法確認操作。請把畫面上的 `switch`、`prefer` 或 `cancel-preference` 指令貼到 Windows Terminal 的 PowerShell 或 cmd 分頁執行。

<details>
<summary>安裝指令</summary>

從[最新 release](https://github.com/kuan0808/cliproxy-kit/releases/latest) 下載符合系統的封存檔。在 macOS 或 Linux 上，請在空資料夾內操作，把 `p` 設成 `darwin_arm64`、`darwin_amd64`、`linux_amd64` 或 `linux_arm64`。Linux 上把 `shasum -a 256 -c` 換成 `sha256sum -c`。

```sh
p=darwin_arm64
release=https://github.com/kuan0808/cliproxy-kit/releases/latest
file=quota-session_$p.tar.gz
curl -fsSLo "$file" "$release/download/$file" &&
  curl -fsSLo checksums.txt "$release/download/checksums.txt" &&
  awk -v file="$file" '$2 == file { print }' checksums.txt > archive.sha256 &&
  shasum -a 256 -c archive.sha256 &&
  tar -xzf "$file" && quota-session/setup install --link
```

在 Windows 上，請在 PowerShell 執行。處理器是 ARM 的電腦把 `$p` 換成 `windows_arm64`：

```powershell
$p = 'windows_amd64'
& {
  $ErrorActionPreference = 'Stop'
  $release = 'https://github.com/kuan0808/cliproxy-kit/releases/latest/download'
  $file = "quota-session_$p.tar.gz"
  $dir = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Path $dir | Out-Null
  Push-Location -LiteralPath $dir
  try {
    foreach ($name in $file, 'checksums.txt') {
      curl.exe -fsSLO "$release/$name"
      if ($LASTEXITCODE) { throw "$name was not downloaded" }
    }
    $sum = (Get-FileHash $file).Hash
    if (!$sum -or (Get-Content checksums.txt) -notcontains "$sum  $file") {
      throw "$file does not match its checksum"
    }
    tar.exe -xzf $file
    if ($LASTEXITCODE) { throw "$file was not unpacked" }
    .\quota-session\setup.cmd install --link
  } finally {
    Pop-Location
    Remove-Item -LiteralPath $dir -Recurse -Force
  }
}
```

`PATH` 裡需要 Python 3.9 以上的 `python3`，Windows 上也可以用 `python` 或 `py`。`setup` 會先用封存檔的 manifest 檢查每個檔案。除非從封存檔安裝，執行下表的指令時請把 `setup` 換成安裝後的路徑。

- 在 macOS 和 Linux 上，`setup` 位於 `~/.local/share/cliproxy-kit/quota-session/current/setup`。若 `$XDG_DATA_HOME` 是絕對路徑，就用它取代 `~/.local/share`。連結位於 `~/.local/bin/quota-session`。
- 在 Windows 上，請在 PowerShell 使用 `& "$HOME\.local\share\cliproxy-kit\quota-session\setup.cmd"`。連結位於 `~\.local\bin\quota-session.cmd`。

不加 `--link` 時，請用 `setup` 印出的路徑執行。加上後，`setup` 會保留其他程式建立的檔案或連結。若 `~/.local/bin` 不在 `PATH` 裡，或另一個 `quota-session` 排在前面，`setup` 會提醒你。它不會連線到 proxy，也不會寫入任何金鑰。

| 要做的事 | 執行 |
| --- | --- |
| 更新 | 再跑一次上面幾行。連結和狀態列的設定會跟著使用中的版本。 |
| 退回 | `setup rollback` 會還原上一個版本。要更舊的版本，請從 `releases/download/v<版本>/` 下載符合平台的封存檔和 `checksums.txt`。依照上面的步驟驗證封存檔，解壓縮到空資料夾，再執行 `./quota-session/setup install`。在 PowerShell 請執行 `.\quota-session\setup.cmd install`。 |
| 檢查 | `setup doctor`：離線檢查檔案和 manifest、連結、`PATH` 和狀態列的設定。使用 Codex 時，接著用 `show` 確認對話的即時讀數。 |
| 移除 | `setup remove`：連結和狀態列的設定只要還是它加的就拿掉，再刪掉它的資料夾。加 `--link` 或 `--codex` 只移除那一項。你改過、但仍執行這份程式的設定會讓資料夾留著：先用 `codex mcp remove quota-pilot` 拿掉它。 |
| 修正 `command not found` | 在 `~/.zshrc` 或 `~/.bashrc` 加上 `export PATH="$HOME/.local/bin:$PATH"`，再開一個新的終端機。Windows 上請在 PowerShell 執行 `[Environment]::SetEnvironmentVariable('Path', "$HOME\.local\bin;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')`，再開一個新的 PowerShell。 |

在 clone 下來的專案裡，`python3 scripts/quota-session.py` 是同一個指令。

</details>

### 在 Codex 的狀態列

Codex CLI 0.177.3 起可以在輸入框下方顯示同一段對話，只供查看：

```text
Quota Pilot  m••• gpt-6.3-astra  每週 ━━╸─ 剩 59%  剛剛  1/2 週六 12:00 重設
```

狀態列優先顯示警告。終端機太窄時可能換行或省略後段，執行 `quota-session show` 可查看完整讀數。對話還沒有已連結的回覆時，只會顯示 `尚無已連結的回覆`，和 `quota-session show` 相同。切換模型後，狀態列會先顯示新選擇，等收到對應的額度資料再顯示讀數。請在終端機用 `quota-session switch` 切換帳號。

> [!NOTE]
> 你在對話裡送出的第一則訊息得到回覆後，對話就會連結。任何模型、走 HTTP 或 [WebSocket](connections.zh-TW.md#讓-codex-經過-proxy) 都一樣（用模擬帳號在 Codex 0.177.3 和 0.179.0 上測試過）。分支對話、`/side` 對話、review 和 sub-agent 會一直顯示 `尚無已連結的回覆`；其他程式開啟對話時若沒有告訴 Codex 這是你的對話，也可能如此。這些請求照常得到回覆，也照常計入用量。

已連結的對話改由[替代模型](configuration.zh-TW.md#替代模型)回覆後，不論你自己壓縮，還是對話變長後自動壓縮，也都由替代模型執行，只要對話加上摘要所需的空間放得進替代模型的上下文。以常見的 272,000 token 來說，上限是 258,400 token。

一般訊息需要更多空間。替代模型的上下文是 272,000 token 時，對話超過 240,000 token 就會停止回覆，而 Codex 到 244,800 token 才會自動壓縮。對話長度在兩者之間時會先停下來，請自己執行 `/compact`，再繼續對話。

對話放不下時，例如比替代模型的上下文還長，就無法用替代模型壓縮。Codex 會改用你選的模型壓縮，那個模型的額度用完時就會失敗。如果替代模型的上下文其實更大，請調高它的 [`context_lengths`](configuration.zh-TW.md#policy)；否則請等額度恢復，或開新的對話。

走 WebSocket 時，proxy 會讓壓縮過的對話留在執行壓縮的帳號。你切換帳號後、那個帳號改成[先不用](configuration.zh-TW.md#使用哪些帳號)後，或已知它額度用完、另有帳號可用時，Quota Pilot 會讓 Codex 重新連線，下一則訊息就改由另一個帳號回覆。如果帳號在回覆途中才用完額度，那一則會失敗，再送一次就會由另一個帳號回覆。

<details>
<summary>開啟方式</summary>

1. [裝好指令](#在終端機裡)、`PATH` 上有 `codex` 之後，加入它的服務：

   ```sh
   "${XDG_DATA_HOME:-$HOME/.local/share}/cliproxy-kit/quota-session/current/setup" install --codex
   ```

   Windows 上：

   ```powershell
   & "$HOME\.local\share\cliproxy-kit\quota-session\setup.cmd" install --codex
   ```

   `setup` 會在 `~/.codex/config.toml` 加入這段設定，保留其他每一行，再請 Codex 讀回來確認。若有設定 `$CODEX_HOME`，就用該資料夾下的 `config.toml`。範例使用 macOS 路徑。Windows 上的 `command` 會指向安裝好的 `quota-session.cmd`。

   ```toml
   [mcp_servers.quota-pilot]
   command = "/Users/you/.local/share/cliproxy-kit/quota-session/current/bin/quota-session"
   args = ["statusline"]
   env_vars = ["QUOTA_POOL_URL", "QUOTA_POOL_KEY", "ALLOW_HTTP"]
   ```

   已經有名為 `quota-pilot` 的服務時，它會保留不動：先用 `codex mcp remove quota-pilot` 拿掉，再執行一次 `setup install --codex`。Codex 只把列出的環境變數交給這個服務，沒設定的會略過：啟動 Codex 前先 export proxy 網址和金鑰，或自己加一行 `env = { … }` 直接寫值，之後 `setup` 就把這段設定當成你的。共用背景 app server 的 Codex 會沿用啟動它的 shell 的變數，直到 `codex app-server daemon restart`；寫在 `env` 裡則不受影響。`ALLOW_HTTP` 讓狀態列沿用 `show` 和 `watch` 的[純 http](connections.zh-TW.md#proxy-跑在哪裡) 設定。

2. 在 Codex 0.177.3 輸入 `/experimental`，開啟 **Custom status line**，然後重新開啟 Codex。0.179.0 已經預設開啟，只要重新開啟一次 Codex，讓它啟動新加入的服務。
3. 輸入 `/statusline`，選 **Choose a status line provider**，再選 **Quota Pilot**。

Codex 大約每秒讀一次狀態列。每段對話平時每 10 秒查一次，切換帳號、更換模型或一輪結束後會立即重查。連線失敗時，狀態列只保留同一台 proxy 和同一段對話的讀數，並標示過時。金鑰遭拒、失去對話權限或回應格式錯誤時，會清除帳號。金鑰遭拒後仍每 10 秒重試一次。Codex 的 `notify` 和 hook 都不會改動。沒有開啟這項設定、Codex 版本較舊或用 `codex exec` 時，什麼都不顯示，`show` 和 `watch` 照常可用。要移除時，在 `/statusline` 選回預設，再執行 `setup remove --codex`。

</details>
