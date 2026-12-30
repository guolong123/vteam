# 平台级加固实施计划（6/7/9/10/12）

> 状态：计划稿（待评审/排期）
> 日期：2026-12-29
> 范围：仅规划，不实现。实现时按 AGENTS 约束通过 `subagent` 派发，主 agent 负责验收。

## 0. 目标范围

本计划覆盖 5 个优先项：

- **6** 健康检查与优雅停机（liveness/readiness + drain）
- **7** 备份、留存与数据治理（MySQL/uploads/大表裁剪/上传治理）
- **9** 平台事件总线 + 可重放 Webhook（可靠投递、重试、重放）
- **10** 审计补全与追踪（requestId、auth/MCP/worker 安全事件、可选 OTel）
- **12** PM 协调硬化（收口 `.omo/plans/pm-coordination-hardening.md` 剩余 Must-have）

不在本计划：SSO/MFA 全量落地、对象存储迁移、BullMQ 全量替换所有 setInterval（仅为 9/7 预留接口）。

## 1. 基线（代码核对）

| 项 | 当前基线（关键锚点） | 结论 |
|---|---|---|
| 6 | `server/src/health/health.controller.ts` 仅 `health.check([])`；`server/src/main.ts` 无 `enableShutdownHooks()`/SIGTERM 排空；SSE 由 `server/src/realtime/realtime.controller.ts` + `realtime.service.ts` 提供；`docker-compose.yml` 仅 server 有 healthcheck；`chart/vteam/templates/deployment-server.yaml` 无 liveness/readinessProbe | 需补 live/ready、依赖探针、停机排空、探针编排 |
| 7 | 留存仅两处：`realtime_events`（`server/src/realtime/realtime.service.ts`，`REALTIME_EVENTS_RETENTION_*`）与 `worker_metric_samples`（`server/src/workers/worker-metrics.service.ts`）；`AuditLog/Message/NotificationDelivery/MessageDelivery/uploads/SearchDoc/Notification` 无裁剪。上传：`server/src/uploads/uploads.constants.ts` 20MB、不限扩展名、workspace 分区、HMAC 签名 URL（`exp+sig`）；`server/src/main.ts` 强制 `attachment + nosniff + CSP`，PDF 例外 inline | 需统一留存框架、备份恢复脚本、上传类型/审计策略 |
| 9 | `server/src/notifications/notification-dispatcher.service.ts` 有 `autoPushEnabled`（默认 false）、`resolveChannelsForTask/Member`、事件类型 `task.status_changed/agent.reply/agent.question`；`notification-delivery.service.ts` 记录 `nd_` 投递但无重试/重放；入站 webhook 有 HMAC/rawBody 与 `message_deliveries/md_`（`server/src/message-channels/*`） | 需 outbox/订阅/投递状态机/重放，不破坏现有通知 |
| 10 | `server/src/audit-logs/user-operation-audit.interceptor.ts` 全局覆盖已认证 POST/PUT/PATCH/DELETE 成功/失败，跳过 GET/`@Public()`/worker 通道；`audit-logs.constants.ts` 已定义 `WORKER_ERROR/SESSION_WATCHDOG/USER_OPERATION/SECURITY/SYSTEM`；`server/src` 无 requestId/traceId 贯穿；`server/src/auth/auth.service.ts` forgot/reset/login 失败未统一落审计 | 需 requestId、审计 emit helper、安全事件补全；OTel 可后置 |
| 12 | `.omo/plans/pm-coordination-hardening.md` 已存在且部分落地：`server/src/platform-mcp/platform-mcp.service.ts` 含 `supersede`、`findInFlightDispatchTo`、`settleReceiptsAfterDelivery` 等回执/更正链路；receipt/nudge/external-question 相关模块存在 | 需按原计划逐条对账并收口剩余 Must-have |

## 2. 总体排期

| 波次 | 内容 | 依赖 | 目标 |
|---|---|---|---|
| Wave 0（1-2 天） | 6 基础版 + 10 requestId/审计骨架 | 无 | 先具备可探活、可排障、可回滚能力 |
| Wave 1（3-5 天） | 7 留存与备份治理 + 10 审计补全 | Wave 0 | 降低数据膨胀与安全盲区 |
| Wave 2（4-6 天） | 9 事件总线/出站投递/重放 | Wave 0、Wave 1 | 可靠集成，不破坏现有通知 |
| Wave 3（3-5 天） | 12 PM 协调硬化收尾 | Wave 1/2 | 收口原计划剩余 Must-have |

并行：6 与 10 骨架可并行；7 的留存设计与 9 的 outbox 设计可并行评审；12 放最后避免与 MCP/通知链路并发冲突。

## 3. Wave 0 — 健康检查/优雅停机/请求标识

### 3.1 6 健康检查与优雅停机

**目标**：liveness 仅代表进程存活；readiness 代表可接流量；停机不丢在途请求。

**改动面**
- `server/src/health/health.controller.ts`：拆分 `GET /health/live`、`GET /health/ready`；保留 `/health` 兼容（deprecated）。
- 新增 health indicators（`server/src/health/`）：`PrismaHealthIndicator`（`SELECT 1`）、`WorkerRegistryHealthIndicator`（在线 worker/最近心跳阈值，可配）、可选 engine 可达性短探针（超时短路，不阻塞 live）。
- `server/src/main.ts`：`app.enableShutdownHooks()`；SIGTERM/SIGINT 日志；保持 rawBody/上传签名中间件行为不变。
- `server/src/realtime/realtime.controller.ts` / `realtime.service.ts`：readiness 不通过时新连接返回 503；shutdown 时停止接收新订阅并在宽限期内关闭 SSE。
- `server/src/prisma/prisma.service.ts`：确认 disconnect 随 shutdown hook 执行。
- 定时器服务（已有 `onModuleDestroy`）：增加 draining 守卫，跳过停机窗口新一轮 scan；`search-sync.service.ts` shutdown 前 flush pending。
- `docker-compose.yml`：补 web healthcheck，server healthcheck 指向 `/health/live`（容器存活）或按需区分。
- `chart/vteam/templates/deployment-server.yaml` + `values.yaml`：增加 `livenessProbe/readinessProbe`、`terminationGracePeriodSeconds`、`preStop`（LB 摘流）；readiness 指向 `/api/v1/health/ready`。
- 文档：`docs/deployment.md` 补探针与滚动升级说明。

**验收**
- DB 断开时 `/health/live`=200，`/health/ready`=503。
- SIGTERM 后不再接受新请求，SSE 在宽限期结束，无 Prisma 连接泄露。
- K8s 滚动升级无明显 502 峰值。

### 3.2 10-A 请求标识与日志关联

**改动面**
- 新增 `server/src/common/request-context/`（ALS 或 middleware + async context）：读取/生成 `x-request-id`，写响应头。
- `server/src/main.ts` / `app.module.ts` LoggerModule：`genReqId/customProps` 注入 requestId、workspaceId、userId（脱敏）。
- `server/src/audit-logs/`：审计记录预留 requestId 字段/metadata 关联（Phase A 可先写 metadata.requestId）。

**验收**
- 任一 API 响应含 `x-request-id`；同请求日志共享该 id。

## 4. Wave 1 — 备份/留存/数据治理 + 审计补全

### 4.1 7 备份与恢复

**改动面**
- 新增脚本：`scripts/backup-mysql.sh`、`scripts/restore-mysql.sh`（`mysqldump --single-transaction --routines --triggers`，校验 checksum）、`scripts/backup-uploads.sh`、`scripts/restore-uploads.sh`（workspace 分区打包）。
- `chart/vteam/`：可选 backup CronJob + PVC/S3 配置 values（`backup.enabled/schedule/retention/destination`）。
- `docs/deployment.md`：RPO/RTO、恢复顺序（DB → uploads → 版本/迁移校验）、演练清单。

**验收**
- 空库/有数据/含 uploads 均可备份恢复；恢复后 `prisma migrate status` 正常、关键计数一致。

### 4.2 7 留存裁剪（统一框架）

**改动面**
- 新增 `server/src/maintenance/data-retention.service.ts`（`setInterval+unref`，分批删除，dry-run，限速）。
- 纳入现有裁剪：`realtime_events`、`worker_metric_samples`（统一配置入口，保留原 env 兼容）。
- 新增候选：`audit_logs`（默认 180d）、`notification_deliveries`（90d）、`message_deliveries`（90d）、已读 `notifications`（90d）；`messages/artifacts` 首版不硬删（仅策略评估）。
- 配置：env + 可选 `platform-config`（admin 只读/可调）；每轮写 `SYSTEM` 审计 `data_retention.pruned`。
- Prisma migration：按查询补索引（`audit_logs(createdAt,category)`、`*_deliveries(createdAt,channelId)`、`notifications(createdAt,recipientUserId,readAt)`）。

**验收**
- dry-run 输出待删计数；真实运行后表增长受控；主链路无回归。

### 4.3 7 上传治理

**改动面**
- `server/src/uploads/uploads.constants.ts`：新增可配策略（`UPLOAD_ALLOWED_EXTS/MIME/MAX_SIZE_MB/REQUIRE_SIGNATURE`）；默认兼容现状，分阶段收紧。
- `server/src/uploads/uploads.service.ts`：MIME sniff/魔数校验、扩展名一致性、sha256/元数据审计；拒绝伪装执行文件（可配置）。
- `server/src/main.ts`：保持签名 enforce 默认 true；评估 `Cache-Control: private, no-store`。
- 孤儿文件：首版仅扫描报告，不自动删除。

**验收**
- 开启策略后非法类型被拒绝并有审计；现有 PDF/图片/文档/聊天附件不回归。

### 4.4 10-B 审计补全

**改动面**
- `server/src/audit-logs/audit-logs.service.ts`：增加 `emit()/emitSecurity()`，自动带 requestId/actor/workspace。
- `server/src/auth/auth.controller.ts` + `auth.service.ts`：登录成功/失败、注册、忘记密码/重置密码、workspace 切换、refresh 失败落 `SECURITY`（不记密钥/token 明文）。
- `server/src/platform-mcp/platform-mcp.controller.ts` / `swagger-mcp.controller.ts`：鉴权失败、危险工具调用（credential/question/secret_command）落审计。
- `server/src/workers/worker-events.controller.ts`：关键系统动作采样落 `SYSTEM`。
- `server/src/audit-logs/user-operation-audit.interceptor.ts`：带 requestId、记录错误码；保持 GET/心跳噪音豁免。
- `audit_logs` 可选加 `requestId` 列 + 索引（若 metadata 查询不足）。

**验收**
- 登录失败、重置密码、凭证 reveal、MCP 鉴权失败可在审计页按 requestId 查到。
- 审计写失败不阻断主业务。

## 5. Wave 2 — 平台事件总线 + 可重放 Webhook

### 5.1 模型与服务

**改动面**
- Prisma migration（独立 PR）：
  - `platform_events`（`pev_`）：`id, workspaceId, teamId, taskId, type, source, payload, dedupKey, occurredAt, status`。
  - `event_deliveries`（`evd_`）或扩展 `notification_deliveries`：`eventId, channelId, attempt, status(pending|retrying|ok|failed|dead), nextRetryAt, responseCode, error, request/response摘要`。
  - 订阅关系：复用/扩展 `notification_channels`（事件过滤、secret、retry policy、enabled）。
- 新模块 `server/src/event-bus/`：`event-bus.service.ts`（publish/list/replay）、`event-delivery.worker.ts`（退避重试 1m/5m/30m/2h/24h，上限可配）、`event-bus.controller.ts`（admin 列表/详情/重放）。

### 5.2 接入点（不破坏现有行为）

- `tasks/task-progression`、`platform-mcp task_transition`、任务状态更新服务：发布 `task.status_changed`。
- `chat/worker-dispatcher`（agent 回复落库完成）：发布 `agent.reply`。
- `questions`/平台 MCP question 创建：发布 `agent.question`。
- `notification-dispatcher.service.ts`：保留现有 `send/dispatchForX`；autoPush=false 时不自动外推，但事件仍入 outbox（可观测/可手工重放）；autoPush=true 时由订阅匹配投递。
- adapters：统一签名头 `X-VTeam-Event-Id/Type/Attempt/Signature/Timestamp`，复用 HMAC 工具。

### 5.3 Web/API

- `notification-channels`/integrations 页面增加“投递记录/失败重放”视图（或新 event-deliveries 页）；支持按状态/事件类型/渠道筛选。
- 权限：复用 `notifications.manage` 或新增平台事件管理点（默认 admin）。

**验收**
- 事件产生即入 outbox；订阅关闭不外推，开启后投递。
- 5xx 进入 retrying 并按退避重试；成功后 ok；超上限 dead。
- 重放仅单条/选中条，按 eventId 幂等；重放有审计。

## 6. Wave 3 — PM 协调硬化收尾

> 以 `.omo/plans/pm-coordination-hardening.md` 为唯一 Must-have 清单，本节只定义落地顺序与验收门禁。

### 6.1 对账与收口

- 建立 Must-have 状态表（done/partial/not done + file:line），先补齐缺口再重构。
- Batch A（契约/可观测）：`notify_agent` 返回区分“落库/开工/目标会话状态”；409 错误体自描述合法迁移；工具 schema/描述补齐 `force/forceReason/type/stage/supersede`。
- Batch B（流转闭环）：no-active-task 死锁出口（自动改走 taskId 通道或带真实 taskId hint）；question 主 Agent 应答自动结账；显式引用 messageId 销账；催办文案分级。
- Batch C（纪律与度量）：PM 纪律写入岗位权威源（`agent_roles.role_prompt`）+ migration 回填存量；协调指标接入 `coordination-metrics`；`.omo/evidence/**/*.json` 进 `.gitignore`。

### 6.2 约束

- 不收窄任何岗位能力矩阵；不改 assignWorker 四道过滤；不改既有门禁语义（只加语义与出口）。
- 不改 prisma 既有表结构（仅允许回填 migration）。
- 提示词/纪律调整与平台行为修复分 PR。

**验收**
- `cd server && npm run lint:check && npm test && npm run test:e2e && npm run build`
- 触及 web 契约则 `cd web && npm run lint:check && npm run build`
- 逐条 Must-have 有证据（file:line + 测试）。

## 7. PR 切分（建议）

1. **PR-1 (Wave 0)**：health live/ready + shutdown hooks + requestId + compose/chart probes。
2. **PR-2 (Wave 1)**：data-retention service + indexes + config/env。
3. **PR-3 (Wave 1)**：backup/restore scripts + chart CronJob + runbook。
4. **PR-4 (Wave 1)**：upload policy hardening + audit events。
5. **PR-5 (Wave 1/Wave 0.2)**：audit completeness（auth/mcp/security）+ requestId in audit。
6. **PR-6 (Wave 2)**：event outbox/delivery schema + publisher + retry worker（autoPush 默认 off）。
7. **PR-7 (Wave 2)**：delivery/replay UI + admin API。
8. **PR-8 (Wave 3)**：PM coordination hardening 对账后按 Batch A/B/C 分 PR。

## 8. 风险与回滚

- **停机排空**：SSE 长连接拖住退出；设置 grace timeout 与强制退出开关。
- **留存误删**：默认 dry-run；业务主表首版不硬删；删除前后计数写审计。
- **事件重放副作用**：eventId 幂等 + 接收方文档；重放仅 admin；支持 dead-letter 查看。
- **审计噪音**：心跳/高频事件采样；metadata 禁止密钥/token。
- **PM 改造回归**：严格遵守“不收窄权限、不改门禁、不混批次”。

## 9. 验收门禁（全局）

- Server：`cd server && npm run lint:check && npm test && npm run test:e2e && npm run build`
- Worker（若触及）：`cd worker && npm run typecheck && npm test && npm run build`
- Web（若触及）：`cd web && npm run lint:check && npm run build`
- Docker：`docker compose -p vteam up -d --build` 后验证 `/api/v1/health/live` `/api/v1/health/ready`
- K8s：helm template/lint + 滚动升级演练（readiness 生效、无 502 峰值）

## 10. 首个落地建议

先做 **PR-1（Wave 0）**：`/health/live` + `/health/ready`（DB 检查）+ `enableShutdownHooks()` + requestId 中间件/日志字段 + compose/chart probes。它是 7/9/10/12 的共同地基，也能立即降低发布风险。
