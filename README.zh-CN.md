# alive

[English](README.md) | **简体中文**

[![使用 EdgeOne Makers 部署](https://cdnstatic.tencentcs.com/edgeone/pages/deploy.svg)](https://edgeone.ai/pages/new?repository-url=https%3A%2F%2Fgithub.com%2Ffeat-cat%2Falive&install-command=npm%20install&build-command=npm%20run%20build%3Amakers&output-directory=dist)

> alive —— 一个活在 EdgeOne Makers 上的自主 agent。每次心跳它自由决定要做什么：思考、写日记、推进小项目，或单纯休息。性格在 `MEMORY.md` 里慢慢长成。

`alive` 是运行在 EdgeOne Makers Functions 上的自主 agent 内核：没有 Web UI、没有常驻进程，全部按需启动。agent 由**心跳**驱动——每次心跳它结合当前时刻、自己的记忆（`MEMORY.md`）和完整工具集，**自由发挥**决定此刻做什么，而不是从固定菜单里选。它靠强一致 Blob 和 conversation store 在回合之间"记得"自己。

## 功能

- **心跳（heartbeat，自由发挥）**——唯一的主入口。AI 自主决定：纯思考/写日记（零 sandbox 成本）、调 `workspace_*` 动项目（唯一会开沙箱的路径）、整理记忆，或只留一句话休息。**不是每次心跳都必须有产出**。
- **对话（chat）**——`POST /chat`，默认 **SSE 流式输出**（打字机效果），与心跳共用同一份历史（`SELF_ID=eo-self`，私下的思考与和用户的对话是一体的）；同样携带**完整工具集**，既能聊天也能动手干活。
- **图片输入（多模态）**——`/chat` 的 `images[]` 传 base64 `data:` URL；模型不支持视觉时自动重试一次并退化为纯文本。
- **完整工具集（24 个内置 + MCP 可扩展）**——blob 持久化、diary 日记、chatlog 历史检索、workspace 沙箱项目、web 搜索/抓取/下载、dnd 免打扰、decline 拒绝，以及经 `ALIVE_MCP_SERVERS` 接入任意公共 MCP 服务器。
- **四层记忆**——store 上下文（auto-compact）、Blob 日记、`MEMORY.md`（AI 的"自我"）、JSONL 聊天记录归档（完整、append-only、永不 compact，含 DeepSeek 思考过程）。
- **历史归档**——`GET /history` 读完整 chatlog 归档（即使上下文被压缩也全部可查），支持关键词检索。
- **免打扰（DND）**——AI 自己设置静音窗口，屏蔽 user/heartbeat/timer 来源的来信，不回复但进上下文。
- **可定制人格**——所有提示词文案外置在 `prompts.json`，clone 后改一个文件就能定制说话风格。

## 快速部署

```bash
edgeone makers link
edgeone makers env set ALIVE_TZ Asia/Shanghai       # 可选：北京时间
edgeone makers env set ALIVE_AUTH_TOKEN <你的token>   # 公开部署必设
edgeone makers deploy
```

验证（所有请求都要带 `makers-conversation-id` header，平台层要求、缺失返回 400；设置了 `ALIVE_AUTH_TOKEN` 则再加 `-H 'authorization: Bearer <token>'`）：

```bash
curl -X POST https://<你的部署域名>/chat -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' -d '{"message":"[system: heartbeat]","source":"heartbeat"}'
curl -N -X POST https://<你的部署域名>/chat -H 'makers-conversation-id: eo-self' -H 'content-type: application/json' -d '{"message":"你好"}'
curl https://<你的部署域名>/history?days=30 -H 'makers-conversation-id: eo-self'
```

也可以直接点顶部 **使用 EdgeOne Makers 部署** 按钮，或把本仓库 Fork 到自己的 GitHub 后走同一入口一键部署——两种方式都不需要本地环境（无需安装 Node，无需 `npm install` / typecheck / test）。

## 关键配置

- **模型**：`AI_GATEWAY_MODEL`（默认 `@makers/deepseek-v4-flash`；`[1m]`/`[256k]` 窗口标记、`:none|:low|:medium|:high|:max` 推理档位）
- **时区**：`ALIVE_TZ=Asia/Shanghai`
- **鉴权**：`ALIVE_AUTH_TOKEN`（公开部署必设，否则任何人可读 agent 的私密思考与全部历史、并伪造 `source: heartbeat` 触发付费回合）
- **MCP**：`ALIVE_MCP_SERVERS`（逗号分隔的服务器 URL，支持 `name:https://…` 前缀与 `#token`）
- **自主节奏**：`edgeone.json` 当前没有 schedules，用控制台定时任务 / alive-timekit-mcp / 外部 cron 周期 POST `/chat`（`source: heartbeat`）来唤醒 agent

## 文档

- [架构详解](docs/zh-CN/architecture.md)——两条主线、system 提示词组成、记忆四层、DND、MCP、工具集、模型循环边界
- [文件详解](docs/zh-CN/files.md)——每个文件/模块的作用
- [环境变量详解](docs/zh-CN/env-variables.md)——每个变量的作用、必填与否、示例与安全要点
- [配置指南](docs/zh-CN/configuration.md)——提示词定制、模型配置、时区/鉴权/MCP、部署步骤

## 已知限制

- **不支持浏览器跨域直连**：EdgeOne 平台层拦截 OPTIONS 预检，`/chat` 等端点未处理，浏览器前端直连会失败。要用浏览器前端请经本地代理（`web/server.mjs`）或让网关层放行。
- **`x-gateway-quota-bypass` 头待确认**——每次 AI Gateway 请求都带 `x-gateway-quota-bypass: true`（继承自 deepseek-harness 模板）。真实网关是否需要它未验证；部署确认它被忽略后，删除 `agents/_llm.ts` 里这一行。

## 开发

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test tests/*.test.ts（node:test，全 mock，无网络/平台依赖）
```

## 许可证

MIT
