# Worker 交互接口协议

> 本文档整理 vteam 中 **Worker 节点与 Server 控制面**之间的全部交互接口。
> 协议类型：**纯 HTTP REST**（无 WebSocket、无消息队列）。
>
> 代码权威来源：
> - Server 路由：`server/src/workers/workers.controller.ts`、`worker-events.controller.ts`
> - Server 客户端：`server/src/workers/worker.client.ts`
> - Worker 客户端：`worker/src/client/registry-client.ts`、`event-client.ts`、`resources/injector.ts`
> - 协议双写类型：`worker/src/protocol/worker-protocol.ts` ↔ `server/src/workers/dto/*`
> - Worker 执行端点：`worker/src/exec/exec-server.ts`
>
> 全局路由前缀：`/api/v1`（server 侧）。

---

## 0. 交互总览

Worker 与 Server 之间共有 **5 条 HTTP 通道**（其中 ⑤ 已于 D3 / T18 取消，现行 4 条）：

| # | 通道 | 方向 | 模式 | 用途 |
|---|------|------|------|------|
| ① | 注册 / 心跳 | Worker → Server | 主动 POST（10s 周期） | 注册、负载上报、**下行命令捎带** |
| ② | 事件回流 | Worker → Server | 主动 POST（实时推送） | 会话状态、流式增量、任务完成等事件 |
| ③ | 资源拉取 | Worker → Server | Worker 反向 GET（收到 reload 信号后） | 技能 / 工具 / MCP / Agent 策略注入 |
| ④ | 执行端点 | Server → Worker | Server 主动 POST/GET（`capabilities.execPort`，缺省 4198） | 下发执行任务、文件拉取、计划/OmO 配置、会话/模型代理 |
| ⑤ | serve 代理（**已取消**） | —（控制面**不与 opencode serve 通信**） | 不再按 `capabilities.baseUrl` 拨号 | v1 期 opencode serve 会话 API 透传；D3 / T18 落地后取消，改为经执行端点④的会话/模型代理（`POST /sessions`、`POST /sessions/:id/prompt`、`POST /sessions/:id/abort`、`GET /sessions/:id/messages`、`GET /models`） |

```
 Worker ──①register/heartbeat(10s)──▶ Server     （心跳响应捎带 commands）
 Worker ──②POST /worker/events──────▶ Server     （事件实时回流，恒 202）
 Worker ──③GET /skills /tools ...───▶ Server     （收到 reload-config 后拉取）
 Server ──④POST /execute 等─────────▶ Worker:4198（执行端点，独立 node:http）
 Server ──⑤（已取消）───────────────✗  Worker:serve（控制面不与 opencode serve 通信）
```

**下行命令模型（①捎带）**：Server 端资源/配置变更时不直接推送，而是把命令入队
（`enqueueCommand` / `broadcastCommand`），Worker 下一次心跳的**响应体**中携带
`commands[]`，取出即清空（一次有效）。

**资源内容模型（③拉取）**：`reload-config` 只是信号；Worker 收到后由
`ResourceInjector` 反向 GET Server 的资源接口，把内容写入本地
`<workDir>/.opencode/` 与 `opencode.json`。

---

## 1. 鉴权

| 场景 | 鉴权方式 | 头 / 凭据 |
|------|---------|----------|
| Worker → Server：register / heartbeat / events / 资源拉取 | **共享 Worker Token** | `x-worker-token: <WORKER_TOKEN>` |
| 心跳二次校验 | bcrypt 比对注册时落库的 `tokenHash` | 同上（不匹配 → 401 `TOKEN_INVALID`） |
| 资源拉取附加身份 | Worker 身份（Server 据此覆盖内置 MCP 地址） | `x-worker-id: <workerId>` |
| Server → Worker：执行端点（④） | Worker Token | `X-Worker-Token: <WORKER_TOKEN>` |
| Server → Worker：serve 代理（⑤） | ⚠️ **已取消**（D3/T18 落地：控制面不再直连 serve） | v2 线**不再有** Basic Auth 直连 serve 这条通道 ⇒ server 侧**不再需要** `SERVER_PASSWORD`；控制面与 worker 之间统一走执行端点④的 `X-Worker-Token` |
| 管理端点（列表/详情/重启等） | 用户 JWT + 权限 | `Authorization: Bearer <accessToken>` + `workers.view` / `workers.edit` / `workers.delete` |

常量：

| 名称 | 值 | 位置 |
|------|-----|------|
| `WORKER_TOKEN_HEADER` | `x-worker-token` | server `workers.constants.ts` / worker `registry-client.ts` 双写 |
| `WORKER_HEARTBEAT_INTERVAL_MS` | `10_000`（10s） | server |
| `WORKER_OFFLINE_TIMEOUT_MS` | `30_000`（30s = 3 个心跳周期） | server |
| `DEFAULT_EXEC_PORT` | `4198` | server `worker.client.ts` |
| `TOKEN_CHECK_TTL_MS` | `30_000`（心跳 token 校验缓存） | server `workers.service.ts` |

---

## 2. 通道①：注册与心跳（Worker → Server）

### 2.1 注册 `POST /api/v1/workers/register`

- **鉴权**：`x-worker-token`（`WorkerTokenGuard`，`@Public()` 跳过全局 JWT）
- **语义**：upsert（首次 create，重复注册 update 覆盖版本/能力/负载并刷新心跳）。
  每次注册无条件回放全部未吊销模型凭据与 git 凭据（`replayModelCredentials` / `replayGitCredentials`），
  并把 `capabilities.models` 合并入模型目录（`syncFromWorkerCapabilities`）。
- **重试**：Worker 侧指数退避（1s/2s/4s/8s/16s/30s 封顶，默认最多 8 次）。

**请求体**（`RegisterWorkerDto`）：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `workerId` | string | ✅ | 全局唯一 id（`w_` 前缀） |
| `name` | string | ❌ | 显示名 |
| `opencodeVersion` | string | ✅ | opencode 版本 |
| `capabilities` | object | ✅ | 能力声明，见下表 |
| `load` | object | ✅ | `{ instances: number }` |
| `defaultModelId` | string | ❌ | 默认模型 id（`providerID/modelID`） |
| `mcpUrl` | string | ❌ | 内置 vteam MCP 地址覆盖（集群外 worker 用） |

**`capabilities` 字段**（`WorkerCapabilitiesDto`）：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `maxInstances` | int | ✅ | 最大并发会话数 |
| `skills` | string[] | ✅ | 启用技能名列表 |
| `tools` | string[] | ✅ | 工具名列表 |
| `models` | string[] | ❌ | serve 可用模型 id（`providerID/modelID`），入库同步用 |
| `executableModels` | string[] | ❌ | `opencode models` CLI 真实可执行模型集 |
| `port` | int | ❌ | serve 实际监听端口（v2 控制面**不据此拨号**——仅展示/排障） |
| `baseUrl` | string | ❌ | worker 对外公布的基址（`${WORKER_ADVERTISE_HOST}:${serve 端口}`）；控制面**只取其主机部分**——serve 端口不参与拨号 |
| `execPort` | int | ❌ | 执行端点端口（缺省 4198）；控制面据此拼 `<baseUrl 主机>:<execPort>` 直连执行端点 |
| `agentPolicies` | object | ❌ | `{ enabled, names[], generatedAt? }` agent 策略注入结果 |

> ⚠️ **v2 拨号口径**（`server/src/workers/worker.client.ts` → `resolveExecBaseUrl()`）：控制面**只**调 worker 执行端点——
> 取 `capabilities.baseUrl` 的**主机部分**（`protocol//hostname`，**不含 serve 端口**）+ `capabilities.execPort`
> （缺省 `DEFAULT_EXEC_PORT=4198`）拼出 `<host>:<execPort>`，请求带 `X-Worker-Token`。
> **serve 端口不参与拨号**——控制面不与 opencode serve 通信（v1 期是按 `resolveBaseUrl` 连 serve 端口）。
> server 端另兼容可选的 `capabilities.execBaseUrl`（**完整执行端点基址**，如 `http://worker:4198`，优先于上面两步；worker 当前不上报该字段）。

**响应** `200`：

```json
{
  "workerId": "w_xxx",
  "heartbeatIntervalMs": 10000,
  "serverTime": "2026-09-22T08:00:00.000Z"
}
```

**错误**：`401` token 无效；`400` DTO 校验失败。

---

### 2.2 心跳 `POST /api/v1/workers/:id/heartbeat`

- **鉴权**：`x-worker-token` + 与注册 `tokenHash` 的 bcrypt 二次比对
- **周期**：Worker 侧 10s 一次；Server 侧 30s 无心跳 → 标 `offline`
- **语义**：刷新负载与 `lastHeartbeatAt`；`health=degraded` → 状态 `degraded`（调度降权）；
  `mcpStatus` 写入内存状态；**取出并清空该 worker 的待执行命令队列**；
  离线恢复上线时回放凭据。

**请求体**（`HeartbeatWorkerDto`）：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `workerId` | string | ✅ | 与路径 `:id` 一致 |
| `load` | object | ✅ | `{ instances: number }`（异常值钳制到 `maxInstances`） |
| `health` | `'ok' \| 'degraded'` | ✅ | 健康状态 |
| `mcpStatus` | `McpStatusEntry[]` | ❌ | `[{ serverName, status: 'connected'\|'failed'\|'needs_auth' }]` |

**响应** `200`（`HeartbeatResponse`）：

```json
{
  "workerId": "w_xxx",
  "status": "online",
  "lastHeartbeatAt": "2026-09-22T08:00:10.000Z",
  "commands": [
    { "type": "reload-config", "resourceVersion": "2026-09-22T08:00:09.000Z" }
  ]
}
```

`commands` 无命令时不携带。命令结构见 §3。

**错误**：`404 WORKER_NOT_FOUND`（未注册）；`401 TOKEN_INVALID`（token 不匹配）。

---

## 3. 下行命令（心跳响应捎带）

**入队时机**：Server 端资源变更（skills/tools/mcp/策略）、凭据下发、管理员远程重启/下线时
调用 `enqueueCommand(workerId, cmd)` 或 `broadcastCommand(cmd)`（广播给全部非 offline worker）。

**消费语义**：命令一次有效——心跳取出即从队列删除；离线期间入队的命令在恢复心跳时照常下发。

### 3.1 `WorkerCommand` 结构

| 字段 | 类型 | 说明 |
|------|------|------|
| `type` | `WorkerCommandType` | 命令类型（见下表） |
| `resourceVersion` | string | 资源版本号（ISO 时间戳或语义串） |
| `payload` | object? | 仅 `model-credentials` / `git-credentials` 携带 |

### 3.2 命令类型（`WORKER_COMMAND_TYPES`）

| type | 触发场景 | Worker 执行动作 | 是否重启 serve |
|------|---------|----------------|----------------|
| `reload-config` | skills / tools / mcp-servers / 执行策略变更 | `ResourceInjector.injectAll()` 重拉注入 | ✅ |
| `model-credentials` | 模型凭据保存、注册回放、凭据吊销 | 写 `auth.json` + 合并 `opencode.json` 的 `providers` 段（v2 段名；**并把 key 写进 `providers.<id>.settings.apiKey`**——v2.0.28 实测不读 `auth.json` 取 provider key） | ✅ |
| `git-credentials` | 仓库凭证保存/吊销 | 幂等写 `~/.keta-git-creds.json`（600 权限） | ❌（git 工具每次执行读文件） |
| `restart` | 管理员 `POST /workers/:id/restart` | `RestartCoordinator` 重启 serve（无活跃会话立即，有则挂起） | ✅ |
| `shutdown` | 管理员 `POST /workers/:id/shutdown` | 优雅退出（停心跳 + flush 事件 + stop serve + exit） | 进程退出 |

### 3.3 `model-credentials` 负载（`ModelCredentialsPayload`）

| 字段 | 类型 | 说明 |
|------|------|------|
| `providerKeys` | `{ providerID, key }[]` | 明文 API key（仅经下行命令传输，不落日志） |
| `providerConfigs` | `Record<string, { baseUrl, models }>`? | `opencode.json` 的 `providers` 段（v2 段名）全量状态；`undefined`=不触碰，`{}`=清空 |
| `targetWorkerIds` | `string[]`? | 定向元数据（空=全量） |

### 3.4 `git-credentials` 负载（`GitCredentialsPayload`）

| 字段 | 类型 | 说明 |
|------|------|------|
| `credentials` | `GitCredentialEntry[]` | `{ repoUrl, authType: 'ssh_key'\|'https_token', key, fingerprint, permission? }` |
| `targetWorkerIds` | `string[]`? | 空=全量；`credentials: []` = 清下发 |

---

## 4. 通道②：事件回流（Worker → Server）

### `POST /api/v1/worker/events`

- **鉴权**：`x-worker-token`（`WorkerTokenGuard`）
- **响应**：恒 `202 Accepted`（无 body）——事件回流尽力而为，单事件失败不影响 worker 重试语义
- **去重**：Server 按 `(workerId, eventId)` 内存去重（at-least-once 边界）
- **重试**：Worker 侧指数退避重试（默认 3 次，500ms/1s/2s），最终失败**丢弃不抛**
- **workerId 校验**：未注册的 `workerId` → `404 WORKER_NOT_FOUND`（防伪造注入）

**请求体**（`WorkerEventDto` / `WorkerEventPayload`）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `workerId` | string | `w_` 前缀 |
| `eventId` | string | `evw_<bootId>_<seq>`（bootId 区分进程重启，seq 进程内单调递增） |
| `type` | `WorkerEventType` | 事件类型（见下表） |
| `payload` | object | 语义随 type 变化 |
| `seq` | int | 与 eventId 同步单调递增（≥0） |

### 4.1 事件类型（`WORKER_EVENT_TYPES`）

| type | payload 关键字段 | Server 处理 |
|------|-----------------|-------------|
| `worker.heartbeat` | — | **忽略**（心跳走独立端点 §2.2） |
| `instance.created` | — | 仅日志确认（实例已由 bindSession 落库） |
| `session.updated` | `{ sessionId, status, taskId?, agentId? }` | 更新 Session.status + SSE 广播 |
| `message.part.delta` | 流式增量 | 累积落库 processing 消息 + SSE 广播 |
| `agent.status` | `{ sessionId, status, phase?, error?, taskId?, agentId? }` | emit `agent.loading` / `agent.error` |
| `task.completed` | 任务完成结果 | 落库 + 广播 + emitFinal |
| `git.op` | `{ agent, repo_url, action, exit }` | 审计入 `task_events` |
| `session.question` | `{ sessionId, requestId, questions[], taskId?, agentId? }` | `AgentQuestion` 落库 + 弹窗 |
| `session.permission` | `{ sessionId, permissionId, type, pattern?, title, taskId?, agentId? }` | `AgentQuestion` 落库 + 弹窗 |

> `sessionId` 语义：Worker 上送 opencode 会话 id（`ses_` 前缀），Server 经
> `instanceRef` 反查平台 Session 主键（`s_` 前缀）。

---

## 5. 通道③：资源拉取（Worker → Server）

**触发**：Worker 收到 `reload-config` 命令（或注册后）→ `ResourceInjector.injectAll()`。

**鉴权**：`x-worker-token` + `x-worker-id`（`getJson` 统一注入）。

**分页**：列表接口 `pageSize=100` 循环拉至 `total`（`fetchAll`）。

### 5.1 接口清单

| 资源 | 接口 | 写入 Worker 本地位置 |
|------|------|---------------------|
| 技能列表 | `GET /api/v1/skills?enabled=true&page=&pageSize=` | — |
| 技能正文 | `GET /api/v1/skills/:id/content` → `{ content }` | `<workDir>/.opencode/skills/<name>/SKILL.md` |
| 工具列表 | `GET /api/v1/tools?enabled=true&page=&pageSize=` | `<workDir>/.opencode/plugins/<action>.ts`（**v2 插件形态**；`execution=mcp` 跳过） |
| MCP 服务器 | `GET /api/v1/mcp-servers?enabled=true&page=&pageSize=` | `<workDir>/opencode.json` 的 `mcp.servers` 节 |
| Agent 策略 | `GET /api/v1/agent-policies` → `{ agents: [...] }` | `<workDir>/opencode.json` 的 `agents` 节 |

**注入规则**：

- 单写者：`opencode.json` 的 `mcp` + `plugins` + `agents` 三节在同一次 read-modify-write 合并（**v2 原生段名**；v1 的 `mcp` 扁平形 / `plugin` / `agent` 已被 v2 标为 deprecated，归一化会迁移）
- manifest 比对清理（`.opencode-worker-inject.json`）：上次注入本次停用的条目移除；用户手写条目保留
- `agent-policies` 拉取失败 → 中性化（不阻断 skills/tools/mcp 注入）

---

## 6. 通道④：Server → Worker 执行端点（`execPort`，默认 4198）

独立 `node:http` 监听（与 serve 端口解耦），路径全小写。鉴权：`X-Worker-Token`（写路径）。
**控制面只连本端点**（`<baseUrl 主机>:<capabilities.execPort>`，缺省 4198）——serve 端口不参与拨号。

| 方法 | 路径 | 鉴权 | 成功码 | 用途 |
|------|------|------|--------|------|
| POST | `/execute` | 无（fire-and-forget） | `202` | **下发执行任务**（方案 A） |
| GET | `/file?path=<abs>` | `X-Worker-Token` | `200` | 拉取工作区文件（二进制安全） |
| POST | `/question-reply` | `X-Worker-Token` | `2xx` | 转发模型 question / 权限确认回复 |
| GET | `/agents?directory=` | `X-Worker-Token` | `200` | 列出 opencode 原生 agent（失败降级 `[]`） |
| GET | `/todos?sessionId=&directory=` | `X-Worker-Token` | `200` | 会话 todo 步骤（降级 `[]`） |
| GET | `/plan-files?directory=` | `X-Worker-Token` | `200` | `.opencode/plans/*.md` 列表（降级 `[]`） |
| POST | `/plan-file` | `X-Worker-Token` | `200` | 写入计划文件（写路径，失败抛错） |
| GET | `/omo-config` | `X-Worker-Token` | `200` | 读 OmO agent→模型配置（降级 `degraded:true`） |
| POST | `/omo-config` | `X-Worker-Token` | `200` | 写 OmO 配置（写路径，失败抛错） |
| GET | `/omo-agent-prompt?name=` | `X-Worker-Token` | `200` | 单 agent 系统提示词全文 |
| POST | `/config/*` | `X-Worker-Token` | `200` | **独立模式本地配置下推**（仅 `WORKER_STANDALONE=true`，见 §6.3，含 `/config/plugins` 插件直接注册） |
| GET | `/sessions/:id/export?sanitize=false` | `X-Worker-Token` | `200` | 导出 opencode 会话转录 `{data:{info,messages}, messageCount, byteSize}`；超限 `413`（`code:'SESSION_EXPORT_TOO_LARGE'`）；迁移**恒传 `sanitize=false`**（`true` 会脱敏文本，不适用于迁移） |
| POST | `/sessions/import` | `X-Worker-Token` | `200` | 导入转录 `{data:{info,messages}, directory?}`（也兼容顶层 `info/messages`）→ `{sessionId, messageCount}`；保留原 `ses_` id 并重绑 `location.directory`（必须在 `WORK_DIR` 内，否则 `403`；目录自动 `mkdir -p`）；opencode 冲突 → `409 {error:'SESSION_IMPORT_CONFLICT', sessionId?, message}`；其余驱动失败 `502` |
| DELETE | `/sessions/:id` | `X-Worker-Token` | `200` | 迁移完成后的源端尽力删除 `{deleted:true}`（源端 `404` 容忍，不阻断迁移） |

**会话迁移执行端点补充说明（43 篇）**：

- 上述 3 个会话迁移端点同样受 `X-Worker-Token` 保护；请求体上限 64MB。
- 导出上限由 `SESSION_EXPORT_MAX_BYTES` 控制（默认 `52428800` = 50MB），导出/导入/删除请求超时由 `SESSION_TRANSFER_TIMEOUT_MS` 控制（默认 `120000` = 120s）；`SESSION_MIGRATION_ENABLED` 为 worker 侧信息性开关（真正门控在 server）。
- `409 SESSION_IMPORT_CONFLICT` 表示目标 worker 已存在同 id 会话（或导入冲突），调用方应按迁移失败处理并回滚绑定，不得覆盖目标端已有会话；其余非 2xx 按驱动失败返回 `502`。

### 6.1 `POST /execute` 请求体（`ExecuteOptions`）

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `prompt` | `string \| unknown[]` | ✅ | 提示内容（字符串归一为单 text part） |
| `model` | `{ providerID, modelID }` | ❌ | 模型选择 |
| `agent` | string | ❌ | opencode agent 名 |
| `directory` | string | ❌ | 工作目录 |
| `system` | string | ❌ | 顶层 system 提示 |
| `taskId` | string | ❌ | 平台 Task 主键（`t_`），事件回流透传 |
| `agentId` | string | ❌ | Agent id（`a_`），事件回流透传 |
| `channelId` | string | ❌ | 消息来源频道 id |
| `sessionId` | string | ❌ | 复用 serve 会话（`ses_`）；缺省则新建 |
| `executionConfig` | `{ permissions, writePaths }` | ❌ | 执行策略（权限矩阵） |
| `attachments` | `{ url, mime?, filename? }[]` | ❌ | 图片附件引用（Worker 按需下载） |

**URL 解析**（v2 口径）：`capabilities.execBaseUrl`（完整执行端点基址）→ 否则 `capabilities.baseUrl` 的**主机部分**
（`protocol//hostname`，**不含 serve 端口**）+ `capabilities.execPort`（缺省 4198）→ 拼出 `<host>:<execPort>`，
请求带 `X-Worker-Token`。**serve 端口不参与拨号**——控制面不与 opencode serve 通信（v1 期是按 `resolveBaseUrl` 连 serve 端口）。

**执行流程**：Worker 驱动 serve 执行，事件经通道②回流；Server 不再自持轮询。
首字超时（`WORKER_FIRST_TOKEN_TIMEOUT_MS`，缺省 0=禁用）在默认 `WORKER_ERROR_POLICY=audit` 下只记录审计日志、不 abort；`abort` 模式才回到旧行为。空闲/静默看门狗默认只记录审计（`WATCHDOG_AUDIT_ONLY=true`）。

### 6.2 `POST /question-reply` 请求体

模型 question 回复：

```json
{ "sessionId": "ses_...", "requestId": "que_...", "answers": [["选项A"]] }
// 拒绝：
{ "sessionId": "ses_...", "requestId": "que_...", "answers": null, "reject": true }
```

权限确认回复：

```json
{ "sessionId": "ses_...", "permissionId": "per_...", "response": "once|always|reject" }
```

---

### 6.3 独立模式本地配置下推（`/config/*`）

**仅独立模式挂载**（`WORKER_STANDALONE=true`）：外部系统无需注册/心跳，直接经执行端点写 worker 配置。
注册模式下这些路径返回 `404` + 引导（配置一律经通道③拉取 / 通道①命令下发，避免双事实源）。

**语义：声明式替换**——每类资源本次请求即完整集合（传空数组清空）；写后**不自动重启**，
响应 `restart: "required"`（技能/工具/mcp/agent/模型凭据）或 `"not-required"`（git 凭据写盘即生效；
插件由同步器内部完成安装 + 热重载确认，亦为 `"not-required"`）；需要生效时再调 `POST /config/restart`。
例外：`/config/plugins` 自带热重载，调用方**无需**再调 `/config/reload` 或 `/config/restart`。

| 方法 | 路径 | 请求体 | 落点 |
|------|------|--------|------|
| POST | `/config/skills` | `{skills:[{name,content}]}` | `<WORK_DIR>/.opencode/skills/<name>/SKILL.md` |
| POST | `/config/tools` | `{tools:[{action,execution,name?,schema?}]}` | `<WORK_DIR>/.opencode/plugins/<action>.ts`（v2 插件形态，v1/v2 双形态模块） |
| POST | `/config/mcp-servers` | `{mcpServers:[{name,type,url?\|command?}]}` | `<WORK_DIR>/opencode.json` 的 `mcp.servers` 节 |
| POST | `/config/agent-policies` | `{agents:[{name,description,mode,permission}]}` | `<WORK_DIR>/opencode.json` 的 `agents` 节（**注入为 v2 形态**：`permissions[]` 数组 + `system`；`permission` 键名与 `bash`/`task` action 由 worker 翻译成 `shell`/`subagent`） |
| POST | `/config/model-credentials` | `{providerKeys:[{providerID,key}],providerConfigs?}` | 隔离域的 `data/opencode/auth.json` + `config/opencode/opencode.json` 的 `providers` 段（**含 `settings.apiKey`**——v2 不从 `auth.json` 取 key，见 07 篇 §12.5） |
| POST | `/config/git-credentials` | `{credentials:[{repoUrl,key,authType?,fingerprint?,permission?}]}` | `$HOME/.keta-git-creds.json`（600） |
| POST | `/config/plugins` | `{plugins:[{id,name?,sourceType,sourceSpec?,options?,enabled?,fileName?,fileContentBase64?}]}` | worker 本地安装 + 项目/隔离全局配置注册（见 §6.3.1） |
| GET | `/config/plugins` | 无 | 插件状态快照 `[{pluginId,status,installedVersion?,error?}]` |
| POST | `/config/restart` | 无 | 触发 serve 重启（复用 RestartCoordinator，不打断活跃会话） |

约束（worker 侧校验，非法 → `400`）：技能名仅字母数字开头（防路径穿越）；工具需 `execution` + schema `x-execution`；
agent 需 `description` 且 `mode ∈ {'primary','all'}`、`permission` 禁 `write` 键；mcp `type ∈ {local,remote}`。

```bash
# 下推技能（独立模式 worker，execPort 默认 4198）
curl -X POST -H 'X-Worker-Token: <token>' -H 'Content-Type: application/json' \
  -d '{"skills":[{"name":"my-skill","content":"# My Skill\n"}]}' \
  http://<worker>:4198/config/skills
# → {"written":{"skills":["my-skill"]},"restart":"required"}

curl -X POST -H 'X-Worker-Token: <token>' http://<worker>:4198/config/restart
# → {"restart":"executed"}
```

⚠️ 安全：这些端点写入明文凭据（auth.json / git-creds），必须 `X-Worker-Token`；
执行端点绑 `0.0.0.0`，暴露到非可信网络等于开放配置写入口 —— 部署时应网络隔离或仅内网可达。

### 6.3.1 插件直接注册（`/config/plugins`）

仅独立模式 + opencode 引擎挂载（dsh / 注册模式分别返回 `503` / `404`）。复用与注册模式
**同一个** `PluginSynchronizer`，差别仅在期望快照由请求直接提供（不经通道③拉取 server），
因此安装、原子落盘、配置注册、删除对账、热重载证据与状态回报的语义完全一致。

**请求体字段**：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `plugins` | array | ✅ | 完整期望集合（空数组 = 清空全部受管插件）；≤500 项 |
| `plugins[].id` | string | ✅ | 字母/数字/`_`/`-`，最长 128；作目录名与 manifest key |
| `plugins[].name` | string | ❌ | 缺省 = id |
| `plugins[].sourceType` | `'file'\|'npm'\|'git'` | ✅ | 三种来源与平台注册一致 |
| `plugins[].sourceSpec` | string | npm/git ✅ | npm 包名或 Git package spec；`file` 必须为空 |
| `plugins[].options` | object | ❌ | 插件 options，缺省 `{}`；只存哈希不存明文 |
| `plugins[].enabled` | boolean | ❌ | 缺省 `true`；`false` 只撤配置不删安装物 |
| `plugins[].fileName` | string | file ✅ | 仅 `.ts`/`.js`/`.zip` |
| `plugins[].fileContentBase64` | string | file ✅ | 文件内容 base64（≤20MB）；不接受 `fileDownloadPath` |
| `plugins[].fileSize` / `plugins[].fileChecksum` | number / string | ❌ | 缺省按字节计算；显式给出须与字节一致 |

响应：`{written:{plugins:[id...]}, restart:"not-required", sync:{ok,changed,statuses,reloaded?}}`；
校验失败 `400`；同步失败 `502` 并回带 `sync.statuses`。文件来源**必须**由调用方带字节，
不接受 server 下载地址（防 SSRF / 跨租户读取），整批先校验后安装（不产生半份状态）。

```bash
# npm 插件
curl -X POST -H 'X-Worker-Token: <token>' -H 'Content-Type: application/json' \
  -d '{"plugins":[{"id":"obs","sourceType":"npm","sourceSpec":"@acme/opencode-observability@1.2.3"}]}' \
  http://<worker>:4198/config/plugins
# → {"written":{"plugins":["obs"]},"restart":"not-required","sync":{"ok":true,"statuses":[{"pluginId":"obs","status":"active"}],...}}

# 文件插件（base64 内容）
curl -X POST -H 'X-Worker-Token: <token>' -H 'Content-Type: application/json' \
  -d '{"plugins":[{"id":"mylib","sourceType":"file","fileName":"plugin.ts","fileContentBase64":"<base64>"}]}' \
  http://<worker>:4198/config/plugins

curl -H 'X-Worker-Token: <token>' http://<worker>:4198/config/plugins
# → {"plugins":[{"pluginId":"obs","status":"active"},{"pluginId":"mylib","status":"active"}]}
```

## 7. 通道⑤（**已取消**）：Server → Worker serve 代理（v1 历史契约）

> ⚠️ **opencode v2 适配后的订正（2026-10-20）**：
> ① **v2 只保留 `/api` 前缀**（v1 的 legacy 根路径面已移除），下表的 v1 端点在 v2 serve 上**已不存在**——而且**不是 404，而是 200 + web SPA 的 HTML**（⚠️ 只查状态码的自检会因错误的原因判"正常"）；
> ② v2 **恒开鉴权**（`OPENCODE_SERVER_PASSWORD` 必填），Basic 头不再是"可选"；
> ③ 健康检查必须用 **`GET /api/info`**（未鉴权 401 / 已鉴权 200），**不得**用 `GET /`（v2 的 `GET /` 未鉴权也返回 200 + SPA HTML）；
> ④ **本通道已取消**（D3 / T18 落地）——控制面的 opencode 直连全部收敛到**执行端点④**（worker 侧 `POST /sessions`、`POST /sessions/:id/prompt`、`POST /sessions/:id/abort`、`GET /sessions/:id/messages`、`GET /models`），控制面只调 worker、**不再持有任何 opencode 端点字面量**（见 07 篇 §11.5）。
> ⚠️ **当前状态（2026-10-21）**：v2 两侧均已单轨收口——worker 侧 v1 driver 已删；控制面侧 `server/src/workers/worker.client.ts` **不再持有任何 opencode 端点字面量**（serve Basic Auth 与 `SERVER_PASSWORD` 一并移除），只经 `resolveExecBaseUrl()` 调执行端点④（带 `X-Worker-Token`）。**控制面不与 opencode serve 通信**——下表仅作 v1 契约历史留档。
>
> 下表按 **v2 形态**列出（= 收敛前的最后形态）。

（**v1 历史形态**，当前控制面不再直连 serve）opencode serve 原生 REST API 透传（Basic，用户名固定 `opencode`）；
v1 期由 `WorkerClient.request()` 统一拼装——v2 已删除该方法，现为 `requestExec()` / `requestToUrl()`，只打执行端点④。

| 方法 | 路径 | 用途 | 失败语义 |
|------|------|------|---------|
| GET | `/api/info` | 健康检查（**v2 端点**；未鉴权 401 / 已鉴权 200） | 返回 false，不抛 |
| POST | `/api/session` | 创建会话 → `{ id: "ses_..." }`（body 用 `location:{directory}`，取代 v1 的 `?directory=`） | 抛 `WorkerUnavailableException` |
| POST | `/api/session/:id/prompt` | 下发提示（body `{id?, text(必填), files?, agents?, skills?, metadata?, delivery?, resume?}`；**无 `system`、无 `parts`**；返回 `200 {data: Session.Inbox.User}` = **入队项，不是最终答复**） | 抛 |
| POST | `/api/session/:id/interrupt` | 中止会话（query `?resume=true\|false`；v1 是 `POST /session/:id/abort`） | 抛 |
| GET | `/api/session/:id/message` | 拉取消息列表（v2 带**游标分页** `{data, cursor}`） | 抛 |
| GET | `/api/model` | 动态模型列表（失败降级 `capabilities.models`） | 降级 |
| GET | `/api/provider` | Provider 全量（Worker 内部 `listModels` 用） | 降级 `/api/model` |
| GET | `/api/agent` | opencode agent 列表（Worker 内部 `listAgents` 用；v2 需用 `location[directory]=` deepObject 写法，扁平写法 400） | 抛 |

> **注**：上表是 **v1 期 Server 直连 serve** 的路径（**历史留档，不构成当前控制面的 API 面**）；现行控制面只用**执行端点④**——会话/模型走 `POST /sessions`、`POST /sessions/:id/prompt`、`POST /sessions/:id/abort`、`GET /sessions/:id/messages`、`GET /models`，`/agents`、`/todos`、`/plan-files` 等带目录语义的列表同样走执行端点（路径同名但端口不同）。**v2 形态修正（历史注）**：`/session`、`/session/:id/*` 在 v2 serve 上只命中 web SPA（200 + HTML），**必须改用 `/api/*` 前缀**。

---

## 8. 管理端点（用户 JWT，非 Worker 调用）

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| GET | `/api/v1/workers` | `workers.view` | Worker 列表 |
| GET | `/api/v1/workers/register-token` | `workers.view` | 取注册 token（安装向导生成 curl 用） |
| GET | `/api/v1/workers/:id` | `workers.view` | Worker 详情（含 `mcpStatus`，剔除 `capabilities.models`） |
| PATCH | `/api/v1/workers/:id` | `workers.edit` | 配置/清除默认模型（`{ defaultModelId: string \| null }`） |
| POST | `/api/v1/workers/:id/restart` | `workers.edit` | 远程重启（经心跳命令 `restart` 下发） |
| POST | `/api/v1/workers/:id/shutdown` | `workers.edit` | 远程下线（立即标 offline + 命令 `shutdown`） |
| DELETE | `/api/v1/workers/:id` | `workers.delete` | 删除（仅 offline 可删，否则 409） |

**`POST /:id/restart` 响应**：

```json
{ "workerId": "w_xxx", "command": "restart", "queued": true }
```

**`POST /:id/shutdown` 响应**：

```json
{ "workerId": "w_xxx", "command": "shutdown", "queued": true, "status": "offline" }
```

---

## 9. 错误码

| code | HTTP | 场景 |
|------|------|------|
| `WORKER_NOT_FOUND` | 404 | Worker 未注册 / 不存在 |
| `TOKEN_INVALID` | 401 | 心跳 token 与注册 `tokenHash` 不匹配 |
| `WORKER_ONLINE_NOT_REMOVABLE` | 409 | 删除 online/degraded 状态的 worker |
| `MODEL_NOT_FOUND` | 400 | PATCH 默认模型不存在于目录或已停用 |
| `AUTH_UNAUTHORIZED` | 401 | 管理端点 JWT 无效 |
| （权限码） | 403 | 缺少 `workers.view` / `workers.edit` / `workers.delete` |

---

## 10. 关键时序

### 10.1 Worker 启动注册

```
Worker                              Server
  │  POST /workers/register           │
  │  (capabilities + load + mcpUrl)   │
  ├──────────────────────────────────▶│ upsert worker 行
  │                                   │ sync models 入库
  │                                   │ replay model/git 凭据 → 入队
  │◀──────────────────────────────────┤ { workerId, heartbeatIntervalMs, serverTime }
  │                                   │
  │  GET /skills /tools /mcp-servers  │ （初始注入，或等 reload-config）
  ├──────────────────────────────────▶│
  │◀──────────────────────────────────┤ 资源内容
  │  写 .opencode/ + opencode.json    │
```

### 10.2 资源变更下发

```
Admin/API ──▶ Server 落库 ──▶ broadcastCommand(reload-config)
                                    │
Worker ──POST heartbeat──▶ Server   │
Worker ◀──heartbeat 响应 commands──┘
Worker ──GET /skills /tools ...──▶ Server   （拉内容）
Worker 写本地文件 → 重启 serve 生效
```

### 10.3 任务执行

```
Server ──POST worker:4198 /execute──▶ Worker   （202 立即返回）
Worker 驱动 serve 执行
Worker ──POST /worker/events──▶ Server        （agent.status / message.part.delta / task.completed…）
Server ──SSE──▶ Web 前端
```

---

## 11. 环境变量对照

| Server 侧 | Worker 侧 | 说明 |
|-----------|----------|------|
| `WORKER_TOKEN` | `X_WORKER_TOKEN` | 共享鉴权 token（必须一致） |
| `WORKER_BASE_URL` | — | 执行端点**主机**回退（默认 `http://localhost:4199`，只取主机部分）——serve 端口不参与拨号 |
| `SERVER_PASSWORD`（v2 已移除） | `OPENCODE_SERVER_PASSWORD` | serve Basic Auth 密码（**控制面不再需要**——控制面不直连 serve；仅 worker 自身 serve 用） |
| — | `SERVER_URL` | Server 基址（compose 内 `http://server:3000`） |
| — | `WORKER_ID` / `WORKER_NAME` | Worker 身份 |
| — | `WORKER_EXEC_PORT` | 执行端点端口（默认 4198）；**同宿主机多容器必须每容器不同**（如 4198/4199，配合 `-p <port>:<port>`），并配不同 `WORKER_ID`，否则后注册的会覆盖前一个且控制面都拨同一端口 |
| — | `WORKER_ADVERTISE_HOST` | 上报基址的主机部分（`capabilities.baseUrl` = `${WORKER_ADVERTISE_HOST}:${serve 端口}`；控制面只取主机部分，端口由 `capabilities.execPort` 决定） |
| — | `WORKER_MCP_URL` | 内置 vteam MCP 地址覆盖 |
| — | `WORKER_DEFAULT_MODEL` | 默认模型 id |
| — | `WORKER_MAX_INSTANCES` | 最大并发（默认 5） |
| — | `HEARTBEAT_INTERVAL_MS` | 心跳间隔（默认 10000） |
| — | `WORKER_FIRST_TOKEN_TIMEOUT_MS` | 首字审计阈值（默认 0=禁用；`WORKER_ERROR_POLICY=audit` 只记录不中止） |
| — | `WORKER_ERROR_POLICY` | 模型错误策略：`audit`（默认，只记录）/ `abort`（旧中止行为） |
