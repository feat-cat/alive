# Environment Variables

## Variable table

| Variable | Required | How it's read | Purpose |
| --- | --- | --- | --- |
| `AI_GATEWAY_API_KEY` | Yes | `context.env` (`envString`) | AI Gateway key. When missing, `requireGatewayEnv` throws `Missing environment variable: AI_GATEWAY_API_KEY`. Auto-injected at deploy time by the EdgeOne Makers CLI. |
| `AI_GATEWAY_BASE_URL` | Yes | `context.env` | AI Gateway base URL (a trailing slash is stripped), requests go to `${BASE_URL}/chat/completions`. Auto-injected. |
| `AI_GATEWAY_MODEL` | No | `context.env` | Model name, default `@makers/deepseek-v4-flash`. Supports the `[1m]`/`[256k]` context-window markers and `:none\|:low\|:medium\|:high\|:max` reasoning-tier suffix (details below). |
| `ALIVE_TZ` | No | `context.env.ALIVE_TZ` (`readTimeZone`) | IANA timezone for the wall clock shown to the AI (e.g. `Asia/Shanghai`). EdgeOne Functions run in UTC, so for Beijing time set `ALIVE_TZ=Asia/Shanghai`; unset/empty = function-local timezone; an invalid timezone name makes `Intl.DateTimeFormat` throw and falls back to local. **Only a fallback for the heartbeat trigger message's `time:` line**: normally alive reuses the `time:` value from atm's inbound message verbatim (atm renders it with its `TIMEZONE`, e.g. `…+08:00 (Asia/Shanghai)`); only when the inbound message has no `time:` line does alive generate one with `zonedIsoNow(ALIVE_TZ)` — offset and zone name with a valid zone, UTC ISO (`…Z`) when unset/invalid. |
| `ALIVE_MCP_SERVERS` | No | `context.env` | Comma-separated list of public MCP server root URLs. Each server's tools are injected as `<name>_<tool>`. Supports the `name:https://…` short prefix and a `#token` after the URL. https only; unreachable servers are skipped (best-effort). |
| `ALIVE_AUTH_TOKEN` | No* | `context.env` (`authToken`) | Optional Bearer token. When set, `/chat`, `/file`, `/history`, `/stop` require `Authorization: Bearer <token>` (exact, case-sensitive comparison; note: not timing-safe). **Required for any public deployment.** |
| `ALIVE_LLM_EXTRA` | No | `context.env` (`parseLlmExtraEnv`) | Optional **raw JSON object** string whose top-level properties are merged (highest priority) into every LLM request body sent to the AI Gateway. Only keys on a **sampling whitelist** override the fixed defaults (`temperature`, `max_tokens`, `top_p`, `reasoning_effort`, `thinking`, `seed`, `presence_penalty`, `frequency_penalty`); structural fields (`model`, `stream`, `messages`, `tools`) are never overridable. alive does NOT parse/validate the content — it only passes through whitelisted keys. Invalid JSON is ignored silently. |
| `ALIVE_MAX_TOOLS` | No | `context.env` (`resolveMaxTools`) | Max tools executed per LLM round, **shared by chat and heartbeat**. A positive integer → that value (**clamped to 8** as a hard ceiling); `0` → **tools disabled** (no tool definitions are sent to the model, an equivalent of a pure-text conversation); unset/invalid/negative → the default `MAX_TOOLS_PER_TURN` (4). |
| `ALIVE_TURN_TIMEOUT_MS` | No | `context.env` (`resolveTurnTimeoutMs`) | Whole-turn wall-clock budget in ms, **shared by chat and heartbeat**. A positive integer → that many ms bound the entire turn (LLM rounds + tool execution + sandbox commands); `0` → **unlimited** (no wall-clock abort is armed; only `ALIVE_MAX_TOOLS` and the platform ~30min ceiling bound the turn); unset/invalid/negative → the default `PLAY_TURN_TIMEOUT_MS` (100s). |
| `ALIVE_DND_SOURCES` | No | `context.env` (`resolveDndSources`) | Comma-separated list of sources the AI may block via `dnd_set` (default `user,heartbeat,timer`). A `none` marker anywhere disables DND entirely (no `dnd_set`/`dnd_clear`/`dnd_get` tools are registered). Custom sources (e.g. `mail`) are allowed. The decision always keys on the request body's `source` field. |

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
- **https only** (plain http is skipped, SSRF protection); invalid/unreachable servers are skipped and **never block** the 30 built-in tools.
- Example:
  ```
  ALIVE_MCP_SERVERS=sched:https://<mcp-server>#secret,https://b.example.com/mcp#secret
  ```

## ALIVE_LLM_EXTRA in detail

`parseLlmExtraEnv` (`_llm.ts`) reads it (only from `context.env`) and, when the value is a valid **JSON object string**, its **top-level properties are merged (highest priority)** into every LLM request body sent to the AI Gateway — for both **chat and heartbeat** (both go through the same `buildChatBody`).

- alive does **not parse, validate or interpret** the content — it only passes the object's properties through to the request body.
- The merged object is applied **last**, but **only keys on a sampling whitelist** (`LLM_EXTRA_ALLOWED_KEYS`) override the fixed defaults: `temperature`, `max_tokens`, `top_p`, `reasoning_effort`, `thinking`, `seed`, `presence_penalty`, `frequency_penalty`. **Structural fields (`model`, `stream`, `messages`, `tools`) are never overridable** by this config, so an operator setting cannot corrupt the request shape or bypass the code's tool handling.
- A value that is **unset, empty, not an object, or invalid JSON is silently ignored** (the request keeps its defaults) — a malformed config never crashes or fails an LLM request.
- Examples:
  ```
  ALIVE_LLM_EXTRA={"reasoning_effort":"high","thinking":{"type":"enabled"}}
  ALIVE_LLM_EXTRA={"temperature":0.2,"max_tokens":2000,"top_p":0.9}
  ```

## ALIVE_DND_SOURCES in detail

`resolveDndSources` (`_dnd.ts`) reads it (only from `context.env`) to build the set of sources the AI may choose to block with the `dnd_set` tool.

- **Unset / empty / whitespace-only** → the default set `user,heartbeat,timer`, and DND is enabled.
- **Any other comma-separated list** (e.g. `heartbeat,timer,user,mail`) → that exact, de-duplicated set becomes what the AI may block. `user` is blockable too. Unknown / custom names (like `mail`) are valid blockable sources.
- **Contains `none` anywhere** (alone or mixed, e.g. `timer,none`, `none,mail`) → DND is **fully disabled**: no `dnd_set` / `dnd_clear` / `dnd_get` tool is registered for the AI and no incoming message is ever blocked. `none` wins over every other source.
- The DND judgment always keys **only** on the request body's `source` field; a source that is not in the blockable set simply cannot be blocked.

## ALIVE_MAX_TOOLS in detail

`resolveMaxTools` (`_shared.ts`) reads it (only from `context.env`) to control **how many tools the model may run per round of an LLM loop**, and it is **shared by chat and heartbeat** (both the JSON and streaming chat paths in `chat.ts`, plus `heartbeat.ts`, go through the same `resolveMaxTools`). It replaces the previously hard-coded `MAX_TOOLS_PER_TURN=4`.

- **Positive integer** → that value, but **clamped to `MAX_TOOLS_PER_TURN_CAP=8`**: a typo'd huge number (e.g. `999`) must not flood a single round's context or spend — the cumulative `TOOL_RESULT_CONTEXT_BUDGET` still bounds the turn, but capping the per-round batch keeps each round's context pressure predictable. 8 is twice the sane default of 4, generous enough for a bigger parallel batch.
- **`0`** → **tools disabled**: neither chat nor heartbeat sends any tool definition to the model (`tools: []`), making it a pure-text responder — and it never crashes. Suits an agent you only want for plain conversation / diary.
- **Unset / empty / non-numeric / negative** → the default `MAX_TOOLS_PER_TURN=4`. Only a pure unsigned integer is accepted (`"3"`, `"007"`, `"12"` are valid; `"-1"`, `"4.5"`, `"abc"` fall back). Leading/trailing whitespace is trimmed first, so `' 3'` is equivalent to `'3'` (valid → 3).

Examples:
```
ALIVE_MAX_TOOLS=8      # up to 8 tools per round (clamped ceiling)
ALIVE_MAX_TOOLS=0      # disable all tools (pure-text conversation)
ALIVE_MAX_TOOLS=2      # up to 2 tools per round, more sparing
```

## ALIVE_TURN_TIMEOUT_MS in detail

`resolveTurnTimeoutMs` (`_shared.ts`) reads it (only from `context.env`) to control the **whole-turn wall-clock budget** — the LLM rounds plus tool execution of one full turn, **shared by chat and heartbeat** (both the JSON and streaming chat paths in `chat.ts`, plus `heartbeat.ts`, go through the same `resolveTurnTimeoutMs`). On expiry the internal turn signal aborts and chat surfaces "这条请求跑太久了，请重新发一次。"

- **Positive unsigned integer** → that many ms bound the entire turn.
- **`0`** → **unlimited**: no wall-clock abort is armed; the turn is bounded only by the per-round tool budget (`ALIVE_MAX_TOOLS`) and the platform's own ~30-minute ceiling.
- **Unset / empty / whitespace / non-integer / negative** → the default `PLAY_TURN_TIMEOUT_MS` (100s), keeping the heartbeat/chat budget even without explicit configuration. Only a pure unsigned integer is accepted (`"3"`, `"007"`, `"120000"` are valid; `"-1"`, `"4.5"`, `"abc"` fall back to the default). Leading/trailing whitespace is trimmed first, so `' 30000'` is equivalent to `'30000'`.

Examples:
```
ALIVE_TURN_TIMEOUT_MS=60000   # bound every chat/heartbeat turn to 60s
ALIVE_TURN_TIMEOUT_MS=0       # unlimited (no wall-clock abort)
ALIVE_TURN_TIMEOUT_MS=         # (unset) default 100s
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
