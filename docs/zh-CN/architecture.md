# 架构详解

> 本文档描述 `alive` 的运行时架构与关键设计决策。它描述的是一份**快照**：代码演进很快，如果你发现下面某处与代码不一致，以代码为准，并欢迎回来修正文档。

`alive` 是一个运行在 EdgeOne Makers Functions 上的自主 agent 内核。它**没有常驻进程**：每一次请求到来时函数才被按需启动，跑完（有限次 LLM 调用 + 少量状态读写）就结束。agent 的"自我"——身份、性格、记忆——不是存在内存里，而是持久化在强一致 Blob 和 conversation store 里，跨请求、跨重启都保持一致。

```
EdgeOne Makers Functions（按需启动，无长驻进程）
        │  cron / 手动 curl 唤醒
        ▼
  /chat 端点（唯一的 HTTP 入口）
        │
        ├─ source=user       → 对话模式（runChat / SSE 流式）
        ├─ source=heartbeat  → 心跳模式（runHeartbeat，自由发挥）
        └─ source=timer      → alive-timekit-mcp 定时消息（与 user 同路径，仅来源不同）
```

## 两条主线

`edgeone.json` 里**已经没有 `schedules` 字段**，定时唤醒由外部（EdgeOne Makers 控制台、alive-timekit-mcp、GitHub Actions，或任何能 POST 的人）向 `/chat` 发送一条请求来触发。请求体里的 `source` 字段决定走哪条主线（`chat.ts` 的 `onRequest`）：

- **`source: "user"`（缺省也是它）→ 对话主线**。系统提示词 = `PERSONA_HEAD` + `CHAT_MODE`。`CHAT_MODE` 是一段"有人正在和你说话"的态度示范（见下），告诉模型这不是独处。默认 SSE 流式输出（`text/event-stream`，打字机效果）；`?stream=false` 或 `{ "stream": false }` 可退回一次性 JSON。
- **`source: "heartbeat"` → 心跳主线**。系统提示词 = `PERSONA_HEAD` + `HEARTBEAT_SYSTEM`。这是 agent 的自主回合：先 auto-compact store，再向历史追加一条带 `[system: heartbeat]` 标记的触发消息，读状态与 MEMORY.md，然后跑一个**有界**的 LLM 工具循环（`HEARTBEAT_MAX_TURNS=16`，100s 墙钟预算 `PLAY_TURN_TIMEOUT_MS`）。AI 自由决定：纯思考/写日记（零 sandbox 成本）、调用 `workspace_*` 动项目（唯一会开 sandbox 的路径）、整理记忆，或只留下一句话休息。跑完返回 `{ ok, text, turns, toolCount, touchedSandbox, savedFiles, now }` 封装。
- **`source: "timer"` → alive-timekit-mcp 定时消息**。与 `user` 同路径处理，只是来源参与免打扰（DND）判定。

heartbeat 的 `replayMode`（回复等待中的人）**不是靠 `source` 字段区分**，而是靠**触发文本内容**：`runHeartbeat` 在追加触发消息前先检查 `hasPendingUserMessage`（最近一条非结构性的 store 行是否是真实的 user 消息），若有人还没被回复，触发消息开头换成 `HEARTBEAT_REPLY_USER`（"现在就回他"），系统提示词仍然只有 `HEARTBEAT_SYSTEM`——两个模式共享同一条心跳主线。

**触发消息的 `time:` 行来自 atm 的入站消息并原样保留**：atm 发来 `[system: heartbeat]\ntime: …`（用它的 `TIMEZONE` 环境变量格式化，如 `2027-01-02T00:00:05+08:00 (Asia/Shanghai)`），alive 用 `extractInboundTime`（正则 `/^time:\s*(.+)$/m`）取出该 time 值原样沿用——偏移和时区名都保留，不重新生成。**仅当入站消息里没有 `time:` 行时** alive 才回退 `zonedIsoNow(ALIVE_TZ)`（合法时区带偏移+时区名，未设/非法回退 UTC ISO `nowIso`）。`## 现状` 及之后的部分由 alive 自己拼。**心跳有 5 分钟去重窗口**（`HEARTBEAT_DEDUPE_MS=5*60*1000`）：`runHeartbeat` 入口先读最近 store 行，若已有 `kind:'heartbeat'` 的行且其 `createdAt` 在 5 分钟内，说明这是一次重试（例如上一轮跑了 143s、HTTP 响应在平台 ~120s 上限被掐断后 atm 60s 后重发），直接返回 `{ ok: true, deduped: true, text: '' }`——不写触发消息、不调模型、不写日记。5 分钟远小于正常 4 小时心跳周期，不影响正常唤醒。

当前可路由的入口是 `/chat`、`/file`、`/history`、`/stop`。

## system 提示词组成

所有面向 agent 的提示词文案都外置在仓库根目录 `prompts.json`，构建时通过 `import … with { type: 'json' }` 打包进代码（**不是运行时读文件系统**），clone 后直接改这一个文件就能定制说话风格。**字段级**缺失/损坏（缺失或非字符串）时自动回落到 `agents/_prompts.ts` 里的内置默认文案（`prompt(key)`）——字段级改动是安全的。若 JSON **整体语法错误**则无法兜底：构建/部署会失败（`npm run typecheck` 或构建时可发现），改完后建议本地先跑一次 `node -e "JSON.parse(require('fs').readFileSync('prompts.json','utf8'))"` 校验。

| 字段 | 用途 |
| --- | --- |
| `PERSONA_HEAD` | 人格头：`现在是 $TIME。\n\n## 我的记忆（MEMORY.md）\n$MEMORY`——只注入动态且必要的两样东西：当前时刻、MEMORY.md 里 AI 写下的"自我"。 |
| `CHAT_MODE` | 对话主线专用段。以"## 现在的情况：有人正在和你说话"开头，是**态度示范**而不是填空模板：有观点、别客套、简洁、敢说破、可以自然玩笑，且"少用工具，多用好奇"。结尾嵌入 `[system: …]` 消息标记说明。 |
| `HEARTBEAT_SYSTEM` | 心跳主线专用段。示范式说话课（"短。能一句话说完，绝不说两句 / 有感受，不要总结 / 不要解释自己 / 永远不要以'作为一个AI'开头 / 可以有观点"）+ "每一次 heartbeat 都是一次醒来"的独处叙事 + "只属于你的现实"（沙箱很贵、日记是你的私处、MEMORY.md 是你自己、诚实是底线、每轮有调用工具的上限（由系统设定）、最后一轮没有工具）。结尾同样嵌入消息标记说明。 |
| `MEMORY_SEED` | 出生引导。首次运行（MEMORY.md 不存在）时由 `ensureMemorySeed` 写入，是"新生的 AI 写给未来自己的一封信"（"You're not a chatbot. You're becoming someone."），含三个空白小节（我是谁 / 我认识的人 / 我学会的事）、"第一次见面怎么办"、生活工具引导，以及一段"读完后可以删掉"的说明。**只写一次，绝不覆盖既有记忆**。 |
| `COMPACT_SYSTEM` | 压缩提示词：把旧对话记录压缩成 ≤200 字纯文本摘要，不虚构、不复述。 |
| `HEARTBEAT_SOLITUDE` | 独处触发文本："此刻想做什么就做什么。如果你的决定需要工具，直接调用它们。" |
| `HEARTBEAT_REPLY_USER` | 回复等待者触发文本："有人刚给你发过消息还没等到回复——现在就回他。" |
| `VISION_UNSUPPORTED_NOTE` | 视觉降级注记：模型不支持看图时追加到 system，让模型知道用户发了图、用文本回应。 |
| `TOOL_ONLY_REPLY_NOTE` | 纯工具轮被预算截断时的中性收尾："（这一轮以工具调用结束，没有生成正文）"。 |

**占位符**：提示词文本里的 `$NAME` 标记由 `replacePrompt` 在运行时替换，未提供的标记保持字面量：

- `$TIME` — 当前时刻（`buildPersona` 注入 `现在是 YYYY-MM-DD 星期X HH:mm`）。
- `$MEMORY` — MEMORY.md 内容（clamp 6K，`clampMemoryForContext`）。
- `$LAST_ACTIVITY` — 距上次活动的描述（"X 分钟前 / X 小时前 / 从未"，仅 heartbeat 触发消息使用）。
- 心跳触发消息里的 `time:` 行**沿用 atm 入站消息的值**（`extractInboundTime`，`/^time:\s*(.+)$/m`），alive 不重新生成；仅当入站消息无 `time:` 行时才回退 `zonedIsoNow(readTimeZone(context))`：`ALIVE_TZ` 合法时是 `YYYY-MM-DDTHH:mm:ss±HH:MM (时区名)`，否则是 UTC ISO（`…Z`）。

拼装关系：

```
对话： system = PERSONA_HEAD($TIME,$MEMORY) + "\n\n" + CHAT_MODE
心跳： system = PERSONA_HEAD($TIME,$MEMORY) + "\n\n" + HEARTBEAT_SYSTEM
触发： [system: heartbeat]\ntime: $TIME\n\n## 现状\n- 距上次活动：$LAST_ACTIVITY\n\n<独处或回复文案>
```

## 记忆四层

由 `_memory.ts` 统一维护，核心是**双层存储约定**：`context.store` 负责喂模型（可被 compact 折叠），Blob `chatlog/` 负责保存完整历史（JSONL，append-only，**永不**被 compact 触碰）。所有产生历史的调用点都走统一入口 `persistHistory(context, conversationId, role, content, options?)`——既写 store 也归档同一消息到 `chatlog/YYYY-MM-DD.jsonl`（best-effort：Blob 失败降级，不影响主流程）。

1. **上下文（context.store 消息历史）**。heartbeat 与 chat 共用**同一固定会话** `SELF_ID=eo-self`——私下的思考与和用户的对话在**同一份历史**里，是一体的。每次请求都以**标准 messages 数组**喂给模型：`loadMessages` 按需读取 store（`STORE_READ_LIMIT=100` 条上限，平台 `getMessages` 的 limit 范围是 [1,100]，传更大值会抛 `MemoryValidationError`），把每条消息还原成独立的 `{ role, content }` 条目，直接作为 API `messages` 传入，不再拼接 clamp 文本块。工具调用通过 `recordToolCalls` 以 assistant `kind:'tool'` 记录落进历史，之后的回合像普通轮次一样重放。消息会无限增长，因此每次 heartbeat 决策前先跑 **auto-compact**（`maybeCompact`）：**token 触发**——用 `estimateMessageTokens`（`content.length / 4` 粗略估算）累计 store 全部消息的 token 占用，达到 `resolveContextWindow`（解析 `AI_GATEWAY_MODEL` 的 `[1m]` 窗口标记，默认 `DEFAULT_CONTEXT_WINDOW=256_000`）的 `COMPACT_TOKEN_TRIGGER=0.7` 时，把**最旧的 5%**（`COMPACT_TOKEN_OLD_RATIO=0.05`）token 折叠成一条 `summary` 消息（一次 LLM 调用 `maxTurns:1`、`maxTokens:400`、`temperature:0.4`），**先写摘要再删旧消息**（摘要在前，最坏情况是上下文重复而非丢数据），LLM 不可用时降级跳过，绝不阻塞 heartbeat。

   **消息身份标记。** 系统自动产生的历史会被明确标记，避免模型误认作真实对话（`withSystemIdentity`）：heartbeat 唤醒触发加载为 `[system: heartbeat]`（角色仍是 `user`，kind=`heartbeat`），compact 摘要为 `[system: compact]`（角色仍是 `assistant`，kind=`summary`）；alive-timekit-mcp 定时消息以 `[system: timer]` 开头、原样入库。DND 屏蔽的行（kind=`dnd-blocked`）**不带前缀**、原样返回，让模型在下一次用户回合读起来像普通来信。普通 user/assistant/tool 消息原样通过；内容已以 `[system: ` 开头的行绝不重复加前缀。`SYSTEM_HISTORY_GUIDANCE` 的说明现在嵌入在 `CHAT_MODE` 和 `HEARTBEAT_SYSTEM` 的结尾——"带 `[system: …]` 前缀的内容不是用户说的"。

2. **日记（Blob `memory/daily/YYYY-MM-DD.md`）**。AI 自由写，想写什么写什么。`diary_append` 工具自动追加**今天**的文件、带时间戳（`\n- [ISO] 内容`）、**绝不覆盖**旧条目，可选 `day=YYYY-MM-DD` 指定其他日期；底层 `appendDailyLog` 在进程内对同一天追加做串行化。**日记不自动注入上下文**：AI 需要回顾时主动调 `diary_read`（读某天 / 省略参数列最近 7 天文件）和 `diary_search`（最近 N 天大小写不敏感关键词检索，默认 14 天，clamp 1-90）。成本只在真正需要时发生。

3. **长期笔记（Blob `memory/MEMORY.md`）**。AI 的"自我"——身份、性格、关于用户的了解、常识、长期记忆，想写就写，不做强制蒸馏，从不自动改写。首次由 `ensureMemorySeed` 写入出生引导，之后 AI 自己维护；每次系统提示词强制注入（clamp 6K）。有界：`appendMemoryNote` 超过 `MEMORY_LIMIT=60KB` 时**保留末尾 60KB**（最新笔记不丢），被截掉的旧内容追加到 `memory/archive/YYYY-MM-DD.md`。

4. **聊天记录归档（Blob `chatlog/YYYY-MM-DD.jsonl`）**。**完整、追加式**的对话历史，JSONL 结构化存储，一行一个 JSON 记录：`{ role, kind, content, ts, reasoningContent?, turn?, metadata? }`。凡是写过 store 的消息（heartbeat 触发、AI 回复、工具调用、compact 摘要、error 记录）都由 `persistHistory` / `appendChatlogRecord` 归档。assistant 记录会保存**思考过程**（`reasoningContent`，来自模型的 `reasoning_content`）——**只进 JSON 归档、绝不写进 compact 管理的 store 行**，让模型上下文保持简洁，而完整思考在 `/history` 与 `chatlog_*` 工具里随时可查。chat 记录额外带 **`turn`**（同一次用户请求内的轮次，从 1 开始）：一次多轮工具请求按真实事件序归档为 思考 → 工具 → 思考 → 工具 → 回答，**每一轮自己的思考各占一条记录**（不再跨轮拼接），前端直接从归档顺序重建穿插时间线。compact 只折叠/删除 store 行，**绝不触碰**这些文件。同一天的追加在**进程内串行化**（`chatlogAppendQueues` 按日历日排队），并发 `/chat` + heartbeat 写同一天文件不会因"最后写入者胜"丢行。读取方式：
   - **`GET /history`** — 读归档（不是 store），因此即使被 compact 折叠过，完整历史依然可查。参数：`?conversation_id=eo-self`（默认）、`?days=30`（1–90）、`?keyword=…`（对 `content` 与 `reasoningContent` 大小写不敏感搜索）、`?limit=200`（1–1000）、`?include=all`（包含 heartbeat 触发 + compact 摘要；默认隐藏 `kind=heartbeat` 与 `kind=summary`）。返回 `{ ok, messages: [{ role, content, kind, ts, reasoningContent?, turn? }], conversationId, days, count }`。
   - **`chatlog_search`** — 跨归档关键词搜索（内容 + 思考），按天返回命中的结构化消息（默认 30 天，clamp 1-90）。
   - **`chatlog_read`** — 读某一天（`chatlog/YYYY-MM-DD.jsonl`）或最近 N 天（默认 7 天，clamp 1-90）的完整归档。
   两个 chatlog 工具都是零 sandbox、纯强一致 Blob 读取，注册进完整工具集。

`memory/` 前缀的 blob key 是 **agent 全局**的（不按会话加前缀，见 `scopedBlobKey`）；其它 key 按会话隔离在 `projects/<conversation>/…` 下。

## 免打扰（DND）

`_dnd.ts` 实现 agent 自己的"静音开关"。AI 可以设置免打扰窗口（`dnd_set`）、关闭（`dnd_clear`）、查看（`dnd_get`）。窗口激活期间，`source` 属于被屏蔽集合（`user` / `heartbeat` / `timer`）的来信**不立即回复**：仍然写入 store + chatlog（进入上下文，下次处理），但请求直接返回 `{ ok: true, dnd: 'blocked', source }` 的 200 JSON 确认，不跑 LLM、不开流。

- **来源判定只看请求体的 `source` 字段**（`resolveRequestSource`）：`timer` / `heartbeat` 原样映射，其余/缺失一律 `user`。消息里的 `[system: …]` 前缀只是人/模型可读的标记，从不参与判定。这是自托管项目，`ALIVE_AUTH_TOKEN` / MCP 的 `#token` 守卫端点。注意 `source: "heartbeat"` 被公开暴露：匿名者 POST `{ "source": "heartbeat" }` 就能触发一次 heartbeat LLM 回合，公网部署务必设 `ALIVE_AUTH_TOKEN`（见 env-variables.md）。
- **状态存放在系统保留区 `_internal/dnd.json`**（AI 不可见、AI 不可碰）：只有 `_internal.ts` 提供的系统级 helper 能读写，AI 的通用 blob 工具（`scopedBlobKey`）对这些 key 一律拒绝，`blob_list` 也不会列出。窗口过期后 `dnd_get` 读作"无免打扰"。
- **被屏蔽的消息进上下文**：`chat.ts` 的 `persistBlockedMessage` 以 `kind:'dnd-blocked'` 落库（store 与 chatlog 都是这个标签），`loadMessages` 原样返回（不带 `[system: …]` 前缀），下一次用户回合模型会看到它并当作普通来信处理；merge 检测器也会跳过 `dnd-blocked` 行，不把它当重发候选；heartbeat 的 `hasPendingUserMessage` 同样跳过它——被屏蔽不是"有人等回复"。

`dnd_set` 参数：`durationSeconds`（1–43200，超出截断到 12 小时，缺省 12 小时）、`expiresAt`（ISO 或毫秒时间戳，必须晚于现在，与 durationSeconds 二选一，durationSeconds 优先）、`blocked`（`['user','heartbeat','timer']` 数组，缺省 = 三者全屏蔽）、`reason`（可选，≤200 字）。

## MCP 客户端

`_mcp.ts` 实现 MCP（Model Context Protocol）Streamable HTTP 客户端（协议版本 2025-03-26），让 agent 能触达**任意公共 HTTP MCP 服务器**并把它的工具注入工具表——工具面"无限可扩展"。

- **配置**：`ALIVE_MCP_SERVERS`（逗号分隔的服务器 root URL）。支持自定义工具名前缀 `name:https://…`（前缀限字母数字 `_` `-`，会小写化；默认用 URL 主机名）和 URL 后的 `#token`（每次请求发送 `Authorization: Bearer <token>`，用于 alive-timekit-mcp 这类需要鉴权的服务器）。**只接受 https**（SSRF 防护：明文 http 直接跳过）；连不上的服务器被跳过并记录日志，**绝不阻塞**内置的 30 个工具（best-effort）。
- **接入流程**：`initialize`（捕获 `Mcp-Session-Id`）→ `notifications/initialized`（fire-and-forget，失败忽略）→ `tools/list`。每次请求 15s 超时（`MCP_DEFAULT_TIMEOUT_MS`）。客户端按实例缓存（`mcpClientCache`），同一实例内不重复握手；并发发现同一 URL 时去重（`mcpInFlight`）。
- **工具注入**：每台服务器的每个工具命名为 `<name>_<tool>`（如 `sched_timer_create`），**不可能遮蔽内置工具**；即使某服务器恰好也叫 `web_search`，它也只变成 `<server>_web_search`。`tools/call` 失败以 `{ content, isError: true }` 返回，从不抛出。工具结果截断到 `MCP_TOOL_RESULT_MAX=4000` 字符。

内置工具表当前有 **30 个**（`_tools.ts` 的 `buildTools`）：

- **blob（7 个）**：`blob_read` / `blob_write` / `blob_edit` / `blob_list` / `blob_delete` / `blob_to_sandbox` / `blob_from_sandbox`——强一致 Blob 持久化。`blob_read` 与 `workspace_read` 支持 `asMedia:true` 把图片类 key（png/jpg/jpeg/gif/webp 扩展名，≤4MB）作为 OpenAI 多模态 `image_url` 内容返回，让模型能"看图"。
- **workspace（5 个）**：`workspace_list` / `workspace_read` / `workspace_write` / `workspace_edit` / `workspace_run_command`——沙箱 workspace 工具，写入即镜像 Blob（`projects/<conversation>/workspace/…`），回合结束若动用过则 `snapshotWorkspaceToBlob` 把含命令产物的全部文件快照回 Blob。**只有调用这些工具才开 sandbox**。
- **browser（5 个）**：`browser_fetch` / `browser_screenshot` / `browser_click` / `browser_type` / `browser_evaluate`——EdgeOne 原生真实 Chromium 能力（`context.sandbox.browser`）：JS 渲染后的抓取、截图（存成 PNG blob 到 `screenshots/…`，可 `blob_read … asMedia:true` "看图"）、点击、输入与页面内执行 JS。依赖沙箱暴露 `browser`；没有时每个工具返回清晰的"沙箱浏览器不可用"错误，绝不崩溃。
- **diary（3 个）**：`diary_append` / `diary_read` / `diary_search`。
- **chatlog（2 个）**：`chatlog_read` / `chatlog_search`。
- **dnd（3 个）**：`dnd_set` / `dnd_clear` / `dnd_get`。
- **web（3 个）**：`web_search`（AnySearch 匿名搜索）/ `web_fetch`（EdgeOne 原生 fetch + 本地剥 HTML）/ `web_download`（下载文件入 Blob，≤25MB）。
- **decline（1 个）**：`decline_response`——模型的显式"选择不回应"出口，调用后本轮立即结束、不产文字，落一条 `kind:'declined'` 上下文行。
- **send_file_to_user（1 个）**：`send_file_to_user`——模型的"把这个 blob 文件发给用户"出口：校验 blob key（拒绝 `memory/` 与 `_internal/`）、确认 blob 存在，返回 `deliverFile` 意图（key/name/mime/size）。/chat 回合据此在末尾把它作为 `file` SSE 事件（流式）或 `files` JSON 字段（heartbeat / ?stream=false）带上下载地址 `/file?key=…`，前端据此下载（图片内联直接显示）。

`_internal/` 区对 AI 隐藏：`scopedBlobKey` 对 `_internal/` 抛"无权限"，`blob_list` 永不列出（哪怕明确请求 `_internal/` 前缀），只有系统代码经 `_internal.ts` 的 helper 访问。`_internal/` 下当前存放：DND 状态、turn-active 标记（`_internal/turn-active-<conv>.json`）、插话队列（`_internal/queue-<conv>.json`）。

## 模型循环的边界

所有模型循环都是有界的（"平台规则 #10：循环必须有上限"）：

- **`chatCompletion`（阻塞路径）**：`maxTurns`（heartbeat=16，chat=32，compact=1），每次网关请求 90s 超时（`LLM_TIMEOUT_MS`），瞬态失败自动重试（429/5xx/网络，最多 3 次重试 + 2s/5s/10s 退避或 `Retry-After`）；每轮最多执行 `MAX_TOOLS_PER_TURN=4` 个工具（4 是上限不是目标——人格提示告诉 AI 通常 1 个就够），第 5 个及之后被截断并追加一条 system 注记；工具结果回填有累计预算 `TOOL_RESULT_CONTEXT_BUDGET=32K`（超限后提前收尾，不再请求网关）；最后一轮收起工具，逼模型用文字收尾。chat 额外有独立于请求 signal 的墙钟预算（`ALIVE_TURN_TIMEOUT_MS`，与心跳共享，未设置/非法回退默认 `PLAY_TURN_TIMEOUT_MS` 100s，`0`=无限制），超时以"这条请求跑太久了，请重新发一次。"结束。
- **`streamChatCompletion`（流式路径）**：同样有界。工具轮不退化：`tool_call` / `tool_result` 以 SSE 事件全程打字机推进，结果回填后下一轮继续流式，最终回复一直是 `"streamed": true` 的 `ai_response`。
- **出站消息归一化（`normalizeOutboundMessage`）**：DeepSeek V4 网关的严格 serde 要求非 system 消息带 `name` 字段、`tool_calls` 用 OpenAI 标准包装——发扁平结构会 400（`messages[i]: missing field name`）。tools 也包装为 `{ type: 'function', function: { name, description, parameters } }`，`parameters` 为完整 JSON Schema（`{ type: 'object', properties, required }`，全部键必填）。这个归一化只发生在发送时，内部注册表与消息保持扁平。

## 永不崩溃（规则 #11）

所有端点用 `errorResponse` 把异常映射成稳定的 JSON 错误（abort 类返回 499，其余 500）；工具执行器捕获错误返回 `{ isError: true }` 而非抛出。SSE 流中途失败以 `error_message` 事件送达；流总以 `data: [DONE]` 结束，另有约 5s 一次的 `ping` 帧保持长连接/代理存活。

## 端点清单

| 端点 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `/chat` | POST | `ALIVE_AUTH_TOKEN` 设置时需 Bearer | 唯一主入口。`source=heartbeat` → 心跳主线；`source=timer` → 定时消息；其余 → 对话主线（默认 SSE，`?stream=false` / `{stream:false}` 退回 JSON）。支持 `images[]` 图片输入（base64 `data:` URL，≤3 张、单张 ≤4MB，仅 png/jpg/jpeg/gif/webp）。 |
| `/file` | GET | 同上 | 下载 AI 经 `send_file_to_user` 下发给用户的 blob 文件（`?key=<blobKey>`）；拒绝 `memory/`/`_internal/` key，blob 缺失返回 404，图片内联显示。 |
| `/history` | GET | 同上 | 读完整 chatlog 归档。 |
| `/stop` | POST | 同上 | 中止某会话的活跃运行（委托平台 `abortActiveRun`）。 |
