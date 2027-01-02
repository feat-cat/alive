# 配置指南

> 本指南涵盖：提示词定制、模型配置、时区/鉴权/MCP、以及部署到 EdgeOne Makers 的完整步骤。

## 1. 提示词定制（prompts.json）

所有面向 agent 的提示词文案都集中在仓库根目录的 `prompts.json`。它作为代码随构建打包（`agents/_prompts.ts` 里 `import … with { type: 'json' }`），**不是运行时读文件系统**，改完直接 `edgeone makers deploy` 生效。

**字段**（详见 architecture.md 的"system 提示词组成"表）：

- `PERSONA_HEAD` — 人格头，含 `$TIME`、`$MEMORY` 占位符。
- `CHAT_MODE` — 对话模式段（有人正在和你说话）。
- `HEARTBEAT_SYSTEM` — 心跳决策系统（说话示范 + 独处叙事 + 只属于你的现实 + 消息标记说明）。
- `MEMORY_SEED` — 出生引导（只在 MEMORY.md 缺失时写入）。
- `COMPACT_SYSTEM` — 压缩摘要提示词。
- `HEARTBEAT_SOLITUDE` / `HEARTBEAT_REPLY_USER` — 心跳触发文本（没人等你 / 有人等你回复）。
- `VISION_UNSUPPORTED_NOTE` — 视觉降级注记。
- `TOOL_ONLY_REPLY_NOTE` — 纯工具轮截断时的中性收尾。

**占位符**：运行时替换，未提供的标记保持字面量：

| 占位符 | 替换内容 |
| --- | --- |
| `$TIME` | 当前时刻（`现在是 YYYY-MM-DD 星期X HH:mm`，时区由 `ALIVE_TZ` 决定） |
| `$MEMORY` | MEMORY.md 内容（clamp 6K） |
| `$LAST_ACTIVITY` | 距上次活动（"X 分钟前 / X 小时前 / 从未"，仅 heartbeat 触发消息使用） |

**fallback 默认**：`_prompts.ts` 的 `DEFAULTS` 与 `prompts.json` 当前值严格一致；若 `prompts.json` **字段**缺失或不是字符串，`prompt(key)` 回落到内置默认——字段级缺失/损坏自动兜底。若 JSON **整体语法错误**则无法兜底：构建/部署会失败（`npm run typecheck` 或构建时可发现），改完后建议本地先跑一次 `node -e "JSON.parse(require('fs').readFileSync('prompts.json','utf8'))"` 校验。

**改法建议**：直接编辑 `prompts.json` 里对应字段的字符串。`\n` 在 JSON 里是换行；中文文案保持和现有内容同风格的示范式/短句写法即可。测试与改前验证：`npm run typecheck && npm test`。

## 2. 模型配置

**换模型 / 推理档位 / 上下文窗口**：全部通过 `AI_GATEWAY_MODEL`（`edgeone makers env set` 注入）：

```
# 换模型 + 1M 窗口 + low 档位
AI_GATEWAY_MODEL=@makers/deepseek-v4.1-flash[1m]:low
# 只要档位（不关思考）
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash:max
# 只要窗口标记（默认档位）
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash[256k]
# 默认（什么都不配）
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash
```

- 窗口标记 `[1m]` / `[256k]` 只影响 auto-compact 触发（token 占用 ≥ 窗口 70% 折叠最旧 5%），**不发给网关**；不带标记默认 256k。
- 推理档位 `:none|:low|:medium|:high|:max` 映射为网关的 `reasoning_effort`（`:none` 关思考）；后缀剥掉，`model` 只发干净名字。
- `AI_GATEWAY_API_KEY` / `AI_GATEWAY_BASE_URL` 由 Makers CLI 自动注入，一般不用管。
- 注意：`@makers/deepseek-v4-flash` 可能不支持图片输入。若 `/chat` 传图片被网关 400（错误文本含 image/vision/multimodal），会自动重试一次并剥掉图片（视觉降级）——模型不支持看图时模型会收到 `VISION_UNSUPPORTED_NOTE`。

## 3. 时区

EdgeOne Functions 运行在 UTC。要北京时间，在 `.env.example` / `env set` 里设：

```bash
edgeone makers env set ALIVE_TZ Asia/Shanghai
```

不设 = 函数本地时区。`ALIVE_TZ` 是无效 IANA 名时回落本地。时区只影响喂给 AI 的墙钟文本（`现在是 YYYY-MM-DD 星期X HH:mm`）、heartbeat 触发消息 `time:` 行的**回退生成**（正常情况下 alive 原样沿用 atm 入站消息里的 `time:` 值；仅当入站消息无 `time:` 行时才 `zonedIsoNow`：合法时区为 `YYYY-MM-DDTHH:mm:ss±HH:MM (时区名)`，未设/非法回退 UTC ISO）与日记/归档的日历日切分，不影响内部时间戳。

## 4. Token 鉴权

```bash
edgeone makers env set ALIVE_AUTH_TOKEN <你的token>
edgeone makers deploy
```

- 设置后 `/chat`、`/file`、`/history`、`/stop` 需要 `Authorization: Bearer <token>`（精确、大小写敏感）。
- **公开部署必设**。不设的话：任何人能读完整归档（含 DeepSeek 思考——agent 的私有内心独白）；任何人能 POST `{ "source": "heartbeat" }` 触发付费 LLM 回合、`{ "source": "timer" }` 绕过免打扰。所有入口都在 `/chat` 后面，`requireAuth` 统一拦截。

## 5. MCP 接入

```bash
# 一个服务器：默认用主机名当前缀
edgeone makers env set ALIVE_MCP_SERVERS "https://<mcp-server>"
# 自定义短前缀 + Bearer token
edgeone makers env set ALIVE_MCP_SERVERS "sched:https://<mcp-server>#secret"
# 多个服务器逗号分隔
edgeone makers env set ALIVE_MCP_SERVERS "sched:https://<mcp-server>#secret,https://b.example.com/mcp#secret"
edgeone makers deploy
```

- 每台服务器的工具以 `<name>_<tool>` 注入（`sched:…` → `sched_timer_create`），**绝不遮蔽**内置工具。
- 只接受 https；连不上的服务器被跳过，不阻塞内置的 30 个工具。每次请求 15s 超时。
- 工具结果截断到 4000 字符。

## 6. 部署到 EdgeOne Makers

**部署前准备**：EdgeOne Makers 账号 + CLI（`edgeone`），`AI_GATEWAY_*` 由 CLI 自动注入。

### 6.1 Link 项目

```bash
edgeone makers link
```

### 6.2 设置环境变量

```bash
edgeone makers env set ALIVE_TZ Asia/Shanghai       # 可选
edgeone makers env set ALIVE_AUTH_TOKEN <你的token>  # 公开部署必设
# 可选：AI_GATEWAY_MODEL、ALIVE_MCP_SERVERS（见上文）
```

### 6.3 部署

```bash
edgeone makers deploy
```

### 6.4 验证

本地/测试环境 schedules 不会真实触发；部署后手动验证（所有请求都要带 `makers-conversation-id` header，平台层要求、缺失返回 400；设置了 `ALIVE_AUTH_TOKEN` 则每条再加 `-H 'authorization: Bearer <token>'`）：

```bash
# 完整心跳回合（JSON 封装）
curl -X POST https://<你的部署域名>/chat -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' \
  -d '{"message":"[system: heartbeat]","source":"heartbeat"}'

# 对话（SSE 打字机；-N 跟随输出）
curl -N -X POST https://<你的部署域名>/chat -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' \
  -d '{"message":"你好"}'

# 历史归档（读完整 chatlog）
curl https://<你的部署域名>/history?days=30 -H 'makers-conversation-id: eo-self'

# 中止活跃运行
curl -X POST https://<你的部署域名>/stop -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' \
  -d '{"conversation_id":"eo-self"}'
```

### 6.5 设定自主节奏

当前 `edgeone.json` **没有 `schedules` 字段**。让 agent 自主唤醒的方式：

1. **EdgeOne Makers 控制台**配置定时任务，周期性 POST 上述 heartbeat 请求；
2. 用 **alive-timekit-mcp**（`ALIVE_MCP_SERVERS` 指向的定时服务器）发 `source: timer` / `source: heartbeat` 消息；
3. 用外部 cron（如 GitHub Actions）定时 curl。

> 免费版 schedules 最小间隔为 1 天；更高频率需要付费版或外部 cron。想"完全不动"就让 agent 别被唤醒——不配任何定时，它只在你主动 POST `/chat` 时醒。
