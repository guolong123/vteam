# vteam — 虚拟团队 AI 协作平台

vteam 让多个角色化 AI Agent 组成一支虚拟团队，围绕任务在群聊与私聊里协作。产出物可追溯、可沉淀，最终由人验收。

## 亮点

- **角色化虚拟团队**：6 个模板角色（含知识管理员）组队，一团队一群，主 Agent 兜底响应。
- **群聊 @ 协作**：/chat 统一会话入口，`@` 定向唤起成员，SSE 流式回复与状态实时同步。
- **任务 · 产出 · Issue 闭环**：任务六态流转，产出物可追溯、由人验收，Issue 跟进需求与缺陷。
- **双引擎 Worker 池**：opencode + dsh 双执行引擎，六服务 Compose 一键启停，节点注册即入池。

## 界面预览

**团队会话** · 群聊 @ 协作、任务验收与产出 / Issue

![团队会话](docs/images/prod-chat.png)

**任务中心** · 状态统计与任务流转

![任务中心](docs/images/prod-tasks.png)

**团队与成员** · 席位、主 Agent 与会话复用

![团队与成员](docs/images/prod-teams.png)

**Worker 节点** · 在线状态、双引擎与负载

![Worker 节点](docs/images/prod-workers.png)

**统计看板** · 任务 / 产出 / 效率趋势与团队对比

![统计看板](docs/images/prod-stats.png)

## 设计架构

控制面负责团队、任务与协作状态；Worker 负责会话执行，Agent 通过平台 MCP 工具读写任务、文档与 Issue，结果经 SSE 实时回到 Web。

```mermaid
flowchart TD
    Web["Web (Next.js App Router)<br/>任务中心 · 团队会话 · 统计看板"]
    Server["Server (NestJS + Prisma)<br/>chat · tasks · issues · agents · platform-mcp"]
    DB[("MySQL 8")]
    subgraph Workers["Worker 节点池"]
        W1["worker<br/>opencode 引擎"]
        W2["worker-dsh<br/>dsh 引擎"]
    end
    Serve["opencode serve"]

    Web -->|"HTTP /api/v1 + SSE"| Server
    Server -->|"Prisma ORM"| DB
    Server <-->|"注册 / 心跳 / 事件回流"| Workers
    W1 -->|"spawn 子进程"| Serve
```

## 相比通用 Harness

通用 Harness 擅长单人单会话的代码执行；vteam 面向**多角色、多任务、长期协作**的场景：

| 场景 | 通用 Harness | vteam |
|---|---|---|
| 需求拆解 | 单 Agent 顺序推进 | 角色化团队分工，群聊 `@` 定向协作、主 Agent 兜底 |
| 交付闭环 | 以对话结束为终点 | 任务六态流转、人工验收 / 驳回、产出物与 Issue 沉淀 |
| 跨任务连续性 | 会话分散在各地 | 团队会话与记忆跨任务复用，历史与产出可追溯 |
| 执行治理 | 本地单点运行 | opencode / dsh 双引擎 Worker 池、凭据注入、权限策略与托管模式 |

单人快速改代码直接用通用 Harness 即可；需要多角色分工、可追溯交付与团队级复用时，用 vteam。

## 快速开始

```bash
docker compose -p vteam up -d --build
```

Web：http://127.0.0.1:13001 · 账号 `seed-admin / Admin@123456`

本地约定（端口、数据、排障）见 [AGENTS.md](AGENTS.md)。

## 技术栈

| 层 | 技术 |
|---|---|
| 全栈 | Next.js + NestJS/Prisma + MySQL 8 + Node Worker（opencode / dsh）+ MCP / SSE |

## 更多

设计与实现：[08-平台架构设计](docs/agent-platform/08-平台架构设计.md) · [28-团队模型与排队设计](docs/agent-platform/28-团队模型与排队设计.md) · [35-团队统计看板设计](docs/agent-platform/35-团队统计看板设计.md)

部署说明：[docs/deployment.md](docs/deployment.md)

## License

MIT（待定）。