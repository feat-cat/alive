# alive

**English** | [简体中文](README.zh-CN.md)

[![Deploy with EdgeOne Makers](https://cdnstatic.tencentcs.com/edgeone/pages/deploy.svg)](https://edgeone.ai/pages/new?repository-url=https%3A%2F%2Fgithub.com%2Ffeat-cat%2Falive&install-command=npm%20install&build-command=npm%20run%20build%3Amakers&output-directory=dist)

> alive — an autonomous agent living on EdgeOne Makers. On every heartbeat it freely decides what to do: think, journal, push a small project forward, or simply rest. Its personality slowly grows inside `MEMORY.md`.

`alive` is an autonomous agent kernel running on EdgeOne Makers Functions: no web UI, no long-running process — everything starts on demand. The agent is driven by **heartbeats** — on each one it combines the current moment, its own memory (`MEMORY.md`) and the full tool registry, and **freely decides** what to do right now rather than picking from a fixed menu. It "remembers" itself between turns through strongly-consistent Blob storage and the conversation store.

## Features

- **Heartbeat (free-form)** — the only main entry point. The AI decides on its own: pure thinking / journaling (zero sandbox cost), calling `workspace_*` to work on a project (the only path that opens a sandbox), organizing its memory, or resting with a single line. **Not every heartbeat must produce output.**
- **Chat** — `POST /chat`, **SSE streaming by default** (typewriter effect), sharing one history with the heartbeat (`SELF_ID=eo-self` — private thoughts and user conversations live as one); it also carries the **full tool registry**, so it can both chat and get things done.
- **Image input (multimodal)** — pass base64 `data:` URLs in `/chat`'s `images[]`; when the model lacks vision it retries once and degrades to text-only.
- **Full tool registry (24 built-in + MCP-extensible)** — blob persistence, diary, chatlog history search, workspace sandbox, web search/fetch/download, DND do-not-disturb, decline, plus any public MCP server via `ALIVE_MCP_SERVERS`.
- **Four-tier memory** — store context (auto-compact), Blob diary, `MEMORY.md` (the AI's "self"), JSONL chatlog archive (complete, append-only, never compacted, including DeepSeek reasoning).
- **History archive** — `GET /history` reads the complete chatlog archive (fully queryable even after compaction), with keyword search.
- **Do-not-disturb (DND)** — the AI sets its own silent windows, blocking user/heartbeat/timer sources; blocked messages still enter context.
- **Customizable persona** — all prompt copy lives in `prompts.json`; edit a single file after cloning to customize its speaking style.

## Quick deploy

```bash
edgeone makers link
edgeone makers env set ALIVE_TZ Asia/Shanghai       # optional: Beijing time
edgeone makers env set ALIVE_AUTH_TOKEN <your-token>   # required for public deployments
edgeone makers deploy
```

Verify (every request must carry the `makers-conversation-id` header — a platform requirement, missing it returns 400; if `ALIVE_AUTH_TOKEN` is set, also add `-H 'authorization: Bearer <token>'`):

```bash
curl -X POST https://<your-deployed-domain>/chat -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' -d '{"message":"[system: heartbeat]","source":"heartbeat"}'
curl -N -X POST https://<your-deployed-domain>/chat -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' -d '{"message":"hello"}'
curl https://<your-deployed-domain>/history?days=30 -H 'makers-conversation-id: eo-self'
```

Alternatively, click the **Deploy with EdgeOne Makers** button at the top, or fork this repo to your own GitHub and deploy from there through the same entry point — neither requires a local environment (no Node install, no `npm install` / typecheck / test).

## Key configuration

- **Model** — `AI_GATEWAY_MODEL` (default `@makers/deepseek-v4-flash`; `[1m]`/`[256k]` window markers, `:none|:low|:medium|:high|:max` reasoning tiers)
- **Timezone** — `ALIVE_TZ=Asia/Shanghai`
- **Auth** — `ALIVE_AUTH_TOKEN` (required for public deployments — otherwise anyone can read the agent's private thoughts and full history, and fake a `source: heartbeat` to trigger billed turns)
- **MCP** — `ALIVE_MCP_SERVERS` (comma-separated server URLs; `name:https://…` prefixes and `#token` supported)
- **Autonomous rhythm** — `edgeone.json` currently has no schedules; wake the agent by periodically POSTing `/chat` (`source: heartbeat`) from console scheduled tasks / alive-timekit-mcp / external cron

## Docs

- [Architecture](docs/en/architecture.md) — the two main paths, system-prompt composition, four-tier memory, DND, MCP, tool registry, model-loop bounds
- [Files](docs/en/files.md) — what every file/module does
- [Environment variables](docs/en/env-variables.md) — every variable, its purpose and how it's read
- [Configuration guide](docs/en/configuration.md) — prompt customization, model, timezone, auth, MCP, and full deploy steps

## Known limitations

- **Browser cross-origin direct calls are not supported.** The alive endpoints don't handle OPTIONS preflight (the EdgeOne platform layer intercepts them), so calling `/chat` etc. directly from a browser frontend fails. Use a local proxy (`web/server.mjs`) or let your gateway allowlist the request instead.
- **`x-gateway-quota-bypass` header pending confirmation** — every AI Gateway request carries `x-gateway-quota-bypass: true` (inherited from the deepseek-harness template). Whether the real gateway needs it is unverified; if deployment proves it's ignored, delete that header in `agents/_llm.ts`.

## Development

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test tests/*.test.ts (node:test, fully mocked, no network/platform dependency)
```

## License

MIT
