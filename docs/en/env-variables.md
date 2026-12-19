# Environment Variables

## Variable table

| Variable | Required | How it's read | Purpose |
| --- | --- | --- | --- |
| `AI_GATEWAY_API_KEY` | Yes | `context.env` (`envString`) | AI Gateway key. When missing, `requireGatewayEnv` throws `Missing environment variable: AI_GATEWAY_API_KEY`. Auto-injected at deploy time by the EdgeOne Makers CLI. |
| `AI_GATEWAY_BASE_URL` | Yes | `context.env` | AI Gateway base URL (a trailing slash is stripped), requests go to `${BASE_URL}/chat/completions`. Auto-injected. |
| `AI_GATEWAY_MODEL` | No | `context.env` | Model name, default `@makers/deepseek-v4-flash`. Supports the `[1m]`/`[256k]` context-window markers and `:none\|:low\|:medium\|:high\|:max` reasoning-tier suffix (details below). |
| `ALIVE_TZ` | No | `context.env.ALIVE_TZ` (`readTimeZone`) | IANA timezone for the wall clock shown to the AI (e.g. `Asia/Shanghai`). EdgeOne Functions run in UTC, so for Beijing time set `ALIVE_TZ=Asia/Shanghai`; unset/empty = function-local timezone; an invalid timezone name makes `Intl.DateTimeFormat` throw and falls back to local. |
| `ALIVE_MCP_SERVERS` | No | `context.env` | Comma-separated list of public MCP server root URLs. Each server's tools are injected as `<name>_<tool>`. Supports the `name:https://…` short prefix and a `#token` after the URL. https only; unreachable servers are skipped (best-effort). |
| `ALIVE_AUTH_TOKEN` | No* | `context.env` (`authToken`) | Optional Bearer token. When set, `/chat`, `/history`, `/stop` require `Authorization: Bearer <token>` (exact, case-sensitive comparison; note: not timing-safe). **Required for any public deployment.** |

> *`ALIVE_AUTH_TOKEN` is marked "No" in the table, but it's **mandatory for public deployments** — otherwise anonymous callers can both read the agent's private thinking and the full archive, and POST `{ "source": "heartbeat" }` to trigger billed LLM turns.

> **Gotcha about how it's read**: the code only reads env vars from `context.env` (via `envString`) and **never reads `process.env`** (`readTimeZone` in `_persona.ts` also reads from `context.env`). Values set in `process.env` in local Node **won't take effect** — use `edgeone makers env set` to inject them into the platform context.

## AI_GATEWAY_MODEL in detail

`parseGatewayModel` (`_llm.ts`) parses this value; both markers are **stripped before anything is sent to the gateway**, and the `model` field only ever carries the clean name:

- **`[1m]` / `[256k]` context-window markers**. Regex `[(\d+)(?:k|m)]`, case-insensitive (`[1M]`, `[256K]` both work), plain numbers also supported (`[1000000]` / `[256000]`). Parsed into a token count (k=×1000, m=×1_000_000), used only as the **auto-compact trigger basis** (`resolveContextWindow`: when store token usage ≥ 70% of the window, fold the oldest 5% of tokens). **Without a marker the default context window is 256k** (`DEFAULT_CONTEXT_WINDOW`). Invalid brackets (empty, negative, unknown units) are ignored and fall back to the default.
- **`:none | :low | :medium | :high | :max` reasoning-tier suffix**. Mapped to the gateway's `reasoning_effort` top-level parameter (`:none` disables thinking). The suffix is stripped and `model` only carries the name. Unknown `:xxx` suffixes are ignored (the model name stays as-is, no tier set) — so a sloppily-typed model id can't be broken by a typo.

**Combination examples** (order arbitrary):

```
AI_GATEWAY_MODEL=@makers/deepseek-v4.1-flash[1m]:low
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash:max
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash[256k]
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash
```

## ALIVE_MCP_SERVERS in detail

`parseMcpServers` (`_mcp.ts`) parses it. Format: comma-separated entries, each `<prefix:>https://host/path<#token>`.

- **Default tool-name prefix** = the URL hostname: the `timer_create` tool of `https://<mcp-server>` is injected as `<mcp-server>_timer_create`.
- **Custom short prefix**: write `name:https://…` before the URL, only letters/digits/`_`/`-` allowed (lowercased). `sched:https://<mcp-server>` → `sched_timer_create`.
- **`#token`**: append `#token` after the URL to send `Authorization: Bearer <token>` on every request (for authenticated servers like alive-timekit-mcp).
- **https only** (plain http is skipped, SSRF protection); invalid/unreachable servers are skipped and **never block** the 24 built-in tools.
- Example:
  ```
  ALIVE_MCP_SERVERS=sched:https://<mcp-server>#secret,https://b.example.com/mcp#secret
  ```

## How to configure

### Option 1: panel `env set` (takes effect after deploy, recommended)

```bash
edgeone makers env set ALIVE_TZ Asia/Shanghai        # optional: Beijing time
edgeone makers env set ALIVE_AUTH_TOKEN <your-token>   # required for public deployments
edgeone makers env set AI_GATEWAY_MODEL "@makers/deepseek-v4.1-flash[1m]:low"   # optional: switch model/tier
# ALIVE_MCP_SERVERS contains commas and #, remember to quote it
edgeone makers env set ALIVE_MCP_SERVERS "sched:https://<mcp-server>#secret"
# re-deploy for each change to take effect
edgeone makers deploy
```

> `AI_GATEWAY_API_KEY` / `AI_GATEWAY_BASE_URL` are already declared in `.env.example` and **auto-injected** by the EdgeOne Makers CLI at deploy time — no manual setup needed.

### Option 2: local `.env.example`

`ALIVE_TZ`, `ALIVE_AUTH_TOKEN`, `ALIVE_MCP_SERVERS` are all declared with comments in `.env.example`; copy `.env.example` to `.env` and fill them in (`.env` is gitignored, won't be committed). **Note**: local settings only help local development/testing; on Makers Functions what actually takes effect is the `env set`-injected value (the code only reads `context.env`).

## Security notes (why ALIVE_AUTH_TOKEN is mandatory)

- `/history` and the `chatlog_*` tools read the **full archive**, including assistant records' `reasoningContent` (DeepSeek thinking) — the agent's private internal monologue. An unauthenticated public deployment = anyone can read the agent's private thinking and its entire conversation history.
- `source` spoofing: an anonymous caller can POST `{ "source": "heartbeat" }` to `/chat` to force a single heartbeat LLM turn (billed), or `{ "source": "timer" }` to bypass DND. Machine-originated sources (timer/heartbeat) directly trust the body's `source` field.
- Fix: set `ALIVE_AUTH_TOKEN` (or gateway-level auth in front of the whole function); without schedules configured, the agent never wakes on its own.
