# 文件详解

> 本文档按仓库当前实际结构编写，说明每个文件/目录的作用；`agents/` 下以 `_` 开头的文件均为内部模块，只有 `chat.ts`、`file.ts`、`history.ts`、`stop.ts` 是可路由的端点。

## 顶层

| 路径 | 作用 |
| --- | --- |
| `agents/` | 全部运行时代码，作为 Makers Functions 端点/模块按需加载。 |
| `prompts.json` | 所有面向 agent 的提示词文案（人格头、对话模式、心跳系统提示、记忆种子、压缩系统等）。构建时作为代码打包（`import … with { type: 'json' }`），字段缺失/损坏时回落 `agents/_prompts.ts` 内置默认。 |
| `edgeone.json` | EdgeOne Makers 部署配置：`installCommand`、`buildCommand`、`nodeVersion=24`、`agents.framework=openai-sdk`、`agents.timeout=120`、`agents.sandbox.timeout=300`。**当前没有 `schedules` 字段**——定时唤醒由外部向 `/chat` POST `{ "source": "heartbeat" }` 触发。 |
| `.env.example` | 环境变量声明与示例（见 env-variables.md）。 |
| `tsconfig.json` | TS 配置：ES2022、NodeNext、strict、`resolveJsonModule`（编译 prompts.json）、`noEmit`（只 typecheck）。 |
| `package.json` | `name=alive`、`type=module`、Node ≥22.18。脚本：`typecheck`（`tsc --noEmit`）、`test`（`node --experimental-strip-types --test tests/*.test.ts`，node:test 无额外框架）、`build:makers`（=`npm run typecheck`）。依赖仅 devDeps（`@types/node`、`typescript`）。 |
| `tests/` | node:test 单元/端点测试，全部 mock（内存 store/sandbox/Blob、`globalThis.fetch` mock LLM），不依赖网络与真实平台。 |
| `scripts/` | 空目录（当前无脚本）。 |
| `LICENSE` | MIT。 |
| `.gitignore` | 忽略 node_modules / dist / .env* / .edgeone / coverage 等。 |
| `README.md` | 英文详细文档。 |
| `README.zh-CN.md` | 简体中文介绍版 README。 |

## agents/ 内部模块

| 文件 | 作用 |
| --- | --- |
| `_shared.ts` | 共享原语：固定会话 `SELF_ID=eo-self`、Blob 命名空间 `BLOB_STORE_NAME='alive'`、`STORE_READ_LIMIT=100`（平台 `getMessages` limit 上限，传更大会抛 `MemoryValidationError`）、`DEFAULT_MODEL='@makers/deepseek-v4-flash'`、`DEFAULT_MAX_TURNS=5`、`PLAY_TURN_TIMEOUT_MS=100_000`（单次心跳回合预算，留 20s 给收尾）、`LLM_TIMEOUT_MS=90_000`、`MAX_TOOLS_PER_TURN=4`、`TOOL_RESULT_CONTEXT_BUDGET=32_000`、`CHAT_TIMEOUT_MESSAGE`、`MAX_IMAGE_BYTES=4MB`。还包括：`envString`（只从 `context.env` 读，绝不读 `process.env`）、`asMakersContext`、`createLogger`、SSE 辅助（`sseEvent` / `sseDone` / `createSSEResponse`，5s ping 帧）、`safeSegment`、`resolveConversationId`、`authToken` / `requireAuth`（`ALIVE_AUTH_TOKEN` 精确 Bearer 比较）、CORS 头（所有 JSON/SSE 响应带 `access-control-allow-origin: *`）、`jsonOk` / `jsonError` / `errorResponse`（abort→499，`ValidationError`（用户输入校验失败）→400，其余→500）、`clampText`、`levenshtein`（编辑距离，用于 chat 消息合并检测）。 |
| `_llm.ts` | AI Gateway 访问。`requireGatewayEnv` 校验 `AI_GATEWAY_API_KEY` / `BASE_URL`，`parseGatewayModel` 解析 `AI_GATEWAY_MODEL` 的 `[1m]`/`[256k]` 窗口标记与 `:none|:low|:medium|:high|:max` 推理档位（都剥掉，`model` 只发干净名字，`reasoning_effort` 作为独立顶层参数）。`normalizeOutboundMessage` / `buildChatBody`：OpenAI 标准包装（非 system 消息补 `name`、tools/tool_calls 包 `{ type:'function', … }`、parameters 为完整 JSON Schema）。阻塞路径 `chatCompletion`（有界工具循环：`maxTurns`、每轮 ≤4 工具、32K 回填预算、最后一轮收工具、decline 出口、逐轮 `turnRecords`）；流式路径 `streamChatCompletion`（SSE 解析，`content` / `reasoning_content` / 增量 `tool_calls` 拼接）。瞬态失败自动重试（`withLlmRetry`：429/5xx/网络，最多 3 次，2s/5s/10s 退避或 `Retry-After`）。视觉降级：`isVisionUnsupportedError` / `degradeVisionMessages` / `stripImageContent`。请求头带 `x-gateway-quota-bypass: true`（自 deepseek-harness 模板继承，是否需要待部署验证）。 |
| `_state.ts` | agent 状态读写（`store.state`）。只存**最少且真实**的两个字段：`lastActivityAt`、`created`。状态 key 为 `agent_state_self`（`SELF_STATE_KEY`），conversationId 显式传入（对"平台 store.state 是否按会话隔离"两种模型都安全）。 |
| `_persona.ts` | 人格 system 构建。`readTimeZone`（从 `context.env.ALIVE_TZ` 读）、`humanNowText`（`Intl.DateTimeFormat` 按 IANA 时区格式化 "YYYY-MM-DD 星期X HH:mm"，无效时区回落本地）、`zonedIsoNow`（按 IANA 时区输出带偏移和时区名的 ISO 时间，如 `2027-01-02T08:00:05+08:00 (Asia/Shanghai)`；时区缺失/非法回退 UTC ISO）、`buildPersona` = `PERSONA_HEAD` 替换 `$TIME` / `$MEMORY`。 |
| `_memory.ts` | 四层记忆 + 消息历史工具。`maybeCompact`（token 触发：store token 占用 ≥ 上下文窗口 70% 时折叠最旧 5% token 成一条 `summary`，先写摘要再删；窗口解析 `[1m]` 标记，默认 256k）；`loadMessages`（读最近 `STORE_READ_LIMIT` 条成标准 messages 数组，`stripImages` 用于 heartbeat 把历史图片折叠成 `「图片已发送」` 文本）、`persistHistory`（统一写 store + 归档 chatlog）、`recordToolCalls`（`kind:'tool'` 历史行，可带 `turn`）、`appendChatlogRecord` / `loadChatlogJSON` / `searchChatlogJSON` / `readChatlogFile` / `readRecentChatlog`（JSONL 归档，同一天追加进程内串行化）、`appendDailyLog` / `readDailyFile` / `listDailyFiles` / `searchDaily`（日记）、`ensureMemorySeed` / `readMemoryFile` / `writeMemoryFile` / `appendMemoryNote`（MEMORY.md，60KB 上限，溢出归档 `memory/archive/`）、`clampMemoryForContext`（6K）、turn-active 标记与插话队列（`setActiveTurn` / `clearActiveTurn` / `getActiveTurn` / `enqueueMessage` / `drainQueue`，存在 `_internal/` 区）。 |
| `_blob-tools.ts` | 强一致 Blob 持久化 + blob_* 工具。`getBlobStore`（`@edgeone/pages-blob` 懒加载，`name:'alive'` + `consistency:'strong'`）、`scopedBlobKey`（`memory/` 前缀全局、其余按会话 `projects/<conv>/…`；`_internal/` 一律拒绝）、`INTERNAL_KEY_PREFIX='_internal/'`、`isInternalBlobKey`。`blob_read`（文本 clamp 8K；`asMedia:true` 时图片扩展名 key 返回多模态 `image_url` ≤4MB）、`blob_write` / `blob_edit`（apply_patch，一次只改一个文件）/ `blob_list`（永不列出 `_internal/`）/ `blob_delete` / `blob_to_sandbox` / `blob_from_sandbox`。 |
| `_workspace-tools.ts` | 沙箱 workspace 工具。`ensureWorkspace`（建目录 + 从 Blob 镜像恢复）、`restoreWorkspaceFromBlob` / `snapshotWorkspaceToBlob`（回合结束快照含命令产物回 Blob，忽略 .git/node_modules/dist 等）、`listWorkspaceFiles`（find 命令，最多 400 项）、`readWorkspaceFile`（256KB 预览上限）、`writeWorkspaceFile`（写入即镜像）、`editWorkspaceFiles`（apply_patch + 镜像）、`runWorkspaceCommand`（1-300s，默认 60s，受回合预算 clamp）。 |
| `_apply-patch.ts` | 纯逻辑的 apply_patch（OpenAI "Begin Patch" 信封）解析与应用：`*** Add File:` / `*** Update File:` / `*** Delete File:` / `*** Move to:` / `@@ 变更上下文`。文件系统访问经注入的 `PatchFs` 适配器（Blob 或 sandbox 后端）。模糊匹配取首个命中。 |
| `_web.ts` | web 工具执行器。`web_search`：AnySearch `/v1/search`（匿名、无 key），参数校验严格（`time_range` 与 `start_date`/`end_date` 互斥）；`web_fetch`：EdgeOne 原生 fetch + 本地剥 HTML，1-5 个 URL、每页 ≤8000 字符，失败逐条标注；`web_download`：下载 http(s) 文件入 Blob（≤25MB）。全部带 SSRF 防护（`isPrivateUrl` 拒绝私网/回环/元数据地址，重定向手动跟随并逐跳校验，最多 3 跳）、30s 超时、瞬态重试（最多 2 次）。永不抛异常——失败一律 `{ isError: true }`。 |
| `_tools.ts` | 统一工具注册表 `buildTools` / `buildToolsAsync`：30 个内置工具（blob×7 + workspace×5 + browser×5 + diary×3 + chatlog×2 + dnd×3 + web×3 + send_file_to_user×1 + decline×1），然后合并缓存中的 MCP 工具（`<server>_<tool>` 命名，绝不遮蔽内置）。`decline_response` 返回 `declined: true` 结束回合；`send_file_to_user` 返回 `deliverFile` 让 /chat 在回合末尾把 blob 文件下发给用户。workspace_* 调用触发 `onWorkspaceTool` 回调（失败路径也能知道沙箱被碰过）。 |
| `_dnd.ts` | 免打扰：`dnd_set` / `dnd_clear` / `dnd_get` 逻辑，状态在 `_internal/dnd.json`。来源判定只读请求体 `source`（`timer`/`heartbeat` 映射，其余 `user`）。窗口最长 12 小时。 |
| `_mcp.ts` | MCP Streamable HTTP 客户端。`parseMcpServers`（`ALIVE_MCP_SERVERS`：逗号分隔、可选 `name:` 前缀与 `#token`、只收 https）、`connectMcpServer`（initialize → notifications/initialized → tools/list）、`discoverMcpClients`（best-effort，实例级缓存 + in-flight 去重）、`buildMcpTools`（`<name>_<tool>` 注入）。 |
| `_internal.ts` | 系统保留区 `_internal/` 的读写入口：`readInternalText` / `writeInternalText` / `deleteInternalKey`（绕过 AI 工具层的 `scopedBlobKey` 检查）。 |
| `_prompts.ts` | `prompt(key)` 读取 `prompts.json`（字段缺失/非字符串时回落内置 `DEFAULTS`）+ `replacePrompt` 替换 `$NAME` 占位符（未提供的保持字面量）。内置默认与 prompts.json 当前值严格一致。 |
| `_edgeone-pages-blob.d.ts` | `@edgeone/pages-blob` 模块的 ambient 声明：该模块不在本地 node_modules，由 EdgeOne Makers 运行时注入，此声明让 TS 能解析。 |

## agents/ 端点

| 文件 | 作用 |
| --- | --- |
| `chat.ts` | **POST /chat，唯一主入口**。`onRequest`：`requireAuth` 鉴权 → 校验 message/images → 解析 `source`（`resolveRequestSource`）→ DND 门禁（被屏蔽则落 `dnd-blocked` 并返回 200 确认）→ `source=heartbeat` 走 `runHeartbeat`（完整心跳回合）→ 其余走对话（默认 SSE 流式 `chatStreamGenerator`，`?stream=false` / `{stream:false}` 退回 JSON `runChat`）。对话 mode system = `PERSONA_HEAD` + `CHAT_MODE`。`CHAT_MAX_TURNS=32`、`MAX_IMAGES_PER_REQUEST=4`、`MAX_FILES_PER_REQUEST=4`（与前端 `MAX_ATTACHMENTS=4` 对齐）。上传：`images` 与 `files` 可以**同时发送**（前端会把每张位图同时放进 `images[]` 给模型看图、放进 `files[]` 存一份 blob；SVG 归为 file：原始 SVG 进 `files[]`，栅格化后的 PNG 进 `images[]`）；`image-user` 行的 content 是 text（消息正文 + 文件引用行）+ `image_url` 数组，metadata 同时带 `files` 元数据，`loadMessages` 按 content 数组还原。用户聊天同样会更新 `state.lastActivityAt`（心跳「距上次活动」因此准确）。输入校验类错误抛 `ValidationError` → HTTP 400。chat 的墙钟预算由共享的 `resolveTurnTimeoutMs` 依 `ALIVE_TURN_TIMEOUT_MS` 决定（正整数=该毫秒数，`0`=无限制，未设置/非法=默认 `PLAY_TURN_TIMEOUT_MS` 100s）。消息合并（改错重发/补字合并）与插话队列（AI 回合中插话入队，下一轮并入）。SSE 事件：`ai_response`（打字机）、`reasoning_delta`（思考）、`tool_call` / `tool_result`、`declined`、`queued`、`file`（AI 调用 `send_file_to_user` 后，带 key/name/mime/size/url 供前端下载）、`error_message`，以 `data: [DONE]` 结束。视觉降级：网关 400 且文本含 image/vision/multimodal 时自动重试一次、剥掉所有图片。 |
| `file.ts` | **GET /file**。下载 AI 通过 `send_file_to_user` 决定发给用户的 blob 文件：`?key=<blobKey>` → `requireAuth` 鉴权 → 校验 key（拒绝 `memory/` 与 `_internal/`，防隐私外泄）→ 从 Blob 读字节 → 返回文件内容（`Content-Type` 用 key 推导的 mime，`Content-Disposition` 对图片用 `inline` 直接显示、其余 `attachment` 下载）。key 缺失/非法 → 400，文件不存在 → 404。 |
| `history.ts` | **GET /history**。读 Blob chatlog JSONL 归档（不是 store），返回 `{ ok, messages, conversationId, days, count }`。参数：`conversation_id`（默认 eo-self）、`days`（默认 30，1-90）、`keyword`（对 content + reasoningContent 大小写不敏感）、`limit`（默认 200，1-1000）、`include=all`（默认隐藏 kind=heartbeat / kind=summary）。`requireAuth` 鉴权。 |
| `stop.ts` | **POST /stop**。中止某会话的活跃运行：委托平台 `context.utils.abortActiveRun(conversationId)`，返回 `{ ok, conversation_id, aborted }`。body 需 `conversation_id`。`requireAuth` 鉴权。为未来 Matrix 接入预留。 |
| `heartbeat.ts` | **内部模块（无独立 HTTP 端点）**。`runHeartbeat` 是被 `/chat` 在 `source=heartbeat` 时调用的完整心跳回合：`hasRecentHeartbeat` 去重（`HEARTBEAT_DEDUPE_MS=5 分钟` 内已有 `kind:'heartbeat'` 行 → 直接返回 `deduped: true`，不写 trigger、不调模型、不写日记）→ `maybeCompact` → `hasPendingUserMessage`（决定 replyMode）→ 追加 `[system: heartbeat]` 触发消息：`time:` 行**原样沿用 atm 入站消息里的 time 值**（`extractInboundTime`，正则 `/^time:\s*(.+)$/m`，保留偏移和时区名如 `…+08:00 (Asia/Shanghai)`），仅当入站消息无 `time:` 行时 alive 才回退 `zonedIsoNow(ALIVE_TZ)`；`## 现状` 及之后由 alive 自己拼（`$LAST_ACTIVITY` 用 `state.lastActivityAt`）→ 读/种 MEMORY.md → `buildPersona` → `loadMessages(stripImages:true)` → 有界 LLM 循环（`HEARTBEAT_MAX_TURNS=16`、`PLAY_TURN_TIMEOUT_MS=100s`、temperature 0.8、maxTokens 800、`drainQueue`）→ 记录工具调用 → 快照 workspace（若碰过）→ 更新 lastActivityAt → 写 assistant 日志 + 日记。decline 出口只落 `kind:'declined'` 行。 |
