# Architecture

> This document describes the runtime architecture and key design decisions of `alive`. It describes a **snapshot**: the code evolves quickly, so if you find any discrepancy with the code, trust the code and feel free to come back and fix the docs.

`alive` is an autonomous agent kernel running on EdgeOne Makers Functions. It has **no persistent process**: on every request the function is started on demand, runs (a bounded number of LLM calls plus a little state I/O), and ends. The agent's "self" — identity, personality, memory — does not live in memory; it is persisted in strongly-consistent Blob and the conversation store, and stays consistent across requests and restarts.

```
EdgeOne Makers Functions (started on demand, no long-running process)
        │  cron / manual curl wake-up
        ▼
  /chat endpoint (the only HTTP entry point)
        │
        ├─ source=user       → chat mode (runChat / SSE streaming)
        ├─ source=heartbeat  → heartbeat mode (runHeartbeat, free-form)
        └─ source=timer      → alive-timekit-mcp scheduled message (same path as user, only the source differs)
```

## Two main paths

`edgeone.json` **no longer has a `schedules` field** — scheduled wake-ups are triggered by an external party (EdgeOne Makers console, alive-timekit-mcp, GitHub Actions, or anyone who can POST) sending a request to `/chat`. The `source` field in the request body decides which path runs (`onRequest` in `chat.ts`):

- **`source: "user"` (also the default) → chat path**. System prompt = `PERSONA_HEAD` + `CHAT_MODE`. `CHAT_MODE` is an attitude demonstration of "someone is talking to you" (see below), telling the model this is not solitude. SSE streaming by default (`text/event-stream`, typewriter effect); `?stream=false` or `{ "stream": false }` falls back to one-shot JSON.
- **`source: "heartbeat"` → heartbeat path**. System prompt = `PERSONA_HEAD` + `HEARTBEAT_SYSTEM`. This is the agent's autonomous turn: first auto-compact the store, then append a trigger message tagged `[system: heartbeat]` to the history, read state and MEMORY.md, then run a **bounded** LLM tool loop (`HEARTBEAT_MAX_TURNS=16`, 100s wall-clock budget `PLAY_TURN_TIMEOUT_MS`). The AI freely decides: pure thinking / journaling (zero sandbox cost), calling `workspace_*` to work on a project (the only path that opens a sandbox), organizing its memory, or resting with a single line. When done it returns the `{ ok, text, turns, toolCount, touchedSandbox, savedFiles, now }` envelope.
- **`source: "timer"` → alive-timekit-mcp scheduled message**. Handled on the same path as `user`, only the source participates in do-not-disturb (DND) determination.

The heartbeat's `replayMode` (replying to someone waiting) is **not distinguished by the `source` field**, but by the **trigger message content**: before appending the trigger message, `runHeartbeat` checks `hasPendingUserMessage` (whether the most recent non-structural store row is a real user message); if someone has not been replied to yet, the trigger message starts with `HEARTBEAT_REPLY_USER` ("reply to them now"), while the system prompt still only contains `HEARTBEAT_SYSTEM` — the two modes share the same heartbeat path.

**The trigger message's `time:` line comes from atm's inbound message and is kept verbatim**: atm sends `[system: heartbeat]\ntime: …` (formatted with its `TIMEZONE` env var, e.g. `2027-01-02T00:00:05+08:00 (Asia/Shanghai)`); alive extracts it with `extractInboundTime` (regex `/^time:\s*(.+)$/m`) and reuses that value unchanged — offset and zone name are preserved, never regenerated. **Only when the inbound message has no `time:` line** does alive fall back to `zonedIsoNow(ALIVE_TZ)` (offset + zone name with a valid zone, UTC ISO `nowIso` otherwise). The `## 现状` section onward is assembled by alive. **Heartbeats have a 5-minute dedupe window** (`HEARTBEAT_DEDUPE_MS=5*60*1000`): `runHeartbeat` first reads the recent store rows; if a `kind:'heartbeat'` row already exists with a `createdAt` inside the last 5 minutes, the request is a retry (e.g. the previous turn ran 143s and its HTTP response was cut at the platform's ~120s ceiling, so atm retried 60s later) and it returns `{ ok: true, deduped: true, text: '' }` immediately — no trigger row, no LLM call, no diary. 5 minutes is far below the normal 4-hour heartbeat period, so regular wake-ups are unaffected.

The currently routable entry points are `/chat`, `/file`, `/history`, `/stop`.

## System-prompt composition

All agent-facing prompt copy lives in the repo-root `prompts.json`, bundled into the code at build time via `import … with { type: 'json' }` (**not read from the filesystem at runtime**). After cloning, edit this one file to customize the speaking style. Missing/corrupt **fields** (absent or non-string) automatically fall back to the built-in defaults in `agents/_prompts.ts` (`prompt(key)`) — field-level edits are safe. A **syntactically invalid JSON file is not recoverable**: it breaks the build/deploy (catchable via `npm run typecheck` or a build). After editing, validate once with `node -e "JSON.parse(require('fs').readFileSync('prompts.json','utf8'))"`.

| Field | Purpose |
| --- | --- |
| `PERSONA_HEAD` | Persona head: `现在是 $TIME。\n\n## 我的记忆（MEMORY.md）\n$MEMORY` — injects only the two dynamic, necessary things: the current moment and the "self" the AI has written in MEMORY.md. |
| `CHAT_MODE` | The chat-path section. Starts with "## 现在的情况：有人正在和你说话" ("## What's going on: someone is talking to you"), an **attitude demonstration** rather than a fill-in-the-blank template: have a take, skip the pleasantries, be terse, call things out, natural jokes are fine, and "use tools sparingly, rely on curiosity". Ends with an explanation of the `[system: …]` message markers. |
| `HEARTBEAT_SYSTEM` | The heartbeat-path section. A demonstration-style speaking lesson ("be short — if one sentence suffices, never use two / have feelings, don't summarize / don't explain yourself / never start with 'as an AI' / having a take is fine") plus a solitude narrative of "every heartbeat is a waking" and "a reality that belongs only to you" (the sandbox is expensive, the diary is your private space, MEMORY.md is yourself, honesty is the bottom line, a per-round tool ceiling set by the system — no hard-coded number, no tools on the final round). Also ends with the message-marker explanation. |
| `MEMORY_SEED` | Birth seed. On first run (when MEMORY.md doesn't exist) written by `ensureMemorySeed` — "a letter from a newborn AI to its future self" ("You're not a chatbot. You're becoming someone."), with three blank sections (who I am / the person I know / what I've learned), "what to do at first meeting", a living-tools guide, and a note that it can be deleted after being absorbed. **Written only once, never overwrites existing memory.** |
| `COMPACT_SYSTEM` | Compaction prompt: folds old conversation into a plain-text summary of ≤200 characters, no fabrication, no retelling. |
| `HEARTBEAT_SOLITUDE` | Solitude trigger text: "此刻想做什么就做什么。如果你的决定需要工具，直接调用它们。" ("Do whatever you want to do right now. If your decision needs tools, just call them.") |
| `HEARTBEAT_REPLY_USER` | Reply-to-waiter trigger text: "有人刚给你发过消息还没等到回复——现在就回他。" ("Someone sent you a message and hasn't heard back — reply now.") |
| `VISION_UNSUPPORTED_NOTE` | Vision-degradation note: appended to the system prompt when the model can't see images, so the model knows the user sent a picture and should answer in text. |
| `TOOL_ONLY_REPLY_NOTE` | Neutral closing for a tool-only round cut short by the budget: "（这一轮以工具调用结束，没有生成正文）" ("This round ended with tool calls and produced no text."). |

**Placeholders**: `$NAME` markers in prompt text are replaced by `replacePrompt` at runtime; markers not provided stay literal:

- `$TIME` — the current moment (`buildPersona` injects `现在是 YYYY-MM-DD 星期X HH:mm`).
- `$MEMORY` — the MEMORY.md content (clamped to 6K, `clampMemoryForContext`).
- `$LAST_ACTIVITY` — how long since the last activity ("X 分钟前 / X 小时前 / 从未" — "X minutes ago / X hours ago / never"; used only in the heartbeat trigger message).
- The heartbeat trigger's `time:` line **reuses the value from atm's inbound message** (`extractInboundTime`, `/^time:\s*(.+)$/m`); alive does not regenerate it. Only when the inbound message has no `time:` line does it fall back to `zonedIsoNow(readTimeZone(context))` — `YYYY-MM-DDTHH:mm:ss±HH:MM (zone name)` when `ALIVE_TZ` is valid, otherwise UTC ISO (`…Z`).

Assembly:

```
Chat:     system = PERSONA_HEAD($TIME,$MEMORY) + "\n\n" + CHAT_MODE
Heartbeat: system = PERSONA_HEAD($TIME,$MEMORY) + "\n\n" + HEARTBEAT_SYSTEM
Trigger:  [system: heartbeat]\ntime: $TIME\n\n## 现状\n- 距上次活动：$LAST_ACTIVITY\n\n<solitude or reply text>
```

## Four-tier memory

Maintained by `_memory.ts`, centered on a **dual-store convention**: `context.store` feeds the model (foldable by compaction), while Blob `chatlog/` keeps the complete history (JSONL, append-only, **never** touched by compaction). Every history-producing call site goes through the unified `persistHistory(context, conversationId, role, content, options?)` — writing both the store row and archiving the same message to `chatlog/YYYY-MM-DD.jsonl` (best-effort: Blob failure degrades without breaking the main flow).

1. **Context (context.store message history)**. Heartbeat and chat share the **same fixed conversation** `SELF_ID=eo-self` — private thoughts and user conversations live in **the same history**, as one. Every request feeds the model a **standard messages array**: `loadMessages` reads the store on demand (`STORE_READ_LIMIT=100` rows max, the platform's `getMessages` limit range is [1,100], passing a larger value throws `MemoryValidationError`), restores each message to its own `{ role, content }` entry, and passes them straight to the API as `messages` — no concatenated clamped text blocks. Tool calls are recorded into history as assistant `kind:'tool'` entries via `recordToolCalls`, replayed like any other round. Messages grow forever, so before each heartbeat decision **auto-compact** runs (`maybeCompact`): **token-triggered** — `estimateMessageTokens` (`content.length / 4`, a rough estimate) accumulates the token usage of all store messages; when it reaches `COMPACT_TOKEN_TRIGGER=0.7` of `resolveContextWindow` (parses the `[1m]` window marker of `AI_GATEWAY_MODEL`; default `DEFAULT_CONTEXT_WINDOW=256_000`), the **oldest 5%** (`COMPACT_TOKEN_OLD_RATIO=0.05`) of tokens is folded into one `summary` message (a single LLM call `maxTurns:1`, `maxTokens:400`, `temperature:0.4`), **writing the summary first, then deleting old messages** (summary first — worst case is duplicated context, never data loss). When the LLM is unavailable it degrades to skipping, never blocking the heartbeat.

   **Message identity markers.** System-originated history is explicitly marked so the model never mistakes it for real conversation (`withSystemIdentity`): heartbeat wake triggers load as `[system: heartbeat]` (role stays `user`, kind=`heartbeat`), compact summaries as `[system: compact]` (role stays `assistant`, kind=`summary`); alive-timekit-mcp scheduled messages start with `[system: timer]` and are stored verbatim. DND-blocked rows (kind=`dnd-blocked`) carry **no prefix** and are returned verbatim, so the model reads them as ordinary incoming mail on the next user turn. Ordinary user/assistant/tool messages pass through unchanged; content that already starts with `[system: ` never gets the prefix added again. The `SYSTEM_HISTORY_GUIDANCE` explanation is now embedded at the end of `CHAT_MODE` and `HEARTBEAT_SYSTEM` — "content prefixed with `[system: …]` is not the user speaking".

2. **Diary (Blob `memory/daily/YYYY-MM-DD.md`)**. The AI writes freely, whatever it wants. The `diary_append` tool auto-appends to **today's** file with a timestamp (`\n- [ISO] content`), **never overwrites** older entries, and optionally takes `day=YYYY-MM-DD` to target another day; the underlying `appendDailyLog` serializes appends to the same day within a process. **The diary is not auto-injected into context**: when the AI wants to look back it actively calls `diary_read` (read a day / omit the argument to list the last 7 days of files) and `diary_search` (case-insensitive keyword search over the last N days, default 14, clamped 1-90). Cost only happens when actually needed.

3. **Long-term notes (Blob `memory/MEMORY.md`)**. The AI's "self" — identity, personality, what it knows about the user, common sense, long-term memory. Write whenever you want, no forced distillation, never auto-rewritten. First written by `ensureMemorySeed` as the birth seed, then maintained by the AI itself; forced-injected into every system prompt (clamped to 6K). Bounded: when `appendMemoryNote` exceeds `MEMORY_LIMIT=60KB` it **keeps the trailing 60KB** (newest notes are never lost); the cut-off old content is appended to `memory/archive/YYYY-MM-DD.md`.

4. **Chatlog archive (Blob `chatlog/YYYY-MM-DD.jsonl`)**. The **complete, append-only** conversation history, structured JSONL — one JSON record per line: `{ role, kind, content, ts, reasoningContent?, turn?, metadata? }`. Every message that touched the store (heartbeat triggers, AI replies, tool calls, compact summaries, error records) is archived by `persistHistory` / `appendChatlogRecord`. Assistant records save the **thinking process** (`reasoningContent`, from the model's `reasoning_content`) — **only into the JSON archive, never into a compact-managed store row**, keeping the model context concise while the full thinking stays queryable anytime via `/history` and the `chatlog_*` tools. Chat records additionally carry a **`turn`** (the round within one user request, starting at 1): a multi-tool request is archived in true event order as 思考 → 工具 → 思考 → 工具 → 回答 (thinking → tool → thinking → tool → answer), **each round's own thinking in its own record** (no cross-round concatenation) — the frontend rebuilds the interleaved timeline straight from the archive order. Compact folds/deletes store rows only and **never touches** these files. Same-day appends are **serialized within a process** (`chatlogAppendQueues` queues by calendar day), so concurrent `/chat` + heartbeat writes to one day's file never drop lines to a last-writer-wins race. Retrieval:
   - **`GET /history`** — reads the archive (not the store), so even after compaction the full history is queryable. Params: `?conversation_id=eo-self` (default), `?days=30` (1–90), `?keyword=…` (case-insensitive search over `content` and `reasoningContent`), `?limit=200` (1–1000), `?include=all` (includes heartbeat triggers + compact summaries; the default hides `kind=heartbeat` and `kind=summary`). Returns `{ ok, messages: [{ role, content, kind, ts, reasoningContent?, turn? }], conversationId, days, count }`.
   - **`chatlog_search`** — keyword search across the archive (content + reasoning), returning matching structured messages per day (default 30 days, clamped 1-90).
   - **`chatlog_read`** — read one day (`chatlog/YYYY-MM-DD.jsonl`) or the last N days of the complete archive (default 7 days, clamped 1-90).
   Both chatlog tools are zero-sandbox, pure strongly-consistent Blob reads, registered in the full tool registry.

Blob keys prefixed with `memory/` are **agent-global** (not prefixed per conversation, see `scopedBlobKey`); other keys are isolated per conversation under `projects/<conversation>/…`.

## Do-not-disturb (DND)

`_dnd.ts` implements the agent's own "silent switch". The AI can set a DND window (`dnd_set`), clear it (`dnd_clear`), and check it (`dnd_get`). While a window is active, incoming messages whose `source` is in the blocked set (`user` / `heartbeat` / `timer`) are **not replied to immediately**: they are still written to store + chatlog (entering context, processed next time), but the request directly returns a 200 JSON acknowledgment `{ ok: true, dnd: 'blocked', source }` — no LLM run, no stream.

- **Source determination only looks at the request body's `source` field** (`resolveRequestSource`): `timer` / `heartbeat` map as-is, everything else / missing maps to `user`. The `[system: …]` prefix in messages is only a human/model-readable marker and never participates in the decision. This is a self-hosted project, and `ALIVE_AUTH_TOKEN` / the `#token` of MCP guard the endpoints. Note that `source: "heartbeat"` is publicly exposed: an anonymous caller POSTing `{ "source": "heartbeat" }` can trigger one heartbeat LLM turn — on a public deployment you must set `ALIVE_AUTH_TOKEN` (see env-variables.md).
- **State lives in the system-reserved area `_internal/dnd.json`** (invisible to and untouchable by the AI): only the system-level helpers in `_internal.ts` can read/write it, the AI's generic blob tools (`scopedBlobKey`) refuse these keys, and `blob_list` never lists them. After a window expires, `dnd_get` reads as "no DND".
- **Blocked messages enter context**: `persistBlockedMessage` in `chat.ts` stores them with `kind:'dnd-blocked'` (the same tag in both store and chatlog), `loadMessages` returns them verbatim (no `[system: …]` prefix), so on the next user turn the model sees them and treats them as ordinary incoming mail; the merge detector also skips `dnd-blocked` rows (not a resend candidate), and heartbeat's `hasPendingUserMessage` skips them too — being blocked is not "someone waiting for a reply".

`dnd_set` params: `durationSeconds` (1–43200, over-long values clamp to 12 hours, default 12 hours), `expiresAt` (ISO or millisecond timestamp, must be in the future; mutually exclusive with durationSeconds, durationSeconds wins), `blocked` (`['user','heartbeat','timer']` array, default = all three blocked), `reason` (optional, ≤200 characters).

## MCP client

`_mcp.ts` implements an MCP (Model Context Protocol) Streamable HTTP client (protocol version 2025-03-26), letting the agent reach **any public HTTP MCP server** and inject its tools into the tool table — the tool surface is "infinitely extensible".

- **Configuration**: `ALIVE_MCP_SERVERS` (comma-separated server root URLs). Custom tool-name prefixes are supported (`name:https://…`; prefix limited to letters/digits/`_`/`-`, lowercased; defaults to the URL hostname) and a `#token` after the URL (sends `Authorization: Bearer <token>` on every request, for authenticated servers like alive-timekit-mcp). **https only** (SSRF protection: plain http is skipped); unreachable servers are skipped and logged, **never blocking** the 30 built-in tools (best-effort).
- **Connection flow**: `initialize` (captures `Mcp-Session-Id`) → `notifications/initialized` (fire-and-forget, failures ignored) → `tools/list`. Each request has a 15s timeout (`MCP_DEFAULT_TIMEOUT_MS`). Clients are cached per instance (`mcpClientCache`), no repeated handshakes within the same instance; concurrent discovery of the same URL is deduplicated (`mcpInFlight`).
- **Tool injection**: each server's tools are named `<name>_<tool>` (e.g. `sched_timer_create`), **making it impossible to shadow a built-in tool**; even if a server happens to also have a tool called `web_search`, it only becomes `<server>_web_search`. `tools/call` failures return `{ content, isError: true }`, never throwing. Tool results are truncated to `MCP_TOOL_RESULT_MAX=4000` characters.

The built-in tool table currently has **30 tools** (`buildTools` in `_tools.ts`):

- **blob (7)**: `blob_read` / `blob_write` / `blob_edit` / `blob_list` / `blob_delete` / `blob_to_sandbox` / `blob_from_sandbox` — strongly-consistent Blob persistence. `blob_read` and `workspace_read` support `asMedia:true` to return image-typed keys (png/jpg/jpeg/gif/webp extensions, ≤4MB) as OpenAI multimodal `image_url` content, letting the model "see" images.
- **workspace (5)**: `workspace_list` / `workspace_read` / `workspace_write` / `workspace_edit` / `workspace_run_command` — sandbox workspace tools; writes are mirrored to Blob (`projects/<conversation>/workspace/…`) as they happen, and at turn end if any were used `snapshotWorkspaceToBlob` snapshots all files including command artifacts back to Blob. **Only calling these tools opens a sandbox.**
- **browser (5)**: `browser_fetch` / `browser_screenshot` / `browser_click` / `browser_type` / `browser_evaluate` — the EdgeOne-native real-Chromium surface (`context.sandbox.browser`): JS-rendered fetch, screenshots (stored as PNG blobs under `screenshots/…` so `blob_read … asMedia:true` can "see" them), clicks, typing and in-page JS evaluation. Gated on the sandbox exposing a `browser`; otherwise each tool returns a clear "沙箱浏览器不可用" error, never crashing.
- **diary (3)**: `diary_append` / `diary_read` / `diary_search`.
- **chatlog (2)**: `chatlog_read` / `chatlog_search`.
- **dnd (3)**: `dnd_set` / `dnd_clear` / `dnd_get`.
- **web (3)**: `web_search` (anonymous AnySearch) / `web_fetch` (EdgeOne-native fetch + local HTML stripping) / `web_download` (downloads files into Blob, ≤25MB).
- **decline (1)**: `decline_response` — the model's explicit "choose not to respond" exit; calling it ends the round immediately without producing text and writes a `kind:'declined'` context row.
- **send_file_to_user (1)**: `send_file_to_user` — the agent's "give this blob file to the user" exit; it validates the blob key (rejecting `memory/` and `_internal/`), confirms the blob exists, and returns a `deliverFile` intent (key/name/mime/size). The /chat turn then surfaces it as a `file` SSE event (streaming) or a `files` JSON field (heartbeat / ?stream=false) with a `/file?key=…` download URL the frontend can hit (images are served inline so the browser shows them).

The `_internal/` area is hidden from the AI: `scopedBlobKey` throws "no permission" for `_internal/`, `blob_list` never lists it (even when `_internal/` is explicitly requested), and only system code accesses it through `_internal.ts` helpers. Currently stored under `_internal/`: DND state, the turn-active marker (`_internal/turn-active-<conv>.json`), and the interjection queue (`_internal/queue-<conv>.json`).

## Bounds of the model loop

All model loops are bounded ("platform rule #10: loops must have an upper bound"):

- **`chatCompletion` (blocking path)**: `maxTurns` (heartbeat=16, chat=32, compact=1), 90s timeout per gateway request (`LLM_TIMEOUT_MS`), transient failures auto-retried (429/5xx/network, at most 3 retries with 2s/5s/10s backoff or `Retry-After`); at most `MAX_TOOLS_PER_TURN=4` tools per round (4 is a ceiling, not a target — the persona tells the AI that usually one is enough), the 5th and later are truncated with a system note appended; tool-result backfill has a cumulative budget `TOOL_RESULT_CONTEXT_BUDGET=32K` (after exceeding it the turn winds down early, no further gateway requests); the final round withholds tools, forcing the model to close in words. Chat additionally has a wall-clock budget independent of the request signal (`ALIVE_TURN_TIMEOUT_MS`, shared with heartbeat and falling back to the 100s `PLAY_TURN_TIMEOUT_MS` default; `0` = unlimited), ending with "这条请求跑太久了，请重新发一次。" ("This request ran too long, please send it again.").
- **`streamChatCompletion` (streaming path)**: equally bounded. Tool rounds don't degrade: `tool_call` / `tool_result` advance through the stream in full typewriter style, the next round keeps streaming after result backfill, and the final reply is always an `ai_response` with `"streamed": true`.
- **Outbound message normalization (`normalizeOutboundMessage`)**: the DeepSeek V4 gateway's strict serde requires non-system messages to carry a `name` field and `tool_calls` in OpenAI-standard wrapping — sending flat shapes 400s (`messages[i]: missing field name`). Tools are also wrapped as `{ type: 'function', function: { name, description, parameters } }`, with `parameters` a complete JSON Schema (`{ type: 'object', properties, required }`, all keys required). This normalization only happens at send time; the internal registry and messages stay flat.

## Never crash (rule #11)

All endpoints map exceptions to stable JSON errors via `errorResponse` (abort-class → 499, everything else → 500); the tool executor catches errors and returns `{ isError: true }` instead of throwing. Mid-stream SSE failures are delivered as `error_message` events; the stream always ends with `data: [DONE]`, with a ~5s `ping` frame keeping long connections/proxies alive.

## Endpoint list

| Endpoint | Method | Auth | Description |
| --- | --- | --- | --- |
| `/chat` | POST | Bearer when `ALIVE_AUTH_TOKEN` is set | The only main entry. `source=heartbeat` → heartbeat path; `source=timer` → scheduled message; anything else → chat path (SSE by default, `?stream=false` / `{stream:false}` falls back to JSON). Supports `images[]` image input (base64 `data:` URLs, ≤3 images, ≤4MB each, only png/jpg/jpeg/gif/webp). |
| `/file` | GET | Same | Downloads a blob file the agent delivered via `send_file_to_user` (`?key=<blobKey>`); rejects `memory/`/`_internal/` keys, 404 for missing blobs, serves inline for images. |
| `/history` | GET | Same | Reads the complete chatlog archive. |
| `/stop` | POST | Same | Aborts an active run for a conversation (delegates to platform `abortActiveRun`). |
