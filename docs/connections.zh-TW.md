# 連接 Codex、Docker 或遠端 proxy

[README](../README.zh-TW.md) · [English](connections.md)

[讓 Codex 經過 proxy](#讓-codex-經過-proxy) · [proxy 跑在哪裡](#proxy-跑在哪裡) · [有沒有裝額度列](#有沒有裝額度列)

## 讓 Codex 經過 proxy

這一步可省略。quota-pilot 只看得到經過 proxy 的請求：照 CLIProxyAPI 的[Codex 指南](https://help.router-for.me/agent-client/codex)設定 Codex。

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

設定 `supports_websockets = true` 時，經由 WebSocket 的請求無法連結到對話，所以 [Codex 狀態列](clients.zh-TW.md#在-codex-的狀態列)和 `quota-session` 會顯示 `尚無已連結的回覆`。改成 `false` 就會走 HTTP。有些模型即使走 HTTP 也無法連結。

</details>

## proxy 跑在哪裡

各個 client 都用 proxy 的位址連到 quota-pilot，所以 proxy 可以和 Claude Code 在同一台、跑在容器裡，或是在完全不跑 client 的伺服器上。

| 情況 | 要改什麼 |
| --- | --- |
| **同一台機器** | 不用改：照[快速開始](../README.zh-TW.md#快速開始)和上方選用的 Codex 設定操作。 |
| **Docker** | 把 proxy 使用者的 `~/.cache/cliproxy-kit/` 放在 volume 上（大多數映像檔是 `/root/.cache/cliproxy-kit`），否則重新啟動就會遺失記錄和狀態。 |
| **另一台機器** | 透過加密的位址連到 proxy，例如 [Tailscale Serve](https://tailscale.com/kb/1312/serve) 提供的位址，再把這個位址交給連接指令和 Codex。 |

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh) https://proxy.example.ts.net:8317
```

- **裝置。** Tailscale Serve 這類反向代理轉送 client 位址時，用量頁會標出裝置的短名稱，查不到名稱時顯示「其他裝置」。位址在 `100.64.0.0/10` 範圍內時，quota-pilot 會先問 Tailscale 的 MagicDNS，查不到再問系統的 DNS。其他位址只問系統的 DNS。直接連到 port 的 client 無法區分。
- **名稱。** proxy 不讀 Claude Code 的任何檔案。額度列會在任何裝置上替 session 命名；沒裝額度列時，session 用第一個請求的第一行當標題，請求沒說資料夾且[終端機指令](clients.zh-TW.md#在終端機裡)也沒提供專案的 session 會列在「專案不明」。
- **純 http。** 其他機器上的 `http://` 位址會被腳本拒絕；網路本身已經加密時（例如 VPN），可以設定 `ALLOW_HTTP=1`。

## 有沒有裝額度列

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

桌面版的 session 由 app 自己登入 Claude，完全不經過 proxy：proxy 不會替它們分配帳號，用量頁上看不到，也不能切換。桌面版登入的帳號如果也在 proxy 裡，它的用量仍會讓那個帳號的額度下降，用量頁會把這部分算成「未歸屬」。

額度列用 Claude Code 本來就送的 key 讀額度，但 proxy 最近一週內要處理過這把 key 的請求才會給。所以剛安裝好，或隔了一週以上沒用，額度列會在第一則回覆之後才顯示額度。
