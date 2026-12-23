# MCP 凭证代理设计方案

> 状态：已实现核心链路（凭证定义 / 按主体存值 / 代理 / worker 注入 / Web 入口）
> 日期：2026-12-13

## 1. 背景

一个 vteam worker 只运行一个 opencode serve，多个用户与 Agent 的会话共用一条
MCP 连接。MCP 服务器在 `opencode.json`（或 dsh 的 cordis patch）里注册一次，
连接建立时 header 就固定了：

- 下发 MCP 配置时写死某个用户的 token → 所有会话都用这个身份；
- 多人各自配置 → 后写的覆盖前一个，或者互相串号；
- opencode 插件只能在 `tool.execute.before` 改工具参数（`output.args`），
  拿不到 MCP transport 的 HTTP header，也不能替共享连接重建上游请求。

因此凭证注入点必须从「共享 MCP 客户端」移到「拥有逐调用身份信息的代理」。

## 2. 目标与非目标

### 目标

1. MCP server 只注册一次，所有用户/Agent 共用同一个工具面。
2. 平台集中管理 MCP 凭证：加密存储、轮换、吊销、脱敏展示。
3. 每次 `tools/call` 按调用者身份选择凭证并注入上游 header。
4. worker 上不出现上游凭证明文。
5. opencode 与 dsh 共用同一套服务端选择规则。
6. 不改变现有 MCP 工具命名、权限点与角色授权模型。

### 非目标

- per-user OAuth 授权码流程（表结构与接口预留）。
- resources / prompts 的 per-user 凭证。
- 多个 MCP server 暴露同名工具时的全局 action 冲突（既有问题）。
- 真正的 per-user MCP server 工具面隔离（见 §14）。

## 3. 术语

| 术语 | 含义 |
|---|---|
| MCP server | `mcp_servers` 行，含 URL/command/headers 与所有者。 |
| MCP 凭证 | 定义（`mcp_credential_definitions`，全局唯一名称）+ 按主体存的值（`mcp_credential_values`：personal/workspace/platform）。 |
| scope | `personal` / `workspace` / `platform`。 |
| 代理 | vteam 新增的 MCP 凭证代理。 |
| 下游 | opencode / dsh → 代理。 |
| 上游 | 代理 → 真正的 MCP 服务。 |

## 4. 现状约束

| 约束 | 位置/事实 |
|---|---|
| MCP 连接按 `(server, directory)` 共享 | opencode v2 |
| `tools/call` 带 `params._meta["ai.opencode/sessionID"]` | opencode v2 / PR #46008 |
| MCP 2026-07-28 已无协议级 session，改为无状态 `_meta` | MCP changelog |
| `_meta` 不能单独用于认证/授权 | MCP security best practices |
| dsh 的 `dsh-mcp-client` 默认不发 `_meta` | deepseek-harness #9519 |
| dsh 按角色运行多个运行时 | `worker/src/driver/dsh-role-pool.ts` |
| `McpServer` 是 platform 租户模型，读取含 `ws_system` | `server/src/common/tenant/tenant-models.ts` |
| 平台资源归属 `ws_system`，所有空间隐式可读 | `server/src/common/tenant/tenant.constants.ts` |
| 已有 AES-256-GCM 凭据服务 | `server/src/common/credential-crypto.service.ts` |

## 5. 总体架构

```
┌────────────────┐  一条 MCP 连接，固定 header
│ opencode serve │  x-worker-token / x-worker-id
│ 多个用户会话    │  body._meta["ai.opencode/sessionID"]
└───────┬────────┘
        │ POST /api/v1/mcp-proxy/:serverId
        ▼
┌──────────────────────────────────────────────────────┐
│ vteam MCP 凭证代理（server/src/mcp-proxy）              │
│ 1. WorkerTokenGuard 校验 worker token                 │
│ 2. 校验 MCP server 属于该 worker 空间（或 ws_system）   │
│ 3. 从 _meta 取 engine sessionID                       │
│ 4. 映射 vteam Session，并校验属于该 worker             │
│ 5. 解析调用者用户                                     │
│ 6. 选择凭证（personal 优先，缺失即报错）               │
│ 7. 上游 session 池取连接                              │
│ 8. 注入 header，转发 tools/call                       │
└───────┬──────────────────────────────────────────────┘
        │ 上游请求：按调用者选择 header / session
        ▼
┌────────────────┐
│ 上游 MCP 服务   │  看到当前用户的 token
└────────────────┘
```

## 6. 核心决策

| 决策 | 结论 |
|---|---|
| 凭证注入点 | 代理，不是 opencode 插件 |
| 凭证名称 | 全局唯一 |
| 凭证 scope | `personal` / `workspace` / `platform` |
| personal 缺失 | 报错，不回落 workspace/platform |
| MCP server 所有者 | `user` / `workspace` / `platform` |
| 个人创建的 MCP server | 本人可改（管理权限，不等于工具面隔离） |
| 可见性 | personal 仅本人；workspace/platform 成员可见元数据；管理员可管理 |
| 身份来源 | worker token + `_meta` sessionID（只作路由） |
| 模板 | headers / environment / URL 里用 `{{ var }}` 占位；`templateVars` 把变量映射到凭证定义；调用时按主体解析值（URL 变量做 `encodeURIComponent`） |

## 7. 数据模型

### 7.1 MCP 凭证（定义 + 值）

```prisma
model McpCredentialDefinition {
  workspaceId String    @default("ws_default") @map("workspace_id")
  id          String    @id                  // mc_0000000001
  name        String                      // 全局唯一
  description String?
  createdBy   String?   @map("created_by")
  createdAt   DateTime  @default(now()) @map("created_at")
  updatedAt   DateTime  @updatedAt @map("updated_at")

  values McpCredentialValue[]

  @@unique([name], map: "uk_mcp_credential_definitions_name")
  @@map("mcp_credential_definitions")
}

model McpCredentialValue {
  workspaceId   String    @default("ws_default") @map("workspace_id")
  id            String    @id                  // mcv_0000000001
  definitionId  String    @map("definition_id")
  scope         String                       // personal | workspace | platform
  ownerId       String    @default("") @map("owner_id") // personal: 用户；workspace: 空间；platform: ''
  credentialRef String    @map("credential_ref") @db.Text
  fingerprint   String
  expiresAt     DateTime? @map("expires_at")
  enabled       Boolean   @default(true)
  createdBy     String?   @map("created_by")
  createdAt     DateTime  @default(now()) @map("created_at")
  updatedAt     DateTime  @updatedAt @map("updated_at")

  definition McpCredentialDefinition @relation(fields: [definitionId], references: [id], onDelete: Cascade)

  @@unique([definitionId, scope, ownerId], map: "uk_mcp_credential_values_subject")
  @@map("mcp_credential_values")
}
```

- 定义只有名称/说明；值按主体存：每个用户自己的 personal、空间的 workspace、平台的 platform。
- `platform` 值位于 `ws_system`；`personal` / `workspace` 值位于对应空间。
- `ownerId` 非空（platform 用 `''`），避免 MySQL 唯一键对 NULL 不去重。
- 明文只存在于请求体、内存和密文；列表只出 fingerprint。

### 7.2 MCP server 扩展

```prisma
model McpServer {
  // ...现有字段...
  ownerType        String  @default("workspace") @map("owner_type")
  ownerId          String? @map("owner_id")
  proxyEnabled     Boolean @default(false) @map("proxy_enabled")
  /// headers 中 {{ var }} → 凭证定义 id：{ [var]: "mc_..." }
  templateVars     Json?   @map("template_vars")
}
```

### 7.3 不再有 server ↔ 凭证绑定表

值按主体解析，`templateVars` 已表达「哪个变量用哪个定义」，不再需要
`mcp_server_credential_bindings`。

## 8. 权限与可见性

### 8.1 凭证

| scope | 可见 | 可管理 | 可使用 |
|---|---|---|---|
| personal | 仅 owner | owner | 仅 owner 的调用 |
| workspace | 空间成员（元数据） | 空间管理员 | 空间内所有调用 |
| platform | 所有成员（元数据） | 平台管理员 | 所有空间调用 |

### 8.2 MCP server

| ownerType | 编辑权限 | 备注 |
|---|---|---|
| `user` | owner（+ 平台管理员） | 个人创建的个人可改 |
| `workspace` | 空间管理员 | 默认 |
| `platform` | 平台管理员 | 行在 `ws_system` |
| 空（老数据） | 空间管理员 | 迁移按现状回填 |

> owner 只控制管理权限，不改变工具面。`tools/list` 不携带会话身份，
> 无法按用户隐藏工具（见 §14）。

## 9. 凭证选择规则

模板变量绑定的是**凭证定义**，每个变量独立解析：

```text
resolve(definition D, caller U, workspace W):
  values = D 在 W 或 ws_system 下的值
  personal = values where scope=personal
  if personal 非空:
      if 存在 ownerId=U 的 personal: return it
      else: ERROR(MCP_PROXY_PERSONAL_CREDENTIAL_MISSING)
  if 存在 workspace 值: return it
  if 存在 platform 值: return it
  ERROR(MCP_CREDENTIAL_VALUE_NOT_FOUND)
```

要点：

- personal 优先；存在任意 personal 值时，调用者缺失即报错，不回落共享。
- personal 过期/禁用同样报错，不换账号。
- 同一 `(定义, scope, owner)` 唯一，因此同一用户不会出现两条 personal。
- 变量之间互不影响：`ketadb_token` 可以用 Alice 的个人值，`ketadb_url` 可以用空间共享值。

headers 模板渲染：

```ts
// headers 例：{ "Authorization": "Bearer {{ token }}" }
// URL 例：https://qyapi.weixin.qq.com/mcp/v2/bot/doc?apikey={{ wecom_key }}（替换值按 encodeURIComponent 编码）
// templateVars：{ token: "mc_...", wecom_key: "mc_..." }  → 指向凭证定义
for (const [header, value] of Object.entries(headers)) {
  out[header] = value.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) =>
    resolve(definitionOf(name), caller).plaintext,
  );
}
```

- 单次替换，不递归展开凭证值。
- 凭证值含 CRLF 时拒绝注入。
- 变量的定义未配置时明确报错，不回退 headers 字面量。

## 10. 身份解析

### 10.1 下游身份

- `X-Worker-Token`：`WorkerTokenGuard` 校验，解析 `workerSpaceId`。
- `X-Worker-Id`：worker id，必须与 session 的 `workerId` 一致。

### 10.2 会话 ID

从 `params._meta` 按优先级读取：

1. `ai.opencode/sessionID`（opencode v2）
2. `session_id`（dsh 社区插件）

`tools/list` / `initialize` / `ping` 允许缺失；`tools/call` 缺失报
`MCP_PROXY_SESSION_REQUIRED`。

### 10.3 映射 vteam Session

```ts
const session = await prisma.session.findFirst({
  where: { instanceRef: engineSessionId, workspaceId: workerWorkspaceId },
  orderBy: { updatedAt: "desc" },
});
```

校验 `session.workerId === workerId`；失败返回 `MCP_PROXY_SESSION_UNKNOWN`。

### 10.4 映射用户

1. **task 模式**：`session.taskId` → `Task.createdBy`。
2. **team 模式**：当前 `SessionTurn(status='running')` → `messageId` → `Message.senderId`。
3. **兜底**：`session.memberId` → `Member.createdBy`；
   再兜底 `session.teamMemberId` → `TeamMember.memberId` → `Member.createdBy`。

结果缓存 30 秒；每次仍校验 session 归属。

### 10.5 子会话

子 agent 的 `_meta.sessionID` 可能是子会话，不在 vteam `Session` 表：

1. 精确匹配；
2. 有父会话关系则沿父链；
3. 找不到 → 若定义下有 personal 值则报错（不串号）；
4. 可选开关允许回落到 agent 所属用户。

## 11. MCP 代理设计

### 11.1 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/mcp-proxy/:serverId` | JSON-RPC |
| GET | `/api/v1/mcp-proxy/:serverId` | SSE 下行流（预留） |
| DELETE | `/api/v1/mcp-proxy/:serverId` | 结束 session（预留） |

鉴权：`@Public()` + `WorkerTokenGuard`。
`server.workspaceId` 必须是 worker 空间或 `ws_system`。

### 11.2 协议

手写 JSON-RPC 分发（与 `platform-mcp` 同模式）：

- `initialize`
- `ping`
- `tools/list`
- `tools/call`
- notifications → `{accepted:true}` / 202
- 未知 method → `-32601`

### 11.3 tools/list

没有 sessionID，不能按用户选择凭证：

- 从平台 `Tool` 表读取 `mcpServer = server.id/name` 且 `enabled = true`；
- `Tool.schema` 作为 `inputSchema`；
- 目录为空 → 空列表 + 提示先 `POST /mcp-servers/:id/sync`。

上游工具名：`Tool.name = ${server.name}_${remoteName}`；请求里的
`params.name` 即 `remoteName`。

### 11.4 上游 session 池

`server/src/mcp-proxy/mcp-proxy.upstream-pool.ts`：

- key = `serverId` + 渲染后的 `{ url, headers }`（URL 中的 query 凭证 / header 凭证变化均会触发新连接）。
- 每个条目 = `Client` + `StreamableHTTPClientTransport`，URL 与 header 创建时固定。
- 轮换后 key 变化 → 新连接；旧条目空闲 TTL 回收。
- 每 server 上限 100，空闲 10 分钟，LRU。
- 上游 401/404 → 作废条目；401 返回凭证失效错误。
- worker/代理关闭 → 关闭全部。

### 11.5 转发

```ts
const result = await upstream.callTool(
  {
    name: remoteToolName,
    arguments: params.arguments ?? {},
    _meta: stripClientMeta(params._meta),
  },
  undefined,
  { signal: extra.signal, timeout: serverTimeoutMs },
);
```

- 剥离 `ai.opencode/sessionID` / `session_id`，不泄漏给上游。
- 长任务沿用 platform-mcp 心跳与超时口径。
- 取消经 `extra.signal` 传给上游。
- 错误文本按已知凭证明文脱敏。

### 11.6 错误映射

| 情况 | 返回 |
|---|---|
| 无 worker token / 非法 | HTTP 401 |
| MCP server 不属于该 worker 空间 | HTTP 403 |
| `tools/call` 无 sessionID | `MCP_PROXY_SESSION_REQUIRED` |
| session 不存在 / 不属于 worker | `MCP_PROXY_SESSION_UNKNOWN` |
| personal 值存在但调用者无 personal | `MCP_PROXY_PERSONAL_CREDENTIAL_MISSING` |
| 凭证过期/禁用 | `MCP_PROXY_CREDENTIAL_EXPIRED` |
| 无任何可用凭证 | `MCP_PROXY_CREDENTIAL_MISSING` |
| 上游 401 | `MCP_PROXY_UPSTREAM_UNAUTHORIZED` |
| 上游不可达 | `MCP_PROXY_UPSTREAM_UNAVAILABLE` |

## 12. Worker 注入

### 12.1 opencode

`worker/src/resources/injector.ts` 的 `buildMcpEntry`：

```ts
if (server.proxyEnabled) {
  return {
    type: "remote",
    url: `${serverUrl}/api/v1/mcp-proxy/${server.id}`,
    headers: {
      "x-worker-token": workerToken,
      "x-worker-id": workerId,
    },
    oauth: false,
    disabled: server.enabled === false,
  };
}
```

工具名仍是 `<server.name>_<tool>`，权限点不变。

### 12.2 dsh

`worker/src/engine/dsh/injector.ts` 的 `recordToMount` 同样改写为代理 URL + worker header。

dsh 的 `_meta` 缺口：

- 默认 `dsh-mcp-client` 不发 `_meta`；
- 可接入等价于 `dsh-plugin-mcp-session-meta` 的补丁，让 `tools/call` 带
  `params._meta.session_id = execution.agent.id`；
- 补丁前，dsh 只支持 workspace/platform 共享值；需要 personal 值的定义
  对 dsh 明确报错并告警。

### 12.3 本地配置通道

`worker/src/exec/local-config.ts` 的 `/config/mcp-servers` 没有 server 地址/worker token：
遇到代理字段时抛 `LocalConfigError`，不写半配置。

## 13. Web UI

入口：`web/app/(main)/skills/page.tsx` → 工具 → 「凭证」子 Tab。

- `McpCredentialManager`：
  - 列表展示凭证定义（名称/说明）与各主体值数量（个人/空间/平台，是否已配个人值）；
  - 「新建凭证」弹窗只建定义（名称/说明）；
  - 「配置值」弹窗按主体新增/轮换/删除值（personal/workspace/platform）；
  - 删除定义走 ConfirmDialog。
- MCP server 弹窗：
  - remote 类型显示「凭证代理」开关；
  - URL / headers 里的 `{{ var }}` 自动渲染变量选择框，选项为凭证定义（`mc_…`）；
  URL/headers 含模板变量时必须启用凭证代理，且每个变量必须绑定凭证定义。
- 所有列表只显示 fingerprint；明文输入框 `type=password`，保存后清空。
- personal 值只显示本人的；他人的只显示聚合数量。

## 14. 安全与边界

| 风险 | 措施 |
|---|---|
| 凭证泄露给普通成员 | 列表/详情只出 fingerprint；worker 不下发凭证 |
| `_meta` 伪造 | 仅 worker token 可访问；session 必须属于该 worker/空间 |
| 跨用户越权 | personal 值存在时缺失即 fail-closed |
| 凭证落盘 | 代理内存短暂存在；DB 只存密文 |
| 日志泄露 | 只记 fingerprint；错误文本脱敏 |
| header 注入 | 模板变量名白名单；凭证值拒绝 CRLF |
| 轮换滞后 | 池 key 含渲染后的 headers（凭证轮换自然变化） |
| 同名冲突 | 定义名称全局唯一；值按 `(定义, scope, owner)` 唯一 |

已知边界：

- `tools/list` 无会话身份 → MCP server 的工具面对所有 worker 可见；
  owner 只控制管理权限。
- dsh 未带 `_meta` 时无法 per-user。
- 有状态上游需要每凭证一条上游 session，池有上限。

## 15. 迁移与分期

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 | 数据模型 + 迁移 | 已实现 |
| P1 | 凭证定义 + 按主体值 + 代理解析 | 已实现 |
| P2 | worker 注入（opencode/dsh） | 已实现 |
| P3 | Web 凭证定义/值/代理开关 | 已实现 |
| P4 | per-user 轮次解析 + 子会话 | 已实现基础，子会话待实测 |
| P5 | dsh `_meta` 补丁 | 待办 |
| P6 | per-user OAuth | 待办 |

## 16. 测试

已覆盖：

- `server/src/mcp-credentials/mcp-credentials.service.spec.ts`
- `server/src/mcp-proxy/mcp-proxy.constants.spec.ts`
- `server/src/mcp-proxy/mcp-proxy.user-resolver.spec.ts`
- `server/src/mcp-proxy/mcp-proxy.service.spec.ts`（真实最小上游 MCP，断言 header 真注入）
- `worker/src/resources/injector.spec.ts`（proxyEnabled 改写）
- `worker/src/engine/dsh/injector.spec.ts`

待补：

- Web 端 Playwright：凭证定义、按主体配置值、代理开关。
- 有状态上游 session 池的并发/轮换集成测试。
- dsh `_meta` 补丁的端到端验证。

## 17. 文件清单

```
server/prisma/schema.prisma
server/prisma/migrations/20261213100000_mcp_credential_proxy/migration.sql
server/prisma/migrations/20261214100000_mcp_credential_definitions/migration.sql
server/prisma/seed.ts

server/src/mcp-credentials/
  mcp-credentials.module.ts
  mcp-credentials.controller.ts
  mcp-credentials.service.ts
  mcp-credentials.constants.ts
  dto/create-mcp-credential.dto.ts
  dto/update-mcp-credential.dto.ts
  dto/set-mcp-credential-value.dto.ts

server/src/mcp-proxy/
  mcp-proxy.module.ts
  mcp-proxy.controller.ts
  mcp-proxy.service.ts
  mcp-proxy.constants.ts
  mcp-proxy.user-resolver.ts
  mcp-proxy.upstream-pool.ts

server/src/common/credential-crypto.service.ts
server/src/common/tenant/tenant-models.ts
server/src/mcp-servers/dto/create-mcp-server.dto.ts
server/src/mcp-servers/dto/update-mcp-server.dto.ts
server/src/mcp-servers/mcp-servers.service.ts

worker/src/resources/mcp-servers-record.ts
worker/src/resources/injector.ts
worker/src/engine/dsh/injector.ts

web/app/(main)/skills/page.tsx
web/src/api/mcp-credentials.ts
web/src/components/mcp/McpCredentialManager.tsx
```
