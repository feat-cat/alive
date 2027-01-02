# 环境变量详解

## 变量总表

| 变量 | 必填 | 读取方式 | 作用 |
| --- | --- | --- | --- |
| `AI_GATEWAY_API_KEY` | 是 | `context.env`（`envString`） | AI Gateway 密钥。`requireGatewayEnv` 缺失时抛 `Missing environment variable: AI_GATEWAY_API_KEY`。EdgeOne Makers CLI 部署时自动注入。 |
| `AI_GATEWAY_BASE_URL` | 是 | `context.env` | AI Gateway base URL（尾部斜杠会被剥掉），请求发往 `${BASE_URL}/chat/completions`。自动注入。 |
| `AI_GATEWAY_MODEL` | 否 | `context.env` | 模型名，默认 `@makers/deepseek-v4-flash`。支持 `[1m]`/`[256k]` 上下文窗口标记和 `:none\|:low\|:medium\|:high\|:max` 推理档位后缀（详见下文）。 |
| `ALIVE_TZ` | 否 | `context.env.ALIVE_TZ`（`readTimeZone`） | 喂给 AI 的墙钟所用 IANA 时区（如 `Asia/Shanghai`）。EdgeOne Functions 运行在 UTC，要北京时间就设 `ALIVE_TZ=Asia/Shanghai`；不设置/为空 = 函数本地时区；无效时区名由 `Intl.DateTimeFormat` 抛错并回落本地。**只作为 heartbeat 触发消息 `time:` 行的回退**：正常情况下 alive 原样沿用 atm 入站消息里的 `time:` 值（atm 用它的 `TIMEZONE` 渲染，如 `…+08:00 (Asia/Shanghai)`）；仅当入站消息没有 `time:` 行时 alive 才用 `zonedIsoNow(ALIVE_TZ)` 生成（合法时区带偏移和时区名，未设/非法回退 UTC ISO `…Z`）。 |
| `ALIVE_MCP_SERVERS` | 否 | `context.env` | 逗号分隔的公共 MCP 服务器 root URL 列表。每台服务器的工具以 `<name>_<tool>` 注入。支持 `name:https://…` 短前缀与 URL 后 `#token`。只接受 https；连不上的服务器被跳过（best-effort）。 |
| `ALIVE_AUTH_TOKEN` | 否* | `context.env`（`authToken`） | 可选 Bearer Token。设置后 `/chat`、`/file`、`/history`、`/stop` 需要 `Authorization: Bearer <token>`（精确、大小写敏感比较，注意非 timing-safe）。**公开部署必须设置**。 |
| `ALIVE_LLM_EXTRA` | 否 | `context.env`（`parseLlmExtraEnv`） | 可选**原始 JSON 对象字符串**，其顶层属性会以**最高优先级**合并进每次发给 AI 网关的 LLM 请求 body。**只有采样参数白名单**上的键能覆盖固定默认（`temperature`、`max_tokens`、`top_p`、`reasoning_effort`、`thinking`、`seed`、`presence_penalty`、`frequency_penalty`）；结构性字段（`model`、`stream`、`messages`、`tools`）永不可被覆盖。alive **不解析/校验/理解**内容，只透传白名单内的键；非法 JSON 静默忽略。 |
| `ALIVE_MAX_TOOLS` | 否 | `context.env`（`resolveMaxTools`） | 每轮最多执行的工具数，**聊天和心跳统一生效**。正整数 → 用该值（**上限保护：clamp 到 8**）；`0` → **禁用所有工具**（不向模型提供任何工具定义，等价纯文本对话）；未设置/非法/负数 → 默认 4。 |
| `ALIVE_TURN_TIMEOUT_MS` | 否 | `context.env`（`resolveTurnTimeoutMs`） | 整回合墙钟预算（ms），**聊天和心跳统一生效**。正整数 → 该毫秒数约束整个回合（LLM 轮次 + 工具执行 + 沙箱命令）；`0` → **无限制**（不 arm 墙钟 abort，仅受 `ALIVE_MAX_TOOLS` 与平台 ~30min 上限约束）；未设置/空/空白/非整数/负数 → 默认 `PLAY_TURN_TIMEOUT_MS`（100s）。超时后内部回合信号被 abort，chat 以"这条请求跑太久了，请重新发一次。"结束。 |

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
- **只接受 https**（明文 http 被跳过，SSRF 防护）；无效/连不上的服务器被跳过，**绝不阻塞**内置的 30 个工具。
- 示例：
  ```
  ALIVE_MCP_SERVERS=sched:https://<mcp-server>#secret,https://b.example.com/mcp#secret
  ```

## ALIVE_LLM_EXTRA 详解

`parseLlmExtraEnv`（`_llm.ts`）只从 `context.env` 读取；当值是一段合法的 **JSON 对象字符串**时，其**顶层属性会以最高优先级**合并进每次发给 AI 网关的 LLM 请求 body——**聊天和心跳统一生效**（两者走同一个 `buildChatBody`）。

- alive **不解析/校验/理解**内容，只是把对象属性透传到请求 body。
- 合并对象**最后应用**，但**只有采样参数白名单**（`LLM_EXTRA_ALLOWED_KEYS`）上的键能覆盖固定默认：`temperature`、`max_tokens`、`top_p`、`reasoning_effort`、`thinking`、`seed`、`presence_penalty`、`frequency_penalty`。**结构性字段（`model`、`stream`、`messages`、`tools`）永不可被覆盖**——运维配置既不能破坏请求结构，也不能绕过代码的工具处理。
- 值为**未设置 / 空 / 非对象 / 非法 JSON** 时**静默忽略**（请求保持默认，绝不 crash 或失败）。

示例：
```
ALIVE_LLM_EXTRA={"reasoning_effort":"high","thinking":{"type":"enabled"}}
ALIVE_LLM_EXTRA={"temperature":0.2,"max_tokens":2000,"top_p":0.9}
```

## ALIVE_MAX_TOOLS 详解

`resolveMaxTools`（`_shared.ts`）只从 `context.env` 读取；它控制**每轮 LLM 循环里最多执行多少个工具**，**聊天和心跳统一生效**（`chat.ts` 的 JSON/流式路径和 `heartbeat.ts` 都走同一个 `resolveMaxTools`）。用它的地方替换掉了原先硬编码的 `MAX_TOOLS_PER_TURN=4`。

- **正整数** → 用该值，但**钳制到 `MAX_TOOLS_PER_TURN_CAP=8`**：防止误填超大数字（如 `999`）把单轮上下文和成本冲爆——累计的 `TOOL_RESULT_CONTEXT_BUDGET` 仍兜底，但钳住每轮批量让上下文压力可预期。8 是默认 4 的两倍，足够跑更大的并行批。
- **`0`** → **禁用所有工具**：聊天和心跳都不向模型发送任何工具定义（传 `tools: []`），模型变成纯文本应答，绝不 crash。适合只想要一个纯对话/纯日记的 agent。
- **未设置 / 空 / 非数字 / 负数** → 回退默认 `MAX_TOOLS_PER_TURN=4`。只认纯无符号整数（`"3"`、`"007"`、`"12"` 合法；`"-1"`、`"4.5"`、`"abc"` 非法回退）。首尾空白会被 trim，所以 `' 3'` 等同 `'3'`（合法，取值 3）。

示例：
```
ALIVE_MAX_TOOLS=8      # 每轮最多 8 个工具（钳制上限）
ALIVE_MAX_TOOLS=0      # 禁用所有工具（纯文本对话）
ALIVE_MAX_TOOLS=2      # 每轮最多 2 个工具，更省
```

## ALIVE_TURN_TIMEOUT_MS 详解

`resolveTurnTimeoutMs`（`_shared.ts`）只从 `context.env` 读取；它控制**整个回合的墙钟预算**——一轮回合里的 LLM 轮次 + 工具执行总时长，**聊天和心跳统一生效**（`chat.ts` 的 JSON/流式路径和 `heartbeat.ts` 都走同一个 `resolveTurnTimeoutMs`）。超时后内部回合信号被 abort，chat 以"这条请求跑太久了，请重新发一次。"结束。

- **正整数** → 该毫秒数约束整个回合（LLM 轮次 + 工具执行 + 沙箱命令）。
- **`0`** → **无限制**：不 arm 任何墙钟 abort；回合只受每轮工具数预算（`ALIVE_MAX_TOOLS`）与平台自身 ~30 分钟上限约束。
- **未设置 / 空 / 空白 / 非整数 / 负数** → 回退默认 `PLAY_TURN_TIMEOUT_MS`（100s），即使不显式配置也保留心跳/聊天的墙钟预算。只认纯无符号整数（`"3"`、`"007"`、`"120000"` 合法；`"-1"`、`"4.5"`、`"abc"` 非法回退）。

示例：
```
ALIVE_TURN_TIMEOUT_MS=60000   # 约束每个聊天/心跳回合到 60s
ALIVE_TURN_TIMEOUT_MS=0       # 无限制（不 arm 墙钟 abort）
ALIVE_TURN_TIMEOUT_MS=        # （未设置）默认 100s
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
