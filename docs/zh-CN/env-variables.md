# 环境变量详解

## 变量总表

| 变量 | 必填 | 读取方式 | 作用 |
| --- | --- | --- | --- |
| `AI_GATEWAY_API_KEY` | 是 | `context.env`（`envString`） | AI Gateway 密钥。`requireGatewayEnv` 缺失时抛 `Missing environment variable: AI_GATEWAY_API_KEY`。EdgeOne Makers CLI 部署时自动注入。 |
| `AI_GATEWAY_BASE_URL` | 是 | `context.env` | AI Gateway base URL（尾部斜杠会被剥掉），请求发往 `${BASE_URL}/chat/completions`。自动注入。 |
| `AI_GATEWAY_MODEL` | 否 | `context.env` | 模型名，默认 `@makers/deepseek-v4-flash`。支持 `[1m]`/`[256k]` 上下文窗口标记和 `:none\|:low\|:medium\|:high\|:max` 推理档位后缀（详见下文）。 |
| `ALIVE_TZ` | 否 | `context.env.ALIVE_TZ`（`readTimeZone`） | 喂给 AI 的墙钟所用 IANA 时区（如 `Asia/Shanghai`）。EdgeOne Functions 运行在 UTC，要北京时间就设 `ALIVE_TZ=Asia/Shanghai`；不设置/为空 = 函数本地时区；无效时区名由 `Intl.DateTimeFormat` 抛错并回落本地。 |
| `ALIVE_MCP_SERVERS` | 否 | `context.env` | 逗号分隔的公共 MCP 服务器 root URL 列表。每台服务器的工具以 `<name>_<tool>` 注入。支持 `name:https://…` 短前缀与 URL 后 `#token`。只接受 https；连不上的服务器被跳过（best-effort）。 |
| `ALIVE_AUTH_TOKEN` | 否* | `context.env`（`authToken`） | 可选 Bearer Token。设置后 `/chat`、`/history`、`/stop` 需要 `Authorization: Bearer <token>`（精确、大小写敏感比较，注意非 timing-safe）。**公开部署必须设置**。 |

> *`ALIVE_AUTH_TOKEN` 在表格里标记"否"，但**公开部署必设**——否则匿名者既能读 agent 的私密思考与全部归档，也能 POST `{ "source": "heartbeat" }` 触发付费 LLM 回合。

> **读取方式的坑**：代码只从 `context.env`（经 `envString`）读环境变量，**从不读 `process.env`**（`_persona.ts` 的 `readTimeZone` 也是从 `context.env` 读）。在本地 Node 里 `process.env` 设置的值**不会生效**，要用 `edgeone makers env set` 注入到 platform context。

## AI_GATEWAY_MODEL 详解

`parseGatewayModel`（`_llm.ts`）解析这个值，两个标记都会在发给网关前**剥掉**，`model` 字段只发干净名字：

- **`[1m]` / `[256k]` 上下文窗口标记**。正则 `[(\d+)(?:k|m)]`，大小写不敏感（`[1M]`、`[256K]` 均可），也支持纯数字 `[1000000]` / `[256000]`。解析成 token 数（k=×1000，m=×1_000_000），只用作 **auto-compact 的触发依据**（`resolveContextWindow`：store token 占用 ≥ 窗口 70% 时折叠最旧 5% token）。**不带窗口标记时默认上下文窗口 256k**（`DEFAULT_CONTEXT_WINDOW`）。无效括号（空、负数、未知单位）被忽略，回落默认。
- **`:none | :low | :medium | :high | :max` 推理档位后缀**。映射为网关的 `reasoning_effort` 顶层参数（`:none` 关闭思考）。后缀剥掉后 `model` 只发名字。未知的 `:xxx` 后缀被忽略（模型名保持原样，不设档位）——所以一个随便写的模型 id 不会被 typo 弄坏。

**组合示例**（顺序任意）：

```
AI_GATEWAY_MODEL=@makers/deepseek-v4.1-flash[1m]:low
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash:max
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash[256k]
AI_GATEWAY_MODEL=@makers/deepseek-v4-flash
```

## ALIVE_MCP_SERVERS 详解

`parseMcpServers`（`_mcp.ts`）解析。格式：逗号分隔的多个条目，每条 `<前缀:>https://主机/路径<#token>`。

- **默认工具名前缀** = URL 主机名：`https://<mcp-server>` 的工具 `timer_create` 注入为 `<mcp-server>_timer_create`。
- **自定义短前缀**：在 URL 前写 `name:https://…`，只允许字母/数字/`_`/`-`（会小写化）。`sched:https://<mcp-server>` → `sched_timer_create`。
- **`#token`**：URL 后追加 `#token`，每次请求发送 `Authorization: Bearer <token>`（alive-timekit-mcp 等需要鉴权的服务器）。
- **只接受 https**（明文 http 被跳过，SSRF 防护）；无效/连不上的服务器被跳过，**绝不阻塞**内置的 24 个工具。
- 示例：
  ```
  ALIVE_MCP_SERVERS=sched:https://<mcp-server>#secret,https://b.example.com/mcp#secret
  ```

## 怎么配置

### 方式一：面板 `env set`（部署后生效，推荐）

```bash
edgeone makers env set ALIVE_TZ Asia/Shanghai        # 可选：北京时间
edgeone makers env set ALIVE_AUTH_TOKEN <你的token>   # 公开部署必设
edgeone makers env set AI_GATEWAY_MODEL "@makers/deepseek-v4.1-flash[1m]:low"   # 可选：换模型/档位
# ALIVE_MCP_SERVERS 含逗号和 #，记得引号包起来
edgeone makers env set ALIVE_MCP_SERVERS "sched:https://<mcp-server>#secret"
# 每次修改后重新部署生效
edgeone makers deploy
```

> `AI_GATEWAY_API_KEY` / `AI_GATEWAY_BASE_URL` 已在 `.env.example` 中声明，EdgeOne Makers CLI 部署时**自动注入**，无需手动设置。

### 方式二：本地 `.env.example`

`ALIVE_TZ`、`ALIVE_AUTH_TOKEN`、`ALIVE_MCP_SERVERS` 在 `.env.example` 里都有声明和注释；把 `.env.example` 复制为 `.env` 填入即可（`.env` 被 .gitignore 忽略，不会提交）。**注意**：本地设置只对本地开发/测试友好；在 Makers Functions 上真正生效的是 `env set` 注入的值（代码只读 `context.env`）。

## 安全要点（为什么 ALIVE_AUTH_TOKEN 必须设）

- `/history` 与 `chatlog_*` 工具读取**完整归档**，包括 assistant 记录的 `reasoningContent`（DeepSeek 思考过程）——agent 的私有内心独白。无鉴权的公网部署 = 任何人可读 agent 的私密思考与全部对话历史。
- `source` 伪造：匿名者向 `/chat` POST `{ "source": "heartbeat" }` 即可强制触发一次 heartbeat LLM 回合（付费），`{ "source": "timer" }` 可绕过免打扰。机器来源（timer/heartbeat）直接信任 body 的 `source` 字段。
- 对策：设置 `ALIVE_AUTH_TOKEN`；或在函数前加网关级认证；或彻底关闭自主唤醒（当前 edgeone.json 已无 schedules，不配外部 cron 就不会自动唤醒）。
