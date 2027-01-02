# Configuration Guide

> This guide covers: prompt customization, model configuration, timezone/auth/MCP, and the complete steps for deploying to EdgeOne Makers.

## 1. Prompt customization (prompts.json)

All agent-facing prompt copy lives in the repo-root `prompts.json`. It's bundled into the code at build time (`import … with { type: 'json' }` in `agents/_prompts.ts`), **not read from the filesystem at runtime** — after editing, just `edgeone makers deploy` to take effect.

**Fields** (see the "System-prompt composition" table in architecture.md for details):

- `PERSONA_HEAD` — persona head, with the `$TIME` and `$MEMORY` placeholders.
- `CHAT_MODE` — chat-mode section (someone is talking to you).
- `HEARTBEAT_SYSTEM` — heartbeat decision system (speaking lesson + solitude narrative + a reality that belongs only to you + message-marker explanation).
- `MEMORY_SEED` — birth seed (only written when MEMORY.md is missing).
- `COMPACT_SYSTEM` — compaction summary prompt.
- `HEARTBEAT_SOLITUDE` / `HEARTBEAT_REPLY_USER` — heartbeat trigger texts (nobody waiting / someone waiting for a reply).
- `VISION_UNSUPPORTED_NOTE` — vision-degradation note.
- `TOOL_ONLY_REPLY_NOTE` — neutral closing when a tool-only round is cut short.

**Placeholders**: replaced at runtime; markers not provided stay literal:

| Placeholder | Replaced with |
| --- | --- |
| `$TIME` | The current moment (`现在是 YYYY-MM-DD 星期X HH:mm`, timezone decided by `ALIVE_TZ`) |
| `$MEMORY` | The MEMORY.md content (clamped to 6K) |
| `$LAST_ACTIVITY` | How long since the last activity ("X 分钟前 / X 小时前 / 从未" — "X minutes ago / X hours ago / never"; used only in the heartbeat trigger message) |

**Fallback defaults**: `DEFAULTS` in `_prompts.ts` is strictly identical to the current `prompts.json` values; missing/corrupt **fields** (absent or non-string) degrade to the built-in default via `prompt(key)` — field-level edits are safe. A **syntactically invalid JSON file is not recoverable**: it breaks the build/deploy (catchable via `npm run typecheck` or a build). After editing, validate once with `node -e "JSON.parse(require('fs').readFileSync('prompts.json','utf8'))"`.

**How to edit**: directly edit the corresponding field's string in `prompts.json`. `\n` in JSON is a newline; keep Chinese copy in the same demonstration-style/short-sentence style as the existing content. Verify before changing: `npm run typecheck && npm test`.

## 2. Model configuration

**Switching models / reasoning tiers / context windows**: all through `AI_GATEWAY_MODEL` (injected via `edgeone makers env set`):

```
# switch model + 1M window + low tier
AI_GATEWAY_MODEL=@makers/deepseek-v4.1-flash[1m]:low
# tier only (thinking stays on)
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash:max
# window marker only (default tier)
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash[256k]
# default (nothing configured)
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash
```

- The `[1m]` / `[256k]` window markers only affect the auto-compact trigger (fold the oldest 5% of tokens when token usage ≥ 70% of the window); they are **not sent to the gateway**. Without a marker the default is 256k.
- The `:none|:low|:medium|:high|:max` reasoning tiers map to the gateway's `reasoning_effort` (`:none` disables thinking); the suffix is stripped and `model` only carries the clean name.
- `AI_GATEWAY_API_KEY` / `AI_GATEWAY_BASE_URL` are auto-injected by the Makers CLI — normally nothing to do.
- Note: `@makers/deepseek-v4-flash` may not support image input. If `/chat` gets a 400 when sending images (error text contains image/vision/multimodal), it retries once and strips the images (vision degradation) — when the model can't see images it receives `VISION_UNSUPPORTED_NOTE`.

## 3. Timezone

EdgeOne Functions run in UTC. For Beijing time, set it in `.env.example` / `env set`:

```bash
edgeone makers env set ALIVE_TZ Asia/Shanghai
```

Unset = the function-local timezone. An invalid IANA name in `ALIVE_TZ` falls back to local. The timezone only affects the wall-clock text fed to the AI (`现在是 YYYY-MM-DD 星期X HH:mm`), the heartbeat trigger message's `time:` line **fallback** (normally alive reuses the `time:` value from atm's inbound message verbatim; only when the inbound message has no `time:` line does it use `zonedIsoNow`: `YYYY-MM-DDTHH:mm:ss±HH:MM (zone name)` with a valid zone, UTC ISO otherwise) and the calendar-day split of diary/archive files; it doesn't affect internal timestamps.

## 4. Token auth

```bash
edgeone makers env set ALIVE_AUTH_TOKEN <your-token>
edgeone makers deploy
```

- Once set, `/chat`, `/file`, `/history`, `/stop` require `Authorization: Bearer <token>` (exact, case-sensitive).
- **Required for public deployments.** Without it: anyone can read the full archive (including DeepSeek thinking — the agent's private internal monologue); anyone can POST `{ "source": "heartbeat" }` to trigger billed LLM turns or `{ "source": "timer" }` to bypass DND. Every entry point is behind `/chat`, and `requireAuth` intercepts uniformly.

## 5. MCP integration

```bash
# one server: hostname used as the prefix by default
edgeone makers env set ALIVE_MCP_SERVERS "https://<mcp-server>"
# custom short prefix + Bearer token
edgeone makers env set ALIVE_MCP_SERVERS "sched:https://<mcp-server>#secret"
# multiple servers, comma-separated
edgeone makers env set ALIVE_MCP_SERVERS "sched:https://<mcp-server>#secret,https://b.example.com/mcp#secret"
edgeone makers deploy
```

- Each server's tools are injected as `<name>_<tool>` (`sched:…` → `sched_timer_create`), **never shadowing** built-in tools.
- https only; unreachable servers are skipped and don't block the 30 built-in tools. 15s timeout per request.
- Tool results are truncated to 4000 characters.

## 6. Deploying to EdgeOne Makers

**Before deploying**: an EdgeOne Makers account + CLI (`edgeone`); `AI_GATEWAY_*` is auto-injected by the CLI.

### 6.1 Link the project

```bash
edgeone makers link
```

### 6.2 Set environment variables

```bash
edgeone makers env set ALIVE_TZ Asia/Shanghai       # optional
edgeone makers env set ALIVE_AUTH_TOKEN <your-token>  # required for public deployments
# optional: AI_GATEWAY_MODEL, ALIVE_MCP_SERVERS (see above)
```

### 6.3 Deploy

```bash
edgeone makers deploy
```

### 6.4 Verify

Schedules don't actually fire in local/test environments; after deploying, verify manually (every request must carry the `makers-conversation-id` header — a platform requirement, missing it returns 400; if `ALIVE_AUTH_TOKEN` is set, also add `-H 'authorization: Bearer <token>'` to each):

```bash
# full heartbeat turn (JSON envelope)
curl -X POST https://<your-deployed-domain>/chat -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' \
  -d '{"message":"[system: heartbeat]","source":"heartbeat"}'

# chat (SSE typewriter; -N follows the output)
curl -N -X POST https://<your-deployed-domain>/chat -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' \
  -d '{"message":"hello"}'

# history archive (reads the complete chatlog)
curl https://<your-deployed-domain>/history?days=30 -H 'makers-conversation-id: eo-self'

# abort an active run
curl -X POST https://<your-deployed-domain>/stop -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' \
  -d '{"conversation_id":"eo-self"}'
```

### 6.5 Set the autonomous rhythm

The current `edgeone.json` **has no `schedules` field**. Ways to let the agent wake itself:

1. Configure a scheduled task in the **EdgeOne Makers console** that periodically POSTs the heartbeat request above;
2. Use **alive-timekit-mcp** (a scheduling server pointed to by `ALIVE_MCP_SERVERS`) to send `source: timer` / `source: heartbeat` messages;
3. Use an external cron (e.g. GitHub Actions) to curl on a schedule.

> The free tier's schedules have a minimum interval of 1 day; higher frequency requires the paid plan or an external cron. To keep it "fully idle", don't wake the agent at all — configure no schedule, and it only wakes when you actively POST `/chat`.
