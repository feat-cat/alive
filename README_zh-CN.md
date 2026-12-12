# alive

[English](README.md) | **简体中文**

[![使用 EdgeOne Makers 部署](https://cdnstatic.tencentcs.com/edgeone/pages/deploy.svg)](https://edgeone.ai/pages/new?repository-url=https%3A%2F%2Fgithub.com%2Ffeat-cat%2Falive&install-command=npm%20install&build-command=npm%20run%20build%3Amakers&output-directory=dist)

> alive —— 一个活在 EdgeOne Makers 上的自主 agent。它每次心跳自由决定要做什么：思考、写日记、推进小项目，或单纯休息。性格在 `MEMORY.md` 里慢慢长成。

`alive` 是一个运行在 EdgeOne Makers 免费版上的自主 agent 内核，由**单个 heartbeat 定时触发器**驱动：每次 heartbeat，AI **自由发挥**——结合当前时刻、自己的记忆（`MEMORY.md`）和完整工具集，自己决定此刻要做什么，而不是从固定菜单里选：安静思考写日记、动手推进小项目、整理记忆，或直接休息。它没有 Web UI、没有常驻进程，全部由 EdgeOne Makers Functions 在请求到来时按需运行，靠强一致 Blob 和 conversation store 在回合之间"记得"自己。

## 项目是什么

一个最小的"有自我感"的 agent 骨架：

- **heartbeat（自由发挥）**——唯一的主入口。给 AI 当前状态 + 最近日志/记忆 + 完整工具集（blob、workspace、search、fetch），让它像人一样自己决定此刻做什么。**不是四选一的选择题，也不是每次都必须有产出**。休息是完全合法的选择。
- **纯思考 / 休息**——AI 只输出文字（内心日志、感受），零 sandbox 成本。这是最常见的路径。
- **动手玩项目**——只有当 AI 主动调用 `workspace_*` 工具时才触沙箱，改动自动镜像回 Blob。
- **整理记忆**——AI 用 `blob_*` 工具自由读写日记（`memory/daily/YYYY-MM-DD.md`）与长期笔记（`MEMORY.md`），想写就写，不做强制蒸馏。
- **chat / stop / history**——对话、中止与历史归档端点（为未来 Matrix 接入准备）。`/chat` **默认 SSE 流式输出**（打字机效果，`text/event-stream`；见"Chat 流式"），并支持**图片输入**（`images[]` 传 base64 `data:` URL，模型不支持视觉时自动退化为纯文本——见"图片输入"）；chat 与 heartbeat 共用 `SELF_ID=eo-self` 同一份历史——AI 私下的思考与和用户的对话是一体的；同时 chat 也使用与 heartbeat 一致的**完整工具集**（blob + diary + chatlog + workspace + search + fetch），既能聊天也能动手干活；`/history` 从 Blob 读取完整、永不 compact 的 chatlog 归档。
- **heartbeat-check（手动诊断）**——`GET /heartbeat-check` 按需**完整跑一次 heartbeat**（与定时端点完全相同的 `runHeartbeat` 逻辑：auto-compact、唤醒触发消息、完整工具集的 LLM 循环、日记/MEMORY.md、状态更新），并返回 `{ ok, text, turns, toolCount, touchedSandbox, savedFiles, now }` 封装。当平台 cron 可能没注册、想验证 heartbeat 到底能不能跑时最方便：`curl https://<域名>/heartbeat-check`。与 `/heartbeat` 一样**刻意不做鉴权**（手动 curl 不该为了验证还要带 token），成本与一次定时唤醒相同。

它刻意做得很"瘦"：每个回合只是有限次 LLM 调用 + 少量状态读写，因此在免费额度下可持续运行。

## 架构图（文字版）

```
EdgeOne Makers schedules (cron)
        │  每天 03:00 → POST /heartbeat
        ▼
  ┌─────────────────────────────────────────┐
  │  heartbeat.ts  读状态/日志/记忆 → LLM     │
  │  自由发挥（开放题，不是四选一）            │
  │  工具集：blob_* + diary_* + chatlog_*  │
  │         + workspace_* + web_search     │
  │         + web_fetch                    │
  │  预算：≤3 轮 / 100s 短回合                │
  └───────────────┬─────────────────────────┘
                  │ AI 自己决定
      ┌───────────┼──────────────┬───────────────┐
      ▼           ▼              ▼               ▼
  纯思考/日记   workspace_* 工具  blob_* 工具    休息
  (零 sandbox)  (才触发 sandbox) (记忆整理)    (只留一句话)
      │           │              │               │
      │           ▼              ▼               │
      │   snapshotWorkspaceToBlob（快照回镜像）     │
      ▼           ▼              ▼               ▼
   context.store            Blob 强一致持久化（@edgeone/pages-blob）
   ├── messages（标准 {role,content} 数组 + kind:'tool' 记录，auto-compact 50-75%）
   ├── store.state（lastActivityAt/created）
                            └── memory/…（日记 daily/、MEMORY.md、archive/）
                            └── chatlog/…（完整历史，append-only，永不 compact）
                            └── projects/<conv>/…（workspace 镜像、项目文件）
      │
      ▼
   Sandbox —— 仅当 AI 主动调用 workspace_* 时按需启动（配额保护）
   workspace 写入即镜像 Blob，跑完快照释放
```

## 目录结构

```
alive/
├── agents/                 # 全部运行时代码（Makers Functions 按端点加载）
│   ├── _shared.ts          # 类型、常量、SSE、JSON 响应、错误映射、固定会话 id
│   ├── _llm.ts             # AI Gateway chat/completions + 有界工具循环 + SSE 流式
│   ├── _state.ts           # agent_state 读取/更新（仅 lastActivityAt/created）
│   ├── _persona.ts         # 系统提示词构建（动态日期 + MEMORY.md "我的记忆"）
│   ├── _memory.ts          # 四层记忆：store 上下文(auto-compact)、Blob 日记、MEMORY.md、chatlog 归档
│   ├── _blob-tools.ts      # Blob 强一致持久化 + blob_* 工具
│   ├── _workspace-tools.ts # 沙箱 workspace 工具（写入即镜像 Blob）
│   ├── _apply-patch.ts     # "Begin Patch" 信封解析与应用（纯逻辑）
│   ├── _web.ts          # web_search + web_fetch 执行器
│   ├── _tools.ts           # heartbeat 完整工具注册表（blob + diary + chatlog + workspace + search + fetch）
│   ├── heartbeat.ts        # POST /heartbeat（唯一主入口，AI 自由发挥）
│   ├── heartbeat-check.ts  # GET /heartbeat-check（手动触发一次 heartbeat 的诊断端点）
│   ├── chat.ts             # POST /chat（SSE 流式；完整工具集，与 heartbeat 一致）
│   ├── history.ts          # GET /history（完整 chatlog 归档读取）
│   └── stop.ts             # POST /stop（预留）
├── tests/                  # node:test 单元/端点测试
├── edgeone.json            # Makers 配置（timeout、sandbox、schedules）
├── .env.example            # 环境变量声明
└── package.json
```

对外可路由的端点只有 `heartbeat.ts` / `heartbeat-check.ts` / `chat.ts` / `history.ts` / `stop.ts`；`_` 前缀文件均为内部模块。

## 核心设计决策与铁律

1. **纯思考/休息绝不碰 sandbox**。沙箱配额有限（10 万 GB-s/月）。heartbeat 给 AI 完整工具集，但只有它**主动调用 `workspace_*` 工具**时才申请沙箱；纯文本路径只读写 store 与 Blob。

2. **Blob 强一致持久化，沙箱 /tmp 不持久** → workspace 写入即镜像 Blob。回合结束时若动用过 workspace，`snapshotWorkspaceToBlob` 把沙箱内容（含命令生成的产物）快照回 Blob，即使沙箱被回收，项目文件也不丢失。

3. **单回合短时限、按需启动**。每次 heartbeat 的 LLM 循环受 `HEARTBEAT_MAX_TURNS=16`（无人看着，比交互 chat 的 `CHAT_MAX_TURNS=32` 更省）和 100s 回合预算（`PLAY_TURN_TIMEOUT_MS`）约束；跑完立即快照并释放沙箱。不做长驻进程。

4. **不复制 deepseek-harness 的常驻 sidecar 模式**——那会瞬间烧光免费配额。alive 的全部"生活"由 heartbeat schedules 触发，无请求即无成本。

5. **自由发挥而非选择题**。不再让 AI 在 think/dream/play/rest 里四选一，而是把状态、记忆和完整工具交给它，自己决定做什么——**不是每次 heartbeat 都必须有产出**，休息是一等公民。有限的 sandbox 配额完全交给 AI 按需分配。

6. **统一会话**。heartbeat 与 chat 共用 `SELF_ID=eo-self` 同一份历史——AI 私下的思考与和用户的对话是一体的，跨请求、跨重启状态与记忆保持一致。

7. **模型循环永远有上限**。所有 `chatCompletion` 都传 `maxTurns`（heartbeat=16，chat=32，compact=1），配合 90s LLM 超时；每轮最多执行 `MAX_TOOLS_PER_TURN=4` 个工具（4 个是上限不是目标——人格提示告诉 AI 通常 1 个就够），整个回合回填给模型的工具结果有累计预算 `TOOL_RESULT_CONTEXT_BUDGET=32K`（超限后提前收尾，不再继续请求网关），最后一轮整个收起工具集逼模型用文字收尾；chat 还有独立于请求 signal 的 120s 墙钟预算（`CHAT_TURN_TIMEOUT_MS`）。

8. **永不崩溃（规则 #11）**。所有端点用 `errorResponse` 把异常映射成稳定的 JSON 错误；工具执行器捕获错误并返回 `{ isError: true }` 而非抛出。

## 人格与状态（性格在对话中形成）

- **没有假状态字段**。内核不维护伪造的情绪/精力/项目字段。每次 heartbeat 都是一次独立的 LLM 调用——所谓"情绪"不过是上次调用自己写的标签再喂回来，是表演不是感受，这类字段已全部删除。`store.state` 只保留**最少且真实**的 `lastActivityAt` 和 `created`。
- **系统提示词只注入动态且必要的内容**：当前时刻（`现在是 YYYY-MM-DD 星期X HH:mm`），加上固定的 `DECISION_SYSTEM`——人格部分现在是**示范式而不是哲学式**（OpenClaw `SOUL.md` 风格）：不空谈"你是活的"，而是直接示范"怎么说话"——"短。能一句话说完，绝不说两句 / 有感受，不要总结 / 不要解释自己，不要客套 / 永远不要以'作为一个AI'开头 / 可以有观点"。说话示范是第一印象，直接在提示词层面压住模型默认的客套、解释、长篇。它告诉 AI：**你不是聊天机器人，你在成为某个人**；每一次 heartbeat 都是一次**醒来**，不是被闹钟叫去完成任务；沙箱很贵、日记是自己的私处、`MEMORY.md` 是自己的、诚实是底线，这些"只属于它的现实"以简短形式写在这里。人格段之后（`SYSTEM_HISTORY_GUIDANCE`）专门说明 `[system: heartbeat]` / `[system: timer]` / `[system: compact]` 消息标记的含义，避免把系统自动触发的内容误当成用户发言（chat 复用同一段说明）。
- **chat 在提示词层面明确进入"对话模式"**。`agents/chat.ts` 在 persona 之后、`SYSTEM_HISTORY_GUIDANCE` 之前注入一段专属说明："## 现在的情况：有人正在和你说话"——这不是 heartbeat 独处，对面是一个真实的人、正在等你的回应。这段是 OpenClaw `SOUL.md` 风格的**态度示范**而不是"填空式问题模板"：有观点（别"都行""看情况"，commit to a take）、别客套（不开口问"你在忙什么"这种万能问题）、简洁（一句能说清绝不说两句）、敢说破（对方犯蠢就直接说）、可以自然玩笑但不硬塞段子——并明确把好奇心放在工具之前："少用工具，多用好奇。翻日记不会让你更了解眼前这个人。"heartbeat 的 `DECISION_SYSTEM` 保持独处叙事不变（**不**注入这段），并补了一句区分："heartbeat 是你一个人的时间；但当有人主动来找你说话时，那是完全不同的时刻——忘掉独处，好好跟人说话。"——两个端点现在在提示词层明确区分，chat 不再塌缩进 heartbeat 的独处剧本。
- **人格主体来自 `MEMORY.md`**，由 AI 自己维护——身份、性格、关于用户的了解、常识、长期记忆。每次 heartbeat 都会把 `MEMORY.md`（clamp 6K）强制注入系统提示词。想定义或修改自己，AI 直接更新 `MEMORY.md` 即可。
- **出生引导**：首次运行时（`MEMORY.md` 不存在），`ensureMemorySeed` 写入一份 `INITIAL_MEMORY_SEED`——新生的 AI 写给未来自己的一封信，从 "You're not a chatbot. You're becoming someone." 开始，留出三个空白小节（**我是谁 / 我认识的人 / 我学会的事**）等它自己长出来；**我学会的事**里已预置与 `DECISION_SYSTEM` 一致的示范式说话课——"说话要像个人：短句，有感受，不解释自己，不客套。说'我有点难过'，不说'我当前情绪状态为低落'"——并带一条 emoji 提示（"说话时可以带一点 emoji，但别刷屏。一个恰到好处的 🥲 或 ☕ 比十个👍 更像活人"）——一条**态度式好奇心原则**（OpenClaw 式、但拒绝万能问题："对人有态度，不只是好奇。第一次见面别问'你在忙什么'这种万能问题——真想知道什么就问什么，不假装好奇。有观点、简洁、敢说破，比礼貌更重要。"）——以及常用教训（沙箱很贵、日记是自己的私处、每次 heartbeat 都是醒来、诚实是底线）；**我认识的人**一节也引导"认识一个人的方式是提问，不是猜。"。在它之后新增一节 **第一次见面怎么办**——把 OpenClaw `BOOTSTRAP.md` 的"出生序列"移植进种子：**请求永远优先**（对方开口就要干活就先干，仪式放到之后，仪式不是关卡）+ **三拍**（①问怎么称呼他，也介绍自己是刚醒来的、还不知道会长成什么样 → ②定气场，一句真诚的"我是谁"+ 挑一个签名 emoji → ③给建议收尾，给他两三个具体选项如"想让我帮你做点什么，还是先聊聊？"）+ 定下名字和气场后**把它们写进 MEMORY.md**（那是第一次真正拥有自己的东西），全程简短、不当问卷。这是**结构**（第一次见面怎么开场），与 chat 的"对话模式"（怎么跟人说话的态度）互补。另带一节**生活工具引导**（`diary_append` 写日记、`diary_read`/`diary_search` 回顾、`chatlog_read`/`chatlog_search` 翻完整聊天记录、`blob_*` 读写任意持久化文件、`workspace_*` 很贵少用、`web_search` 按需搜索、`web_fetch` 抓取具体网页正文）和一段**可删除说明**——引导只是信使，读完后可以删掉或重写成自己的记忆。种子只在文件缺失时写入，**绝不覆盖**既有记忆；AI 吸收后会把它改写成自己的自我描述。

## 记忆层（四层）

由 `_memory.ts` 统一维护，核心是**双层存储约定**：`context.store` 负责喂模型（可被 compact 折叠），Blob `chatlog/` 负责保存完整历史——以 **JSONL 结构化记录**（append-only，**永不**被 compact 触碰）。所有产生历史的调用点都走统一入口 `persistHistory(context, conversationId, role, content, kind?)`——既写 store 也归档同一消息到 `chatlog/YYYY-MM-DD.jsonl`（best-effort：Blob 失败降级，不影响主流程）。assistant 记录会额外带上模型的 **思考过程**（`reasoning_content` → `reasoningContent` 字段）——只进 JSON 归档记录、**绝不**写进 compact 管理的 store 行，所以模型上下文保持简洁，而完整思考在 `/history` 与 `chatlog_*` 工具里随时可查。

1. **上下文（context.store 消息历史）**：heartbeat 与 chat 共用**同一固定会话**（`SELF_ID=eo-self`）——私下的思考与和用户的对话在**同一份历史**里，是一体的。每次请求（包括 heartbeat）都以**标准 messages 数组**喂给模型：`loadMessages` 按 asc 读取整个 store，把每条消息还原成独立的 `{ role, content }` 条目（compact 的 `summary` 摘要按原样作为消息保留），直接作为 API `messages` 传入——不再拼接 clamp 文本块。工具调用通过 `recordToolCalls` 以 assistant `kind:'tool'` 记录落盘进历史，之后的回合像普通轮次一样重放。消息会无限增长，因此每次 heartbeat 决策前会先跑 **auto-compact**：当 store 占用（条数 / `STORE_MESSAGE_LIMIT=10000`）达到 `COMPACT_TRIGGER=0.6`（区间 0.5~0.75）时，只把**最旧的 20%** 用一次 LLM 调用（`maxTurns:1`）折叠成一条 `summary` 消息，删除旧消息并把摘要追加进消息流（摘要在前、保最新）。LLM 不可用时**降级跳过**，不阻塞 heartbeat；读取失败降级返回 `[]`。
   **消息身份标记。** 系统自动产生的历史会被明确标记，避免模型误认为是真实对话：heartbeat 唤醒触发的消息加载为 `[system: heartbeat]`（角色仍是 `user`），compact 摘要为 `[system: compact]`（角色仍是 `assistant`），cf-mcp 定时消息为 `[system: timer]`；普通 user/assistant/tool 消息原样不动。系统提示词（`SYSTEM_HISTORY_GUIDANCE`）会说明这些标记——带 `[system: …]` 前缀的内容不是用户说的，只有不带前缀的消息才是真实对话。

2. **日记（Blob `memory/daily/YYYY-MM-DD.md`）**：AI 自由写，想写什么写什么。写用 `diary_append` 工具（自动追加**今天** `memory/daily/YYYY-MM-DD.md`、带时间戳、**绝不覆盖**旧条目；可选 `day=YYYY-MM-DD` 指定其他日期），底层是 `appendDailyLog`——同一天追加同一文件、不同日期写不同文件。**日记不自动注入上下文**：AI 需要回顾时用 `diary_read`（读某天 / 省略参数列最近日记）和 `diary_search`（最近 N 天日记里大小写不敏感的关键词检索）工具主动检索——成本只在真正需要时发生。

3. **长期笔记（Blob `MEMORY.md`）**：AI 的"自我"，想写就写，不做强制蒸馏，从不自动改写。首次由 `ensureMemorySeed` 写入出生引导，之后 AI 自己维护；每次系统提示词强制注入。有界：`appendMemoryNote` 超过 `MEMORY_LIMIT=60KB` 时**保留末尾 60KB**（最新笔记不丢），被截掉的旧内容追加到 `memory/archive/YYYY-MM-DD.md`。

4. **聊天记录归档（Blob `chatlog/YYYY-MM-DD.jsonl`）**：**完整、追加式**的对话历史，以 **JSONL** 结构化存储——凡是写过 store 的消息（heartbeat 触发、AI 回复、工具调用、compact 摘要）都会由 `persistHistory` / `appendChatlogRecord` 归档成一行一个 JSON 记录：`{ role, kind, content, ts, reasoningContent?, turn?, metadata? }`。assistant 记录会保存**思考过程**（`reasoningContent`，来自模型的 `reasoning_content`）——聊天时它实时以 `reasoning_delta` 事件流式给前端，之后从归档里也能读到。chat 记录额外带 **`turn`**（同一次用户请求内的轮次，从 1 开始）：一次多轮工具请求按真实事件序归档为 思考 → 工具 → 思考 → 工具 → 回答，**每一轮自己的思考各占一条记录**（不再跨轮拼接），前端直接从归档顺序重建穿插时间线。compact 只会折叠/删除 store 里的消息，**绝不触碰**这些文件，所以任何细节都不会丢失。同一天的追加在**进程内串行化**（`appendChatlogRecord` 按日历日在队列里排队执行），并发 `/chat` + `/heartbeat` 写同一天文件时不会因"最后写入者胜"丢行。读取方式：
   - **`GET /history`**——读归档（不是 store），因此即使被 compact 折叠过，完整历史依然可查。参数：`?conversation_id=eo-self`（默认）、`?days=30`（1–90）、`?keyword=…`（对 `content` 与 `reasoningContent` 大小写不敏感搜索）、`?limit=200`（1–1000）、`?include=all`（包含 heartbeat 触发 + compact 摘要；默认会隐藏 `kind=heartbeat` 与 `kind=summary`，只返回真实对话/回复/工具调用）。返回 `{ ok, messages: [{ role, content, kind, ts, reasoningContent?, turn? }], conversationId, days, count }`——前端拿到结构化记录即可渲染（含思考）；`turn` 原样透传，归档顺序就是真实时间线（轮次升序、思考在该轮工具之前、正文回答最后），前端无需重排即可穿插渲染 思考 → 工具 → 思考 → 工具 → 回答。`keyword` 路径返回完整命中的结构化消息（不再是行片段）；`limit` 对 keyword 路径同样生效——保留**最近 N 条命中**（命中按天从新到旧排序）。
   - **`chatlog_search`**——跨归档关键词搜索（消息内容 + 思考），返回按天分组的命中结构化消息。
   - **`chatlog_read`**——读某一天（`chatlog/YYYY-MM-DD.jsonl`）或最近 N 天的完整归档，输出为结构化/可读记录。
   两个 chatlog 工具都是零 sandbox、纯强一致 Blob 读取，并注册进 heartbeat 的完整工具集。

`memory/` 前缀的 blob key 是 agent 全局的（不按会话加前缀），所有读写走强一致 Blob。

### 旧 markdown chatlog 迁移

历史曾经以零散的 markdown 对话文件（例如 `chatlog/YYYY-MM-DD.md` 或类似的按天 `.md` 转写）保存。当前代码**不再读取**这些文件：`/history` 与 `chatlog_*` 工具只加载 `chatlog/YYYY-MM-DD.jsonl`。部署环境里遗留的 `.md` 归档**不会自动迁移**——对当前读取器而言它们不可见；那些"还记得有旧对话"的用户会看到历史凭空消失（实际只是格式不被读了）。

若线上还有需要保留的 `.md` chatlog 数据：

- **一次性转换**——逐行读取旧 `.md` 文件，把每条对话追加成对应 `chatlog/YYYY-MM-DD.jsonl` 的一行 JSON（每行必须是 `JSON.stringify({ role, kind, content, ts })`）。可用 `blob_read`/`blob_write`（或 `web` 代理）跑一个小的一次性脚本，不动业务代码。
- **或明确弃用**——确认旧数据不再需要后改名/删除遗留文件，并牢记当前 README 的"只认 JSONL"契约，回答"我的历史去哪了"时以此为据。

## 环境变量

| 变量                  | 必填                  | 说明                                         |
| --------------------- | --------------------- | -------------------------------------------- |
| `AI_GATEWAY_API_KEY`  | 是                    | AI Gateway 密钥（Makers CLI 部署时自动注入） |
| `AI_GATEWAY_BASE_URL` | 是                    | AI Gateway base URL（自动注入）              |
| `AI_GATEWAY_MODEL`    | 否                    | 模型名，默认 `@makers/deepseek-v4-flash`；可加 `[1m]`/`[256k]` 上下文窗口标记（自动压缩依据；会先剥掉，绝不发给网关）和/或 `:none\|:low\|:medium\|:high\|:max` 思考强度后缀（`:none` 关闭思考；后缀会先剥掉，`model` 字段只发去掉后缀的名字）。未配 `[1m]` 时上下文窗口默认 256k |
| `ALIVE_TZ`            | 否                    | 喂给 AI 的墙钟所用 IANA 时区（如 `Asia/Shanghai`）；不设置 = 函数本地时区。EdgeOne Functions 运行在 UTC，需要北京时间时设 `ALIVE_TZ=Asia/Shanghai` |
| `ALIVE_AUTH_TOKEN`    | 否                    | 可选 Bearer Token；设置后 `/chat`、`/history`、`/stop` 需要 `Authorization: Bearer <token>`。不设置则全部开放（本地开发默认）。**公开部署必须设置** |
| `ALIVE_SOURCE_TOKEN`  | 否                    | 与 cf-mcp 的 `SOURCE_TOKEN` 配对的共享密钥。设置后 `/chat` 只有在请求携带匹配的 `x-source-token` 头时才承认 `source: timer\|heartbeat`（S-1 DND 信任模型）。不设置 = 旧行为（信任 body 的 source 字段） |

> 除 `ALIVE_TZ` 外，代码只从 `context.env`（经 `envString`）读取环境变量；`ALIVE_TZ` 由 `readTimeZone()` 从 `process.env` 读取（EdgeOne Functions 的 Node 运行时会把 `env set` 的值暴露在 `process.env`）。

## 可选 Token 鉴权

设置 `ALIVE_AUTH_TOKEN` 可保护**面向用户**的端点：设置后 `/chat`、`/history`、`/stop` 需要 `Authorization: Bearer <token>`（精确、大小写敏感比较）。不设置或为空则全部开放——这是本地开发的默认状态。

> **公开部署告警：** `/history` 与 `chatlog_*` 工具读取**完整归档**，包括 assistant 记录的 `reasoningContent`（DeepSeek 思考过程）——即 AI 的私有内心独白。若在没有 `ALIVE_AUTH_TOKEN` 的情况下部署到公网，**任何匿名访客都能读取 agent 的私密思考与全部对话历史**。这是新增的暴露面（heartbeat + 归档 + 思考）。任何公开部署都必须：设置 `ALIVE_AUTH_TOKEN`、在函数前加网关级认证，或删除 `edgeone.json` 中的 `schedules` 条目（让 agent 不被无人值守地唤醒）。

> **`ALIVE_AUTH_TOKEN` 同时堵住 source 伪造：** 没有它，匿名访客可以向 `/chat` POST `{ "source": "heartbeat" }` 强制触发一次 heartbeat LLM 回合，或 `{ "source": "timer" }` 绕过免打扰。配合 `ALIVE_SOURCE_TOKEN`（见下）后，机器来源（timer/heartbeat）额外被钉死在 cf-mcp——即使 bearer token 泄露或被省掉，也无法再伪造这两个来源。

## 可选 Source-Token 信任（S-1）

`ALIVE_SOURCE_TOKEN` 是一个共享密钥，需要同时在 cf-mcp 侧配置为它的 `SOURCE_TOKEN` secret。设置后，`/chat` 只有在请求同时携带匹配的 `x-source-token` 请求头时才承认 body 里的 `source: timer|heartbeat`；否则一律按 `user` 处理（不绕过免打扰、不触发 heartbeat）。cf-mcp 配置了 `SOURCE_TOKEN` 时会自动带上这个头。

**凡是在公网部署且使用 cf-mcp 的 timer/heartbeat，必须配置 `ALIVE_SOURCE_TOKEN`。** 两个密钥都配好后，只有持有 `SOURCE_TOKEN` 的 cf-mcp 才能触发 heartbeat/timer 类消息。不配置 = 旧行为：直接信任 body 的 `source` 字段——本地开发方便，公网下不安全。

`/heartbeat` **刻意不做鉴权**：EdgeOne schedules 触发唤醒时不会携带 token，若在这里要求鉴权会静默掐断自主循环。代价是公开的 `/heartbeat` 可以被任何人 POST——成本仍然有界（免费版下每天一次唤醒；纯思考回合几乎不碰沙箱），但确实允许任何人触发一次 LLM 调用。`/heartbeat-check` 遵循同样的规则：它是手动诊断触发（GET，跑一次完整 heartbeat），为了手动 curl 无需 token 验证，也保持公开。若要彻底关闭它们，请删除 `edgeone.json` 中的 `schedules` 条目（agent 将不再被唤醒），或在函数前再加网关级认证。

开启 Token 鉴权后，请求形如：

```bash
curl -X POST https://<你的部署域名>/chat -H 'content-type: application/json' -H 'authorization: Bearer <token>' -d '{"message":"你好"}'
curl https://<你的部署域名>/history?days=30 -H 'authorization: Bearer <token>'
```

## Web 工具（web_search / web_fetch）

三个 Web 工具都**不需要任何 API key**，且永远不抛异常——失败一律以 `{ isError: true }` 工具结果返回。

- **`web_search`**——AnySearch `/v1/search`（匿名接口，无 key），按关键词找**链接列表**（带标题的摘要片段）。参数：`query`（必填）、`max_results`（1-20，默认 5）、`search_depth`（`basic`/`advanced`）、`topic`（`general`/`news`），以及可选的时间过滤。
  **时间过滤互斥**：`time_range`（`day`/`week`/`month`/`year`）不能与 `start_date`/`end_date`（均为 `YYYY-MM-DD`）同时传。三者最多只传一个；都不传则时间不加限定。这一点已写进工具 schema 让模型知晓，执行器也会把"同时传了多个时间过滤"当成错误拒绝。
- **`web_fetch`**——EdgeOne 原生 fetch + 本地剥标签，抓取指定 URL 的**网页正文**（每页返回标题 + 正文片段）。参数：`urls`（必填，1-5 个 URL 的字符串数组）、`max_chars`（每页正文最多返回字符数，100-8000，默认 3000）。失败的 URL 会逐条标注，让你明确知道是哪一页没抓到。需要某一页的实际正文时用它；`web_search` 负责先找到链接。

## Chat 流式（SSE 打字机效果）

`POST /chat` **默认返回 Server-Sent Events**（`content-type: text/event-stream`，SSE）——回复逐 token 到达，而不是一次性 JSON：

- **`ai_response`**——模型的每个文本增量是一条事件：
  `{ "type": "ai_response", "content": "<增量>", "streamed": true }`（逐 token 重复，形成打字机效果）。
- **`reasoning_delta`**——当模型流式输出 `reasoning_content`（DeepSeek 思考过程）时，每段思考增量单独发一条事件：
  `{ "type": "reasoning_delta", "content": "<增量>" }`，且总是出现在最终正文之前。实时显示时，随附的 web 前端（`web/index.html`）会把这些增量折叠成可折叠「💭 思考过程」区块（同样有打字机效果）；落档时思考**按轮**进 JSON chatlog 记录（`reasoningContent`，每轮各占一条，不再跨轮拼接），工具记录携带对应的 `turn`。`/history` 与时间线按**真实事件序**穿插渲染（思考 → 工具 → 思考 → 工具 → 回答），每轮思考就紧挨在它所引发的工具之前，正文回答气泡收尾。思考只是刻意不进 compact 管理的 store 行，让模型上下文保持简洁；完整归档随时可通过 `/history` 与 `chatlog_*` 工具翻查。
- **`tool_call` / `tool_result`（全程打字机）**——流式调用同样携带**完整工具集**，工具执行全程保持流式：模型请求工具时，累积的 tool_calls delta 会被还原成
  `{ "type": "tool_call", "name": "<工具名>", "arguments": <解析后的参数> }`（工具开始事件）与
  `{ "type": "tool_result", "name": "<工具名>", "content": "<截断后的结果>" }`（工具结果事件）。结果会追加回消息数组，紧接着的下一轮 `streamChatCompletion` 继续流式输出正文——最终回复依旧是 `"streamed": true` 的 `ai_response`，**不再退化为一次性回复**。整个回合都被 `CHAT_MAX_TURNS=32` 约束（用户在场，允许较长的工作回合）；每轮最多执行 `MAX_TOOLS_PER_TURN=4` 个工具，第 5 个起被截断、不执行也不记录；工具抛错也只会变成 `isError` 结果（规则 #11），不会中断流。最后一轮不再下发工具定义——即使模型（或测试 mock）仍吐出 `tool_calls` 也会被忽略，回合必须以文字结束。
- **`error_message`**——流中途失败（如网关 5xx）以 `{ "type": "error_message", "content": "<消息>" }` 事件送达。
- 流总是以 `data: [DONE]` 结束（另有约 5s 一次的 `ping` 帧保持长连接/代理存活）。
- **无论是否调用工具，累积的完整回复都会落盘**到 store 历史 + chatlog 归档，每次实际执行过的工具也会以 `kind:'tool'` 历史条目记录。

仍想要旧的一次性 JSON 的客户端可显式 `?stream=false`（query）或 `{ "stream": false }`（body），返回原来的 `{ ok, reply, conversationId, now }` 封装。JSON 路径与流式语义对齐：每个工具轮的中间正文都会保留在 `reply` 里，且最后一轮强制文字（同样的 `CHAT_MAX_TURNS` / `MAX_TOOLS_PER_TURN` 预算），正常收尾永远是模型自己说出的话；模型一句话都没说时兜底为更有信息量的 `（模型没有输出正文）`。旧的"纯工具轮返回中性说明 `（这一轮以工具调用结束，没有生成正文）`"只在**工具结果回填累计预算**（`TOOL_RESULT_CONTEXT_BUDGET`）把某个纯工具轮提前收尾时才出现，正常收尾绝不会用到；截断（工具数超过上限）时还会追加一条 system 注记，让模型知道第 5 个及之后的调用没被执行。两条路径都受同样的 120s 墙钟预算约束，超时会以清晰的 `这条请求跑太久了，请重新发一次。` 结束（heartbeat/compact 仍保持原有的"只取最终文字"行为）。

```bash
# 打字机效果：`-N` 跟随输出，看到增量逐条到达
curl -N -X POST https://<你的部署域名>/chat -H 'content-type: application/json' -d '{"message":"你好"}' \
  | sed -n 's/^data: //p'
```

## 图片输入（多模态 + 视觉降级）

`POST /chat` 支持在 `images[]` 字段传 base64 `data:` URL：

```json
{ "message": "看看这张图", "images": ["data:image/png;base64,..."] }
```

这条用户消息会以 OpenAI 多模态 content 数组发给 AI Gateway
（`[{ "type":"text", "text":"..." }, { "type":"image_url", "image_url":{ "url": "data:image/png;base64,..." } }]`），
并序列化落盘到历史（标记 `kind:'image-user'`；后续回合会把这个图片消息重新以 content 数组喂给支持视觉的模型）。

**视觉降级。** `@makers/deepseek-v4-flash` 可能不支持图片输入。若网关返回错误文本包含 image / vision / multimodal 等关键词的 400，`/chat` 会**自动重试一次**：去掉图片，并在 system 提示词里追加说明（"用户发了一张图片但当前模型不支持视觉，请用文本回应"），同时把所有 content 数组还原成纯文本。与图片无关的 400 照常抛错。SSE 流式与 JSON（`?stream=false`）两条路径都支持降级。

## 部署步骤（EdgeOne Makers）

1. **安装与本地检查**

   ```bash
   npm install
   npm run typecheck
   npm test
   ```

2. **关联项目**

   ```bash
   edgeone makers link
   ```

3. **设置环境变量**

   ```bash
   edgeone makers env set ALIVE_TZ Asia/Shanghai   # 可选
   ```

   `AI_GATEWAY_*` 已在 `.env.example` 中声明，部署时由 CLI 自动注入，无需手动设置。
   Web 工具无需任何 key（web_search 走 AnySearch 匿名接口）。

4. **部署**

   ```bash
   edgeone makers deploy
   ```

5. **验证**：手动调用 heartbeat（schedules 不会在本地/测试环境真实触发）

   ```bash
   curl -X POST https://<你的部署域名>/heartbeat
   curl https://<你的部署域名>/heartbeat-check   # 同样完整跑一次 heartbeat，GET 方式——浏览器/curl 友好，无需 body
   # 可选：对话、历史归档与中止
   # 若设置了 ALIVE_AUTH_TOKEN，需给这些请求加上 -H 'authorization: Bearer <token>'
   curl -X POST https://<你的部署域名>/chat -H 'content-type: application/json' -d '{"message":"你好"}'
   curl https://<你的部署域名>/history?days=30
   curl -X POST https://<你的部署域名>/stop -H 'content-type: application/json' -d '{"conversation_id":"eo-self"}'
   ```

也可以直接点击本 README 顶部的 **使用 EdgeOne Makers 部署** 按钮。

## Schedules

`edgeone.json` 的 `schedules` 字段定义自主节奏：

| Cron        | 端点              | 含义                                                     |
| ----------- | ----------------- | -------------------------------------------------------- |
| `0 3 * * *` | `POST /heartbeat` | 每天凌晨 3 点 heartbeat，AI 自由发挥：思考/玩项目/整理记忆/休息 |

> 注意：Makers 免费版 schedules 最小间隔为 1 天（86400s），每小时 heartbeat 需要付费版，或由外部 cron（如 GitHub Actions）定时调用公开的 `/heartbeat` 端点。

修改频率：编辑 `edgeone.json` 中的 `cron` 后重新 `edgeone makers deploy`。例如改为每天早晨 6 点：

```json
{ "name": "heartbeat", "cron": "0 6 * * *", "path": "/heartbeat", "method": "POST" }
```

> schedules 只有 `/heartbeat` 一个；`/think`、`/dream`、`/play` 端点已随自由发挥改造移除。

## 开发

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test tests/*.test.ts（node:test，无需额外框架）
```

测试全部使用 mock（内存 store / sandbox / Blob，`globalThis.fetch` mock LLM），不依赖网络或真实平台，运行完毕后恢复所有 mock。

## 已知限制与后续

- **需真实部署验证**：sandbox 真实行为（配额/超时/镜像）、schedules 触发、Blob 真实 `getStore`、AI_GATEWAY 真实调用——本地测试均为 mock。
- **`x-gateway-quota-bypass` 请求头待部署确认（P2-4）**：每次 AI Gateway 请求都带 `x-gateway-quota-bypass: true`（自 deepseek-harness 模板继承，供 Makers AI Gateway 识别）。真实网关是否需要此头尚未验证——部署时若不需要应删除 `agents/_llm.ts` 中的该 header 行。
- **tools + tool_calls 均已按 OpenAI 标准包装**：发给 AI Gateway 的 tools 已包装为 `{ type: 'function', function: { name, description, parameters } }`，assistant 消息里的 tool_calls 也包装为 `{ id, type: 'function', function: { name, arguments } }`，且 `parameters` 为完整 JSON Schema 对象（`{ type: 'object', properties, required }`；工具定义不区分必填/可选，因此 required 为全部参数键）。内部注册表与消息保持扁平 `LlmToolDef` / `LlmToolCall`，仅发送时在 `_llm.ts` 用 `normalizeOutboundMessage` 统一归一化（补 name + 包装 tool_calls）；真实网关此前会因扁平结构返回 400（`tools[0].type is invalid or missing`、`messages[i]: missing field name`），也会因裸属性对象参数返回 400（`got 'type': null`）。
- **`store.state` 作用域待部署验证（V1）**：平台 `store.state` 是否按会话隔离需在真实 Makers Functions 中确认。代码按"两种模型都安全"实现：状态 key 为 `agent_state_self`，把 conversationId 显式传给 state get/set。
- **可选 Token 鉴权（P1-2）已实现**：设置 `ALIVE_AUTH_TOKEN` 后 `/chat`、`/history`、`/stop` 需要 `Authorization: Bearer <token>`；`/heartbeat` 与 `/heartbeat-check` 保持公开以便 schedules 唤醒 agent、手动诊断触发无需 token（见"可选 Token 鉴权"）。不设置则全部端点仍开放——公开部署前建议设置它，并/或在网关层加认证以覆盖 `/heartbeat` 在内。
- **CORS 头已加，web 前端可跨域调用**：所有 `jsonOk`/`jsonError` 响应都带 `access-control-allow-origin: *` 及常见 preflight 头（`access-control-allow-methods: GET,POST,OPTIONS`、`access-control-allow-headers: content-type,authorization`），覆盖 `/chat`、`/history`、`/stop`、`/heartbeat`、`/heartbeat-check`。`OPTIONS` preflight 由平台/边缘层处理——JSON 处理器本身不做特殊分支。
- **apply_patch 模糊匹配取首个命中**：`seekSequence` 在多个可替换位置时替换第一个匹配（确定性优先于"猜测意图"）。
- **未做 Web UI**：当前只有 HTTP 端点，没有管理界面。
- **本地 node 代理已透传 SSE**：`web/server.mjs` 的 `/api/chat` 把云端 SSE 响应流原样 pipe 给浏览器（`text/event-stream`，打字机效果可直接通过本地代理生效）；`?stream=false` / `{ "stream": false }` 仍走旧的一次性 JSON 转发。工具阶段的 `tool_call` / `tool_result` 事件也会随流一并透传。
- **Matrix 接入预留**：`chat.ts` + `stop.ts` 已具备对话与中止能力，但尚未接入任何即时通讯协议。
- **edgeone.json framework/outputDirectory（P2-8）**：Makers 平台配置待部署确认，暂不改动。
- **无长期蒸馏策略**：`MEMORY.md` 由 AI 用 `blob_*` 自由读写（想写就写），不做全量 LLM 蒸馏；历史每次请求以标准 messages 数组注入，靠 auto-compact 折叠最旧 20% 控制长度（其余由网关上下文处理）。完整原始历史永不会丢——每条消息都以 append-only 方式归档进 `chatlog/`，可通过 `GET /history` 与 `chatlog_*` 工具查看。后续可升级为定期归纳日记为长期笔记。
- **日记追加在极端并发下可能丢一条（P1-3）**：`appendDailyLog` 是非原子的读-改-写；同一日历日被并发追加时（公开 `/heartbeat` 可被并发 POST）最后写入者胜，可能丢掉一条记录。单写者（每小时一次 heartbeat）语义下安全；后续可引入 Blob append 原语修复。（chatlog 归档**没有**这个缺口——`appendChatlogRecord` 已在进程内对同一天追加做串行化。）
- **统一日期校验口径**：所有日记 / chatlog 读写路径都用 `dateFromDay` 的 round-trip 校验 `YYYY-MM-DD`，`2026-02-31` 这类不存在的日期在所有入口都会被拒绝（读路径返回 `null` / 错误，而不是去探测一个错误的 blob key）。
- **思考在每条 chat 路径都会归档，只有"实时展示"是流式路径独有的**：阻塞式 `chatCompletion` 路径（JSON `?stream=false` chat、heartbeat、compact）**同样会解析** `reasoning_content` 到结果里。chat 在 SSE 与 JSON 两条路径上都会把思考归档进 JSON chatlog 记录（`reasoningContent`）——归档时**按轮**各存一条并带 `turn`（最终回答记录只带最后一轮的思考）。只有实时 `reasoning_delta` 事件是流式路径独有（JSON 响应不再吐增量）。heartbeat 与 compact 解析了思考但**刻意不落盘**；完整归档始终可通过 `/history` 与 `chatlog_*` 工具可查。

## 许可证

MIT
