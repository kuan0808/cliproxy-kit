# Connect Codex, Docker or a remote proxy

[README](../README.md) · [繁體中文](connections.zh-TW.md)

[Send Codex through the proxy](#send-codex-through-the-proxy) · [Where the proxy runs](#where-the-proxy-runs) · [With and without the band](#with-and-without-the-band)

## Send Codex through the proxy

This step is optional. quota-pilot sees only what goes through the proxy:
set Codex up as CLIProxyAPI's [Codex guide](https://help.router-for.me/agent-client/codex) describes.

<details>
<summary><code>~/.codex/config.toml</code></summary>

```toml
model_provider = "cliproxyapi"

[model_providers.cliproxyapi]
name = "OpenAI"
base_url = "http://127.0.0.1:8317/v1"
model_catalog_url = "http://127.0.0.1:8317/v1/models"   # needed from Codex 0.156
experimental_bearer_token = "<a client key of the proxy>"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = true

[features]
api_key_model_discovery = true   # needed from Codex 0.156
```

Without the two lines Codex 0.156 and later cannot read the models' details, and send far larger
requests.

[Codex's footer](clients.md#in-codexs-footer), `quota-session` and your replacement models work the
same with `supports_websockets` set to `true` or `false`. One thing differs: when quota-pilot stops
a turn, such as one too long for its replacement, Codex shows the reason over HTTP and only
`Bad Request` over WebSocket. The footer and `quota-session show` then say `Route paused`.

</details>

## Where the proxy runs

Clients reach quota-pilot at the proxy address, so the proxy can run beside Claude Code,
in a container, or on a server that runs no client at all.

| Setup | What changes |
| --- | --- |
| **The same machine** | Nothing: follow the [Quick start](../README.md#quick-start) and the optional Codex setup above. |
| **Docker** | Keep the proxy user's `~/.cache/cliproxy-kit/` on a volume (`/root/.cache/cliproxy-kit` in most images), or a restart loses the log and the state. |
| **Another machine** | Reach the proxy over an encrypted address, such as one from [Tailscale Serve](https://tailscale.com/kb/1312/serve), and give that address to the connect command and to Codex. |

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh) https://proxy.example.ts.net:8317
```

- **Devices.** When a reverse proxy such as Tailscale Serve forwards the client's address, Usage
  shows the device's short name or "Other device" if DNS has no name. For `100.64.0.0/10`,
  quota-pilot asks Tailscale's MagicDNS first, then the system resolver if needed. Other addresses
  use only the system resolver. A client that reaches the port directly is not told apart.
- **Names.** The proxy reads no file of Claude Code's. The band names each session on any device;
  without it a session keeps the first line of its first request as its title, and one whose
  requests name no folder shows under "Project unknown" unless the [terminal command](clients.md#in-a-terminal) supplies a project.
- **Plain http.** The script refuses an `http://` address on another machine; set `ALLOW_HTTP=1`
  when the network already encrypts it (a VPN).

## With and without the band

quota-pilot works on its own; the band adds what only Claude Code can show or do, and works on its
own too.

| | quota-pilot alone | with the band | the band alone² |
| --- | :---: | :---: | :---: |
| An account for each session, kept with its prompt cache | ✅ | ✅ | |
| The usage page: accounts, projects, sessions | ✅ | ✅ | |
| Quota left over time, and when it runs out | ✅ | ✅ | |
| A session's name on the usage page | its first message¹ | Claude Code's title, renames included, from any device | |
| One project per repository across devices | by folder | ✅ | |
| Account, quota, context and cache above the prompt | | ✅ | the signed-in account's own quota |
| Switch an account or a provider by hand | | ✅ | |
| A warning before a cold turn, with its cost; handoff | | ✅ | ✅ |

¹ Its first line, up to 60 characters. Claude Code's own title reaches the proxy only through the
band.

² The desktop app, or Claude Code signed in to claude.ai without the proxy.

The desktop app signs its sessions in to Claude itself, so they never go through the proxy: they get
no account from it, are not on the usage page, and cannot be switched. When the app is signed in to
an account the proxy also holds, its use still lowers that account's quota, and the usage page
counts it as "Not attributed".

The band reads the quota with the key Claude Code already sends, once the proxy has served a request
with that key in the last week. So right after installing, and after a week away, it shows the quota
from the first reply on.
