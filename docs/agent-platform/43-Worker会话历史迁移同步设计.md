---
title: Worker 会话历史迁移同步设计
id: worker-session-migration
order: 43
kind: 技术设计
description: vteam Session 在 opencode worker 之间切换时，通过 worker 执行端点的会话导出/导入迁移 opencode SQLite 转录，保留 ses_ 会话 id 与迁移锁、失败降级、事件防串台、指标与本地多 worker 编排
---

# 43 Worker 会话历史迁移同步设计

> 编写日期：2026-12-31 · 范围：Session 从一个 opencode worker 迁到另一个 opencode worker 时的会话历史同步
> 状态：**已实施**（server + worker + compose 多 worker 编排）
> 关联：`34-Worker交互接口协议.md`（执行端点 §6）、`37-成员与群聊解耦设计.md`（成员全局会话）

**阅读路径。** 背景 → §1；实证 → §2；方案与时序 → §3；接口/环境变量/表 → §4；状态机与降级 → §5；事件防串台 → §6；指标 → §7；限制 → §8；验收 → §9；回滚 → §10；本地多 worker → §11。

---

## 1 背景与问题

- 平台侧 `messages` 表已把会话消息持久化在 MySQL，**控制面本身不丢消息**。
- 但模型上下文实际驻留在每个 worker 自己的 opencode 实例里：opencode v2 每个隔离域各自维护 `<isolationRoot>/data/opencode/opencode.db`（SQLite）。平台 `Session.instanceRef` 保存的是指向某个 worker 上 opencode 会话的 `ses_` id。
- 当 Session 的 preferred worker 变更、原 worker 离线重派、或管理员手动指定新 worker 时，旧实现会解绑旧 `instanceRef` 并在新 worker 上新建一个空会话 ⇒ **模型丢失全部历史上下文**，用户只看得到"重新自我介绍"。
- 目标：切换 worker 时把旧 worker 上的 opencode 会话转录迁移到新 worker，并保持平台侧 `instanceRef` 不变，模型继续同一会话对话。
- 非目标（P0）：不迁移 worker 本地工作区文件（见 §8）；不改 dsh 引擎（dsh 原生保留 `instanceRef` + session/resume）；不做实时双写。

---

## 2 T0 实证结论

在锁定版本 `@opencode/cli@2.4.5` 上完成端点往返（roundtrip）实证：

| 结论 | 证据 / 语义 |
|---|---|
| 导出端点 | `GET /api/experimental/session/{id}/export?sanitize=false` → `{data:{info,messages}}` |
| 导入端点 | `POST /api/experimental/session/import` body `{info,messages,location?}` → `{data:Session.Info}` |
| **保留原 id** | 导入后返回的 `Session.Info` 保留原 `ses_` 会话 id；父子会话依赖可继续成立 |
| **重绑目录** | 导入时通过 `location.directory` 重绑到目标 worker 的工作目录 |
| **409 冲突语义** | 目标已存在同 id 会话时返回 409；调用方不得覆盖已有会话 |
| 父子顺序 | 存在父子会话时先导入父会话再导入子会话 |
| 删除端点 | `DELETE /api/session/{id}` 用于源端迁移后 best-effort 删除 |
| **sanitize 注意** | `sanitize=true` 会对消息文本做脱敏（redact），迁移**必须**传 `sanitize=false`，否则会改写历史内容 |
| 离线兜底 | CLI `opencode session export/import --standalone` 经验证可作为离线兜底，但当前实现未使用 |

往返校验：导出/导入后消息条数一致、序列化内容 sha256 一致（控制面会记录 `sha256` 与 `bytes` 作为审计与排障依据），导入后 `sessionId` 仍为原 `ses_`。

---

## 3 总体方案与时序图

### 3.1 策略：懒迁移（lazy）+ 手动 API

- **懒迁移**：不主动在配置变更瞬间搬会话；在**下一次真正需要派发到不同 worker**时迁移：
  - `worker-dispatcher.ts` 预选 worker 与实际会话绑定 worker 不同（`trigger='preference'`）；
  - 原 worker 离线后的重派（`trigger='offline'`）：先尝试迁移，源不在线则快速降级到旧流程；
  - 管理端手动触发（`trigger='manual'`）。
- **手动 API**：`POST /api/v1/sessions/:id/migrate-worker` 主体 `{workerId}`。
- **成功**：保持 `instanceRef` 不变并跳过 `createSession`，后续事件与消息继续落到同一 `ses_`。
- **失败/降级**：回退旧流程（解绑旧 `instanceRef` → PENDING → 新 worker 新建会话），保证派发不被卡死。
- 不迁移 dsh 引擎：dsh 保留 `instanceRef` 并走自身 session/resume 逻辑。
- 成员配置解耦：`members.service.ts` 仅 `defaultModelId` 变更会重置 session 绑定，`preferredWorkerId` 单独变更**不再重置**（由迁移/派发逻辑处理）；`teams.service.ts` 只持久化偏好。

### 3.2 派发前迁移时序

```
平台 Session (workerId=A, instanceRef=ses_X, bound)
   │
   │ 1. 下次派发需要 worker B (preference/offline/manual)
   ▼
SessionMigrationService.migrateIfNeeded()
   │ 2. 前置门控（enabled / worker 不同 / 源在线+instanceRef 有效 /
   │    目标在线+opencode+版本一致 / 无运行中 turns / busyState!=running /
   │    无未决 question）
   │ 3. 加锁附条件 UPDATE sessions SET migration_locked_at=NOW()
   │    （180s stale TTL 可抢占）
   ▼
Worker A (exec)                        Worker B (exec)
   │ GET /sessions/ses_X/export?sanitize=false
   │◀── {data:{info,messages}, messageCount, byteSize}
   │
   │  计算 sha256 / bytes；记录 SessionMigration exported
   │ POST /sessions/import {data, directory}
   │ ─────────────────────────────────────▶│ 返回 {sessionId: ses_X, messageCount}
   │                                        │ （409 冲突 / 502 失败）
   │  事务内重绑：rebindWorkerPreservingInstanceRef
   │  （保持 instanceRef=ses_X，更新 workerId=B；迁移状态 bound）
   │ DELETE /sessions/ses_X（best-effort，源端清理）
   ▼
派发到 worker B，复用 ses_X（跳过 createSession）
```

### 3.3 失败回退时序

- 源不可达 / 导出失败 → 结果 `degraded`；调用方走旧流程：解绑旧 ref → 新 worker 新建会话（旧上下文丢失但功能可用）。
- 导入/绑定失败 → 回滚/标记 `failed`（若源导出成功但目标导入失败，源端会话保留；按失败结果回收锁）。
- 锁竞争/未满足门控 → 结果 `skipped`（不计入迁移失败）。

---

## 4 接口契约

### 4.1 Worker 执行端点（`X-Worker-Token`，控制面调用）

| 方法 | 路径 | 请求 | 成功 | 失败语义 |
|---|---|---|---|---|
| GET | `/sessions/:id/export?sanitize=false` | query `sanitize=false`（迁移固定） | `200 {data, messageCount, byteSize}` | 超限 `413 {code:'SESSION_EXPORT_TOO_LARGE'}`；驱动失败 `502` |
| POST | `/sessions/import` | `{data:{info,messages}, directory?}`（兼容顶层 `info/messages`）；目录必须在 worker `WORK_DIR` 内（否则 `403`），自动 `mkdir -p`；body limit 64MB | `200 {sessionId, messageCount}` | opencode 409 → `409 {error:'SESSION_IMPORT_CONFLICT', sessionId?, message}`；其他驱动失败 `502` |
| DELETE | `/sessions/:id` | — | `200 {deleted:true}` | 源端 404 容忍（best-effort） |

Worker 配置环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `SESSION_MIGRATION_ENABLED` | `false` | 信息性开关（仅记录/自检；真正门控在 server） |
| `SESSION_EXPORT_MAX_BYTES` | `52428800`（50MB） | 单次导出最大字节数，超过返回 413 |
| `SESSION_TRANSFER_TIMEOUT_MS` | `120000` | 导出/导入/删除请求超时 |

### 4.2 控制面手动/查询 API（用户 JWT）

| 方法 | 路径 | 权限 | 语义 |
|---|---|---|---|
| POST | `/api/v1/sessions/:id/migrate-worker` | JWT + `workers.edit` | body `{workerId}`；会话或 worker 不存在 → 404 `SESSION_NOT_FOUND` / `WORKER_NOT_FOUND`；其余结果统一 200 返回迁移结果体 |
| GET | `/api/v1/sessions/:id/migrations` | JWT + `workers.view` | 返回该会话最近 20 条迁移记录（倒序）`{items}`；会话不存在 404 |

`migrateIfNeeded` 返回结果结构：

```ts
{
  migrated: boolean
  reason?: string
  sessionId: string
  sourceWorkerId: string
  targetWorkerId: string
  instanceRef?: string
  migrationId?: string
  error?: string
}
```

### 4.3 控制面环境变量与数据表

- `SESSION_MIGRATION_ENABLED`（server）：必须**精确等于 `true`**（忽略首尾空白/大小写）才开启，默认关闭。
- 迁移：`20261231100000_session_migration`。
- 表 `session_migrations`：记录每次迁移尝试（session、source/target worker、trigger、status、messageCount、bytes、sha256、error、时间等）。
- `sessions.migration_locked_at`：迁移互斥锁；条件更新抢占，180s 视为 stale 可抢占。

---

## 5 状态机与失败降级

### 5.1 门控条件（任一不满足即 skipped）

1. `SESSION_MIGRATION_ENABLED=true`；
2. 源 worker 与目标 worker 不同；
3. 源 worker 在线且 `instanceRef` 有效（非 `pending`）；
4. 目标 worker 在线、引擎为 opencode、且与源 `opencodeVersion` 相同；
5. 无运行中的 `session_turns`、`busyState !== 'running'`；
6. 无未解决的 `agent_questions`。

### 5.2 `SessionMigration.status` 状态机

```
pending ──▶ exported ──▶ imported ──▶ bound
   │           │            │
   │           │            └──▶ rolled_back / failed
   │           └──▶ degraded（源不可达/导出失败，调用方回退旧流程）
   └──▶ failed
```

| 状态 | 含义 | 调用方行为 |
|---|---|---|
| `pending` | 已加锁、开始迁移 | — |
| `exported` | 源端导出成功并完成校验 | 继续导入 |
| `imported` | 目标端导入成功（原 `ses_` id 保留） | 进入绑定事务 |
| `bound` | 事务内重绑 worker 且保持 `instanceRef` | 复用会话，跳过 createSession |
| `degraded` | 源不可达/导出失败，可降级 | 回退旧流程（解绑+新建） |
| `failed` | 导入/绑定失败 | 回退/报错 |
| `rolled_back` | 绑定失败后已回滚 | 回退旧流程 |

失败不阻断派发：除 `bound` 外的结果均走原解绑→新会话路径（dsh 不受影响）。

---

## 6 事件防串台

迁移后旧 worker 可能仍有在途事件回流，必须避免污染新绑定：

- 事件入口（`worker-event.ingress.ts`）对来自旧 worker 的 `ses_` 事件：若该会话已完成迁移且事件时间早于新绑定 `boundAt`，直接丢弃；
- 对已迁移会话的旧 `instanceRef` 拒绝 `adoptNewInstanceRef`（不允许旧引用把会话绑回旧 worker）；
- 保留原 `instanceRef` 的好处是控制面与前端会话映射无需变化，但来源 worker 校验必须严格，防串台。

---

## 7 可观测指标

随既有 `GET /api/v1/metrics` 暴露：

| 指标 | 标签 | 说明 |
|---|---|---|
| `session_migration_total` | `result` = migrated\|degraded\|failed\|skipped；`trigger` = preference\|offline\|manual | 迁移次数计数 |
| `session_migration_duration_seconds` | 同上 | 迁移耗时直方图 |
| `session_migration_transcript_bytes` | 同上 | 迁移转录字节数分布 |

排障时可结合 `session_migrations` 表与手动查询 API 查看最近 20 次记录。

---

## 8 工作区文件范围与已知限制

P0 **只迁移 opencode 会话历史（SQLite 转录）**，不迁移 worker 工作区文件：

- **不需要同步**：worker 在注册/重载时会自动重新生成 skills/tools/plugins/MCP/`opencode.json` 与模型/git 凭据；
- **已归档**：声明的 `doc/file` 产出物已归档到 server `/uploads`，跨 worker 仍可取用；
- **不迁移**：未声明的临时文件/草稿、`<WORK_DIR>/repos` 下本地 git 改动、`.opencode/plans` 计划文件、附件、浏览器 profile。
- 影响：迁移后模型记得对话上下文，但若历史对话引用了旧 worker 本地临时文件或未提交仓库改动，可能找不到文件；需模型重新生成或由用户重新提供。
- 方案取舍：
  - 共享 PVC 被否决（opencode SQLite home 并发写不安全，且不同 worker 隔离域会互相踩）；
  - 未来 P1 可考虑对声明目录做 rsync / 对象存储同步，或把工作区迁到共享存储但需先解决 SQLite 并发与隔离域问题。
- 限制同理适用于 `WORK_DIR` 内的 agent 实例目录；目录重绑由导入端 `location.directory` 完成，要求目标 worker 存在对应且位于 `WORK_DIR` 内的目录。

---

## 9 验收用例清单

1. **开关关闭**：`SESSION_MIGRATION_ENABLED` 未设/false → 不改行为，迁移 skipped，走旧解绑+新建。
2. **preference 懒迁移**：会话绑定 worker A，修改 preferredWorkerId 为 B，下一次派发前迁移成功：`session_migrations` 记录 bound，`instanceRef` 不变，模型能复述 A 上的历史。
3. **手动 API**：`POST /sessions/:id/migrate-worker {workerId}` 返回迁移结果；`GET /sessions/:id/migrations` 倒序返回 ≤20 条；权限/404 正确。
4. **离线重派**：worker A 离线后派发，源离线门控快速返回 degraded，回退旧流程不卡死。
5. **源导出失败/超限**：413/超时 → degraded，回退旧流程。
6. **目标导入冲突**：目标已有同 id 会话 → 409 → failed/rolled_back，不覆盖目标会话。
7. **门控**：会话 running/busy/有待回答 question、目标版本不同、目标非 opencode → skipped。
8. **并发锁**：两个迁移同时触发，只有一个成功；stale 锁超过 180s 可被抢占。
9. **事件防串台**：迁移后旧 worker 迟到事件被丢弃，不会覆盖新会话状态；旧 ref 不能 adopt。
10. **指标**：`/api/v1/metrics` 出现三类迁移指标及正确 result/trigger 标签。
11. **成员配置**：仅改 preferredWorkerId 不重置绑定；改 defaultModelId 仍重置。
12. **dsh 不受影响**：dsh 会话切换仍保留 instanceRef + session/resume。
13. **sanitize 校验**：迁移导出使用 `sanitize=false`，历史文本未被脱敏。
14. **本地多 worker 编排**：`docker compose -p vteam -f docker-compose.yml -f docker-compose.multi-worker.yml config -q` 通过；双 worker 注册不同 WORKER_ID 且端口/卷隔离。

---

## 10 回滚方式

- **功能回滚**：关闭 `SESSION_MIGRATION_ENABLED`（置为 `false` 或移除）并重启 server；迁移门控立即返回 skipped，所有派发回到旧「解绑 + 新建会话」路径。
- 已迁移的会话继续留在目标 worker 的 `ses_` 上正常使用，无需数据回滚。
- `session_migrations` 表与 `sessions.migration_locked_at` 可保留（无害）；如需彻底清理需在确认无在途迁移后回滚迁移脚本。

---

## 11 本地多 worker 编排（T12）

`docker-compose.yml` 已透传 `SESSION_MIGRATION_ENABLED: ${SESSION_MIGRATION_ENABLED:-false}`（server 近 `SESSION_SCOPE`，worker 侧同值透传）。

验证多 worker 迁移时叠加 `docker-compose.multi-worker.yml`：

```bash
SESSION_MIGRATION_ENABLED=true docker compose -p vteam \
  -f docker-compose.yml -f docker-compose.multi-worker.yml up -d
```

新增服务 `worker-b`：容器 `vteam-compose-worker-b`、`WORKER_ID=w_compose_worker_b`、`WORKER_ADVERTISE_HOST=http://worker-b`、宿主端口 `14001:4000`（serve）与 `14849:4848`（agent-browser dashboard）、独立卷 `worker_b_data:/data/vteam-worker` 与 `worker_b_home:/root`，其余运行参数与主 `worker` 一致（含 `init: true`、资源限制、`depends_on server healthy`）。与主 worker 共享 `WORKER_TOKEN`，通过不同的 WORKER_ID/容器名/卷/宿主端口隔离。

---

## 12 执行节点变更一次性提示

- `session_migrations.notified_at`（nullable）记录提示是否已下发给 agent。
- 迁移成功后（`status='bound'` 且 `notified_at IS NULL`），下一次该会话派发时 `WorkerDispatcher` 调用 `SessionMigrationService.getPendingNotice(sessionId)`，在本轮用户消息（execute prompt 载荷）前置注入【执行节点变更】段（旧/新 worker id，提醒本地工作区文件可能未同步），不改 system prompt 前缀，避免影响提示词缓存。
- `workerClient.execute` 受理后调用 `markNoticeDelivered(migrationId)` 置 `notified_at`，后续派发不再重复提示；查询/更新失败均 fail-open，不影响分派。
